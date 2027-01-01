/**
 * Unit test for the rate-limit-watch decision logic.
 *
 * Loads the plugin's real `index.js` with a mock Host context and drives it with the
 * exact `turn/end` event shapes the Harness writes, so the quota detection, the arm and
 * disarm transitions, and the interval validation are exercised without a live Host.
 *
 * Run: node E:\dshtools\rate-limit-watch\test\plugin.test.mjs
 */
import assert from 'node:assert/strict'

const PLUGIN = new URL('../index.js', import.meta.url).href

/** Collects the calls a mock Host received, so the test can assert on them. */
function createMockContext() {
  const calls = []
  const listeners = new Map()
  const tasks = new Map()
  let nextId = 1

  const ctx = {
    calls,
    listeners,
    tasks,
    logger: { warn: message => calls.push({ kind: 'warn', message }) },
    on(name, listener) {
      if (!listeners.has(name)) listeners.set(name, [])
      listeners.get(name).push(listener)
      return () => {}
    },
    schedule: {
      async create(request) {
        calls.push({ kind: 'create', request })
        const id = `schedule-test-${nextId++}`
        tasks.set(id, { request, status: 'active' })
        return { id, kind: request.timing.kind, title: request.title, status: 'active' }
      },
      async edit(request) {
        calls.push({ kind: 'edit', request })
        const task = tasks.get(request.id)
        if (task === undefined) throw new Error(`no such task: ${request.id}`)
        if (request.action === 'delete') {
          tasks.delete(request.id)
          return { id: request.id, deleted: true }
        }
        if (request.patch?.active === true) task.status = 'active'
        if (request.patch?.active === false) task.status = 'paused'
        return { id: request.id, status: task.status }
      },
      async catalog() {
        return [...tasks.entries()].map(([id, task]) => ({
          id,
          kind: task.request.timing.kind,
          title: task.request.title,
          everySeconds: task.request.timing.every_seconds,
          status: task.status,
        }))
      },
      async view({ id }) {
        const task = tasks.get(id)
        if (task === undefined) return { id, code: 'schedule_not_found' }
        return { id, status: task.status, title: task.request.title }
      },
    },
    tools: {
      register(tool) {
        calls.push({ kind: 'tool', tool })
        ctx.tool = tool
        return () => {}
      },
    },
    commands: {
      register(definition) {
        calls.push({ kind: 'command', definition })
        ctx.command = definition
        return () => {}
      },
    },
    effect(callback) {
      const disposer = callback()
      return typeof disposer === 'function' ? disposer : () => {}
    },
  }
  return ctx
}

/** Build the `turn/end` event the Harness appends for one finished turn. */
function turnEnd(reason) {
  return { type: 'turn/end', seq: 1, time: 1, data: { turn: 1, reason } }
}

/** Deliver one session event to every listener the plugin registered. */
function emit(ctx, session, event) {
  for (const listener of ctx.listeners.get('session/event') ?? []) listener(session, event)
}

/** Let the plugin's async arm/disarm calls settle. */
function settle() {
  return new Promise(resolve => setTimeout(resolve, 10))
}

const results = []
function check(name, fn) {
  try {
    fn()
    results.push(`  PASS  ${name}`)
  } catch (error) {
    results.push(`  FAIL  ${name}\n        ${error.message}`)
    process.exitCode = 1
  }
}

const { apply } = await import(PLUGIN)

// --- setup: one watched session with a 60-minute interval ---
const ctx = createMockContext()
await apply(ctx)
const SESSION = 'session-test-1'

await ctx.tool.execute({ action: 'start', session_id: SESSION }, { agent: undefined })
check('start creates one durable schedule task', () => {
  const creates = ctx.calls.filter(call => call.kind === 'create')
  assert.equal(creates.length, 1)
  assert.equal(creates[0].request.timing.kind, 'every')
  assert.equal(creates[0].request.timing.every_seconds, 3600)
  assert.equal(creates[0].request.target.kind, 'session')
  assert.equal(creates[0].request.target.sessionId, SESSION)
  assert.equal(creates[0].request.prompt, '继续')
})

check('the task starts paused, so no retry fires before a quota error', () => {
  const edits = ctx.calls.filter(call => call.kind === 'edit')
  assert.equal(edits.length, 1)
  assert.equal(edits[0].request.action, 'update')
  assert.equal(edits[0].request.patch.active, false)
})

