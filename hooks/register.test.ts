import { describe, expect, mock, test } from 'claude-code/testing'
import type { ModelForkResult, ModelUsage, On } from 'claude-code'

const MIN = 60_000
const HOUR = 60 * MIN
const T0 = Date.UTC(2026, 9, 6, 14, 0)
const LOG = '/home/t/.claude/cache-keeper/sid-1.jsonl'

const HIT: ModelUsage = {
  input_tokens: 4,
  output_tokens: 2,
  cache_read_input_tokens: 200_000,
  cache_creation_input_tokens: 0,
}

const MISS: ModelUsage = { ...HIT, cache_read_input_tokens: 0, cache_creation_input_tokens: 200_000 }

const ZERO: ModelUsage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }

/** An overloaded API: the fork's one request was refused, so its usage is all zeros. */
const API_ERROR: ModelForkResult = { isAnswered: false, reason: 'api-error', status: 529, error: 'overloaded', usage: ZERO }

/** The world beneath the plugin: clock, env, files, session figures and the fork. */
const world = (
  on: On,
  opts: {
    usage?: ModelUsage
    contextTokens?: number
    percentUsed?: number
    store?: Record<string, unknown>
    /** Every $.store call is refused. */
    storeFails?: boolean
    /** Fork results in order; once used up, a hit with `usage`. */
    forkResults?: ModelForkResult[]
    /** Runs while a fork is in flight, before it answers. */
    duringFork?: () => Promise<void>
    /** The context starts with no token count (a fresh session). */
    isFresh?: boolean
    /** The token count comes back only once the turn completes, not when the step's hook ends. */
    isCountLate?: boolean
  } = {},
) => {
  const clock = mock.clock(on, { now: T0 })
  mock.env(on, { HOME: '/home/t' })
  // $.store as a map the test can read back (mock.store keeps its own); shared by every session.
  const store = new Map<string, unknown>(Object.entries(opts.store ?? {}))
  const storeOp = <T>(f: () => T) => (opts.storeFails ? { deny: 'store unavailable' } : { value: f() })
  on('store.get', ($, e) => storeOp(() => store.get(e.key)))
  on('store.set', ($, e) => storeOp(() => void store.set(e.key, JSON.parse(JSON.stringify(e.value)))))
  on('store.delete', ($, e) => storeOp(() => void store.delete(e.key)))
  on('store.keys', () => storeOp(() => [...store.keys()]))
  on('session.version', () => ({ value: { version: '2.1.292', base: '2.1.292', builtAt: '2026-10-01' } }))
  // What a compaction or model switch leaves readable from any event, as a
  // seated session (cc-plugin-sec-default) sees it with their own hooks skipped.
  let model = 'claude-opus-5-5'
  on('session.model', () => ({ value: model }))
  const fullContext = opts.contextTokens ?? 200_000
  let contextTokens: number | undefined = opts.isFresh ? undefined : fullContext
  let messages = [...SUMMARY, ...SUMMARY]
  on('session.messages', () => ({ value: messages }))

  const files = new Map<string, string>()
  on('fs.exists', ($, e) => ({ value: files.has(e.path) }))
  on('fs.read', ($, e) => {
    const text = files.get(e.path)
    if (text === undefined) throw new Error(`missing ${e.path}`)
    return { value: text }
  })
  on('fs.write', ($, e) => {
    files.set(e.path, e.text)
    return { value: undefined }
  })

  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => {
    if (opts.isCountLate) contextTokens = fullContext
    return { text: '' }
  })
  on('session.compact', () => ({ messages: SUMMARY }))
  on('classic.PostModelSwitch', () => ({}))
  on('command.register', ($, e) => ({ value: { command: e.name } }))
  on('session.id', () => ({ value: 'sid-1' }))
  on('session.usage', () => ({
    value: {
      startedAt: T0,
      context: { tokens: contextTokens, window: 1_000_000, percent: 20 },
      rateLimits: [{ kind: 'five_hour', percentUsed: opts.percentUsed ?? 20 }],
    },
  }))

  const forks: string[] = []
  const queued = [...(opts.forkResults ?? [])]
  let duringFork = opts.duringFork
  on('model.fork', async ($, e) => {
    forks.push(e.prompt)
    if (duringFork) {
      const run = duringFork
      duringFork = undefined
      await run()
    }
    return { value: queued.shift() ?? { isAnswered: true as const, text: 'ok', usage: opts.usage ?? HIT } }
  })

  let stepUsage: ModelUsage | null = HIT
  on('turn.step', async function* ($, e) {
    // A response gives the live window a token count again.
    if (stepUsage !== null && !opts.isCountLate) contextTokens = fullContext
    return {
      turnId: e.turnId,
      index: e.index,
      answer: '',
      toolUses: [],
      stopReason: 'end_turn' as const,
      usage: stepUsage === null ? null : { ...stepUsage, model: 'claude-opus-5-5' },
    }
  })

  const toasts: string[] = []
  on('ui.toast', ($, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  const statuses: (string | undefined)[] = []
  on('ui.status', ($, e) => {
    statuses.push(e.text)
    return { value: undefined }
  })

  const logLines = () => (files.get(LOG) ?? '').split('\n').filter(Boolean).map(l => JSON.parse(l))

  return {
    clock,
    files,
    forks,
    toasts,
    statuses,
    logLines,
    store,
    stepUsage: (u: ModelUsage | null) => (stepUsage = u),
    /** A compaction's trace: no token count until the next response, the summary in place. */
    compacted: () => {
      contextTokens = undefined
      messages = [...SUMMARY]
    },
    /** `/clear`'s trace: no token count and no messages. */
    cleared: () => {
      contextTokens = undefined
      messages = []
    },
    switchModel: (to: string) => (model = to),
  }
}

const SUMMARY = [{ role: 'user' as const, text: 'summary', toolUses: [] }]

const COMMAND = { origin: { kind: 'composer' as const }, presentation: { isFullscreen: false, columns: 120 } }

const turn = async ($: any, turnId: string, usage?: ModelUsage) => {
  await $.turn.start({ text: 'hi', turnId })
  await $.turn.complete({
    answer: 'done',
    durationMs: 1000,
    isAborted: false,
    turnId,
    reason: 'answer',
    ...(usage ? { usage: { ...usage, model: 'claude-opus-5-5' } } : {}),
  })
}

/** A main turn with one request (the engine's usual shape), answered with HIT. */
const turnWithStep = async ($: any, w: { stepUsage: (u: ModelUsage) => void }, turnId: string) => {
  await $.turn.start({ text: 'hi', turnId })
  await step($, w, turnId, 0, HIT)
  await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId, reason: 'answer' })
}

