import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply, installAgentHandleCapture, startupSettled } from '../index.js'

function harness(options = {}) {
  const ops = []
  const sessions = new Map()
  const agents = new Map()
  let seq = 1
  const home = options.home ?? fs.mkdtempSync(path.join(os.tmpdir(), 'byp-test-'))
  process.env.DSH_HOME = home
  const archived = options.archived === undefined ? [] : [...options.archived]
  const listed = options.listed === undefined ? [] : [...options.listed]
  const events = []
  const extraServices = {}
  const workspace = {
    id: 'workspace-1',
    path: 'D:\\work',
    sessionIds: options.workspaceSessions === undefined ? ['caller'] : [...options.workspaceSessions],
    async detachSession(sessionId) {
      ops.push({ op: 'detachSession', sessionId })
      this.sessionIds = this.sessionIds.filter(id => id !== sessionId)
    },
  }
  const caller = {
    id: 'caller',
    session: { id: 'caller', header: { cwd: 'D:\\work' }, seq: 10 },
  }
  agents.set('caller', caller)
  sessions.set('caller', caller.session)
  function makeTarget(id, origin) {
    const session = {
      id,
      header: { cwd: 'D:\\work', ...(origin === undefined ? {} : { origin }) },
      seq: 1,
      async readEvents() { return [] },
    }
    const agent = {
      id,
      status: 'idle',
      session,
      steer(message) { ops.push({ op: 'steer', id, message }) },
    }
    sessions.set(id, session)
    agents.set(id, agent)
    return agent
  }
  const sessionController = {
    async create(request) {
      ops.push({ op: 'create', request: structuredClone(request) })
      const id = `created-${seq++}`
      makeTarget(id)
      return { sessionId: id, agentPreset: 'standard' }
    },
    async rename(request) {
      ops.push({ op: 'rename', request: structuredClone(request) })
      return { title: request.title, seq: 1 }
    },
    async fork(request) {
      ops.push({ op: 'fork', request: structuredClone(request) })
      const id = `forked-${seq++}`
      makeTarget(id, request.origin)
      return { sessionId: id }
    },
    async resolveAgent(id) {
      const agent = agents.get(id)
      if (agent !== undefined) return { agent }
      return { error: { code: 'session/not-found', message: `missing ${id}` } }
    },
    async list() {
      return { items: listed.map(item => ({ ...item })) }
    },
  }
  const permissionPresets = {
    names: ['workspace-write', 'danger-full-access'],
    current(session) { return session === caller.session ? 'danger-full-access' : 'workspace-write' },
    setPreset(request) {
      ops.push({ op: 'setPreset', request: structuredClone(request) })
      return { currentValue: request.preset }
    },
  }
  const workspaceRegistry = {
    archivedSessionIds: archived,
    list: () => [workspace],
    async archiveSession(sessionId, archiveOptions) {
      ops.push({ op: 'archiveSession', sessionId, options: archiveOptions })
      if (!archived.includes(sessionId)) archived.push(sessionId)
    },
    async unarchiveSession(sessionId) {
      ops.push({ op: 'unarchiveSession', sessionId })
      const index = archived.indexOf(sessionId)
      if (index >= 0) archived.splice(index, 1)
    },
    async unpinSession(sessionId) {
      ops.push({ op: 'unpinSession', sessionId })
    },
  }
  let tool
  const ctx = {
    tools: { register(definition) { tool = definition } },
    sessions: { get: id => sessions.get(id) },
    agents: { get: id => agents.get(id) },
    sessionController,
    workspaceRegistry,
    effect(fn) { fn() },
    logger: { warn() {}, info() {} },
    emit(name, ...args) { events.push({ name, args }) },
    get(name) {
      if (name === 'permissionPresets') return permissionPresets
      if (name === 'sessionProjections') return { getProjections: () => ({ values: { title: 'Example title' } }) }
      return extraServices[name]
    },
  }
  apply(ctx)
  assert.equal(typeof tool?.execute, 'function')
  const signal = new AbortController().signal
  const h = {
    tool, ops, sessions, agents, caller, signal, ctx, home, workspace, workspaceRegistry, archived, listed, events,
    extra: extraServices,
    exec: { agent: caller, signal },
    async call(args) {
      return JSON.parse(await tool.execute(args, { agent: caller, signal }))
    },
  }
  listed.push(...(options.initialListed ?? []))
  return h
}

