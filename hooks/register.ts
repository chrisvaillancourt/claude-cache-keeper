import { atom, read, update } from 'claude-code'
import type { CommandSpec, EngineInterface, ModelUsage, PluginOptions, Register, SessionUsage, Timer, TurnUsage } from 'claude-code'

import {
  MODE_KEY_PREFIX,
  MODE_RECORD_TTL_MS,
  classifyPing,
  decide,
  hasSetting,
  isModeRecord,
  modeKey,
  parseKeepwarmArgs,
  restoredSetting,
  retryAt,
  ttlFromUsage,
} from './policy'
import type { Config, PingRecord, Session } from '../types'

const MIN = 60_000
const HOUR = 60 * MIN

const PING_PROMPT =
  '[cache-keeper keep-alive] This is an automated ping to keep the prompt cache warm. Reply with exactly: ok'

const INITIAL: Session = {
  mode: 'auto',
  untilMs: null,
  lastRequestAt: null,
  lastTurnAt: null,
  isRequestRunning: false,
  turnId: null,
  cacheTtl: null,
  isCompacted: false,
  model: null,
  pings: 0,
  pingErrors: 0,
  lastPing: null,
  stopReason: null,
  probe: null,
}

const sessionAtom = atom({ plugin: 'cache-keeper', key: 'session' } as const, INITIAL)

// Module variables reset on a hot reload; session.start fires again then and
// reschedules from $.state, which survives.
let config: Config = configFrom({})
let isActive = false
let isPinging = false
let timer: Timer | null = null

function num(v: unknown, fallback: number) {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback
}

function configFrom(options: PluginOptions): Config {
  return {
    enabled: options.enabled !== false,
    ttlMs: num(options.ttlMinutes, 60) * MIN,
    leadMs: num(options.leadMinutes, 5) * MIN,
    maxIdleMs: num(options.maxIdleHours, 8) * HOUR,
    minContextTokens: num(options.minContextTokens, 60_000),
  }
}