// --- a quota rejection arms the retry ---
ctx.calls.length = 0
emit(ctx, { id: SESSION }, turnEnd({
  kind: 'error',
  error: { message: '当前已达到 Token Plan 用量上限', code: 'RATE_LIMIT', status: 429 },
}))
await settle()
check('a RATE_LIMIT turn end arms the retry', () => {
  const edits = ctx.calls.filter(call => call.kind === 'edit')
  assert.equal(edits.length, 1)
  assert.equal(edits[0].request.patch.active, true)
})

// --- the other quota error codes arm the retry too ---
for (const code of ['QUOTA', 'ACCOUNT_QUOTA']) {
  await ctx.schedule.edit({
    id: [...ctx.tasks.keys()][0],
    action: 'update',
    patch: { active: false },
  })
  ctx.calls.length = 0
  emit(ctx, { id: SESSION }, turnEnd({
    kind: 'error',
    error: { message: '配额已用尽', code, status: 429 },
  }))
  await settle()
  check(`a ${code} turn end arms the retry`, () => {
    const edits = ctx.calls.filter(call => call.kind === 'edit')
    assert.equal(edits.length, 1)
    assert.equal(edits[0].request.patch.active, true)
    assert.equal(ctx.tasks.get([...ctx.tasks.keys()][0]).status, 'active')
  })
}

// --- a completed turn disarms the retry again ---
ctx.calls.length = 0
emit(ctx, { id: SESSION }, turnEnd({ kind: 'completed' }))
await settle()
check('a completed turn disarms the retry', () => {
  const edits = ctx.calls.filter(call => call.kind === 'edit')
  assert.equal(edits.length, 1)
  assert.equal(edits[0].request.patch.active, false)
})

// --- a completed turn on an already-paused task writes nothing ---
ctx.calls.length = 0
emit(ctx, { id: SESSION }, turnEnd({ kind: 'completed' }))
await settle()
check('a completed turn on a paused task writes nothing', () => {
  assert.equal(ctx.calls.filter(call => call.kind === 'edit').length, 0)
})

// --- a task armed outside the plugin is still disarmed on completion ---
ctx.calls.length = 0
await ctx.schedule.edit({
  id: [...ctx.tasks.keys()][0],
  action: 'update',
  patch: { active: true },
})
ctx.calls.length = 0
emit(ctx, { id: SESSION }, turnEnd({ kind: 'completed' }))
await settle()
check('a task armed outside the plugin is disarmed on completion', () => {
  const edits = ctx.calls.filter(call => call.kind === 'edit')
  assert.equal(edits.length, 1)
  assert.equal(edits[0].request.patch.active, false)
})

// --- a quota error re-arms a task that was paused elsewhere ---
ctx.calls.length = 0
await ctx.schedule.edit({
  id: [...ctx.tasks.keys()][0],
  action: 'update',
  patch: { active: false },
})
ctx.calls.length = 0
emit(ctx, { id: SESSION }, turnEnd({
  kind: 'error',
  error: { message: 'quota', code: 'RATE_LIMIT', status: 429 },
}))
await settle()
check('a quota error re-arms a task that was paused elsewhere', () => {
  const edits = ctx.calls.filter(call => call.kind === 'edit')
  assert.equal(edits.length, 1)
  assert.equal(edits[0].request.patch.active, true)
})

// --- other failures never arm the retry ---
ctx.calls.length = 0
emit(ctx, { id: SESSION }, turnEnd({
  kind: 'error',
  error: { message: 'network unreachable', code: 'UNKNOWN' },
}))
await settle()
check('a non-quota error leaves the retry alone', () => {
  assert.equal(ctx.calls.filter(call => call.kind === 'edit').length, 0)
})

// --- an unwatched session is ignored ---
ctx.calls.length = 0
emit(ctx, { id: 'session-other' }, turnEnd({
  kind: 'error',
  error: { message: 'quota', code: 'RATE_LIMIT' },
}))
await settle()
check('an unwatched session is ignored', () => {
  assert.equal(ctx.calls.filter(call => call.kind === 'edit').length, 0)
})

// --- a custom interval is honoured ---
ctx.calls.length = 0
await ctx.tool.execute(
  { action: 'start', session_id: 'session-test-2', retry_interval_minutes: 15 },
  { agent: undefined },
)
check('a custom interval reaches the schedule rule', () => {
  const creates = ctx.calls.filter(call => call.kind === 'create')
  assert.equal(creates.length, 1)
  assert.equal(creates[0].request.timing.every_seconds, 900)
})

