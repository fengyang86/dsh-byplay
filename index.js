/**
 * Host half of dsh-byplay.
 *
 * Exposes one model-facing orchestration tool for ordinary, visible DSH
 * Sessions. It never implements subagent delegation: subagents and workflows
 * remain owned by DSH's shipped tools. Every create/fork/message goes through
 * the official Session controller, so native workspace membership, titles,
 * permissions, approvals, persistence and access checks still apply.
 */

import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// This package may be installed by local link outside the profile's
// node_modules, so the Host half stays dependency-free and registers a plain
// ToolDefinition object through ctx.tools. No DSH package is imported here.

/** Mirrors the shape of DSH's invalid-arguments failure without importing dsh-tools. */
class ToolArgsError extends Error {
  constructor(violations) {
    super(Array.isArray(violations) ? violations.join('; ') : String(violations))
    this.name = 'ToolArgsError'
  }
}

class ToolContextUnavailableError extends Error {
  constructor(message) {
    super(message)
    this.name = 'ToolContextUnavailableError'
  }
}

export const name = 'dsh-byplay'

export const inject = ['tools', 'sessions', 'agents', 'sessionController', 'workspaceRegistry']

const ACTIONS = ['create', 'fork', 'send', 'list', 'status', 'wait', 'promote', 'delete', 'list_presets', 'reply_to_parent']
const MAX_IDS = 12
const DEFAULT_LIST_LIMIT = 20
const MAX_LIST_LIMIT = 50
const DEFAULT_WAIT_MS = 60_000
const MAX_WAIT_MS = 300_000
const MAX_ANSWER_CHARS = 4_000

// Startup work runs at most once per Host process generation. The registry is
// keyed by the Cordis root context on globalThis so an HMR reload of this
// plugin in the same Host process does not archive side conversations created
// during that generation.
const ROOT_CONTEXT = Symbol.for('cordis.root')
const STARTUP_REGISTRY = Symbol.for('dsh-byplay.startups')

function startupRegistry() {
  let registry = globalThis[STARTUP_REGISTRY]
  if (!(registry instanceof WeakMap)) {
    registry = new WeakMap()
    globalThis[STARTUP_REGISTRY] = registry
  }
  return registry
}

function contextRoot(ctx) {
  try {
    return ctx?.[ROOT_CONTEXT] ?? ctx
  } catch {
    return ctx
  }
}

// DSH's Session controller receives an AgentHandle from ctx.agents.create /
// resume / createFromData but keeps only its `.agent`, dropping the disposal
// capability. To make physical deletion of a live Session immediate, wrap
// those methods on the AgentRegistry service instance and retain each handle
// in a process-wide map shared across plugin reloads. The wrapper is a pure
// pass-through around the original method.
const AGENT_HANDLES = Symbol.for('dsh-byplay.agent-handles')
const AGENT_CREATIONS = Symbol.for('dsh-byplay.agent-creations')
const HANDLE_WRAPPER = Symbol.for('dsh-byplay.agent-handle-wrapper')
const SESSION_DETACHES = Symbol.for('dsh-byplay.session-detaches')
const SESSION_ENTER_WRAPPER = Symbol.for('dsh-byplay.session-enter-wrapper')

function agentHandleStore() {
  let store = globalThis[AGENT_HANDLES]
  if (!(store instanceof Map)) {
    store = new Map()
    globalThis[AGENT_HANDLES] = store
  }
  return store
}

/** Count Agent creations in flight per Session so deletion never detaches one mid-start. */
function agentCreationStore() {
  let store = globalThis[AGENT_CREATIONS]
  if (!(store instanceof Map)) {
    store = new Map()
    globalThis[AGENT_CREATIONS] = store
  }
  return store
}

function beginAgentCreation(id) {
  const store = agentCreationStore()
  store.set(id, (store.get(id) ?? 0) + 1)
}

function endAgentCreation(id) {
  const store = agentCreationStore()
  const remaining = (store.get(id) ?? 0) - 1
  if (remaining > 0) store.set(id, remaining)
  else store.delete(id)
}

function agentCreationInFlight(id) {
  return (agentCreationStore().get(id) ?? 0) > 0
}

/** SessionStore detach disposers captured from `sessions.enter`, keyed by Session id. */
function sessionDetachStore() {
  let store = globalThis[SESSION_DETACHES]
  if (!(store instanceof Map)) {
    store = new Map()
    globalThis[SESSION_DETACHES] = store
  }
  return store
}

/**
 * Keep the AgentHandle returned by DSH's AgentRegistry.create / resume /
 * createFromData. Returns a disposer that restores the wrapped methods.
 * Exported for tests; the plugin installs it as an effect during apply.
 */
export function installAgentHandleCapture(ctx) {
  let raw
  try {
    raw = ctx?.agents
  } catch {
    return () => {}
  }
  if (raw === null || (typeof raw !== 'object' && typeof raw !== 'function')) return () => {}
  try {
    raw = raw[Symbol.for('cordis.original')] ?? raw
  } catch {
    // Keep the service proxy when the runtime has no unwrapping symbol.
  }
  const store = agentHandleStore()
  const restores = []
  for (const method of ['create', 'resume', 'createFromData']) {
    let current
    let own
    try {
      current = raw[method]
      own = Object.getOwnPropertyDescriptor(raw, method)
    } catch {
      continue
    }
    if (typeof current !== 'function' || current[HANDLE_WRAPPER] === true) continue
    const original = current
    const wrapper = async function (...args) {
      let creatingId
      try {
        const request = args[0]
        if (method === 'resume') creatingId = request?.resumeSessionId
        else if (method === 'create') creatingId = request?.sessionId
        else if (method === 'createFromData') creatingId = request?.header?.id
      } catch { /* tracking is optional */ }
      if (typeof creatingId === 'string' && creatingId !== '') beginAgentCreation(creatingId)
      try {
        const handle = await original.apply(this, args)
        try {
          if (handle?.agent?.id !== undefined && typeof handle.dispose === 'function') {
            store.set(handle.agent.id, handle)
          }
        } catch {
          // Never break Agent creation because handle bookkeeping failed.
        }
        return handle
      } finally {
        if (typeof creatingId === 'string' && creatingId !== '') endAgentCreation(creatingId)
      }
    }
    Object.defineProperty(wrapper, HANDLE_WRAPPER, { value: true })
    try {
      Object.defineProperty(raw, method, {
        value: wrapper,
        writable: true,
        configurable: true,
        enumerable: own?.enumerable ?? false,
      })
    } catch {
      continue
    }
    restores.push(() => {
      try {
        if (raw[method] !== wrapper) return
        if (own === undefined) delete raw[method]
        else Object.defineProperty(raw, method, own)
      } catch {
        // Best-effort restoration.
      }
    })
  }
  return () => {
    for (const restore of restores.reverse()) restore()
  }
}

/**
 * Capture the detach disposer returned by `sessions.enter`. The Agent loop
 * owns that closure privately; retaining it lets deletion unload a Session
 * whose Agent is already gone through the store's own public capability
 * instead of mutating the store's internal map. Returns a disposer that
 * restores the wrapped method. Exported for tests.
 */
export function installSessionDetachCapture(ctx) {
  let raw
  try {
    raw = ctx?.sessions
  } catch {
    return () => {}
  }
  if (raw === null || (typeof raw !== 'object' && typeof raw !== 'function')) return () => {}
  try {
    raw = raw[Symbol.for('cordis.original')] ?? raw
  } catch {
    // Keep the service proxy when the runtime has no unwrapping symbol.
  }
  let current
  let own
  try {
    current = raw.enter
    own = Object.getOwnPropertyDescriptor(raw, 'enter')
  } catch {
    return () => {}
  }
  if (typeof current !== 'function' || current[SESSION_ENTER_WRAPPER] === true) return () => {}
  const original = current
  const store = sessionDetachStore()
  const wrapper = function (session) {
    const detach = original.call(this, session)
    let id
    try {
      id = session?.id
    } catch { /* bookkeeping is optional */ }
    if (typeof detach !== 'function' || id === undefined) return detach
    const release = () => {
      if (store.get(id) === release) store.delete(id)
      detach()
    }
    try {
      store.set(id, release)
    } catch {
      return detach
    }
    return release
  }
  Object.defineProperty(wrapper, SESSION_ENTER_WRAPPER, { value: true })
  try {
    Object.defineProperty(raw, 'enter', {
      value: wrapper,
      writable: true,
      configurable: true,
      enumerable: own?.enumerable ?? false,
    })
  } catch {
    return () => {}
  }
  return () => {
    try {
      if (raw.enter !== wrapper) return
      if (own === undefined) delete raw.enter
      else Object.defineProperty(raw, 'enter', own)
    } catch {
      // Best-effort restoration.
    }
  }
}