const startAndTurn = async ($: any) => {
  await $.session.start({ cwd: '/x', surface: 'terminal', isInteractive: true })
  await turn($, 't1')
}

/** One main-loop model request of turn `turnId`, answered with `usage`. */
const step = async ($: any, w: { stepUsage: (u: ModelUsage) => void }, turnId: string, index: number, usage: ModelUsage) => {
  w.stepUsage(usage)
  const s = $.turn.step({ turnId, index, model: 'claude-opus-5-5', messageCount: 10 })
  for await (const _ of s);
  return s.result
}

const modelSwitch = (cacheTtl: '5m' | '1h') => ({
  from_model: 'claude-opus-5-5',
  to_model: 'claude-sonnet-5-5',
  requested_model: 'sonnet',
  source: 'command' as const,
  context_tokens: 200_000,
  prompt_cache_warm: true,
  cache_ttl: cacheTtl,
  estimated_cache_write_usd: 1.5,
  pricing: 'catalog' as const,
})

describe('cache-keeper', () => {
  test('pings once just before the TTL lapses, and logs it', async ($, on) => {
    const w = world(on)
    await startAndTurn($)

    await w.clock.advance(54 * MIN)
    expect(w.forks.length).toBe(0)

    await w.clock.advance(1 * MIN)
    expect(w.forks.length).toBe(1)
    expect(w.logLines()).toEqual([expect.objectContaining({ kind: 'ping', outcome: 'hit', cacheRead: 200_000 })])
    expect(w.toasts.length).toBe(1)

    await w.clock.advance(55 * MIN)
    expect(w.forks.length).toBe(2)
  })

  test('stops after the idle limit', async ($, on) => {
    const w = world(on)
    await startAndTurn($)

    await w.clock.advance(12 * HOUR)
    // pings every 55 minutes up to 440; the one due at 495 is past 8 hours
    expect(w.forks.length).toBe(8)
    expect(w.logLines().at(-1)).toEqual(expect.objectContaining({ kind: 'stop', reason: 'idle-limit' }))
  })

  test('a real turn resets the clock', async ($, on) => {
    const w = world(on)
    await startAndTurn($)

    await w.clock.advance(50 * MIN)
    await turn($, 't2')
    await w.clock.advance(50 * MIN)
    expect(w.forks.length).toBe(0)
    await w.clock.advance(5 * MIN)
    expect(w.forks.length).toBe(1)
  })

  test('a subagent turn is not activity', async ($, on) => {
    const w = world(on)
    await startAndTurn($)

    await w.clock.advance(50 * MIN)
    await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 's1', reason: 'answer', agentId: 'a1' })
    await w.clock.advance(5 * MIN)
    expect(w.forks.length).toBe(1)
  })

  test("a background subagent's whole turn while idle leaves the keep-alive armed", async ($, on) => {
    const w = world(on)
    await startAndTurn($)

    await w.clock.advance(50 * MIN)
    await $.turn.start({ text: '', turnId: 's1', agentId: 'a1' })
    await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 's1', reason: 'answer', agentId: 'a1' })
    await w.clock.advance(5 * MIN)
    expect(w.forks.length).toBe(1)
  })

  test("a subagent turn inside a main turn doesn't replace the main turn", async ($, on) => {
    const w = world(on)
    await startAndTurn($)
    await w.clock.advance(70 * MIN) // ping at 55; the turn comes 70 minutes after the last real one
    await $.turn.start({ text: 'back', turnId: 't2' })
    await $.turn.start({ text: 'task', turnId: 's1', agentId: 'a1' })
    await step($, w, 't2', 0, { ...HIT, cache_creation_input_tokens: 3_000 })
    expect(w.logLines().at(-1)).toEqual(expect.objectContaining({ kind: 'verify', verdict: 'warm', idleMinutes: 70 }))
  })

  test('a turn that completes while a ping is in flight still counts', async ($, on) => {
    const w = world(on, { duringFork: () => turn($, 't2') })
    await startAndTurn($)

    await w.clock.advance(55 * MIN) // ping; t2 starts and ends meanwhile
    expect(w.forks.length).toBe(1)
    await w.clock.advance(55 * MIN)
    expect(w.forks.length).toBe(2)
  })

  test('a turn that started before a reload still counts when it completes', async ($, on) => {
    const w = world(on)
    await $.session.start({ cwd: '/x', surface: 'terminal', isInteractive: true })
    await $.turn.start({ text: 'hi', turnId: 't1' })
    await $.session.start({ cwd: '/x', surface: 'terminal', isInteractive: true }) // hot reload
    await $.turn.complete({ answer: 'done', durationMs: 1000, isAborted: false, turnId: 't1', reason: 'answer' })
    await w.clock.advance(55 * MIN)
    expect(w.forks.length).toBe(1)
  })

  test('a turn whose completion never came does not leave the keeper idle', async ($, on) => {
    const w = world(on)
    await startAndTurn($)
    await $.turn.start({ text: 'lost', turnId: 't2' })
    await $.turn.complete({ answer: 'done', durationMs: 1000, isAborted: false, turnId: 't3', reason: 'answer' })
    await w.clock.advance(55 * MIN)
    expect(w.forks.length).toBe(1)
  })

  test('a question left open mid-turn is pinged, and the request after the answer checks the pings', async ($, on) => {
    const w = world(on)
    let answer!: () => void
    const isAnswered = new Promise<void>(r => (answer = r))
    on('tool.call', { tool: 'AskUserQuestion' }, async () => {
      await isAnswered
      return { result: { answers: {} } }
    })
    await startAndTurn($)
    await w.clock.advance(10 * MIN)
    await $.turn.start({ text: 'next', turnId: 't2' })
    await step($, w, 't2', 0, HIT) // the request that asks
    const question = $.tool.call({ tool: 'AskUserQuestion', questions: [] } as any)

    await w.clock.advance(54 * MIN)
    expect(w.forks.length).toBe(0)
    await w.clock.advance(1 * MIN) // 55 minutes after the asking request
    expect(w.forks.length).toBe(1)
    await w.clock.advance(55 * MIN)
    expect(w.forks.length).toBe(2)

    answer()
    await question
    await step($, w, 't2', 1, { ...HIT, cache_creation_input_tokens: 2_000 })
    expect(w.logLines().at(-1)).toEqual(expect.objectContaining({ kind: 'verify', verdict: 'warm', idleMinutes: 110 }))
    await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't2', reason: 'answer' })
  })

  test('a cold request after a pinged mid-turn wait benches automatic pings', async ($, on) => {
    const w = world(on)
    await startAndTurn($)
    await $.turn.start({ text: 'next', turnId: 't2' })
    await step($, w, 't2', 0, HIT)
    await w.clock.advance(70 * MIN) // a tool or a prompt holds the turn; ping at 55
    expect(w.forks.length).toBe(1)
    await step($, w, 't2', 1, { ...HIT, cache_read_input_tokens: 20_000, cache_creation_input_tokens: 190_000 })
    expect(w.logLines().at(-1)).toEqual(expect.objectContaining({ kind: 'verify', verdict: 'cold' }))
    await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't2', reason: 'answer' })
    await w.clock.advance(2 * HOUR)
    expect(w.forks.length).toBe(1)
  })

  test('a request after a mid-turn wait that writes large tool results is still warm', async ($, on) => {
    const w = world(on)
    await startAndTurn($)
    await $.turn.start({ text: 'next', turnId: 't2' })
    await step($, w, 't2', 0, HIT)
    await w.clock.advance(70 * MIN) // a permission prompt waits; ping at 55
    await step($, w, 't2', 1, { ...HIT, cache_creation_input_tokens: 120_000 }) // the prefix read, the results written
    expect(w.logLines().at(-1)).toEqual(expect.objectContaining({ kind: 'verify', verdict: 'warm' }))
    expect(w.store.has('refreshFail')).toBe(false)
  })

  test("a ping's own request carrying the main turn's id is not a main request", async ($, on) => {
    let w!: ReturnType<typeof world>
    const forkStep = async () => {
      await step($, w, 't2', 1, HIT) // as if the fork raised it under the waiting turn
    }
    w = world(on, { duringFork: forkStep })
    await startAndTurn($)
    await $.turn.start({ text: 'next', turnId: 't2' })
    await step($, w, 't2', 0, HIT)
    await w.clock.advance(24 * HOUR) // a question left open
    expect(w.forks.length).toBe(8)
  })

  test('a request that failed does not restart the cache clock', async ($, on) => {
    const w = world(on)
    await startAndTurn($)
    await w.clock.advance(50 * MIN)
    await $.turn.start({ text: 'next', turnId: 't2' })
    w.stepUsage(null) // no response came back
    const s = $.turn.step({ turnId: 't2', index: 0, model: 'claude-opus-5-5', messageCount: 10 })
    for await (const _ of s);
    await w.clock.advance(5 * MIN) // still waiting in the turn: the cache from t1 is due its ping
    expect(w.forks.length).toBe(1)
  })

  test('a turn that ended on an API error does not restart the cache clock', async ($, on) => {
    const w = world(on)
    await startAndTurn($)
    await w.clock.advance(50 * MIN)
    await $.turn.start({ text: 'next', turnId: 't2' })
    await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't2', reason: 'error' })
    await w.clock.advance(5 * MIN) // the cache from t1 is due its ping, not one 55 minutes after the error
    expect(w.forks.length).toBe(1)
  })

  test("a turn's requests while off log off once", async ($, on) => {
    const w = world(on)
    await startAndTurn($)
    await $.command.run({ command: 'keepwarm', args: 'off', ...COMMAND })
    await $.turn.start({ text: 'next', turnId: 't2' })
    await step($, w, 't2', 0, HIT)
    await step($, w, 't2', 1, HIT)
    await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't2', reason: 'answer' })
    expect(w.logLines().filter(l => l.kind === 'stop').map(l => l.reason)).toEqual(['off'])
  })

  test('no ping between a turn start and its first request', async ($, on) => {
    const w = world(on)
    await startAndTurn($)
    await w.clock.advance(50 * MIN)
    await $.turn.start({ text: 'next', turnId: 't2' }) // prompt hooks, queued work: no request yet
    await w.clock.advance(2 * HOUR)
    expect(w.forks.length).toBe(0)
  })

  test('the idle limit counts from the last main request, not the turn start', async ($, on) => {
    const w = world(on)
    await startAndTurn($)
    await $.turn.start({ text: 'long', turnId: 't2' })
    await w.clock.advance(3 * HOUR)
    await step($, w, 't2', 0, HIT) // three hours into the turn, then a question waits
    await w.clock.advance(12 * HOUR)
    expect(w.forks.length).toBe(8)
    expect(w.logLines().at(-1)).toEqual(expect.objectContaining({ kind: 'stop', reason: 'idle-limit' }))
  })

  test('a cache miss stops pinging', async ($, on) => {
    const w = world(on, { usage: MISS })
    await startAndTurn($)

    await w.clock.advance(3 * HOUR)
    expect(w.forks.length).toBe(1)
    expect(w.logLines().map(l => l.kind)).toEqual(['ping', 'stop'])
    expect(w.logLines()[1]).toEqual(expect.objectContaining({ reason: 'cache-miss' }))
  })

  test('a ping error is retried once, two minutes later', async ($, on) => {
    const w = world(on, { forkResults: [API_ERROR] })
    await startAndTurn($)

    await w.clock.advance(55 * MIN)
    expect(w.forks.length).toBe(1)
    await w.clock.advance(2 * MIN)
    expect(w.forks.length).toBe(2)
    expect(w.logLines().map(l => l.outcome)).toEqual(['error', 'hit'])
    await w.clock.advance(55 * MIN)
    expect(w.forks.length).toBe(3)
  })

  test("toasts and status lines don't repeat the plugin name the engine already shows", async ($, on) => {
    const w = world(on, { forkResults: [API_ERROR, { isAnswered: true, text: 'ok', usage: HIT }, { isAnswered: true, text: 'ok', usage: MISS }] })
    await startAndTurn($)

    await w.clock.advance(55 * MIN) // error: retry status
    await w.clock.advance(2 * MIN) // hit: toast
    await w.clock.advance(55 * MIN) // miss: stopped status
    expect(w.forks.length).toBe(3)
    expect(w.toasts.length).toBe(1)
    expect(w.statuses).toContainEqual(expect.stringContaining('retrying at'))
    expect(w.statuses.at(-1)).toContain('stopped (cache-miss)')
    for (const text of [...w.toasts, ...w.statuses]) expect(text ?? '').not.toStartWith('cache-keeper')
  })

  test('a second ping error in a row stops, without benching', async ($, on) => {
    const w = world(on, { forkResults: [API_ERROR, API_ERROR] })
    await startAndTurn($)

    await w.clock.advance(2 * HOUR)
    expect(w.forks.length).toBe(2)
    expect(w.logLines().at(-1)).toEqual(expect.objectContaining({ kind: 'stop', reason: 'error' }))

    await turn($, 't2')
    await w.clock.advance(55 * MIN)
    expect(w.forks.length).toBe(3)
  })

  test('a fork that missed and then hit an API error is still a miss', async ($, on) => {
    const w = world(on, { forkResults: [{ ...API_ERROR, usage: MISS }] })
    await startAndTurn($)
    await w.clock.advance(3 * HOUR)
    expect(w.forks.length).toBe(1)
    expect(w.logLines().at(-1)).toEqual(expect.objectContaining({ kind: 'stop', reason: 'cache-miss' }))
  })

  test('a fork miss benches pinging for this Claude Code version, across sessions', async ($, on) => {
    const w = world(on, { usage: MISS })
    await startAndTurn($)
    await w.clock.advance(1 * HOUR)
    expect(w.forks.length).toBe(1)

    await turn($, 't2')
    await w.clock.advance(2 * HOUR)
    expect(w.forks.length).toBe(1)
    expect(w.logLines().at(-1)).toEqual(expect.objectContaining({ kind: 'stop', reason: 'fork-miss-on-this-version' }))
  })

  test('a recorded miss on this version stops pings before they are sent', async ($, on) => {
    const w = world(on, { store: { forkMiss: { version: '2.1.292', at: 0 } } })
    await startAndTurn($)
    await w.clock.advance(2 * HOUR)
    expect(w.forks.length).toBe(0)
    expect(w.logLines().at(-1)).toEqual(expect.objectContaining({ kind: 'stop', reason: 'fork-miss-on-this-version' }))
  })

  test('a miss recorded on an older version does not bench a new one', async ($, on) => {
    const w = world(on, { store: { forkMiss: { version: '2.1.291', at: 0 } } })
    await startAndTurn($)
    await w.clock.advance(56 * MIN)
    expect(w.forks.length).toBe(1)
  })

  test("the first request after a pinged idle hour checks that the ping kept the cache warm", async ($, on) => {
    const w = world(on)
    await startAndTurn($)
    await w.clock.advance(70 * MIN) // ping at 55; the turn comes 70 minutes after the last real one
    expect(w.forks.length).toBe(1)
    await $.turn.start({ text: 'back', turnId: 't2' })
    await step($, w, 't2', 0, { ...HIT, cache_creation_input_tokens: 3_000 })
    expect(w.logLines().at(-1)).toEqual(expect.objectContaining({ kind: 'verify', verdict: 'warm', idleMinutes: 70 }))
  })

  test('a long turn that writes a lot after its first request is still warm', async ($, on) => {
    const w = world(on)
    await startAndTurn($)
    await w.clock.advance(70 * MIN)
    await $.turn.start({ text: 'back', turnId: 't2' })
    await step($, w, 't2', 0, { ...HIT, cache_creation_input_tokens: 3_000 })
    await step($, w, 't2', 1, { ...HIT, cache_creation_input_tokens: 150_000 })
    const usage = { ...HIT, cache_creation_input_tokens: 153_000, model: 'claude-opus-5-5' }
    await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't2', reason: 'answer', usage })
    expect(w.logLines().filter(l => l.kind === 'verify').map(l => l.verdict)).toEqual(['warm'])
    await w.clock.advance(56 * MIN)
    expect(w.forks.length).toBe(2)
  })

  test('a cold first request after pings benches automatic pings for this version', async ($, on) => {
    const w = world(on)
    await startAndTurn($)
    await w.clock.advance(70 * MIN)
    await $.turn.start({ text: 'back', turnId: 't2' })
    await step($, w, 't2', 0, { ...HIT, cache_read_input_tokens: 20_000, cache_creation_input_tokens: 190_000 })
    await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't2', reason: 'answer' })
    expect(w.logLines().at(-1)).toEqual(expect.objectContaining({ kind: 'verify', verdict: 'cold' }))
    await w.clock.advance(2 * HOUR)
    expect(w.forks.length).toBe(1)
    expect(w.logLines().at(-1)).toEqual(expect.objectContaining({ kind: 'stop', reason: 'fork-miss-on-this-version' }))
  })

  test('no verify when the conversation compacts before the first request', async ($, on) => {
    const w = world(on)
    await startAndTurn($)
    await w.clock.advance(70 * MIN)
    await $.turn.start({ text: 'back', turnId: 't2' })
    await $.session.compact({ trigger: 'auto', messages: SUMMARY })
    await step($, w, 't2', 0, { ...HIT, cache_read_input_tokens: 0, cache_creation_input_tokens: 30_000 })
    const usage = { ...HIT, cache_creation_input_tokens: 150_000, model: 'claude-opus-5-5' }
    await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't2', reason: 'answer', usage })
    expect(w.logLines().map(l => l.kind)).toEqual(['ping'])
  })

  test('no verify record without an idle hour', async ($, on) => {
    const w = world(on)
    await startAndTurn($)
    await w.clock.advance(57 * MIN)
    await $.turn.start({ text: 'back', turnId: 't2' })
    await step($, w, 't2', 0, HIT)
    await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't2', reason: 'answer' })
    expect(w.logLines().map(l => l.kind)).toEqual(['ping'])
  })

  test('a model switch while idle stops pings until the next turn, without benching', async ($, on) => {
    const w = world(on)
    await startAndTurn($)
    await w.clock.advance(70 * MIN) // one ping at 55
    await $.classic.PostModelSwitch(modelSwitch('1h'))
    await w.clock.advance(2 * HOUR)
    expect(w.forks.length).toBe(1)

    // the next turn caches the new model's prefix: no verify, and pings resume
    await $.turn.start({ text: 'back', turnId: 't2' })
    await step($, w, 't2', 0, MISS)
    await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't2', reason: 'answer' })
    expect(w.logLines().some(l => l.kind === 'verify')).toBe(false)
    await w.clock.advance(55 * MIN)
    expect(w.forks.length).toBe(2)
  })

  test("a subagent's model switch leaves the main cache alone", async ($, on) => {
    const w = world(on)
    await startAndTurn($)
    await $.classic.PostModelSwitch({ ...modelSwitch('5m'), agent_id: 'a1' })
    await w.clock.advance(55 * MIN)
    expect(w.forks.length).toBe(1)
  })

  test('a five-minute cache TTL reported by the engine stops pings', async ($, on) => {
    const w = world(on)
    await startAndTurn($)
    await $.classic.PostModelSwitch(modelSwitch('5m'))
    await turn($, 't2')
    await w.clock.advance(2 * HOUR)
    expect(w.forks.length).toBe(0)
    expect(w.logLines().at(-1)).toEqual(expect.objectContaining({ kind: 'stop', reason: 'short-ttl' }))
  })

  // Where the built-in cc-plugin-sec-default is seated, classic.PostModelSwitch never arrives,
  // so the TTL is read from each main-loop response's cache writes too (2.1.330: TurnUsage).
  const WROTE_5M = { ...MISS, ephemeral_5m_input_tokens: 200_000, ephemeral_1h_input_tokens: 0 }
  const WROTE_1H = { ...MISS, ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 200_000 }

  test('a response that wrote five-minute cache stops pings, with no model switch event', async ($, on) => {
    const w = world(on)
    await startAndTurn($)
    await $.turn.start({ text: 'more', turnId: 't2' })
    await step($, w, 't2', 0, WROTE_5M)
    await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't2', reason: 'answer' })
    await w.clock.advance(2 * HOUR)
    expect(w.forks.length).toBe(0)
    expect(w.logLines().at(-1)).toEqual(expect.objectContaining({ kind: 'stop', reason: 'short-ttl' }))
  })

  test('a response that only read the cache keeps the TTL the last write showed', async ($, on) => {
    const w = world(on)
    await startAndTurn($)
    await $.turn.start({ text: 'more', turnId: 't2' })
    await step($, w, 't2', 0, WROTE_5M)
    await step($, w, 't2', 1, HIT)
    await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't2', reason: 'answer' })
    await w.clock.advance(2 * HOUR)
    expect(w.forks.length).toBe(0)
  })

  test('a later one-hour write lets pings resume', async ($, on) => {
    const w = world(on)
    await startAndTurn($)
    await $.turn.start({ text: 'more', turnId: 't2' })
    await step($, w, 't2', 0, WROTE_5M)
    await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't2', reason: 'answer' })
    await $.turn.start({ text: 'again', turnId: 't3' })
    await step($, w, 't3', 0, WROTE_1H)
    await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't3', reason: 'answer' })
    await w.clock.advance(56 * MIN)
    expect(w.forks.length).toBe(1)
  })

  test('/compact while idle stops pings until the next turn', async ($, on) => {
    const w = world(on)
    await startAndTurn($)
    await w.clock.advance(10 * MIN)
    await $.session.compact({ trigger: 'manual', messages: SUMMARY })
    await w.clock.advance(2 * HOUR)
    expect(w.forks.length).toBe(0)

    // the next turn's first request caches the compacted conversation
    await $.turn.start({ text: 'back', turnId: 't2' })
    await step($, w, 't2', 0, MISS)
    await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't2', reason: 'answer' })
    await w.clock.advance(55 * MIN)
    expect(w.forks.length).toBe(1)
  })

  test('seated: a compaction whose hook was skipped stops pings until the next turn', async ($, on) => {
    const w = world(on)
    await startAndTurn($)
    await w.clock.advance(10 * MIN)
    w.compacted()
    await w.clock.advance(2 * HOUR)
    expect(w.forks.length).toBe(0)
    // idle, as after the hook: not a stop for a small context
    expect(w.logLines()).toEqual([])

    await $.turn.start({ text: 'back', turnId: 't2' })
    await step($, w, 't2', 0, MISS)
    await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't2', reason: 'answer' })
    await w.clock.advance(55 * MIN)
    expect(w.forks.length).toBe(1)
  })

  test('seated: no verify when the conversation compacts out of sight before the first request', async ($, on) => {
    const w = world(on)
    await startAndTurn($)
    await w.clock.advance(70 * MIN)
    await $.turn.start({ text: 'back', turnId: 't2' })
    w.compacted()
    await step($, w, 't2', 0, { ...HIT, cache_read_input_tokens: 0, cache_creation_input_tokens: 30_000 })
    await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't2', reason: 'answer' })
    expect(w.logLines().map(l => l.kind)).toEqual(['ping'])
    expect(w.store.has('refreshVerified')).toBe(false)
  })

  test('seated: /keepwarm now after a compaction whose hook was skipped sends no fork', async ($, on) => {
    const w = world(on)
    await startAndTurn($)
    w.compacted()
    const r = await $.command.run({ command: 'keepwarm', args: 'now', ...COMMAND })
    expect(w.forks.length).toBe(0)
    expect(r.text).toContain('Nothing cached')
  })

  test('seated: a model switch whose hook was skipped stops pings until the next turn, without benching', async ($, on) => {
    const w = world(on)
    await $.session.start({ cwd: '/x', surface: 'terminal', isInteractive: true })
    await turnWithStep($, w, 't1')
    await w.clock.advance(70 * MIN) // one ping at 55
    w.switchModel('claude-sonnet-5-5')
    await w.clock.advance(2 * HOUR)
    expect(w.forks.length).toBe(1)

    await $.turn.start({ text: 'back', turnId: 't2' })
    await step($, w, 't2', 0, MISS)
    await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't2', reason: 'answer' })
    expect(w.logLines().some(l => l.kind === 'verify')).toBe(false)
    expect(w.store.has('refreshFail')).toBe(false)
    await w.clock.advance(55 * MIN)
    expect(w.forks.length).toBe(2)
  })

  test('seated: /keepwarm now after a model switch whose hook was skipped sends no fork', async ($, on) => {
    const w = world(on)
    await $.session.start({ cwd: '/x', surface: 'terminal', isInteractive: true })
    await turnWithStep($, w, 't1')
    w.switchModel('claude-sonnet-5-5')
    const r = await $.command.run({ command: 'keepwarm', args: 'now', ...COMMAND })
    expect(w.forks.length).toBe(0)
    expect(r.text).toContain('Nothing cached')
  })

  test('seated: a model switch that lands before the turn completes is still a switch', async ($, on) => {
    const w = world(on)
    await $.session.start({ cwd: '/x', surface: 'terminal', isInteractive: true })
    await $.turn.start({ text: 'hi', turnId: 't1' })
    await step($, w, 't1', 0, HIT)
    // the switch is read before turn.complete's hook reads the model
    w.switchModel('claude-sonnet-5-5')
    await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
    await w.clock.advance(2 * HOUR)
    expect(w.forks.length).toBe(0)
  })

  test('unseated: a compaction seen by its hook and by its trace is handled once', async ($, on) => {
    const w = world(on)
    await startAndTurn($)
    await w.clock.advance(10 * MIN)
    await $.session.compact({ trigger: 'manual', messages: SUMMARY })
    w.compacted()
    await w.clock.advance(2 * HOUR)
    expect(w.forks.length).toBe(0)
    expect(w.logLines()).toEqual([])

    await $.turn.start({ text: 'back', turnId: 't2' })
    await step($, w, 't2', 0, MISS)
    await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't2', reason: 'answer' })
    await w.clock.advance(55 * MIN)
    expect(w.forks.length).toBe(1)
  })

  test('unseated: a model switch seen by its hook and by the model read is handled once', async ($, on) => {
    const w = world(on)
    await $.session.start({ cwd: '/x', surface: 'terminal', isInteractive: true })
    await turnWithStep($, w, 't1')
    await w.clock.advance(70 * MIN)
    await $.classic.PostModelSwitch(modelSwitch('1h'))
    w.switchModel('claude-sonnet-5-5')
    await w.clock.advance(2 * HOUR)
    expect(w.forks.length).toBe(1)

    await $.turn.start({ text: 'back', turnId: 't2' })
    await step($, w, 't2', 0, MISS)
    await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't2', reason: 'answer' })
    expect(w.logLines().some(l => l.kind === 'verify')).toBe(false)
    // the new model is the one cached now: pings resume on it
    await w.clock.advance(55 * MIN)
    expect(w.forks.length).toBe(2)
    expect(w.logLines().at(-1)).toEqual(expect.objectContaining({ kind: 'ping', outcome: 'hit' }))
  })

  test("an answered request whose token count isn't filled yet is not taken for a compaction", async ($, on) => {
    const w = world(on, { isFresh: true, isCountLate: true })
    await $.session.start({ cwd: '/x', surface: 'terminal', isInteractive: true })
    await turnWithStep($, w, 't1')
    await w.clock.advance(55 * MIN)
    expect(w.forks.length).toBe(1)
  })

  test('a context with no token count and no messages (after /clear) is not taken for a compaction', async ($, on) => {
    const w = world(on)
    await startAndTurn($)
    w.cleared()
    await w.clock.advance(2 * HOUR)
    expect(w.forks.length).toBe(0)
    expect(w.logLines().at(-1)).toEqual(expect.objectContaining({ kind: 'stop', reason: 'small-context' }))
  })

  test('small contexts are left alone', async ($, on) => {
    const w = world(on, { contextTokens: 5_000 })
    await startAndTurn($)

    await w.clock.advance(2 * HOUR)
    expect(w.forks.length).toBe(0)
  })

  test('keeps pinging at and past the plan limit, where extra usage bills per token', async ($, on) => {
    const w = world(on, { percentUsed: 104 })
    await startAndTurn($)
    await w.clock.advance(55 * MIN)
    expect(w.forks.length).toBe(1)
  })

  test('a stop line records context, plan usage, model and version', async ($, on) => {
    const w = world(on, { contextTokens: 5_000, percentUsed: 40 })
    await startAndTurn($)
    await w.clock.advance(55 * MIN)
    expect(w.forks.length).toBe(0)
    expect(w.logLines().at(-1)).toEqual(
      expect.objectContaining({
        kind: 'stop',
        reason: 'small-context',
        limits: [{ kind: 'five_hour', percentUsed: 40 }],
        contextTokens: 5_000,
        model: 'claude-opus-5-5',
        version: '2.1.292',
      }),
    )
  })

  test('/keepwarm off stops and on resumes', async ($, on) => {
    const w = world(on)
    await startAndTurn($)

    const off = await $.command.run({ command: 'keepwarm', args: 'off', ...COMMAND })
    expect(off.text).toContain('off')
    await w.clock.advance(61 * MIN)
    expect(w.forks.length).toBe(0)

    // the cache lapsed meanwhile, so turning on waits for the next turn
    await $.command.run({ command: 'keepwarm', args: 'on', ...COMMAND })
    await w.clock.advance(2 * HOUR)
    expect(w.forks.length).toBe(0)
  })

  test('off is logged once, not after every turn', async ($, on) => {
    const w = world(on)
    await startAndTurn($)
    await $.command.run({ command: 'keepwarm', args: 'off', ...COMMAND })
    await turn($, 't2')
    await turn($, 't3')
    await w.clock.advance(2 * HOUR)
    expect(w.logLines().filter(l => l.reason === 'off').length).toBe(1)
  })

  test('/keepwarm for: an ended window leaves the usual idle limit in place', async ($, on) => {
    const w = world(on)
    await startAndTurn($)
    await $.command.run({ command: 'keepwarm', args: 'for 1h', ...COMMAND })

    await w.clock.advance(2 * HOUR) // pings at 55 and 110: the 8-hour limit still holds
    expect(w.forks.length).toBe(2)

    await turn($, 't2')
    await w.clock.advance(55 * MIN)
    expect(w.forks.length).toBe(3)
    const status = await $.command.run({ command: 'keepwarm', args: 'status', ...COMMAND })
    expect(status.text).not.toContain('keeping warm until')
  })

  test('/keepwarm for keeps warm past the idle limit', async ($, on) => {
    const w = world(on)
    await startAndTurn($)
    await $.command.run({ command: 'keepwarm', args: 'for 10h', ...COMMAND })
    await w.clock.advance(12 * HOUR)
    // pings every 55 minutes up to 550; the one due at 605 is past 10 hours
    expect(w.forks.length).toBe(10)
  })

  test('/keepwarm for while off keeps warm for the window, then off again', async ($, on) => {
    const w = world(on)
    await startAndTurn($)
    await $.command.run({ command: 'keepwarm', args: 'off', ...COMMAND })
    await $.command.run({ command: 'keepwarm', args: 'for 1h', ...COMMAND })
    await w.clock.advance(3 * HOUR)
    expect(w.forks.length).toBe(1)
    expect(w.logLines().at(-1)).toEqual(expect.objectContaining({ kind: 'stop', reason: 'off' }))
  })

  test('/keepwarm now pings immediately', async ($, on) => {
    const w = world(on)
    await startAndTurn($)

    const r = await $.command.run({ command: 'keepwarm', args: 'now', ...COMMAND })
    expect(w.forks.length).toBe(1)
    expect(r.text).toContain('200k')
  })

  test('/keepwarm now with nothing cached sends no fork', async ($, on) => {
    const w = world(on)
    await startAndTurn($)
    await $.session.compact({ trigger: 'manual', messages: SUMMARY })
    const r = await $.command.run({ command: 'keepwarm', args: 'now', ...COMMAND })
    expect(w.forks.length).toBe(0)
    expect(r.text).toContain('Nothing cached')
  })

  test('/keepwarm now failing neither pings again at once nor spends the automatic retry', async ($, on) => {
    const w = world(on, { forkResults: [API_ERROR, API_ERROR] })
    await startAndTurn($)
    await w.clock.advance(54 * MIN)
    await $.command.run({ command: 'keepwarm', args: 'now', ...COMMAND })
    expect(w.forks.length).toBe(1)
    // the automatic ping (error) and its retry (hit) still both run
    await w.clock.advance(1 * MIN)
    expect(w.forks.length).toBe(2)
    await w.clock.advance(2 * MIN)
    expect(w.forks.length).toBe(3)
    expect(w.logLines().map(l => l.outcome).filter(Boolean)).toEqual(['error', 'error', 'hit'])
  })

  test('/keepwarm status reports the schedule', async ($, on) => {
    const w = world(on)
    await startAndTurn($)

    const r = await $.command.run({ command: 'keepwarm', args: '', ...COMMAND })
    expect(r.text).toContain('next ping')
    expect(w.forks.length).toBe(0)
  })

  test('headless sessions do nothing', async ($, on) => {
    const w = world(on)
    await $.session.start({ cwd: '/x', surface: null, isInteractive: false })
    await $.turn.complete({ answer: 'done', durationMs: 1000, isAborted: false, turnId: 't1', reason: 'answer' })
    await w.clock.advance(2 * HOUR)
    expect(w.forks.length).toBe(0)
  })
})

