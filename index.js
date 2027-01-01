/**
 * Host half of the `rate-limit-watch` bundle.
 *
 * Watches one Session for a token-plan quota rejection and, when the ceiling is hit,
 * re-opens that conversation on a fixed interval until it recovers or the watch is
 * stopped by hand. The Harness reports those failures as `RATE_LIMIT` (HTTP 429),
 * `QUOTA` (an exhausted account/plan quota, e.g. `429 insufficient_quota`), or
 * `ACCOUNT_QUOTA`; every one of the three arms the retry.
 *
 * The pending retry is a durable Schedule task rather than an in-process timer: a Host
 * restart must not silently drop a retry the user is waiting for overnight. The task
 * sits paused while the conversation is healthy and is resumed when the quota error
 * arrives; the Schedule service then wakes the Session with the retry text on every
 * interval. A completed turn pauses it again, so the loop stops as soon as the work
 * succeeds.
 */

/** Module name shown in the plugin inventory. */
export const name = 'tool-rate-limit-watch'

/** Services this plugin needs; a profile without the Schedule service stays inactive. */
export const inject = ['tools', 'schedule', 'commands']

/** Marker that identifies this plugin's tasks inside the shared Schedule catalog. */
const MARKER = '[RLW:'

/** Text written into the conversation when a retry fires. */
const RETRY_TEXT = '继续'

/** Error codes that mean the quota is exhausted and a later retry can succeed. */
const QUOTA_ERROR_CODES = new Set(['RATE_LIMIT', 'QUOTA', 'ACCOUNT_QUOTA'])

/** Default minutes between two retries. */
const DEFAULT_INTERVAL_MINUTES = 60

/** Shortest interval the Schedule service accepts for a recurring rule, in seconds. */
const MIN_EVERY_SECONDS = 60

/**
 * Watched sessions, keyed by Session id: the durable task that carries the retry, the
 * interval it was created with, and whether that task is currently armed. The map is a
 * cache of the Schedule catalog, rebuilt from it whenever the plugin activates.
 */
const watches = new Map()

/**
 * Build the task title that marks one Session's watch.
 * @param {string} sessionId - Session the task belongs to.
 * @returns {string} The marked title.
 */
function titleOf(sessionId) {
  return `Token 限流自动重试 ${MARKER}${sessionId}]`
}

/**
 * Read the Session id out of a marked task title.
 * @param {string} title - Task title to inspect.
 * @returns {string | undefined} The Session id, or undefined when the title is not ours.
 */
function sessionIdOf(title) {
  const start = title.indexOf(MARKER)
  if (start < 0) return undefined
  const end = title.indexOf(']', start)
  if (end < 0) return undefined
  const id = title.slice(start + MARKER.length, end)
  return id.length > 0 ? id : undefined
}

/**
 * Arm a watch so its task starts delivering retries.
 *
 * The write happens on every quota error, not only on a state change: resuming re-arms
 * the rule from the current moment, so the next retry lands one interval after the
 * failure that caused it, and a task that was paused elsewhere is picked up again.
 * @param {object} ctx - Plugin context carrying the Schedule service.
 * @param {object} watch - Watch state to arm.
 * @returns {Promise<void>} Resolves once the task is active again.
 */
async function arm(ctx, watch) {
  await ctx.schedule.edit({ id: watch.taskId, action: 'update', patch: { active: true } })
  watch.armed = true
}

/**
 * Disarm a watch so its task stops delivering retries, keeping the watch itself.
 *
 * The task's real status is read first: a write here would announce a schedule change to
 * the watched conversation, and every successful turn of a watched conversation reaches
 * this path, so an already-paused task must stay untouched.
 * @param {object} ctx - Plugin context carrying the Schedule service.
 * @param {object} watch - Watch state to disarm.
 * @returns {Promise<void>} Resolves once the task is paused.
 */
async function disarm(ctx, watch) {
  const view = await ctx.schedule.view({ id: watch.taskId })
  // A task that no longer exists cannot deliver anything, so the watch is simply inert.
  if (view.code === 'schedule_not_found') {
    watch.armed = false
    return
  }
  if (view.status !== 'active') {
    watch.armed = false
    return
  }
  await ctx.schedule.edit({ id: watch.taskId, action: 'update', patch: { active: false } })
  watch.armed = false
}

/**
 * Rebuild the watch cache from the durable Schedule catalog, so a Host restart keeps
 * every armed retry and every paused watch.
 * @param {object} ctx - Plugin context carrying the Schedule service.
 * @returns {Promise<void>} Resolves once the cache mirrors the catalog.
 */