function makeArtifacts(home, id, origin) {
  const logDir = path.join(home, 'sessions', 'slug', id)
  fs.mkdirSync(logDir, { recursive: true })
  const logFile = path.join(logDir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(logFile, 'stub')
  const cacheDir = path.join(home, 'storages', 'session_projcache', 'sessions')
  fs.mkdirSync(cacheDir, { recursive: true })
  const cacheFile = path.join(cacheDir, `${id}.json`)
  fs.writeFileSync(cacheFile, JSON.stringify({ origin }))
  return { logDir, logFile, cacheDir, cacheFile }
}

test('registers one model-facing tool with a strict schema', () => {
  const h = harness()
  assert.equal(h.tool.name, 'byplay')
  assert.equal(h.tool.host, 'independent')
  assert.deepEqual(h.tool.parameters.required, ['action'])
  assert.deepEqual(h.tool.parameters.properties.action.enum, ['create', 'fork', 'send', 'list', 'status', 'wait', 'promote', 'delete'])
  assert.equal(h.tool.parameters.additionalProperties, false)
  assert.equal(h.tool.parameters.properties.confirm.type, 'boolean')
})

test('create joins caller workspace, applies native permission preset, and delivers an attributed frozen message', async () => {
  const h = harness()
  const result = await h.call({ action: 'create', title: 'Child title', prompt: 'Do the work' })
  assert.equal(result.action, 'create')
  assert.equal(result.session_id, 'created-1')
  assert.equal(result.listed_in_sidebar, true)
  assert.equal(result.title, 'Child title')
  assert.equal(result.inherited_permission_preset, 'danger-full-access')
  assert.equal(result.permission_inherited, true)
  assert.equal(result.permission_preset, 'danger-full-access')
  assert.equal('permission_warning' in result, false)
  assert.equal(result.message_accepted, true)

  const create = h.ops.find(item => item.op === 'create')
  assert.deepEqual(create.request, { workspaceId: 'workspace-1' })
  assert.deepEqual(h.ops.find(item => item.op === 'setPreset').request, {
    sessionId: 'created-1', preset: 'danger-full-access',
  })
  const steer = h.ops.find(item => item.op === 'steer')
  assert.equal(steer.id, 'created-1')
  assert.equal(Object.isFrozen(steer.message), true)
  assert.equal(Object.isFrozen(steer.message.content[0]), true)
  assert.equal(steer.message.role, 'user')
  assert.equal(steer.message.source.kind, 'agent-message')
  assert.equal(steer.message.source.form, 'relay')
  assert.equal(steer.message.source.senderSessionId, 'caller')
  assert.match(steer.message.content[0].text, /^Session caller sent a message:/)
})

test('fork defaults to an origin=side branch and accepts an initial task', async () => {
  const h = harness()
  const result = await h.call({ action: 'fork', title: 'Branch', prompt: 'Reply briefly' })
  assert.equal(result.action, 'fork')
  assert.equal(result.parent_session_id, 'caller')
  assert.equal(result.origin, 'side')
  assert.equal(result.listed_in_sidebar, false)
  assert.equal(result.message_accepted, true)
  assert.deepEqual(h.ops.find(item => item.op === 'fork').request, { sessionId: 'caller', origin: 'side' })
  assert.equal(h.ops.find(item => item.op === 'steer').id, result.session_id)
})

test('fork sidebar=false creates an ordinary listed fork without origin', async () => {
  const h = harness()
  const result = await h.call({ action: 'fork', sidebar: false, session_id: 'caller' })
  assert.equal(result.origin, 'ordinary')
  assert.equal(result.listed_in_sidebar, true)
  assert.equal('message_accepted' in result, false)
  assert.deepEqual(h.ops.find(item => item.op === 'fork').request, { sessionId: 'caller' })
})

test('send rejects self, missing sessions, and subagent callers', async () => {
  const h = harness()
  await assert.rejects(() => h.call({ action: 'send', session_id: 'caller', prompt: 'hello' }), /calling Session itself/)
  await assert.rejects(() => h.call({ action: 'send', session_id: 'missing', prompt: 'hello' }), /session\/not-found/)
  const subagent = { id: 'sub', session: { id: 'sub', header: { origin: 'subagent' }, seq: 1 } }
  await assert.rejects(
    () => h.tool.execute({ action: 'list' }, { agent: subagent, signal: h.signal }),
    /inside a subagent keep using the shipped subagent tools/,
  )
})

test('invalid arguments are rejected with a clear message', async () => {
  const h = harness()
  await assert.rejects(() => h.call({ action: 'send', session_id: 'caller' }), /prompt must contain non-whitespace text/)
  await assert.rejects(() => h.call({ action: 'wait' }), /wait requires session_ids/)
  await assert.rejects(() => h.call({ action: 'create', title: '   ' }), /title must contain non-whitespace text/)
  await assert.rejects(() => h.call({ action: 'fork', at_seq: -1 }), /at_seq must be a non-negative safe integer/)
})

test('promote forks an ordinary listed Session without origin and archives the side Session', async () => {
  const h = harness()
  const side = { id: 'side-1', header: { cwd: 'D:\\work', origin: 'side' }, seq: 1, async readEvents() { return [] } }
  h.sessions.set('side-1', side)
  h.agents.set('side-1', { id: 'side-1', status: 'idle', session: side, steer() {} })
  h.listed.push({ sessionId: 'side-1', origin: 'side', running: false, updatedAt: 1 })

  const result = await h.call({ action: 'promote', session_id: 'side-1' })
  assert.equal(result.action, 'promote')
  assert.equal(result.promoted_from, 'side-1')
  assert.equal(result.origin, 'ordinary')
  assert.equal(result.listed_in_sidebar, true)
  assert.equal(result.side_archived, true)
  assert.notEqual(result.session_id, 'side-1')
  assert.equal(result.title, 'Example title')
  const fork = h.ops.find(item => item.op === 'fork')
  assert.deepEqual(fork.request, { sessionId: 'side-1' })
  assert.equal('origin' in fork.request, false)
  assert.ok(h.ops.some(item => item.op === 'archiveSession' && item.sessionId === 'side-1'))
  assert.equal(h.archived.includes('side-1'), true)

  h.listed.push({ sessionId: 'ordinary-1', origin: undefined, running: false, updatedAt: 1 })
  await assert.rejects(() => h.call({ action: 'promote', session_id: 'ordinary-1' }), /not a side conversation/)
  h.listed.push({ sessionId: 'busy-side', origin: 'side', running: true, updatedAt: 1 })
  await assert.rejects(() => h.call({ action: 'promote', session_id: 'busy-side' }), /is running; wait for its current turn/)
})

test('startup archives only side Sessions that existed before this Host generation', async () => {
  const h = harness()
  h.listed.push(
    { sessionId: 'old-side', origin: 'side', running: false, updatedAt: 1 },
    { sessionId: 'fresh-side', origin: 'side', running: false, updatedAt: Date.now() + 60_000 },
    { sessionId: 'old-ordinary', origin: undefined, running: false, updatedAt: 1 },
    { sessionId: 'old-subagent', origin: 'subagent', running: false, updatedAt: 1 },
  )
  await startupSettled(h.ctx)
  const archivedIds = h.ops.filter(item => item.op === 'archiveSession').map(item => item.sessionId)
  assert.deepEqual(archivedIds, ['old-side'])
  assert.equal(h.archived.includes('old-side'), true)
})

test('delete requires an explicit confirm and refuses the calling Session', async () => {
  const h = harness()
  await assert.rejects(() => h.call({ action: 'delete', session_id: 'cold-1' }), /confirm: true/)
  await assert.rejects(() => h.call({ action: 'delete', session_id: 'caller', confirm: true }), /calling Session itself/)
  await assert.rejects(() => h.call({ action: 'delete', session_id: 'missing', confirm: true }), /was not found/)
})

test('delete permanently removes a cold Session log, cache, workspace membership and announces removal', async () => {
  const h = harness({ archived: ['cold-1'] })
  const files = makeArtifacts(h.home, 'cold-1')
  fs.writeFileSync(path.join(files.cacheDir, 'other.json'), '{}')
  h.workspace.sessionIds.push('cold-1')
  h.listed.push({ sessionId: 'cold-1', origin: undefined, running: false, updatedAt: 5 })
  h.extra.sessionPersistence = {
    stat: async id => id === 'cold-1' ? { location: { kind: 'jsonl', path: files.logFile } } : undefined,
  }

  const result = await h.call({ action: 'delete', session_id: 'cold-1', confirm: true })
  assert.equal(result.action, 'delete')
  assert.equal(result.deleted, true)
  assert.equal(result.pending, false)
  assert.equal(fs.existsSync(files.logDir), false)
  assert.equal(fs.existsSync(files.cacheFile), false)
  assert.equal(fs.existsSync(path.join(files.cacheDir, 'other.json')), true)
  assert.equal(h.workspace.sessionIds.includes('cold-1'), false)
  assert.equal(h.archived.includes('cold-1'), false)
  assert.ok(h.ops.some(item => item.op === 'detachSession' && item.sessionId === 'cold-1'))
  assert.ok(h.ops.some(item => item.op === 'unpinSession' && item.sessionId === 'cold-1'))
  assert.ok(h.events.some(event => event.name === 'api-session/removed' && event.args[0] === 'cold-1'))
})

test('deleting a loaded Session archives it now and removes its files on the next Host start', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'byp-live-test-'))
  const h = harness({ home })
  const files = makeArtifacts(home, 'live-1')
  h.sessions.set('live-1', { id: 'live-1', header: { cwd: 'D:\\work' }, seq: 1, async readEvents() { return [] } })
  h.agents.set('live-1', { id: 'live-1', status: 'idle', session: h.sessions.get('live-1'), steer() {} })
  h.listed.push({ sessionId: 'live-1', origin: undefined, running: false, updatedAt: 1 })
  h.extra.sessionPersistence = { stat: async () => ({ location: { kind: 'jsonl', path: files.logFile } }) }

  const result = await h.call({ action: 'delete', session_id: 'live-1', confirm: true })
  assert.equal(result.deleted, false)
  assert.equal(result.pending, true)
  assert.equal(result.archived, true)
  assert.equal(h.archived.includes('live-1'), true)
  assert.equal(fs.existsSync(files.logFile), true)
  const stateFile = path.join(home, 'storages', 'dsh-byplay.json')
  assert.deepEqual(JSON.parse(fs.readFileSync(stateFile, 'utf8')).pendingDelete, ['live-1'])

  // A later Host generation starts with the Session no longer loaded.
  const next = harness({ home })
  next.listed.push({ sessionId: 'live-1', origin: undefined, running: false, updatedAt: 1 })
  next.extra.sessionPersistence = { stat: async () => ({ location: { kind: 'jsonl', path: files.logFile } }) }
  await startupSettled(next.ctx)
  assert.equal(fs.existsSync(files.logDir), false)
  assert.equal(fs.existsSync(files.cacheFile), false)
  assert.deepEqual(JSON.parse(fs.readFileSync(stateFile, 'utf8')).pendingDelete, [])
  assert.ok(next.events.some(event => event.name === 'api-session/removed' && event.args[0] === 'live-1'))
})