function hhmm(ms: number) {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

function kTokens(n: number) {
  return `${Math.round(n / 1000)}k`
}

function limitsOf(u: SessionUsage) {
  return u.rateLimits.map(l => ({ kind: l.kind, percentUsed: l.percentUsed }))
}

function cancelTimer() {
  timer?.cancel()
  timer = null
}

/** Appends one JSON line to ~/.claude/cache-keeper/<session id>.jsonl; best effort. */
async function appendLog($: EngineInterface, record: Record<string, unknown>) {
  try {
    const home = await $.env.get('HOME')
    if (!home) return
    const path = `${home}/.claude/cache-keeper/${await $.session.id()}.jsonl`
    const before = (await $.fs.exists(path)) ? await $.fs.read(path) : ''
    const line = JSON.stringify({ ts: new Date(await $.clock.now()).toISOString(), ...record })
    await $.fs.write(path, `${before}${line}\n`)
  } catch {
    // Logging must never stop the keeper.
  }
}

/** What a stop line needs to be audited later: context, plan usage, model and version. */
async function logContext($: EngineInterface) {
  try {
    const usage = await $.session.usage()
    return {
      contextTokens: usage.context.tokens ?? null,
      limits: limitsOf(usage),
      model: await $.session.model(),
      version: (await $.session.version()).version,
    }
  } catch {
    return {}
  }
}

/**
 * Logs a stop when its reason differs from the current one, so a stop that
 * holds across turns (off) logs once. A stop ends only when the keeper is
 * active again: waiting for a ping, or after a hit.
 */
async function stop($: EngineInterface, reason: string, extra: Record<string, unknown> = {}) {
  const s = await read($, sessionAtom)
  if (s.stopReason !== reason) {
    await update($, sessionAtom, cur => ({ ...cur, stopReason: reason }))
    await appendLog($, { kind: 'stop', reason, pings: s.pings, ...(await logContext($)), ...extra })
  }
  $.ui.status(reason === 'off' ? undefined : `stopped (${reason})`)
}

/**
 * A fork that missed the cache (anthropics/claude-code#100083) costs about a
 * full re-cache, and a fork that hit but didn't extend the main entry's TTL
 * buys nothing. Either benches automatic pings, in every session, until
 * Claude Code's version changes. A manual `/keepwarm now` hit lifts a miss.
 */
async function isBenched($: EngineInterface) {
  const version = (await $.session.version()).version
  const miss = (await $.store.get('forkMiss')) as { version?: string } | undefined
  const refreshFail = (await $.store.get('refreshFail')) as { version?: string } | undefined
  return miss?.version === version || refreshFail?.version === version
}

/**
 * Judges the first main-loop request after a pinged break longer than the TTL
 * (a new turn, or one going on after a mid-turn wait): had the pings not
 * refreshed the main entry, it reads little more than the system prompt from
 * cache. Judged by what it read, not wrote: after a mid-turn wait it also
 * writes the last response and the tool results, which can be large.
 */
async function verifyRefresh($: EngineInterface, probe: NonNullable<Session['probe']>, usage: ModelUsage) {
  const verdict = usage.cache_read_input_tokens >= 0.5 * probe.contextTokens ? 'warm' : 'cold'
  const version = (await $.session.version()).version
  await appendLog($, {
    kind: 'verify',
    verdict,
    ...probe,
    cacheRead: usage.cache_read_input_tokens,
    cacheWrite: usage.cache_creation_input_tokens,
    version,
  })
  const at = await $.clock.now()
  if (verdict === 'cold') {
    await $.store.set('refreshFail', { version, at })
    $.ui.toast('pings did not keep the cache warm on this version; automatic pings paused')
  } else {
    await $.store.set('refreshVerified', { version, at })
  }
}

/** Pings once. A manual ping's error doesn't count toward the automatic retry. */
async function ping($: EngineInterface, isManual = false): Promise<PingRecord> {
  isPinging = true
  try {
    const before = await $.session.usage()
    const result = await $.model.fork({ prompt: PING_PROMPT })
    const now = await $.clock.now()
    const after = await $.session.usage()
    // Usage that counted a prompt says whether the cache served the fork,
    // whatever ended it. An api-error whose one request was refused carries
    // all zeros: that's an error, not a miss.
    const counted: ModelUsage | undefined = 'usage' in result ? result.usage : undefined
    const prompt = counted
      ? counted.cache_read_input_tokens + counted.cache_creation_input_tokens + counted.input_tokens
      : 0
    const usage = prompt > 0 ? counted : undefined
    const outcome = usage ? classifyPing(usage) : 'error'
    const record: PingRecord = {
      at: now,
      outcome,
      cacheRead: usage?.cache_read_input_tokens ?? 0,
      cacheWrite: usage?.cache_creation_input_tokens ?? 0,
      input: usage?.input_tokens ?? 0,
      output: usage?.output_tokens ?? 0,
      ...(result.isAnswered ? {} : { detail: result.reason }),
    }
    const s = await update($, sessionAtom, cur => ({
      ...cur,
      lastPing: record,
      pingErrors: outcome !== 'error' ? 0 : isManual ? cur.pingErrors : cur.pingErrors + 1,
      ...(outcome === 'hit' ? { lastRequestAt: now, pings: cur.pings + 1, stopReason: null } : {}),
    }))
    await appendLog($, {
      kind: 'ping',
      ...record,
      ping: s.pings,
      idleMinutes: s.lastTurnAt === null ? null : Math.round((now - s.lastTurnAt) / MIN),
      contextTokens: before.context.tokens ?? null,
      limitsBefore: limitsOf(before),
      limitsAfter: limitsOf(after),
      costBefore: before.cost?.usd ?? null,
      costAfter: after.cost?.usd ?? null,
    })
    if (outcome === 'miss') {
      await $.store.set('forkMiss', {
        version: (await $.session.version()).version,
        at: now,
        cacheRead: record.cacheRead,
        cacheWrite: record.cacheWrite,
      })
    } else if (outcome === 'hit') {
      await $.store.delete('forkMiss')
    }
    if (outcome === 'hit') $.ui.toast(`kept ${kTokens(record.cacheRead)} cached (ping ${s.pings})`)
    return record
  } finally {
    isPinging = false
  }
}

/**
 * Writes the /keepwarm setting through to `$.store`, or deletes the record when
 * it's back to the default (auto, no window); best effort.
 */
async function recordSetting($: EngineInterface, s: Pick<Session, 'mode' | 'untilMs'>) {
  try {
    const key = modeKey(await $.session.id())
    if (hasSetting(s)) await $.store.set(key, { mode: s.mode, untilMs: s.untilMs, at: await $.clock.now() })
    else await $.store.delete(key)
  } catch {
    // Best effort: the setting still holds for this process.
  }
}

/**
 * In a fresh process (`$.state` never written: version 0) the setting an earlier
 * process left for this session id, if any; null after a hot reload or without one.
 */
async function lostSetting($: EngineInterface, now: number): Promise<Pick<Session, 'mode' | 'untilMs'> | null> {
  try {
    if ((await $.state.get({ plugin: 'cache-keeper', key: 'session' })).version !== 0) return null
    const record = await $.store.get(modeKey(await $.session.id()))
    return isModeRecord(record) ? restoredSetting(record, now) : null
  } catch {
    return null
  }
}

/** Drops setting records other sessions left behind and never came back to, and unreadable ones. Only `mode/` keys. */
async function pruneSettings($: EngineInterface, now: number) {
  try {
    const cutoff = now - MODE_RECORD_TTL_MS
    for (const key of await $.store.keys()) {
      if (!key.startsWith(MODE_KEY_PREFIX)) continue
      const record = await $.store.get(key)
      if (!isModeRecord(record) || record.at < cutoff) await $.store.delete(key)
    }
  } catch {
    // Best effort.
  }
}

/**
 * Catches up on a compaction or model switch whose own hook never ran. Where
 * Claude Code seats cc-plugin-sec-default (Team and Enterprise accounts,
 * managed settings), session.compact and classic.* events go past this module.
 * Both leave a trace any event can read: a compaction clears the live window's
 * token count until its next response, and a switch changes the main loop's
 * model. Where the hooks do run they have already recorded the same, so this
 * changes nothing there. A window with no count and no messages is `/clear`,
 * not a compaction, and is left to the small-context rule as before.
 */
async function catchUp(
  $: EngineInterface,
  usage: SessionUsage,
  opts: { model?: string | null; isJustAnswered?: boolean } = {},
): Promise<Session> {
  const s = await read($, sessionAtom)
  if (s.lastRequestAt === null) return s
  // Each check on its own, so one read that fails doesn't hide the other.
  let isCompacted = false
  try {
    // A request just answered re-cached the window, whether or not the engine
    // has filled in its token count by the time this runs.
    isCompacted =
      !opts.isJustAnswered &&
      !s.isCompacted &&
      usage.context.tokens === undefined &&
      (await $.session.messages()).length > 0
  } catch {
    // Best effort: the hook, where it runs, still says so.
  }
  const model = opts.model === undefined ? await currentModel($) : opts.model
  const isSwitched = s.model !== null && model !== null && model !== s.model
  if (!isCompacted && !isSwitched) return s
  try {
    return await update($, sessionAtom, cur => ({
      ...cur,
      probe: null,
      ...(isCompacted ? { isCompacted: true } : {}),
      ...(isSwitched ? { lastRequestAt: null } : {}),
    }))
  } catch {
    return s
  }
}

/** The main loop's model, or null when it can't be read. */
async function currentModel($: EngineInterface) {
  try {
    return await $.session.model()
  } catch {
    return null
  }
}

/**
 * At the start of a request of the main turn `turnId`: holds pings off, and
 * marks the request a probe when it follows a pinged break longer than the
 * TTL (between turns, or mid-turn while a tool or prompt waited). False for
 * any other turn's request.
 */
async function beginRequest($: EngineInterface, turnId: string): Promise<boolean> {
  try {
    if ((await read($, sessionAtom)).turnId !== turnId) return false
    cancelTimer()
    const usage = await $.session.usage()
    // Read once: compared by catchUp, then recorded below.
    const model = await currentModel($)
    const s = await catchUp($, usage, { model })
    const now = await $.clock.now()
    const isProbe =
      s.pings > 0 &&
      !s.isCompacted &&
      s.lastTurnAt !== null &&
      s.lastRequestAt !== null &&
      now - s.lastTurnAt > config.ttlMs &&
      now - s.lastRequestAt < config.ttlMs
    const probe = isProbe
      ? {
          contextTokens: usage.context.tokens ?? 0,
          idleMinutes: Math.round((now - (s.lastTurnAt ?? now)) / MIN),
          pings: s.pings,
        }
      : null
    // Read at the request's start, after catchUp compared it: a switch that
    // lands while the request runs or before the turn completes is then still
    // a switch to the next check.
    await update($, sessionAtom, cur => ({ ...cur, isRequestRunning: true, probe, model }))
    return true
  } catch {
    // Best effort; never fail the turn over it.
    return false
  }
}

/**
 * At the end of a main-turn request: `usage` null or undefined when no response came. A request
 * that answered refreshed the cache, so the clock restarts from it and the
 * timer re-arms for the wait before the next one; a probe is judged. Its
 * cache writes also show the TTL, which `classic.PostModelSwitch` states only
 * where it isn't skipped.
 */
async function endRequest($: EngineInterface, turnId: string, usage: TurnUsage | null | undefined) {
  try {
    const s = await read($, sessionAtom)
    // A hot reload or the turn's end in between: nothing of this request to record.
    if (s.turnId !== turnId) return
    const now = await $.clock.now()
    const isDone = usage !== undefined && usage !== null
    const cacheTtl = isDone ? ttlFromUsage(usage) : null
    await update($, sessionAtom, cur => ({
      ...cur,
      isRequestRunning: false,
      probe: null,
      ...(isDone
        ? { isCompacted: false, lastRequestAt: now, lastTurnAt: now, pings: 0, pingErrors: 0 }
        : {}),
      ...(cacheTtl !== null ? { cacheTtl } : {}),
    }))
    if (isDone && s.probe !== null) await verifyRefresh($, s.probe, usage)
    await schedule($, isDone)
  } catch {
    // Best effort; never fail the turn over it.
  }
}

/**
 * Decides what the session's cache needs now and acts: wait, ping, or stop.
 * `isJustAnswered`: called right after a main request was answered, so the
 * window holds no compaction to catch up on.
 */
async function schedule($: EngineInterface, isJustAnswered = false): Promise<void> {
  cancelTimer()
  if (!isActive || isPinging) return

  const usage = await $.session.usage()
  const s = await catchUp($, usage, { isJustAnswered })
  const now = await $.clock.now()
  const d = decide(s, now, { contextTokens: usage.context.tokens ?? 0 }, config)

  switch (d.action) {
    case 'idle':
      $.ui.status(undefined)
      return
    case 'wait':
      if (s.stopReason !== null) await update($, sessionAtom, cur => ({ ...cur, stopReason: null }))
      $.ui.status(`cache warm until ${hhmm(d.at + config.leadMs)} · keep-alive ${hhmm(d.at)}`)
      timer = $.clock.after(d.at - now, () => void schedule($))
      return
    case 'stop':
      await stop($, d.reason)
      return
    case 'ping': {
      if (await isBenched($)) {
        await stop($, 'fork-miss-on-this-version')
        return
      }
      const r = await ping($)
      if (r.outcome === 'hit') return schedule($)
      // One retry for a transient failure (an overloaded API, a dropped connection).
      if (r.outcome === 'error' && (await read($, sessionAtom)).pingErrors < 2) return retryLater($, r)
      await stop($, r.outcome === 'miss' ? 'cache-miss' : 'error', { detail: r.detail ?? null })
      return
    }
  }
}

/** After a failed ping: tries again at retryAt, or stops when the cache would lapse first. */
async function retryLater($: EngineInterface, r: PingRecord) {
  const now = await $.clock.now()
  const at = retryAt(await read($, sessionAtom), now, config)
  if (at === null) return stop($, 'error', { detail: r.detail ?? null })
  $.ui.status(`ping failed, retrying at ${hhmm(at)}`)
  timer = $.clock.after(at - now, () => void schedule($))
}

async function statusText($: EngineInterface) {
  const s = await read($, sessionAtom)
  const now = await $.clock.now()
  const parts = [`keep-warm ${s.mode}${s.mode === 'auto' ? (config.enabled ? ' (on)' : ' (off)') : ''}`]
  if (s.lastRequestAt !== null) {
    const expiresAt = s.lastRequestAt + config.ttlMs
    parts.push(now < expiresAt ? `cache warm until ${hhmm(expiresAt)}` : `cache likely cold since ${hhmm(expiresAt)}`)
    if (timer !== null) parts.push(`next ping ${hhmm(expiresAt - config.leadMs)}`)
  }
  if (s.untilMs !== null && s.untilMs > now) parts.push(`keeping warm until ${hhmm(s.untilMs)}`)
  parts.push(`${s.pings} ping${s.pings === 1 ? '' : 's'} since last request`)
  if (s.lastPing) {
    parts.push(`last ping ${hhmm(s.lastPing.at)} ${s.lastPing.outcome} (${kTokens(s.lastPing.cacheRead)} cached)`)
  }
  if (s.stopReason) parts.push(`stopped: ${s.stopReason}`)
  return parts.join(' · ')
}

/**
 * Registration never throws out of session.start: the engine refuses a name
 * it reserves as a built-in, and refuses every register when no session is
 * bound, and an uncaught throw there skips the rest of the hook. Headless
 * sessions (`claude -p`, the SDK) have no prompt to type a command at, so the
 * command is skipped there. Each failure is one debug-log line (the engine
 * prefixes the plugin name).
 */
async function registerCommand($: EngineInterface, isInteractive: boolean, spec: CommandSpec): Promise<boolean> {
  if (!isInteractive) {
    startupLog($, `/${spec.name} not registered: headless session`)
    return false
  }
  try {
    await $.command.register(spec)
    return true
  } catch (err) {
    startupLog($, `/${spec.name} not registered: ${err instanceof Error ? err.message : String(err)}`)
    return false
  }
}

function startupLog($: EngineInterface, text: string) {
  try {
    $.ui.log(text)
  } catch {
    // reporting is best effort
  }
}

export const register: Register = (on, options) => {
  config = configFrom(options)
  isActive = false
  isPinging = false
  timer = null

  on('session.start', async ($, e, next) => {
    const result = await next(e)
    isActive = e.isInteractive
    if (!isActive) return result
    await registerCommand($, e.isInteractive, {
      name: 'keepwarm',
      description: 'Prompt-cache keep-alive: status, on, off, auto, now, for <n>h, until HH:MM',
      argumentHint: '[status|on|off|auto|now|for 3h|until 18:00]',
    })
    const now = await $.clock.now()
    // Read before the update below writes the state: version 0 means a fresh process.
    const lost = await lostSetting($, now)
    await pruneSettings($, now)
    // Spread over INITIAL so state saved by an older version gains the fields added since.
    // In a fresh process only the /keepwarm setting comes back; the next main turn re-arms the rest.
    const s = await update($, sessionAtom, s => ({ ...INITIAL, ...s, ...lost, isRequestRunning: false, turnId: null }))
    // Rewrite (refreshing its time) or delete (a window that ended while away) the record adopted.
    if (lost !== null) await recordSetting($, s)
    await schedule($)
    return result
  })

  on('turn.start', async ($, e, next) => {
    // Subagent and teammate runs raise turn.start too (seen on 2.1.310); only the main loop counts.
    if (e.agentId !== undefined) return next(e)
    cancelTimer()
    // Until its first request the turn is about to use the cache: no ping in between.
    await update($, sessionAtom, cur => ({ ...cur, isRequestRunning: true, turnId: e.turnId, probe: null }))
    return next(e)
  })

  // Each main-loop request refreshes the cache, and the wait before the next
  // one (a tool, a question or permission prompt left open) can outlast the TTL.
  on('turn.step', async function* ($, e, next) {
    // Only the main turn whose start this module saw counts. While a ping runs,
    // its fork may raise a step under the waiting turn's id: skip them all, as
    // the ping refreshes the cache itself and the turn's next request catches up.
    const isMain = e.agentId === undefined && !isPinging && (await beginRequest($, e.turnId))
    if (!isMain) return yield* next(e)
    let usage: TurnUsage | null | undefined
    try {
      const result = yield* next(e)
      usage = result.usage
      return result
    } finally {
      await endRequest($, e.turnId, usage)
    }
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId !== undefined) return result
    // A ping's fork may raise a turn.complete of its own: while one runs, only
    // the main turn whose start this module saw counts.
    const { turnId } = await read($, sessionAtom)
    if (isPinging && e.turnId !== turnId) return result
    const now = await $.clock.now()
    const before = await read($, sessionAtom)
    const s = await update($, sessionAtom, s => ({
      ...s,
      probe: null,
      isRequestRunning: false,
      turnId: null,
      // A turn an API error ended refreshed nothing past its last good request
      // (which its step recorded); it still counts as activity for the idle limit.
      lastRequestAt: e.reason === 'error' ? s.lastRequestAt : now,
      lastTurnAt: now,
      pings: 0,
      pingErrors: 0,
      untilMs: s.untilMs !== null && s.untilMs <= now ? null : s.untilMs,
    }))
    if (s.untilMs !== before.untilMs) await recordSetting($, s)
    await schedule($)
    return result
  })

  // A compaction replaces the conversation: the next request shares no cached
  // prefix with the last one, so there is nothing to keep warm, and its first
  // request can't show whether pings worked. A precompute installs nothing.
  // This hook and the next only observe: on a failure, `.catch` lets the event
  // go on as it settled.
  on('session.compact', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId !== undefined || e.trigger === 'precompute' || result.messages === undefined) return result
    await update($, sessionAtom, s => ({ ...s, isCompacted: true, probe: null }))
    await schedule($)
    return result
  }).catch(($, e, next) => next(e))

  // A new model has no cache entry until its first request, and a fork before
  // then would miss and bench pings. The engine also says the cache's TTL here.
  on('classic.PostModelSwitch', async ($, e, next) => {
    const result = await next(e)
    if (e.agent_id !== undefined) return result
    const isNewModel = e.from_model !== e.to_model
    await update($, sessionAtom, s => ({
      ...s,
      cacheTtl: e.cache_ttl,
      ...(isNewModel ? { lastRequestAt: null, probe: null } : {}),
    }))
    await schedule($)
    return result
  }).catch(($, e, next) => next(e))

  on('command.run', { command: 'keepwarm' }, async ($, e) => {
    const cmd = parseKeepwarmArgs(e.args, await $.clock.now(), new Date().getTimezoneOffset())
    switch (cmd.kind) {
      case 'error':
        return { text: cmd.message }
      case 'status':
        return { text: await statusText($) }
      case 'mode':
        await recordSetting($, await update($, sessionAtom, s => ({ ...s, mode: cmd.mode, untilMs: null })))
        await schedule($)
        return { text: `Keep-warm ${cmd.mode}. ${await statusText($)}` }
      case 'until':
        await recordSetting($, await update($, sessionAtom, s => ({ ...s, untilMs: cmd.untilMs })))
        await schedule($)
        return { text: `Keeping warm until ${hhmm(cmd.untilMs)}. ${await statusText($)}` }
      case 'now': {
        // After a model switch or compaction a fork would re-write the context
        // and read as a miss, benching pings everywhere.
        const s = await catchUp($, await $.session.usage())
        if (s.lastRequestAt === null || s.isCompacted) {
          return { text: 'Nothing cached to keep warm yet: the next turn caches the conversation.' }
        }
        cancelTimer()
        const r = await ping($, true)
        const now = await $.clock.now()
        if (r.outcome === 'miss') await stop($, 'cache-miss', { detail: r.detail ?? null })
        // Inside the ping window, an error waits for the retry rather than pinging again at once.
        else if (r.outcome === 'error' && now >= s.lastRequestAt + config.ttlMs - config.leadMs) await retryLater($, r)
        else await schedule($)
        return {
          text: `Ping ${r.outcome}: ${kTokens(r.cacheRead)} read from cache, ${kTokens(r.cacheWrite)} written, ${r.output} output tokens.`,
        }
      }
    }
  })
}