/** Locate the DSH home the same way the rest of the Host does. */
function dshHomePath() {
  const configured = process.env.DSH_HOME
  if (typeof configured === 'string' && configured.trim() !== '') return configured
  return path.join(os.homedir(), '.dsh')
}

/** Plugin-owned durable state (currently the pending physical-deletion set). */
function byplayStateFile(home) {
  return path.join(home, 'storages', 'dsh-byplay.json')
}

async function readPendingDeletes(file) {
  try {
    const raw = await fs.readFile(file, 'utf8')
    const parsed = JSON.parse(raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw)
    const list = Array.isArray(parsed?.pendingDelete) ? parsed.pendingDelete : []
    return [...new Set(list.filter(item => typeof item === 'string' && item.trim() !== ''))]
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      // Corrupt state must not block Host startup; the caller logs the id it
      // could not finish, if any. A lost pending list only leaves files on disk.
    }
    return []
  }
}

async function writePendingDeletes(file, ids) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  const value = { version: 1, pendingDelete: [...new Set(ids)] }
  await fs.writeFile(temporary, JSON.stringify(value, null, 2), 'utf8')
  await fs.rename(temporary, file)
}

/**
 * Resolve once the current Host generation's startup sweep has settled.
 * Useful for tests; not part of the model-facing surface.
 */
export function startupSettled(ctx) {
  return startupRegistry().get(contextRoot(ctx))?.promise ?? Promise.resolve()
}

const TEXT_OUTPUT = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: value }],
}

function errorText(error) {
  return error instanceof Error && error.message !== '' ? error.message : String(error)
}

function requireCaller(exec) {
  const caller = exec.agent
  if (caller === undefined) {
    throw new ToolContextUnavailableError('byplay requires a calling agent')
  }
  if (caller.session?.header?.origin === 'subagent') {
    throw new ToolContextUnavailableError(
      'byplay manages ordinary user-facing sessions; inside a subagent keep using the shipped subagent tools',
    )
  }
  return caller
}

/** Stop waiting on shared work at cancellation; the operation keeps its own owner. */
async function untilAborted(operation, signal) {
  if (signal === undefined) return operation
  signal.throwIfAborted()
  const aborted = Promise.withResolvers()
  const onAbort = () => { aborted.reject(signal.reason ?? new Error('aborted')) }
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    return await Promise.race([operation, aborted.promise])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

function sleep(ms, signal) {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('aborted'))
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    function onAbort() {
      clearTimeout(timer)
      reject(signal.reason ?? new Error('aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function cleanText(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ToolArgsError([`${field} must contain non-whitespace text`])
  }
  return value.trim()
}

function cleanOptionalText(value, field) {
  if (value === undefined) return undefined
  return cleanText(value, field)
}

function cleanModelSelection(value) {
  if (value === null || typeof value !== 'object') return undefined
  const { provider, model, reasoningEffort } = value
  if (typeof provider !== 'string' || provider.trim() === '' || typeof model !== 'string' || model.trim() === '') {
    return undefined
  }
  const selection = { provider, model }
  if (typeof reasoningEffort === 'string' && reasoningEffort !== '') selection.reasoningEffort = reasoningEffort
  return selection
}

function sameModelSelection(left, right) {
  return left !== undefined && right !== undefined
    && left.provider === right.provider
    && left.model === right.model
    && (left.reasoningEffort ?? undefined) === (right.reasoningEffort ?? undefined)
}

function liveModelSelection(agent) {
  try {
    return cleanModelSelection(agent?.model?.current?.())
  } catch {
    return undefined
  }
}

function modelSelectionValue(selection) {
  return {
    provider: selection.provider,
    model: selection.model,
    ...(selection.reasoningEffort === undefined ? {} : { reasoning_effort: selection.reasoningEffort }),
  }
}

/**
 * Snapshot the settings that belong to one conversation, not to the deployment.
 * The live Agent is preferred; Session projections cover a source that is only
 * stored (for example an explicit source id passed to the byplay fork action).
 */
async function readSessionSettings(ctx, sessionId, signal) {
  let live
  try {
    live = ctx.agents.get(sessionId)
  } catch { /* optional read */ }
  let session = live?.session
  if (session === undefined) {
    try {
      session = ctx.sessions.get(sessionId)
    } catch { /* optional read */ }
  }
  let values
  try {
    if (session !== undefined) values = ctx.get?.('sessionProjections')?.getProjections?.(session)?.values
  } catch { /* projections are an optional fallback */ }
  if (values === undefined && typeof ctx.sessionController?.projections === 'function') {
    try {
      const controller = new AbortController()
      const result = await ctx.sessionController.projections({ sessionId }, signal ?? controller.signal)
      if (result !== null && typeof result === 'object' && result.values !== null && typeof result.values === 'object') {
        values = result.values
      }
    } catch { /* best-effort snapshot; unresolved settings are reported by the caller */ }
  }

  const agentRegistry = ctx.get?.('agentPresets')
  let agentPreset
  if (live !== undefined) {
    try {
      const recorded = agentRegistry?.presetForSession?.(live.session)
      if (typeof recorded === 'string' && recorded !== '') agentPreset = recorded
    } catch { /* fall through to the other readers */ }
    if (agentPreset === undefined) {
      try {
        const composed = agentRegistry?.composedPreset?.(live.ctx)
        if (typeof composed === 'string' && composed !== '') agentPreset = composed
      } catch { /* fall through to projections */ }
    }
  }
  if (agentPreset === undefined && typeof values?.agentPreset === 'string' && values.agentPreset !== '') {
    agentPreset = values.agentPreset
  }

  let model = liveModelSelection(live)
  if (model === undefined) model = cleanModelSelection(values?.modelSelection?.next)

  const permissionRegistry = ctx.get?.('permissionPresets')
  let permissionPreset
  if (session !== undefined) {
    try {
      const current = permissionRegistry?.current?.(session)
      if (typeof current === 'string' && current !== '') permissionPreset = current
    } catch { /* fall through to projections */ }
  }
  if (permissionPreset === undefined && typeof values?.permissions?.currentValue === 'string'
    && values.permissions.currentValue !== '') {
    permissionPreset = values.permissions.currentValue
  }
  return { agentPreset, model, permissionPreset }
}

/**
 * Apply a captured settings snapshot to a blank target Session through DSH's
 * own services. Failures are collected as warnings so the caller can report
 * partial inheritance without discarding an already-created branch.
 */
async function applySessionSettings(ctx, targetId, snapshot) {
  const applied = {}
  const warnings = []
  let target
  try {
    target = ctx.agents.get(targetId)
  } catch { /* reported below when a setting needs it */ }
  let targetSession = target?.session
  if (targetSession === undefined) {
    try {
      targetSession = ctx.sessions.get(targetId)
    } catch { /* optional */ }
  }

  const agentRegistry = ctx.get?.('agentPresets')
  if (snapshot.agentPreset !== undefined) {
    let current
    if (target !== undefined) {
      try {
        current = agentRegistry?.presetForSession?.(target.session)
      } catch { /* treat as unapplied */ }
    }
    if (current === snapshot.agentPreset) {
      applied.agentPreset = current
    } else if (target !== undefined && typeof agentRegistry?.select === 'function') {
      try {
        const selected = await agentRegistry.select(target, snapshot.agentPreset)
        applied.agentPreset = typeof selected === 'string' && selected !== '' ? selected : snapshot.agentPreset
      } catch (error) {
        warnings.push(`could not apply agent preset "${snapshot.agentPreset}": ${errorText(error)}`)
      }
    } else {
      warnings.push(`could not apply agent preset "${snapshot.agentPreset}": the agent preset registry is unavailable or the target Agent is not live`)
    }
  }

  if (snapshot.model !== undefined) {
    if (typeof target?.model?.select !== 'function') {
      warnings.push(`could not inherit model ${snapshot.model.provider}/${snapshot.model.model}: the target Agent has no model controller`)
    } else {
      try {
        target.model.select(snapshot.model)
        const actual = liveModelSelection(target)
        if (actual !== undefined && !sameModelSelection(actual, snapshot.model)) {
          warnings.push(`could not inherit model ${snapshot.model.provider}/${snapshot.model.model}: the target Agent kept ${actual.provider}/${actual.model}`)
        } else {
          applied.model = { ...snapshot.model }
        }
      } catch (error) {
        warnings.push(`could not inherit model ${snapshot.model.provider}/${snapshot.model.model}: ${errorText(error)}`)
      }
    }
  }

  const permissionRegistry = ctx.get?.('permissionPresets')
  if (snapshot.permissionPreset !== undefined) {
    let current
    if (targetSession !== undefined) {
      try {
        current = permissionRegistry?.current?.(targetSession)
      } catch { /* treat as unapplied */ }
    }
    if (current === snapshot.permissionPreset) {
      applied.permissionPreset = current
    } else if (targetSession === undefined || typeof permissionRegistry?.setPreset !== 'function'
      || permissionRegistry.names?.includes(snapshot.permissionPreset) !== true) {
      warnings.push(`could not apply permission preset "${snapshot.permissionPreset}": the preset is not selectable on the target Session`)
    } else {
      try {
        const selection = permissionRegistry.setPreset({ sessionId: targetId, preset: snapshot.permissionPreset })
        const effective = selection?.currentValue ?? permissionRegistry.current?.(targetSession)
        applied.permissionPreset = typeof effective === 'string' && effective !== '' ? effective : snapshot.permissionPreset
      } catch (error) {
        warnings.push(`could not apply permission preset "${snapshot.permissionPreset}": ${errorText(error)}`)
      }
    }
  }
  return { applied, warnings }
}

function inheritedSettingsValue(applied) {
  return {
    ...(applied.agentPreset === undefined ? {} : { agent_preset: applied.agentPreset }),
    ...(applied.model === undefined ? {} : {
      model_inherited: true,
      model_selection: modelSelectionValue(applied.model),
    }),
    ...(applied.permissionPreset === undefined ? {} : {
      permission_preset: applied.permissionPreset,
      permission_inherited: true,
    }),
  }
}

function cleanId(value, field) {
  if (typeof value !== 'string') throw new ToolArgsError([`${field} must be a session id string`])
  const id = value.trim()
  if (id === '' || id.length > 200) throw new ToolArgsError([`${field} must be a nonblank session id of at most 200 characters`])
  return id
}

function readIds(value, field, fallback) {
  if (value === undefined) return fallback === undefined ? [] : [fallback]
  if (!Array.isArray(value) || value.length === 0) {
    throw new ToolArgsError([`${field} must contain at least one session id when supplied`])
  }
  if (value.length > MAX_IDS) {
    throw new ToolArgsError([`${field} accepts at most ${MAX_IDS} session ids`])
  }
  const ids = []
  for (const item of value) {
    const id = cleanId(item, field)
    if (!ids.includes(id)) ids.push(id)
  }
  return ids
}

function assertNotArchived(ctx, id) {
  if (ctx.workspaceRegistry.archivedSessionIds.includes(id)) {
    throw new Error(`session "${id}" is archived; it cannot receive work from byplay`)
  }
}

async function resolveOrdinaryAgent(ctx, id, signal) {
  const found = await untilAborted(ctx.sessionController.resolveAgent(id), signal)
  if ('error' in found) {
    const error = found.error
    if (error.code === 'session/agent-busy') {
      throw new Error(`session "${id}" is not an ordinary Session available to byplay (${error.message})`)
    }
    throw new Error(`session "${id}" is unavailable (${error.code}): ${error.message}`)
  }
  return found.agent
}

function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value)) deepFreeze(child)
  }
  return value
}