describe('the /keepwarm setting survives a process move', () => {
  const KEY = 'mode/sid-1'
  const DAY = 24 * HOUR
  const start = ($: any) => $.session.start({ cwd: '/x', surface: 'terminal', isInteractive: true })
  const keepwarm = ($: any, args: string) => $.command.run({ command: 'keepwarm', args, ...COMMAND })

  test('/keepwarm off, on and for are written under the session id; auto with no window deletes the record', async ($, on) => {
    const w = world(on)
    await startAndTurn($)
    expect(w.store.has(KEY)).toBe(false)
    await keepwarm($, 'off')
    expect(w.store.get(KEY)).toEqual({ mode: 'off', untilMs: null, at: T0 })
    await keepwarm($, 'for 3h')
    expect(w.store.get(KEY)).toEqual({ mode: 'off', untilMs: T0 + 3 * HOUR, at: T0 })
    await keepwarm($, 'auto')
    expect(w.store.has(KEY)).toBe(false)
    await keepwarm($, 'for 1h')
    expect(w.store.get(KEY)).toEqual({ mode: 'auto', untilMs: T0 + HOUR, at: T0 })
    await keepwarm($, 'status')
    expect(w.store.get(KEY)).toEqual({ mode: 'auto', untilMs: T0 + HOUR, at: T0 })
  })

  test('a window that ends at a turn is dropped from the record too', async ($, on) => {
    const w = world(on)
    await startAndTurn($)
    await keepwarm($, 'for 1h')
    await w.clock.advance(2 * HOUR)
    await turn($, 't2')
    expect(w.store.has(KEY)).toBe(false)
  })

  test('a new process restores an off switch, and the next turn arms nothing', async ($, on) => {
    const w = world(on, { store: { [KEY]: { mode: 'off', untilMs: null, at: T0 - DAY } } })
    await startAndTurn($)
    await w.clock.advance(2 * HOUR)
    expect(w.forks.length).toBe(0)
    expect((await keepwarm($, 'status')).text).toContain('keep-warm off')
    // kept, with its time refreshed
    expect(w.store.get(KEY)).toEqual({ mode: 'off', untilMs: null, at: T0 })
  })

  test('a new process restores a window that is still open, and keeps warm past the idle limit', async ($, on) => {
    const w = world(on, { store: { [KEY]: { mode: 'auto', untilMs: T0 + 10 * HOUR, at: T0 - HOUR } } })
    await startAndTurn($)
    expect((await keepwarm($, 'status')).text).toContain('keeping warm until')
    await w.clock.advance(12 * HOUR)
    expect(w.forks.length).toBe(10)
  })

  test('a window that ended while the session was away is not restored', async ($, on) => {
    const w = world(on, { store: { [KEY]: { mode: 'auto', untilMs: T0 - HOUR, at: T0 - 4 * HOUR } } })
    await start($)
    expect((await keepwarm($, 'status')).text).not.toContain('keeping warm until')
    expect(w.store.has(KEY)).toBe(false)
  })

  test('a hot reload keeps the live state and leaves the record alone', async ($, on) => {
    const w = world(on)
    await startAndTurn($)
    await keepwarm($, 'off')
    // a record that disagrees with the live state: the state wins on a reload
    w.store.set(KEY, { mode: 'on', untilMs: null, at: T0 - DAY })
    await start($)
    expect((await keepwarm($, 'status')).text).toContain('keep-warm off')
    expect(w.store.get(KEY)).toEqual({ mode: 'on', untilMs: null, at: T0 - DAY })
  })

  test('the hot-reload record path does not run in a session that has state but no setting', async ($, on) => {
    const w = world(on)
    await startAndTurn($)
    w.store.set(KEY, { mode: 'off', untilMs: null, at: T0 })
    await start($)
    expect((await keepwarm($, 'status')).text).toContain('keep-warm auto')
  })

  test('only this session’s record is restored; stale and unreadable mode records are pruned; other keys stay', async ($, on) => {
    const w = world(on, {
      store: {
        'mode/other': { mode: 'off', untilMs: null, at: T0 - DAY },
        'mode/stale': { mode: 'off', untilMs: null, at: T0 - 31 * DAY },
        'mode/bad': { mode: 'sometimes', untilMs: null, at: T0 },
        refreshFail: { version: '2.1.291', at: 0 },
        refreshVerified: { version: '2.1.291', at: 0 },
      },
    })
    await startAndTurn($)
    await w.clock.advance(1 * HOUR)
    expect(w.forks.length).toBe(1)
    expect(w.store.get('mode/other')).toEqual({ mode: 'off', untilMs: null, at: T0 - DAY })
    expect(w.store.has('mode/stale')).toBe(false)
    expect(w.store.has('mode/bad')).toBe(false)
    expect(w.store.has('refreshFail')).toBe(true)
    expect(w.store.has('refreshVerified')).toBe(true)
  })

  test('a malformed record for this session is ignored', async ($, on) => {
    const w = world(on, { store: { [KEY]: { mode: 'off', untilMs: 'later', at: T0 } } })
    await startAndTurn($)
    await w.clock.advance(1 * HOUR)
    expect(w.forks.length).toBe(1)
  })

  test('a store that fails leaves the keeper and the command working', async ($, on) => {
    const w = world(on, { storeFails: true })
    await startAndTurn($)
    expect((await keepwarm($, 'off')).text).toContain('off')
    await w.clock.advance(2 * HOUR)
    expect(w.forks.length).toBe(0)
  })

  test('subagent turns do not touch the record', async ($, on) => {
    const w = world(on)
    await startAndTurn($)
    await keepwarm($, 'for 1h')
    await w.clock.advance(2 * HOUR)
    await $.turn.start({ text: '', turnId: 'a1', agentId: 'agent-1' })
    await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 'a1', reason: 'answer', agentId: 'agent-1' })
    expect(w.store.get(KEY)).toEqual({ mode: 'auto', untilMs: T0 + HOUR, at: T0 })
  })
})