// --- an invalid interval is refused ---
ctx.calls.length = 0
await assert.rejects(
  () => ctx.tool.execute(
    { action: 'start', session_id: 'session-test-3', retry_interval_minutes: 0 },
    { agent: undefined },
  ),
  /at least 1/,
)
check('an interval below one minute is refused', () => {
  assert.equal(ctx.calls.filter(call => call.kind === 'create').length, 0)
})

// --- stop removes the task ---
ctx.calls.length = 0
const stopResult = await ctx.tool.execute({ action: 'stop', session_id: SESSION }, { agent: undefined })
check('stop deletes the durable task', () => {
  const edits = ctx.calls.filter(call => call.kind === 'edit')
  assert.equal(edits.length, 1)
  assert.equal(edits[0].request.action, 'delete')
  assert.equal(stopResult.watching, false)
})

// --- status reports the watch ---
const status = await ctx.tool.execute({ action: 'status', session_id: 'session-test-2' }, { agent: undefined })
check('status reports the live watch', () => {
  assert.equal(status.watching, true)
  assert.equal(status.retry_interval_minutes, 15)
  assert.equal(status.armed, false)
})

// --- a second start does not create a duplicate task ---
ctx.calls.length = 0
await ctx.tool.execute({ action: 'start', session_id: 'session-test-2' }, { agent: undefined })
check('a second start reuses the existing task', () => {
  assert.equal(ctx.calls.filter(call => call.kind === 'create').length, 0)
})

// --- the command is registered for the Client menu ---
check('the command is registered', () => {
  assert.ok(ctx.command, 'no command was registered')
  assert.equal(ctx.command.name, 'rate-limit-watch')
  assert.equal(typeof ctx.command.handler, 'function')
})

// --- the command toggles the watch of its own session ---
ctx.calls.length = 0
const toggledOn = await ctx.command.handler({
  agent: { id: 'session-command-1' },
  rawInput: 'toggle',
})
check('the command toggles a watch on', () => {
  assert.equal(toggledOn.kind, 'success')
  assert.match(toggledOn.text, /已开启/)
  assert.equal(ctx.calls.filter(call => call.kind === 'create').length, 1)
})

const toggledOff = await ctx.command.handler({
  agent: { id: 'session-command-1' },
  rawInput: 'toggle',
})
check('the command toggles a watch off', () => {
  assert.equal(toggledOff.kind, 'success')
  assert.equal(toggledOff.text, '限流自动重试：已关闭')
  const deletions = ctx.calls.filter(call => call.kind === 'edit' && call.request.action === 'delete')
  assert.equal(deletions.length, 1)
})

// --- stopping something that was never watched says so plainly ---
const stoppedNothing = await ctx.command.handler({
  agent: { id: 'session-command-1' },
  rawInput: 'off',
})
check('the command says plainly when there was nothing to stop', () => {
  assert.equal(stoppedNothing.kind, 'success')
  assert.equal(stoppedNothing.text, '限流自动重试：本来就没有开启')
})

// --- the command reports its state as machine-readable JSON ---
const statusReply = await ctx.command.handler({
  agent: { id: 'session-command-1' },
  rawInput: 'status',
})
check('the command answers status with JSON', () => {
  assert.equal(statusReply.kind, 'success')
  const parsed = JSON.parse(statusReply.text)
  assert.equal(parsed.watching, false)
  assert.equal(parsed.session_id, 'session-command-1')
})

// --- an unknown argument is refused ---
const refused = await ctx.command.handler({
  agent: { id: 'session-command-1' },
  rawInput: 'maybe',
})
check('the command refuses an unknown argument', () => {
  assert.equal(refused.kind, 'error')
})

// --- the command carries the retry interval ---
ctx.calls.length = 0
const withInterval = await ctx.command.handler({
  agent: { id: 'session-command-2' },
  rawInput: 'on 30',
})
check('the command applies a requested retry interval', () => {
  assert.equal(withInterval.kind, 'success')
  const creates = ctx.calls.filter(call => call.kind === 'create')
  assert.equal(creates.length, 1)
  assert.equal(creates[0].request.timing.every_seconds, 1800)
})

// --- a non-numeric interval is refused ---
const badInterval = await ctx.command.handler({
  agent: { id: 'session-command-2' },
  rawInput: 'on soon',
})
check('the command refuses a non-numeric interval', () => {
  assert.equal(badInterval.kind, 'error')
})

console.log(results.join('\n'))
console.log(process.exitCode === 1 ? '\nSOME CHECKS FAILED' : '\nALL CHECKS PASSED')