/**
 * Detached, identified, deeply frozen user message equivalent to the shipped
 * createUserMessage helper. The shipped agent-message source records who sent
 * the relay; the model never supplies the sender identity.
 */
function relayMessage(callerId, text) {
  return deepFreeze(structuredClone({
    id: randomUUID(),
    role: 'user',
    content: [
      { type: 'text', text: `Session ${callerId} sent a message: ` },
      { type: 'text', text },
    ],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: callerId },
  }))
}

async function readSessionEvents(ctx, id) {
  const live = ctx.sessions.get(id)
  if (live !== undefined) return await live.readEvents()
  const persistence = ctx.get('sessionPersistence')
  if (persistence === undefined || typeof persistence.open !== 'function') {
    throw new Error('session history is unavailable: no session persistence backend is mounted')
  }
  const handle = await persistence.open(id, 'read')
  try {
    const { events } = await handle.read()
    return events
  } finally {
    try { await handle.close() } catch { /* read handle cleanup is best effort */ }
  }
}

function textFromAssistantData(data) {
  if (data === null || typeof data !== 'object') return ''
  const blocks = Array.isArray(data.content)
    ? data.content
    : Array.isArray(data.message?.content) ? data.message.content : undefined
  if (!Array.isArray(blocks)) return ''
  return blocks
    .filter(block => block !== null && typeof block === 'object'
      && (block.type === 'text' || block.kind === 'text')
      && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
    .trim()
}

function titleOf(ctx, session) {
  if (session === undefined) return undefined
  try {
    const title = ctx.get('sessionProjections')?.getProjections?.(session)?.values?.title
    return typeof title === 'string' && title !== '' ? title : undefined
  } catch {
    return undefined
  }
}

/**
 * Read bounded, live status for one Session. Completion of a task dispatched
 * by this tool is checked against a turn/end committed after the dispatch's
 * baseline sequence; for a task from an earlier Host generation the last
 * relay agent-message in the log is used instead.
 */
async function inspectSession(ctx, id, tasks) {
  let events
  try {
    events = await readSessionEvents(ctx, id)
  } catch (error) {
    return { session_id: id, exists: false, error: errorText(error), complete: false }
  }
  const liveSession = ctx.sessions.get(id)
  const agent = ctx.agents.get(id)
  const running = agent !== undefined && agent.status !== 'idle'
  let lastTurnEndSeq = -1
  let lastAgentMessageSeq = -1
  let lastAssistantText
  let lastAssistantSeq = -1
  for (const event of events) {
    if (event.type === 'turn/end') {
      lastTurnEndSeq = event.seq
    } else if (event.type === 'user/message'
      && event.data?.source?.kind === 'agent-message'
      && event.data.source.form === 'relay') {
      lastAgentMessageSeq = event.seq
    } else if (event.type === 'assistant/message') {
      const text = textFromAssistantData(event.data)
      if (text !== '') {
        lastAssistantText = text
        lastAssistantSeq = event.seq
      }
    }
  }
  const tracked = tasks.get(id)
  let taskDone = null
  if (tracked !== undefined) taskDone = lastTurnEndSeq > tracked.baselineSeq
  else if (lastAgentMessageSeq >= 0) taskDone = lastTurnEndSeq > lastAgentMessageSeq
  const complete = !running && (tracked !== undefined
    ? taskDone === true
    : lastAgentMessageSeq < 0 || taskDone === true)
  const result = {
    session_id: id,
    exists: true,
    running,
    origin: liveSession?.header.origin ?? 'ordinary',
    archived: ctx.workspaceRegistry.archivedSessionIds.includes(id),
    task_done: taskDone,
    complete,
  }
  const title = titleOf(ctx, liveSession)
  if (title !== undefined) result.title = title
  if (lastAssistantText !== undefined) {
    const truncated = lastAssistantText.length > MAX_ANSWER_CHARS
    result.last_assistant_text = truncated ? lastAssistantText.slice(0, MAX_ANSWER_CHARS) : lastAssistantText
    result.last_assistant_seq = lastAssistantSeq
    if (truncated) result.truncated = true
  }
  if (liveSession !== undefined) {
    const header = liveSession.header
    if (typeof header.cwd === 'string') result.cwd = header.cwd
  }
  return result
}

export function apply(ctx) {
  const applyStartedAt = Date.now()
  // Pin the DSH home for this plugin generation: the state file, projection
  // checkpoints and shipped JSONL session logs all live below it.
  const homeDir = dshHomePath()
  const stateFile = byplayStateFile(homeDir)
  /** Sessions that received work from this Host generation → turn/end baseline. */
  const tasks = new Map()

  ctx.effect(() => () => { tasks.clear() }, 'byplay: task baselines')
  ctx.effect(() => installAgentHandleCapture(ctx), 'byplay: agent handle capture')
  ctx.effect(() => installSessionDetachCapture(ctx), 'byplay: session detach capture')

  //#region temporary side conversations and physical deletion

  /** Serialize plugin-owned state writes (pending-deletion list). */
  let stateWrite = Promise.resolve()
  function queueState(operation) {
    const run = stateWrite.then(operation, operation)
    stateWrite = run.then(() => undefined, () => undefined)
    return run
  }
  function markPendingDelete(id) {
    return queueState(async () => {
      const ids = await readPendingDeletes(stateFile)
      if (!ids.includes(id)) {
        ids.push(id)
        await writePendingDeletes(stateFile, ids)
      }
    })
  }
  function clearPendingDelete(id) {
    return queueState(async () => {
      const ids = await readPendingDeletes(stateFile)
      const next = ids.filter(item => item !== id)
      if (next.length !== ids.length) await writePendingDeletes(stateFile, next)
    })
  }

  async function listSummaries() {
    const listed = await ctx.sessionController.list({})
    return Array.isArray(listed?.items) ? listed.items : []
  }

  async function findSummary(id) {
    return (await listSummaries()).find(item => item.sessionId === id)
  }

  /** Remove the per-session projection checkpoint files (current JSON storage layout). */
  async function removeProjectionCacheFiles(id) {
    const root = path.join(homeDir, 'storages', 'session_projcache', 'sessions')
    let entries
    try {
      entries = await fs.readdir(root, { withFileTypes: true })
    } catch (error) {
      if (error?.code === 'ENOENT') return 0
      throw error
    }
    let removed = 0
    for (const entry of entries) {
      if (!entry.isFile()) continue
      const name = entry.name
      if (name !== `${id}.json` && !name.startsWith(`${id}.json.`)) continue
      await fs.rm(path.join(root, name), { force: true })
      removed++
    }
    return removed
  }

  /**
   * Remove a Session's stored log artifact. The shipped JSONL backend stores
   * one directory per Session named after its id; a different backend's
   * `location.path` is removed as a single artifact unless it follows that
   * per-id directory layout. A fallback scans the known JSONL root so a
   * missing/opaque `location` cannot leave the log behind.
   */
  async function removeSessionLogs(id, locationPath) {
    const targets = new Set()
    if (typeof locationPath === 'string' && locationPath !== '') {
      const directory = path.dirname(locationPath)
      targets.add(path.basename(directory) === id ? directory : locationPath)
    }
    try {
      const sessionsRoot = path.join(homeDir, 'sessions')
      for (const slug of await fs.readdir(sessionsRoot)) {
        const candidate = path.join(sessionsRoot, slug, id)
        let exists = false
        try {
          exists = (await fs.stat(candidate)).isDirectory()
        } catch {
          exists = false
        }
        if (!exists) continue
        targets.add(candidate)
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    let removed = 0
    for (const target of targets) {
      await fs.rm(target, { recursive: true, force: true })
      removed++
    }
    return removed
  }

  /**
   * Delete everything the Session owns: workspace accounting, archive/pin
   * membership, projection checkpoints and the stored log. Callers have
   * already established that the Session is not live in this Host process.
   */
  async function physicalDeleteNow(id) {
    let locationPath
    const persistence = ctx.get('sessionPersistence')
    if (persistence !== undefined && typeof persistence.stat === 'function') {
      try {
        const snapshot = await persistence.stat(id)
        locationPath = snapshot?.location?.path
      } catch {
        // The fallback scan below still removes the known JSONL layout.
      }
    }
    // Detach before the log disappears: Workspace.sessionIds filters its
    // record through the header index and would otherwise hide the entry.
    for (const workspace of ctx.workspaceRegistry.list()) {
      try {
        if (Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(id)
          && typeof workspace.detachSession === 'function') {
          await workspace.detachSession(id)
        }
      } catch (error) {
        ctx.logger?.warn?.(`[dsh-byplay] could not detach "${id}" from a workspace: ${errorText(error)}`)
      }
    }
    try {
      if (typeof ctx.workspaceRegistry.unarchiveSession === 'function') await ctx.workspaceRegistry.unarchiveSession(id)
    } catch (error) {
      ctx.logger?.warn?.(`[dsh-byplay] could not clear archive state for "${id}": ${errorText(error)}`)
    }
    try {
      if (typeof ctx.workspaceRegistry.unpinSession === 'function') await ctx.workspaceRegistry.unpinSession(id)
    } catch (error) {
      ctx.logger?.warn?.(`[dsh-byplay] could not clear pin state for "${id}": ${errorText(error)}`)
    }
    const removedCacheFiles = await removeProjectionCacheFiles(id)
    const removedLogTargets = await removeSessionLogs(id, locationPath)
    try {
      // A cold Session has no session/disposed edge, so tell Client catalogs
      // through the same Host event the Session controller emits on disposal.
      ctx.emit?.('api-session/removed', id)
    } catch (error) {
      ctx.logger?.warn?.(`[dsh-byplay] could not announce removal of "${id}": ${errorText(error)}`)
    }
    return { removedCacheFiles, removedLogTargets }
  }

  /** Release the live Agent whose AgentHandle this plugin captured, if any. */
  async function releaseLiveAgent(id) {
    const agent = ctx.agents.get(id)
    if (agent === undefined) return false
    const handle = agentHandleStore().get(id)
    if (handle === undefined || handle.agent !== agent || typeof handle.dispose !== 'function') return false
    await handle.dispose()
    agentHandleStore().delete(id)
    return true
  }

  /**
   * Unload a Session that is still attached to the store while its Agent is
   * already gone, using the detach disposer captured when it entered.
   * Returns whether the exact Session left the store.
   */
  function releaseLoadedSession(id) {
    const session = ctx.sessions.get(id)
    if (session === undefined) return false
    const release = sessionDetachStore().get(id)
    if (typeof release !== 'function') return false
    release()
    return ctx.sessions.get(id) !== session
  }

  /**
   * Permanently delete one Session.
   * - A cold Session is removed immediately.
   * - A loaded Agent whose AgentHandle was captured when its Agent was created
   *   is released first (handle.dispose stops the loop, detaches the Session
   *   and closes its write handle) and then removed immediately.
   * - A loaded Session whose Agent is already gone is detached through the
   *   SessionStore disposer captured from `sessions.enter`, then removed
   *   immediately.
   * - If the loaded Agent or Session predates this plugin generation (so its
   *   release capability was never captured), the Session is archived and
   *   recorded as pending deletion, completed on the next Host start.
   */
  async function deleteSessionById(id) {
    if (id === undefined || typeof id !== 'string' || id.trim() === '') {
      throw new ToolArgsError(['session_id must be a non-empty session id string'])
    }
    const summary = await findSummary(id)
    if (summary === undefined) throw new Error(`session "${id}" was not found`)
    if (summary.origin === 'subagent') {
      throw new Error(`session "${id}" is a subagent session; subagent sessions are managed by their parent session and cannot be deleted here`)
    }
    const agent = ctx.agents.get(id)
    if (agent !== undefined && agent.status !== 'idle') {
      throw new Error(`session "${id}" is running; stop its current turn before deleting it`)
    }
    if (agent === undefined && ctx.sessions.get(id) !== undefined && agentCreationInFlight(id)) {
      throw new Error(`session "${id}" is still starting; wait for its Agent to finish loading before deleting it`)
    }
    const loaded = agent !== undefined || ctx.sessions.get(id) !== undefined
    if (loaded) {
      let releasedAgent = false
      if (agent !== undefined) {
        try {
          releasedAgent = await releaseLiveAgent(id)
        } catch (error) {
          throw new Error(`could not release the live Session "${id}" for deletion: ${errorText(error)}`)
        }
      }
      let releasedSession = false
      if (ctx.agents.get(id) === undefined && ctx.sessions.get(id) !== undefined
        && !agentCreationInFlight(id)) {
        try {
          releasedSession = releaseLoadedSession(id)
        } catch (error) {
          throw new Error(`could not unload the loaded Session "${id}" for deletion: ${errorText(error)}`)
        }
      }
      const stillLive = ctx.sessions.get(id) !== undefined || ctx.agents.get(id) !== undefined
        || (typeof ctx.sessions.list === 'function' && ctx.sessions.list().some(session => session.id === id))
      if ((releasedAgent || releasedSession) && !stillLive) {
        const removed = await physicalDeleteNow(id)
        tasks.delete(id)
        await clearPendingDelete(id)
        return {
          deleted: true,
          pending: false,
          ...(releasedAgent ? { released_live_agent: true } : {}),
          ...(releasedSession ? { released_live_session: true } : {}),
          ...removed,
          note: 'The loaded Session was released, and the Session log, projection cache and workspace membership were permanently removed.',
        }
      }
      const sessionStillListed = typeof ctx.sessions.list === 'function'
        && ctx.sessions.list().some(session => session.id === id)
      const pendingReason = releasedAgent || releasedSession
        ? 'release-incomplete'
        : ctx.agents.get(id) !== undefined
          ? 'agent-handle-not-captured'
          : (ctx.sessions.get(id) !== undefined || sessionStillListed)
            ? 'session-detach-not-captured'
            : 'session-still-live'
      await markPendingDelete(id)
      let archived = false
      try {
        if (!ctx.workspaceRegistry.archivedSessionIds.includes(id)) {
          await ctx.workspaceRegistry.archiveSession(id)
        }
        archived = ctx.workspaceRegistry.archivedSessionIds.includes(id)
      } catch (error) {
        ctx.logger?.warn?.(`[dsh-byplay] could not archive "${id}" while scheduling its deletion: ${errorText(error)}`)
      }
      return {
        deleted: false,
        pending: true,
        archived,
        pending_reason: pendingReason,
        note: archived
          ? 'This Session is loaded in the current DSH process and could not be released now. It was archived; its stored data will be permanently removed the next time DSH starts.'
          : 'This Session is loaded in the current DSH process and could not be released now. Its stored data will be permanently removed the next time DSH starts.',
      }
    }
    const removed = await physicalDeleteNow(id)
    tasks.delete(id)
    await clearPendingDelete(id)
    return {
      deleted: true,
      pending: false,
      ...removed,
      note: 'The Session log, its projection cache and its workspace membership were permanently removed.',
    }
  }

  /**
   * Promote a temporary side conversation to a regular, listed Session. The
   * Session header cannot be rewritten, so this creates an ordinary fork at
   * the latest completed-turn boundary and archives the old side Session.
   */
  async function promoteSideSession(id) {
    const summary = await findSummary(id)
    if (summary === undefined) throw new Error(`session "${id}" was not found`)
    if (summary.origin !== 'side') {
      throw new Error(`session "${id}" is not a side conversation; only an origin=side Session can be promoted`)
    }
    if (ctx.workspaceRegistry.archivedSessionIds.includes(id)) {
      throw new Error(`session "${id}" is archived; archived side conversations cannot be promoted`)
    }
    if (summary.running === true || (ctx.agents.get(id)?.status ?? 'idle') !== 'idle') {
      throw new Error(`session "${id}" is running; wait for its current turn to finish before promoting it`)
    }
    const inheritedSnapshot = await readSessionSettings(ctx, id, new AbortController().signal)
    let childId
    try {
      childId = (await ctx.sessionController.fork({ sessionId: id })).sessionId
    } catch (error) {
      throw new Error(`could not promote Session "${id}": ${error.code ?? 'error'}: ${errorText(error)}`)
    }
    const inherited = await applySessionSettings(ctx, childId, inheritedSnapshot)
    let acceptedTitle
    try {
      const source = ctx.sessions.get(id)
      const title = source === undefined ? undefined : titleOf(ctx, source)
      if (title !== undefined) {
        acceptedTitle = (await ctx.sessionController.rename({ sessionId: childId, title })).title
      }
    } catch (error) {
      ctx.logger?.warn?.(`[dsh-byplay] promoted "${id}" but could not copy its title: ${errorText(error)}`)
    }
    let sideArchived = false
    let warning
    try {
      await ctx.workspaceRegistry.archiveSession(id)
      sideArchived = true
    } catch (error) {
      warning = `created ordinary Session "${childId}" but could not archive the old side Session "${id}": ${errorText(error)}`
      ctx.logger?.warn?.(`[dsh-byplay] ${warning}`)
    }
    return {
      action: 'promote',
      session_id: childId,
      promoted_from: id,
      origin: 'ordinary',
      listed_in_sidebar: true,
      side_archived: sideArchived,
      ...(acceptedTitle === undefined ? {} : { title: acceptedTitle }),
      ...inheritedSettingsValue(inherited.applied),
      ...(inherited.warnings.length === 0 ? {} : { settings_warnings: inherited.warnings }),
      ...(warning === undefined ? {} : { warning }),
      note: 'The promoted Session is a new ordinary Session with the side conversation\'s history up to its latest completed turn. The old side Session is temporary and was archived.',
    }
  }

  /**
   * Startup work for the first Host generation of this process:
   *  1. finish physical deletions scheduled by the previous generation;
   *  2. softly clean this plugin's temporary side conversations: archive the
   *     `origin: 'side'` Sessions that existed before this generation started.
   */
  async function runStartupWork() {
    const pending = await readPendingDeletes(stateFile)
    if (pending.length > 0) {
      const remaining = []
      for (const id of pending) {
        try {
          if (ctx.sessions.get(id) !== undefined || ctx.agents.get(id) !== undefined) {
            remaining.push(id)
            continue
          }
          await physicalDeleteNow(id)
          tasks.delete(id)
        } catch (error) {
          ctx.logger?.warn?.(`[dsh-byplay] could not finish pending deletion of "${id}": ${errorText(error)}`)
          remaining.push(id)
        }
      }
      await queueState(async () => { await writePendingDeletes(stateFile, remaining) })
    }
    const archivedNow = new Set(ctx.workspaceRegistry.archivedSessionIds)
    let archivedCount = 0
    const listed = await listSummaries()
    for (const item of listed) {
      if (item.origin !== 'side') continue
      if (archivedNow.has(item.sessionId)) continue
      // Never touch a side conversation created during this same process
      // generation (for example during a UI action or an HMR reload).
      if (typeof item.updatedAt === 'number' && item.updatedAt >= applyStartedAt) continue
      try {
        await ctx.workspaceRegistry.archiveSession(item.sessionId)
        archivedNow.add(item.sessionId)
        archivedCount++
      } catch (error) {
        ctx.logger?.warn?.(`[dsh-byplay] could not archive temporary side Session "${item.sessionId}" on startup: ${errorText(error)}`)
      }
    }
    if (archivedCount > 0) {
      ctx.logger?.info?.(`[dsh-byplay] archived ${archivedCount} temporary side Session(s) from a previous run`)
    }
  }

  const rootContext = contextRoot(ctx)
  const startups = startupRegistry()
  if (!startups.has(rootContext)) {
    const entry = {}
    entry.promise = runStartupWork().catch((error) => {
      ctx.logger?.warn?.(`[dsh-byplay] startup maintenance failed: ${errorText(error)}`)
    })
    startups.set(rootContext, entry)
  }

  //#endregion

  async function dispatchTask(caller, targetId, text, signal) {
    if (targetId === caller.id) {
      throw new Error('cannot send an agent task to the calling Session itself')
    }
    assertNotArchived(ctx, targetId)
    const target = await resolveOrdinaryAgent(ctx, targetId, signal)
    signal?.throwIfAborted()
    assertNotArchived(ctx, targetId)
    const message = relayMessage(caller.id, text)
    const baselineSeq = target.session.seq - 1
    target.steer(message)
    tasks.set(targetId, { baselineSeq, senderSessionId: caller.id, assignedAt: Date.now() })
    if (tasks.size > 500) {
      for (const key of [...tasks.keys()].slice(0, 100)) tasks.delete(key)
    }
    return { messageId: message.id, baselineSeq }
  }

  async function listPresetsAction() {
    const agentRegistry = ctx.get('agentPresets')
    const permissionRegistry = ctx.get('permissionPresets')
    let agentPresets = []
    let permissionPresets = []
    let agentWarning
    let permissionWarning
    if (agentRegistry !== undefined && typeof agentRegistry.list === 'function') {
      try {
        const rows = await agentRegistry.list()
        const defaultId = typeof agentRegistry.defaultId === 'string' ? agentRegistry.defaultId : undefined
        agentPresets = (Array.isArray(rows) ? rows : [])
          .filter(row => row !== null && typeof row === 'object' && typeof row.id === 'string' && row.broken === undefined)
          .map(row => ({
            id: row.id,
            ...(typeof row.name === 'string' && row.name !== '' ? { name: row.name } : {}),
            ...(typeof row.description === 'string' && row.description !== '' ? { description: row.description } : {}),
            is_default: row.id === defaultId,
          }))
      } catch (error) {
        agentWarning = `could not read agent presets: ${errorText(error)}`
      }
    } else {
      agentWarning = 'the deployment mounts no agent preset roster'
    }
    if (permissionRegistry !== undefined && typeof permissionRegistry.catalog === 'function') {
      try {
        const catalog = permissionRegistry.catalog()
        const defaultPreset = catalog?.defaultPreset
        const options = Array.isArray(catalog?.options) ? catalog.options : []
        permissionPresets = options
          .filter(option => option !== null && typeof option === 'object' && typeof option.value === 'string')
          .map(option => ({
            value: option.value,
            name: typeof option.name === 'string' && option.name !== '' ? option.name : option.value,
            ...(typeof option.description === 'string' && option.description !== '' ? { description: option.description } : {}),
            is_default: option.value === defaultPreset,
          }))
      } catch (error) {
        permissionWarning = `could not read permission presets: ${errorText(error)}`
      }
    } else if (Array.isArray(permissionRegistry?.names)) {
      permissionPresets = permissionRegistry.names.map(value => ({ value, name: value, is_default: false }))
    } else {
      permissionWarning = 'the deployment mounts no switchable permissionPresets service'
    }
    return {
      action: 'list_presets',
      agent_presets: agentPresets,
      permission_presets: permissionPresets,
      ...(agentWarning === undefined ? {} : { agent_presets_warning: agentWarning }),
      ...(permissionWarning === undefined ? {} : { permission_presets_warning: permissionWarning }),
    }
  }

  async function createAction(args, exec, caller) {
    const title = cleanOptionalText(args.title, 'title')
    const prompt = cleanOptionalText(args.prompt, 'prompt')
    const requestedAgentPreset = cleanOptionalText(args.agent_preset, 'agent_preset')
    const requestedPermissionPreset = cleanOptionalText(args.permission_preset, 'permission_preset')
    const permissionPresets = ctx.get('permissionPresets')
    if (requestedPermissionPreset !== undefined
      && (permissionPresets === undefined || typeof permissionPresets.setPreset !== 'function'
        || permissionPresets.names?.includes(requestedPermissionPreset) !== true)) {
      const available = Array.isArray(permissionPresets?.names) && permissionPresets.names.length > 0
        ? `; available: ${permissionPresets.names.join(', ')}`
        : ''
      throw new ToolArgsError([`permission_preset "${requestedPermissionPreset}" is not available${available}`])
    }
    const workspace = ctx.workspaceRegistry.list().find(ws => ws.sessionIds.includes(caller.id))
    const request = {}
    if (workspace !== undefined) request.workspaceId = workspace.id
    else if (typeof caller.session?.header?.cwd === 'string' && caller.session.header.cwd !== '') {
      request.cwd = caller.session.header.cwd
    }
    // A created Session is independent from the caller: its Agent preset and
    // permission preset are never inherited. They come from explicit tool
    // arguments (chosen by the user) or the deployment defaults.
    if (requestedAgentPreset !== undefined) request.agentPreset = requestedAgentPreset

    const callerModel = liveModelSelection(caller)
    const created = await ctx.sessionController.create(request)
    const id = created.sessionId

    let appliedSettings = {}
    let settingsWarnings = []
    if (callerModel !== undefined) {
      const inherited = await applySessionSettings(ctx, id, { model: callerModel })
      appliedSettings = inherited.applied
      settingsWarnings = inherited.warnings
    }

    let permissionPreset
    if (requestedPermissionPreset !== undefined) {
      try {
        const selection = permissionPresets.setPreset({ sessionId: id, preset: requestedPermissionPreset })
        permissionPreset = typeof selection?.currentValue === 'string' && selection.currentValue !== ''
          ? selection.currentValue
          : requestedPermissionPreset
      } catch (error) {
        throw new Error(`created Session "${id}" but could not apply permission preset "${requestedPermissionPreset}": ${errorText(error)}. Retry with action "send" after correcting the Session, or delete it.`)
      }
    }
    if (permissionPreset === undefined) {
      try {
        const targetSession = ctx.sessions.get(id) ?? ctx.agents.get(id)?.session
        const effective = permissionPresets?.current?.(targetSession)
        if (typeof effective === 'string') permissionPreset = effective
      } catch { /* reporting only */ }
    }
    let acceptedTitle
    if (title !== undefined) {
      try {
        acceptedTitle = (await ctx.sessionController.rename({ sessionId: id, title })).title
      } catch (error) {
        throw new Error(`created Session "${id}" but could not rename it: ${errorText(error)}`)
      }
    }
    const value = {
      action: 'create',
      session_id: id,
      listed_in_sidebar: true,
      ...(acceptedTitle === undefined ? {} : { title: acceptedTitle }),
      ...(created.agentPreset === undefined ? {} : { agent_preset: created.agentPreset }),
      model_inherited: appliedSettings.model !== undefined,
      ...(appliedSettings.model === undefined ? {} : { model_selection: modelSelectionValue(appliedSettings.model) }),
      ...(permissionPreset === undefined ? {} : { permission_preset: permissionPreset }),
      ...(settingsWarnings.length === 0 ? {} : { model_warning: settingsWarnings.join('; ') }),
    }
    if (prompt !== undefined) {
      try {
        const delivered = await dispatchTask(caller, id, prompt, exec.signal)
        value.message_accepted = true
        value.message_id = delivered.messageId
        value.task_baseline_seq = delivered.baselineSeq
      } catch (error) {
        throw new Error(`created Session "${id}" but could not deliver the prompt: ${errorText(error)}. Retry delivery with action "send" and session_id "${id}".`)
      }
    }
    return value
  }

  async function forkAction(args, exec, caller) {
    const sourceId = args.session_id === undefined ? caller.id : cleanId(args.session_id, 'session_id')
    const prompt = cleanOptionalText(args.prompt, 'prompt')
    const title = cleanOptionalText(args.title, 'title')
    const sidebar = args.sidebar !== false
    const inheritedSnapshot = await readSessionSettings(ctx, sourceId, exec.signal)
    const request = { sessionId: sourceId }
    if (args.at_seq !== undefined) {
      if (!Number.isSafeInteger(args.at_seq) || args.at_seq < 0) {
        throw new ToolArgsError(['at_seq must be a non-negative safe integer when supplied'])
      }
      request.atSeq = args.at_seq
    }
    if (sidebar) request.origin = 'side'
    let childId
    try {
      childId = (await ctx.sessionController.fork(request)).sessionId
    } catch (error) {
      throw new Error(`could not fork Session "${sourceId}": ${error.code ?? 'error'}: ${errorText(error)}`)
    }
    const inherited = await applySessionSettings(ctx, childId, inheritedSnapshot)
    let acceptedTitle
    if (title !== undefined) {
      try {
        acceptedTitle = (await ctx.sessionController.rename({ sessionId: childId, title })).title
      } catch (error) {
        throw new Error(`forked Session "${childId}" but could not rename it: ${errorText(error)}`)
      }
    }
    const value = {
      action: 'fork',
      session_id: childId,
      parent_session_id: sourceId,
      listed_in_sidebar: !sidebar,
      origin: sidebar ? 'side' : 'ordinary',
      ...(acceptedTitle === undefined ? {} : { title: acceptedTitle }),
      ...inheritedSettingsValue(inherited.applied),
      ...(inherited.warnings.length === 0 ? {} : { settings_warnings: inherited.warnings }),
      ...(sidebar ? { presentation: 'right_sidebar_when_source_is_on_screen' } : {}),
    }
    if (prompt !== undefined) {
      try {
        const delivered = await dispatchTask(caller, childId, prompt, exec.signal)
        value.message_accepted = true
        value.message_id = delivered.messageId
        value.task_baseline_seq = delivered.baselineSeq
      } catch (error) {
        throw new Error(`forked Session "${childId}" but could not deliver the prompt: ${errorText(error)}. Retry delivery with action "send" and session_id "${childId}".`)
      }
    }
    return value
  }

  async function sendAction(args, exec, caller) {
    const targetId = cleanId(args.session_id, 'session_id')
    const prompt = cleanText(args.prompt, 'prompt')
    const delivered = await dispatchTask(caller, targetId, prompt, exec.signal)
    return {
      action: 'send',
      session_id: targetId,
      message_accepted: true,
      message_id: delivered.messageId,
      task_baseline_seq: delivered.baselineSeq,
      note: 'Accepted into the target inbox; this is not a reply. Use action "wait" or "status" to observe completion.',
    }
  }

  async function replyToParentAction(args, exec, caller) {
    const header = caller.session?.header
    if (header?.origin !== 'side') {
      throw new ToolContextUnavailableError('reply_to_parent is only available inside a sidebar side conversation (origin: "side")')
    }
    const parentId = typeof header.parentSession === 'string' ? header.parentSession.trim() : ''
    if (parentId === '') {
      throw new Error('this sidebar side conversation has no parent Session to reply to')
    }
    const prompt = cleanText(args.prompt, 'prompt')
    // Explicit one-way report only. It never runs on turn/end and never wakes
    // the side conversation again, so it cannot start an automatic ping-pong.
    const delivered = await dispatchTask(caller, parentId, prompt, exec.signal)
    return {
      action: 'reply_to_parent',
      parent_session_id: parentId,
      message_accepted: true,
      message_id: delivered.messageId,
      task_baseline_seq: delivered.baselineSeq,
      note: 'Accepted into the parent Session inbox as a one-way report from this side conversation. It is not an automatic reply and does not request another round.',
    }
  }

  async function promoteAction(args) {
    const targetId = cleanId(args.session_id, 'session_id')
    return promoteSideSession(targetId)
  }

  async function deleteAction(args, exec, caller) {
    const targetId = cleanId(args.session_id, 'session_id')
    if (args.confirm !== true) {
      throw new ToolArgsError(['delete is permanent; pass confirm: true to acknowledge the removal'])
    }
    if (targetId === caller.id) {
      throw new Error('cannot delete the calling Session itself')
    }
    const result = await deleteSessionById(targetId)
    return { action: 'delete', session_id: targetId, ...result }
  }

  async function listAction(args, exec) {
    const limit = args.limit === undefined ? DEFAULT_LIST_LIMIT : args.limit
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) {
      throw new ToolArgsError([`limit must be an integer between 1 and ${MAX_LIST_LIMIT}`])
    }
    const includeSide = args.include_side !== false
    const archived = new Set(ctx.workspaceRegistry.archivedSessionIds)
    const listed = await ctx.sessionController.list({}, exec.signal)
    const items = listed.items
      .filter(item => item.origin !== 'subagent' && !archived.has(item.sessionId) && (includeSide || item.origin !== 'side'))
      .slice(0, limit)
      .map((item) => {
        const title = titleOf(ctx, ctx.sessions.get(item.sessionId))
        return {
          session_id: item.sessionId,
          ...(title === undefined ? {} : { title }),
          origin: item.origin ?? 'ordinary',
          running: item.running === true,
          blank: item.blank === true,
          ...(item.parentSessionId === undefined ? {} : { parent_session_id: item.parentSessionId }),
          ...(item.cwd === undefined ? {} : { cwd: item.cwd }),
          updated_at: item.updatedAt,
        }
      })
    return { action: 'list', sessions: items }
  }

  async function statusAction(args, exec, caller) {
    const ids = readIds(args.session_ids, 'session_ids', args.session_id === undefined ? caller.id : cleanId(args.session_id, 'session_id'))
    const sessions = []
    for (const id of ids) {
      if (exec.signal.aborted) throw exec.signal.reason ?? new Error('aborted')
      sessions.push(await inspectSession(ctx, id, tasks))
    }
    return { action: 'status', sessions }
  }

  async function waitAction(args, exec) {
    const ids = readIds(args.session_ids, 'session_ids')
    if (ids.length === 0) {
      throw new ToolArgsError(['wait requires session_ids with at least one session id'])
    }
    const timeoutMs = args.timeout_ms === undefined ? DEFAULT_WAIT_MS : args.timeout_ms
    if (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_WAIT_MS) {
      throw new ToolArgsError([`timeout_ms must be an integer from 0 to ${MAX_WAIT_MS}`])
    }
    const deadline = Date.now() + timeoutMs
    let sessions = []
    while (true) {
      exec.signal.throwIfAborted()
      sessions = []
      for (const id of ids) {
        const tracked = tasks.get(id)
        const agent = ctx.agents.get(id)
        if (tracked !== undefined && agent !== undefined && agent.status !== 'idle') {
          // A busy tracked session cannot be complete. Skip the event-log read
          // until it settles or reaches the timeout.
          sessions.push({ session_id: id, exists: true, running: true, task_done: false, complete: false })
        } else {
          sessions.push(await inspectSession(ctx, id, tasks))
        }
      }
      const missing = sessions.find(item => item.exists === false)
      if (missing !== undefined) {
        throw new Error(`session "${missing.session_id}" could not be inspected: ${missing.error}`)
      }
      if (sessions.every(item => item.complete)) {
        return { action: 'wait', timed_out: false, sessions }
      }
      const remaining = deadline - Date.now()
      if (remaining <= 0 || exec.signal.aborted) {
        // Enrich a timed-out result with the latest answer/status for busy rows.
        const detailed = []
        for (const item of sessions) {
          if (item.running === true && item.task_done === false) detailed.push(await inspectSession(ctx, item.session_id, tasks))
          else detailed.push(item)
        }
        return { action: 'wait', timed_out: true, sessions: detailed }
      }
      await sleep(Math.min(250, remaining), exec.signal)
    }
  }

  ctx.tools.register({
    name: 'byplay',
    host: 'independent',
    description: 'Create, branch, message, monitor, promote, and permanently delete ordinary user-facing DSH sessions. Use it when the user wants the agent itself to start parallel work in independent visible sessions or in a right-sidebar side branch. Sidebar branches are temporary by default (archived after a DSH restart) until promoted to an ordinary listed Session. Subagent delegation is separate: keep using the official subagent and workflow tools for subagents. Forked branches inherit the source Session current agent preset, model selection and permission preset. A created Session is independent: it never inherits the caller agent preset or permission preset, but it inherits the caller current model selection when available. Before create, unless the user already explicitly chose them, call action "list_presets" and use ask_user_question so the user can choose the agent preset and permission preset; pass the chosen values as agent_preset and permission_preset (omit a value only when the user has no preference or no options exist). Inside a sidebar side conversation, when the user asks to report results back to the main Session, or a delegated task explicitly asks for a report, finish the substantive work and call reply_to_parent once with the final result. reply_to_parent is an explicit one-way report to the parent Session and never runs automatically; do not use it for acknowledgements or repeated chat, and do not auto-reply to a report you receive.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ACTIONS,
          description: 'create: new independent listed session (optional initial prompt); preset and permission are explicit user-chosen values, model selection is inherited from the caller. fork: branch a session, by default into the right sidebar as a temporary origin=side conversation; inherits the source Session current agent preset, model and permission preset. send: deliver a message to an existing ordinary session. reply_to_parent: for a sidebar side conversation only, explicitly send one one-way report to its parent main Session (no session_id needed, never automatic). list: discover ordinary sessions. list_presets: list the agent presets and permission presets selectable for create, so the agent can let the user choose. status: inspect current state and latest answer. wait: wait until tracked tasks settle or timeout. promote: convert a temporary side conversation into a new ordinary listed Session (archives the side conversation) and keep its current settings. delete: permanently delete a Session (requires confirm: true; an Agent loaded after this plugin generation with a captured AgentHandle, or a loaded Session whose Agent is already gone with a captured SessionStore detach capability, is released and removed immediately; a Session or Agent loaded before this plugin generation is archived now and physically removed on the next DSH start, with pending_reason explaining why).',
        },
        session_id: {
          type: 'string',
          description: 'Target session for send, source session for fork (default: current session), single target for status, the side conversation for promote, or the Session for delete. Required for send, promote, and delete. Not used by reply_to_parent, which always targets the calling side conversation\'s parent.',
        },
        session_ids: {
          type: 'array',
          items: { type: 'string' },
          description: `Up to ${MAX_IDS} target session ids for status or wait.`,
        },
        prompt: {
          type: 'string',
          description: 'Task text to deliver as an attributed agent-message. Optional for create/fork (omit to create an idle session); required for send and reply_to_parent. For reply_to_parent, pass the final result or report for the main Session. Delivery is a fire-and-forget inbox acceptance, not a reply.',
        },
        title: {
          type: 'string',
          description: 'Optional nonblank title for create or fork.',
        },
        sidebar: {
          type: 'boolean',
          description: 'For fork: true (default) creates an origin=side conversation that opens in the right sidebar when its source is on screen; false creates an ordinary listed fork.',
        },
        at_seq: {
          type: 'integer',
          minimum: 0,
          description: 'For fork: optional inclusive source event sequence boundary. Omit to fork at the latest completed turn.',
        },
        agent_preset: {
          type: 'string',
          description: 'For create: agent preset id chosen by the user (see action "list_presets"). Never copy the caller preset as a substitute for asking the user. Omit only when the user has no preference, in which case the deployment default is used.',
        },
        permission_preset: {
          type: 'string',
          description: 'For create: permission preset name chosen by the user (see action "list_presets"). It is never inherited from the caller. Omit only when the user has no preference, in which case the deployment default applies.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_LIST_LIMIT,
          description: `For list: maximum rows, 1..${MAX_LIST_LIMIT} (default ${DEFAULT_LIST_LIMIT}).`,
        },
        include_side: {
          type: 'boolean',
          description: 'For list: include origin=side right-sidebar branches (default true).',
        },
        timeout_ms: {
          type: 'integer',
          minimum: 0,
          maximum: MAX_WAIT_MS,
          description: `For wait: maximum wait in milliseconds, 0..${MAX_WAIT_MS} (default ${DEFAULT_WAIT_MS}). A timeout returns timed_out=true with session statuses instead of an error.`,
        },
        confirm: {
          type: 'boolean',
          description: 'For delete: must be true to acknowledge that the Session is permanently removed and cannot be recovered.',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: TEXT_OUTPUT,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      if (args === null || typeof args !== 'object' || Array.isArray(args)) {
        throw new ToolArgsError(['arguments must be an object'])
      }
      if (!ACTIONS.includes(args.action)) {
        throw new ToolArgsError([`action must be one of: ${ACTIONS.join(', ')}`])
      }
      const caller = requireCaller(exec)
      let value
      switch (args.action) {
        case 'create': value = await createAction(args, exec, caller); break
        case 'fork': value = await forkAction(args, exec, caller); break
        case 'send': value = await sendAction(args, exec, caller); break
        case 'list': value = await listAction(args, exec); break
        case 'status': value = await statusAction(args, exec, caller); break
        case 'wait': value = await waitAction(args, exec); break
        case 'promote': value = await promoteAction(args); break
        case 'delete': value = await deleteAction(args, exec, caller); break
        case 'list_presets': value = await listPresetsAction(); break
        case 'reply_to_parent': value = await replyToParentAction(args, exec, caller); break
        default: throw new ToolArgsError([`unsupported action "${args.action}"`])
      }
      return JSON.stringify(value, null, 2)
    },
  })

  // Browser half → Host physical deletion. The route rides DSH's authenticated
  // connection carrier (same pattern as other bundled plugins' local APIs).
  ctx.inject?.(['connection'], (scope) => {
    const connection = scope.connection ?? scope.get?.('connection')
    if (connection === undefined || typeof connection.fetch?.register !== 'function') return
    const failure = (code, message, status = 200) => Response.json(
      { ok: false, error: { code, message } },
      { status },
    )
    scope.effect(() => connection.fetch.register({
      path: '/api/dsh-byplay/delete',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const contentType = (request.headers.get('content-type') ?? '').split(';', 1)[0].trim().toLowerCase()
          if (contentType !== 'application/json') {
            return new Response('content type must be application/json', { status: 415 })
          }
          let payload
          try {
            payload = await request.json()
          } catch {
            return failure('bad-request', 'body is not JSON', 400)
          }
          if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
            return failure('bad-request', 'payload must be an object', 400)
          }
          const id = typeof payload.sessionId === 'string' ? payload.sessionId.trim() : ''
          if (id === '' || id.length > 200) {
            return failure('bad-request', 'sessionId must be a non-empty string', 400)
          }
          const value = await deleteSessionById(id)
          return Response.json({ ok: true, value })
        } catch (error) {
          return failure('delete-failed', errorText(error))
        }
      },
    }), 'byplay: delete route')

    scope.effect(() => connection.fetch.register({
      path: '/api/dsh-byplay/sync-branch',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const contentType = (request.headers.get('content-type') ?? '').split(';', 1)[0].trim().toLowerCase()
          if (contentType !== 'application/json') {
            return new Response('content type must be application/json', { status: 415 })
          }
          let payload
          try {
            payload = await request.json()
          } catch {
            return failure('bad-request', 'body is not JSON', 400)
          }
          if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
            return failure('bad-request', 'payload must be an object', 400)
          }
          const sourceId = typeof payload.sourceId === 'string' ? payload.sourceId.trim() : ''
          const childId = typeof payload.childId === 'string' ? payload.childId.trim() : ''
          if (sourceId === '' || sourceId.length > 200 || childId === '' || childId.length > 200) {
            return failure('bad-request', 'sourceId and childId must be non-empty strings of at most 200 characters', 400)
          }
          if (sourceId === childId) {
            return failure('bad-request', 'sourceId and childId must name different Sessions', 400)
          }
          let target
          try {
            target = ctx.agents.get(childId)
          } catch { /* handled below */ }
          if (target === undefined) {
            return failure('sync-failed', `forked Session "${childId}" is not live; its settings were not synchronized`)
          }
          const snapshot = await readSessionSettings(ctx, sourceId, new AbortController().signal)
          const inherited = await applySessionSettings(ctx, childId, snapshot)
          return Response.json({ ok: true, value: inherited })
        } catch (error) {
          return failure('sync-failed', errorText(error))
        }
      },
    }), 'byplay: branch settings route')
  })
}