test('delete refuses a running Session and subagent Sessions', async () => {
  const h = harness()
  h.sessions.set('busy-1', { id: 'busy-1', header: { cwd: 'D:\\work' }, seq: 1, async readEvents() { return [] } })
  h.agents.set('busy-1', { id: 'busy-1', status: 'running', session: h.sessions.get('busy-1'), steer() {} })
  h.listed.push({ sessionId: 'busy-1', origin: undefined, running: true, updatedAt: 1 })
  await assert.rejects(() => h.call({ action: 'delete', session_id: 'busy-1', confirm: true }), /is running; stop its current turn/)
  h.listed.push({ sessionId: 'sub-1', origin: 'subagent', running: false, updatedAt: 1 })
  await assert.rejects(() => h.call({ action: 'delete', session_id: 'sub-1', confirm: true }), /subagent session/)
})

test('a live Session with a captured AgentHandle is released and physically deleted immediately', async () => {
  const h = harness()
  const files = makeArtifacts(h.home, 'captured-1')
  const session = { id: 'captured-1', header: { cwd: 'D:\\work' }, seq: 1, async readEvents() { return [] } }
  h.sessions.set('captured-1', session)
  const agent = { id: 'captured-1', status: 'idle', session, steer() {} }
  h.agents.set('captured-1', agent)
  h.listed.push({ sessionId: 'captured-1', origin: undefined, running: false, updatedAt: 1 })
  h.extra.sessionPersistence = { stat: async () => ({ location: { kind: 'jsonl', path: files.logFile } }) }

  let disposed = false
  const handle = {
    agent,
    async dispose() {
      disposed = true
      h.agents.delete('captured-1')
      h.sessions.delete('captured-1')
    },
  }
  h.ctx.agents.create = async () => handle
  const restore = installAgentHandleCapture(h.ctx)
  const returned = await h.ctx.agents.create({})
  assert.equal(returned, handle)

  const result = await h.call({ action: 'delete', session_id: 'captured-1', confirm: true })
  assert.equal(result.deleted, true)
  assert.equal(result.pending, false)
  assert.equal(result.released_live_agent, true)
  assert.equal(disposed, true)
  assert.equal(fs.existsSync(files.logDir), false)
  assert.equal(fs.existsSync(files.cacheFile), false)
  assert.equal(fs.existsSync(path.join(h.home, 'storages', 'dsh-byplay.json')), false)
  assert.ok(h.events.some(event => event.name === 'api-session/removed' && event.args[0] === 'captured-1'))
  restore()
})