async function restore(ctx) {
  const catalog = await ctx.schedule.catalog()
  for (const entry of catalog) {
    const sessionId = sessionIdOf(entry.title)
    if (sessionId === undefined) continue
    const seconds = entry.kind === 'every' ? entry.everySeconds : DEFAULT_INTERVAL_MINUTES * 60
    watches.set(sessionId, {
      taskId: entry.id,
      intervalMinutes: Math.max(1, Math.round(seconds / 60)),
      armed: entry.status === 'active',
    })
  }
}

/**
 * Describe one watch for the tool result.
 * @param {string} action - Requested action.
 * @param {string} sessionId - Session the description belongs to.
 * @param {object | undefined} watch - Watch state, when one exists.
 * @param {string} [detail] - Human-readable note about what changed.
 * @returns {object} The tool result value.
 */
function describe(action, sessionId, watch, detail) {
  return {
    action,
    session_id: sessionId,
    watching: watch !== undefined,
    armed: watch?.armed ?? false,
    retry_interval_minutes: watch?.intervalMinutes ?? DEFAULT_INTERVAL_MINUTES,
    ...(detail === undefined ? {} : { detail }),
  }
}

/**
 * Apply one watch operation. This is the single implementation behind both the agent
 * tool and the `/rate-limit-watch` command, so the menu action and the tool always
 * agree on what a watch is and what changing it does.
 * @param {object} ctx - Plugin context carrying the Schedule service.
 * @param {object} request - Operation to apply.
 * @param {string} request.action - One of start, stop, status, or toggle.
 * @param {string} request.sessionId - Session the operation belongs to.
 * @param {number} [request.intervalMinutes] - Minutes between two retries.
 * @returns {Promise<object>} The operation result.
 */
async function applyWatchAction(ctx, { action, sessionId, intervalMinutes }) {
  if (action === 'status') {
    const watch = watches.get(sessionId)
    return describe(action, sessionId, watch, watch === undefined ? 'not watched' : undefined)
  }

  if (action === 'stop') {
    const watch = watches.get(sessionId)
    if (watch === undefined) return describe(action, sessionId, undefined, 'not watched')
    await ctx.schedule.edit({ id: watch.taskId, action: 'delete' })
    watches.delete(sessionId)
    return describe(action, sessionId, undefined, 'watch cancelled')
  }

  if (action === 'toggle') {
    const watched = watches.get(sessionId) !== undefined
    return applyWatchAction(ctx, {
      action: watched ? 'stop' : 'start',
      sessionId,
      ...(intervalMinutes === undefined ? {} : { intervalMinutes }),
    })
  }

  const requested = intervalMinutes ?? DEFAULT_INTERVAL_MINUTES
  if (!Number.isFinite(requested) || requested < 1) {
    throw new Error('rate_limit_watch: retry_interval_minutes must be a number of at least 1.')
  }
  const minutes = Math.round(requested)
  const everySeconds = Math.max(MIN_EVERY_SECONDS, minutes * 60)
  const existing = watches.get(sessionId)

  if (existing !== undefined) {
    if (existing.intervalMinutes !== minutes) {
      await ctx.schedule.edit({
        id: existing.taskId,
        action: 'update',
        patch: { timing: { kind: 'every', every_seconds: everySeconds } },
      })
      existing.intervalMinutes = minutes
    }
    return describe(action, sessionId, existing, 'already watched')
  }

  // A recurring task that is created running would deliver a retry before any quota
  // error, so it is paused right away and only resumed when one arrives.
  const entry = await ctx.schedule.create({
    title: titleOf(sessionId),
    prompt: RETRY_TEXT,
    timing: { kind: 'every', every_seconds: everySeconds },
    target: { kind: 'session', sessionId },
  })
  await ctx.schedule.edit({ id: entry.id, action: 'update', patch: { active: false } })
  const watch = { taskId: entry.id, intervalMinutes: minutes, armed: false }
  watches.set(sessionId, watch)
  return describe(action, sessionId, watch, 'watch started')
}

/**
 * Render one operation result as the sentence a person reads.
 * @param {object} result - The operation result.
 * @returns {string} The human-readable sentence.
 */
function sentence(result) {
  if (result.action === 'stop') {
    return result.detail === 'watch cancelled'
      ? '限流自动重试：已关闭'
      : '限流自动重试：本来就没有开启'
  }
  if (!result.watching) return '限流自动重试：未开启'
  return `限流自动重试：已开启（每 ${result.retry_interval_minutes} 分钟重试一次，等待配额错误触发）`
}

export async function apply(ctx) {
  await restore(ctx)

  // The plugin context carries no scope tag, so this listener observes every Session's
  // committed events, not only the one the plugin was mounted under.
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'turn/end') return
    const watch = watches.get(session.id)
    if (watch === undefined) return
    const reason = event.data?.reason
    if (reason === undefined) return
    if (reason.kind === 'error') {
      // Only the quota rejection arms the retry; other failures keep the current state.
      if (!QUOTA_ERROR_CODES.has(reason.error?.code)) return
      arm(ctx, watch).catch((error) => {
        ctx.logger.warn(`rate-limit-watch: could not arm the retry for Session "${session.id}": ${String(error)}`)
      })
      return
    }
    if (reason.kind === 'completed') {
      // The conversation worked again: stop delivering retries until the next quota error.
      disarm(ctx, watch).catch((error) => {
        ctx.logger.warn(`rate-limit-watch: could not pause the retry for Session "${session.id}": ${String(error)}`)
      })
    }
  })

  ctx.tools.register({
    name: 'rate_limit_watch',
    description: 'Watch a conversation for a token-plan quota rejection so the work resumes on its own. '
      + 'When the quota ceiling is hit, the watchdog writes "继续" into that conversation and re-opens it on a fixed '
      + 'interval; it keeps retrying while the quota is still exhausted and stops once the conversation succeeds. '
      + 'Use start when the user wants a task kept running overnight, stop to cancel that retry loop, and status to '
      + 'report the current watch.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['start', 'stop', 'status'],
          description: 'start — watch the conversation and resume it after a quota error; '
            + 'stop — cancel the watch and its pending retry; status — report the current watch.',
        },
        session_id: {
          type: 'string',
          description: 'Conversation to watch, as its Session id. Defaults to the conversation this tool is called from.',
        },
        retry_interval_minutes: {
          type: 'integer',
          description: 'Minutes between two retries. Defaults to 60; the shortest accepted interval is 1 minute.',
        },
      },
      required: ['action'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['action', 'session_id', 'watching', 'armed'],
        properties: {
          action: { type: 'string' },
          session_id: { type: 'string' },
          watching: { type: 'boolean' },
          armed: { type: 'boolean' },
          retry_interval_minutes: { type: 'integer' },
          detail: { type: 'string' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.watching
          ? `${value.action}: watching ${value.session_id}, retry every ${value.retry_interval_minutes} minute(s), `
            + `${value.armed ? 'retry armed' : 'waiting for a quota error'}.`
          : `${value.action}: no watch on ${value.session_id}.`,
      }],
    },
    async execute(args, exec) {
      const action = args.action
      const sessionId = args.session_id ?? exec.agent?.id
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        throw new Error('rate_limit_watch needs a Session: call it from a conversation, or pass session_id.')
      }
      return applyWatchAction(ctx, {
        action,
        sessionId,
        ...(args.retry_interval_minutes === undefined
          ? {}
          : { intervalMinutes: args.retry_interval_minutes }),
      })
    },
  })

  // The command is the Client-callable entry point the session menu uses, so the menu
  // action and the tool run the very same operation above.
  ctx.effect(() => ctx.commands.register({
    name: 'rate-limit-watch',
    description: 'Toggle the token quota auto-retry watch for this conversation.',
    input: { hint: 'on [minutes] | off | toggle [minutes] | status' },
    handler: async (invocation) => {
      try {
        const parts = (invocation.rawInput ?? '').trim().split(/\s+/).filter(part => part.length > 0)
        const verb = (parts[0] ?? '').toLowerCase()
        const action = verb === ''
          ? 'toggle'
          : verb === 'on'
            ? 'start'
            : verb === 'off'
              ? 'stop'
              : verb
        if (action !== 'start' && action !== 'stop' && action !== 'status' && action !== 'toggle') {
          return { kind: 'error', text: `未知的参数 "${invocation.rawInput}"，可用：on [分钟] | off | toggle [分钟] | status` }
        }
        // An optional second word is the retry interval in minutes.
        let intervalMinutes
        if (parts.length > 1) {
          const parsed = Number(parts[1])
          if (!Number.isFinite(parsed) || parsed < 1) {
            return { kind: 'error', text: `重试间隔必须是大于等于 1 的分钟数，收到 "${parts[1]}"` }
          }
          intervalMinutes = parsed
        }
        const result = await applyWatchAction(ctx, {
          action,
          sessionId: invocation.agent.id,
          ...(intervalMinutes === undefined ? {} : { intervalMinutes }),
        })
        // The Client reads the state from `status`, so that answer is machine-readable;
        // every other answer is a sentence for a person.
        if (action === 'status') return { kind: 'success', text: JSON.stringify(result) }
        return { kind: 'success', text: sentence(result) }
      } catch (error) {
        return { kind: 'error', text: String(error?.message ?? error) }
      }
    },
  }), 'rate-limit-watch: command')
}
