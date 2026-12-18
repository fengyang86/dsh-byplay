import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply, installAgentHandleCapture, startupSettled } from '../index.js'

function harness(options = {}) {
  const ops = []
  const sessions = new Map()
  // The real SessionStore API used by the plugin: get/list plus enter(), whose
  // returned closure is the only public way to detach a loaded Session.
  sessions.list = () => [...sessions.values()]
  sessions.enter = (session) => {
    if (sessions.has(session.id)) throw new Error(`session "${session.id}" already exists`)
    sessions.set(session.id, session)
    let live = true
    return () => {
      if (!live) return
      live = false
      if (sessions.get(session.id) === session) sessions.delete(session.id)
    }
  }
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
  function makeModel(id, initial) {
    let current = initial === undefined ? undefined : { ...initial }
    return {
      current() { return current === undefined ? undefined : { ...current } },
      select(selection) {
        ops.push({ op: 'modelSelect', id, selection: { ...selection } })
        current = { ...selection }
      },
    }
  }
  const caller = {
    id: 'caller',
    session: { id: 'caller', header: { cwd: 'D:\\work', agentPreset: options.callerPreset ?? 'standard' }, seq: 10 },
    model: makeModel('caller', options.callerModel),
  }
  caller.ctx = { id: 'caller-ctx' }
  agents.set('caller', caller)
  sessions.set('caller', caller.session)
  function makeTarget(id, origin, agentPreset = 'standard', initialModel) {
    const session = {
      id,
      header: { cwd: 'D:\\work', agentPreset, ...(origin === undefined ? {} : { origin }) },
      seq: 1,
      async readEvents() { return [] },
    }
    const agent = {
      id,
      status: 'idle',
      session,
      ctx: { id: `${id}-ctx` },
      model: makeModel(id, initialModel),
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
      const preset = request.agentPreset ?? 'standard'
      makeTarget(id, undefined, preset)
      return { sessionId: id, agentPreset: preset }
    },
    async rename(request) {
      ops.push({ op: 'rename', request: structuredClone(request) })
      return { title: request.title, seq: 1 }
    },
    async fork(request) {
      ops.push({ op: 'fork', request: structuredClone(request) })
      const id = `forked-${seq++}`
      makeTarget(id, request.origin, options.forkPreset ?? 'standard', options.forkModel)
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
  const routes = new Map()
  const connection = {
    fetch: {
      register(definition) {
        routes.set(definition.path, definition)
        return () => { routes.delete(definition.path) }
      },
    },
  }
  const ctx = {
    tools: { register(definition) { tool = definition } },
    sessions,
    agents: { get: id => agents.get(id) },
    sessionController,
    workspaceRegistry,
    effect(fn) { fn() },
    inject(names, callback) {
      if (names.includes('connection')) callback({ connection, get: name => ctx.get(name), effect: fn => fn() })
    },
    logger: { warn() {}, info() {} },
    emit(name, ...args) { events.push({ name, args }) },
    get(name) {
      if (name === 'permissionPresets') return options.permissionPresets ?? permissionPresets
      if (name === 'agentPresets') return options.agentPresets
      if (name === 'sessionProjections') return { getProjections: () => ({ values: { title: 'Example title' } }) }
      return extraServices[name]
    },
  }
  apply(ctx)
  assert.equal(typeof tool?.execute, 'function')
  const signal = new AbortController().signal
  const h = {
    tool, ops, sessions, agents, caller, signal, ctx, home, workspace, workspaceRegistry, archived, listed, events,
    extra: extraServices, routes, permissionPresets, seq: () => seq,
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
  assert.deepEqual(h.tool.parameters.properties.action.enum, ['create', 'fork', 'send', 'list', 'status', 'wait', 'promote', 'delete', 'list_presets', 'reply_to_parent'])
  assert.equal(h.tool.parameters.additionalProperties, false)
  assert.equal(h.tool.parameters.properties.confirm.type, 'boolean')
  assert.equal(h.tool.parameters.properties.agent_preset.type, 'string')
  assert.equal(h.tool.parameters.properties.permission_preset.type, 'string')
  assert.match(h.tool.description, /call action "list_presets" and use ask_user_question/)
  assert.match(h.tool.description, /reply_to_parent is an explicit one-way report/)
})

test('create stays independent: inherits only the caller model, keeps native presets by default, and delivers a frozen message', async () => {
  const callerModel = { provider: 'alibailian', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' }
  const h = harness({ callerModel, callerPreset: 'csharp' })
  const result = await h.call({ action: 'create', title: 'Child title', prompt: 'Do the work' })
  assert.equal(result.action, 'create')
  assert.equal(result.session_id, 'created-1')
  assert.equal(result.listed_in_sidebar, true)
  assert.equal(result.title, 'Child title')
  assert.equal(result.agent_preset, 'standard')
  assert.equal(result.model_inherited, true)
  assert.deepEqual(result.model_selection, { provider: 'alibailian', model: 'deepseek-v4.1-flash', reasoning_effort: 'high' })
  assert.equal(result.permission_preset, 'workspace-write')
  assert.equal('permission_inherited' in result, false)
  assert.equal('inherited_permission_preset' in result, false)
  assert.equal(result.message_accepted, true)

  const create = h.ops.find(item => item.op === 'create')
  assert.deepEqual(create.request, { workspaceId: 'workspace-1' })
  assert.equal(h.ops.some(item => item.op === 'setPreset'), false)
  assert.deepEqual(h.agents.get('created-1').model.current(), callerModel)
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

test('create passes explicit user-chosen agent and permission presets through before dispatching', async () => {
  const h = harness({ callerModel: { provider: 'p', model: 'caller-model' }, callerPreset: 'csharp' })
  const result = await h.call({
    action: 'create', agent_preset: 'cordis', permission_preset: 'danger-full-access', prompt: 'Go',
  })
  assert.equal(result.agent_preset, 'cordis')
  assert.equal(result.permission_preset, 'danger-full-access')
  assert.equal(result.model_inherited, true)
  assert.deepEqual(h.ops.find(item => item.op === 'create').request, { workspaceId: 'workspace-1', agentPreset: 'cordis' })
  assert.deepEqual(h.ops.find(item => item.op === 'setPreset').request, { sessionId: 'created-1', preset: 'danger-full-access' })
  const order = h.ops.map(item => item.op)
  assert.ok(order.indexOf('modelSelect') < order.indexOf('steer'))
  assert.ok(order.indexOf('setPreset') < order.indexOf('steer'))
})

test('create rejects an unavailable explicit permission preset before creating anything', async () => {
  const h = harness()
  await assert.rejects(
    () => h.call({ action: 'create', permission_preset: 'root-everything', prompt: 'Go' }),
    /permission_preset "root-everything" is not available; available: workspace-write, danger-full-access/,
  )
  assert.equal(h.ops.some(item => item.op === 'create'), false)
})

test('create reports model inheritance fallback when the caller has no readable model selection', async () => {
  const h = harness()
  const result = await h.call({ action: 'create' })
  assert.equal(result.model_inherited, false)
  assert.equal('model_selection' in result, false)
  assert.equal('model_warning' in result, false)
  assert.equal(h.agents.get('created-1').model.current(), undefined)
})

test('list_presets returns selectable agent and permission presets for the user to choose', async () => {
  const agentPresets = {
    defaultId: 'standard',
    async list() {
      return [
        { id: 'standard', name: 'Standard', description: 'Default tools', order: 1 },
        { id: 'csharp', name: 'C#', description: 'C# development', order: 2 },
        { id: 'broken-one', name: 'Broken', broken: 'import failed' },
      ]
    },
  }
  const permissionPresets = {
    names: ['workspace-write', 'danger-full-access', 'auto'],
    catalog() {
      return {
        options: [
          { value: 'workspace-write', name: 'Workspace write', description: 'Ask before widening access' },
          { value: 'danger-full-access', name: 'Full access', description: 'No approval prompts' },
          { value: 'auto', name: 'Auto' },
        ],
        defaultPreset: 'workspace-write',
      }
    },
  }
  const h = harness({ agentPresets, permissionPresets })
  const result = await h.call({ action: 'list_presets' })
  assert.equal(result.action, 'list_presets')
  assert.deepEqual(result.agent_presets, [
    { id: 'standard', name: 'Standard', description: 'Default tools', is_default: true },
    { id: 'csharp', name: 'C#', description: 'C# development', is_default: false },
  ])
  assert.deepEqual(result.permission_presets, [
    { value: 'workspace-write', name: 'Workspace write', description: 'Ask before widening access', is_default: true },
    { value: 'danger-full-access', name: 'Full access', description: 'No approval prompts', is_default: false },
    { value: 'auto', name: 'Auto', is_default: false },
  ])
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

test('fork snapshots the source current settings into the blank child even when native fork copied stale values', async () => {
  const presetSelections = []
  const presetById = new Map([['caller', 'csharp'], ['forked-1', 'standard'], ['forked-2', 'standard']])
  const agentPresets = {
    defaultId: 'standard',
    async list() { return [{ id: 'standard' }, { id: 'csharp' }] },
    presetForSession(session) { return presetById.get(session.id) ?? null },
    composedPreset(ctx) { return ctx?.id === 'caller-ctx' ? 'csharp' : undefined },
    async select(agent, preset) {
      presetSelections.push({ id: agent.id, preset })
      presetById.set(agent.id, preset)
      return preset
    },
  }
  const permission = { child: 'workspace-write' }
  const permissionPresets = {
    names: ['workspace-write', 'danger-full-access'],
    current(session) { return session?.id === 'caller' ? 'danger-full-access' : permission.child },
    setPreset(request) {
      permission.child = request.preset
      return { currentValue: request.preset }
    },
    catalog() {
      return {
        options: [{ value: 'workspace-write', name: 'Workspace write' }, { value: 'danger-full-access', name: 'Full access' }],
        defaultPreset: 'workspace-write',
      }
    },
  }
  const callerModel = { provider: 'alibailian', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' }
  const h = harness({
    agentPresets, permissionPresets, callerModel, callerPreset: 'csharp',
    forkPreset: 'standard', forkModel: { provider: 'other', model: 'stale-model' },
  })

  const result = await h.call({ action: 'fork', prompt: 'Continue in the branch' })
  assert.equal(result.session_id, 'forked-1')
  assert.equal(result.agent_preset, 'csharp')
  assert.equal(result.model_inherited, true)
  assert.deepEqual(result.model_selection, { provider: 'alibailian', model: 'deepseek-v4.1-flash', reasoning_effort: 'high' })
  assert.equal(result.permission_inherited, true)
  assert.equal(result.permission_preset, 'danger-full-access')
  assert.equal('settings_warnings' in result, false)
  assert.deepEqual(presetSelections, [{ id: 'forked-1', preset: 'csharp' }])
  assert.deepEqual(h.agents.get('forked-1').model.current(), callerModel)
  assert.equal(agentPresets.presetForSession(h.sessions.get('forked-1')), 'csharp')
  assert.equal(permissionPresets.current(h.sessions.get('forked-1')), 'danger-full-access')
  const order = h.ops.map(item => item.op)
  assert.ok(order.indexOf('modelSelect') < order.indexOf('steer'))
  assert.ok(order.indexOf('setPreset') < order.indexOf('steer'))
  const modelSelect = h.ops.find(item => item.op === 'modelSelect')
  assert.equal(modelSelect.id, 'forked-1')

  // The browser uses the authenticated Host route after its own fork.
  permission.child = 'workspace-write'
  await h.ctx.sessionController.fork({ sessionId: 'caller', origin: 'side' })
  assert.equal(presetById.get('forked-2'), 'standard')
  const route = h.routes.get('/api/dsh-byplay/sync-branch')
  assert.ok(route)
  const response = await route.fetch(new Request('http://local/api/dsh-byplay/sync-branch', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sourceId: 'caller', childId: 'forked-2' }),
  }))
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.ok, true)
  assert.equal(body.value.applied.agentPreset, 'csharp')
  assert.deepEqual(body.value.applied.model, callerModel)
  assert.equal(body.value.applied.permissionPreset, 'danger-full-access')
  assert.deepEqual(body.value.warnings, [])
  assert.equal(agentPresets.presetForSession(h.sessions.get('forked-2')), 'csharp')
  assert.deepEqual(h.agents.get('forked-2').model.current(), callerModel)
  assert.equal(permissionPresets.current(h.sessions.get('forked-2')), 'danger-full-access')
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

test('reply_to_parent explicitly sends one attributed report only to the side conversation parent', async () => {
  const h = harness()
  const parentSession = { id: 'main', header: { cwd: 'D:\\work' }, seq: 7, async readEvents() { return [] } }
  const parent = {
    id: 'main',
    status: 'idle',
    session: parentSession,
    steer(message) { h.ops.push({ op: 'steer', id: 'main', message }) },
  }
  h.sessions.set('main', parentSession)
  h.agents.set('main', parent)
  h.caller.session.header.origin = 'side'
  h.caller.session.header.parentSession = 'main'

  const result = await h.call({ action: 'reply_to_parent', prompt: 'Final result: 42' })
  assert.equal(result.action, 'reply_to_parent')
  assert.equal(result.parent_session_id, 'main')
  assert.equal(result.message_accepted, true)
  assert.equal(result.task_baseline_seq, 6)
  assert.match(result.note, /one-way report/)

  const steers = h.ops.filter(item => item.op === 'steer')
  assert.equal(steers.length, 1)
  assert.equal(steers[0].id, 'main')
  assert.equal(Object.isFrozen(steers[0].message), true)
  assert.equal(steers[0].message.role, 'user')
  assert.equal(steers[0].message.source.kind, 'agent-message')
  assert.equal(steers[0].message.source.form, 'relay')
  assert.equal(steers[0].message.source.senderSessionId, 'caller')
  assert.match(steers[0].message.content[0].text, /^Session caller sent a message:/)
  assert.equal(steers[0].message.content[1].text, 'Final result: 42')
  assert.equal(h.ops.some(item => item.op === 'steer' && item.id === 'caller'), false)
})

test('reply_to_parent is refused outside a side conversation and when the side has no parent', async () => {
  const h = harness()
  await assert.rejects(
    () => h.call({ action: 'reply_to_parent', prompt: 'report' }),
    /only available inside a sidebar side conversation/,
  )
  h.caller.session.header.origin = 'side'
  await assert.rejects(
    () => h.call({ action: 'reply_to_parent', prompt: 'report' }),
    /has no parent Session to reply to/,
  )
  h.caller.session.header.parentSession = 'missing-parent'
  await assert.rejects(
    () => h.call({ action: 'reply_to_parent', prompt: 'report' }),
    /session\/not-found/,
  )
  await assert.rejects(
    () => h.call({ action: 'reply_to_parent', prompt: '   ' }),
    /prompt must contain non-whitespace text/,
  )
  assert.equal(h.ops.some(item => item.op === 'steer'), false)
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
  assert.equal(result.permission_inherited, true)
  assert.equal(result.permission_preset, 'workspace-write')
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
  assert.equal(result.pending_reason, 'agent-handle-not-captured')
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

test('an idle loaded Session whose Agent is already gone is detached and physically deleted immediately', async () => {
  const h = harness()
  const files = makeArtifacts(h.home, 'orphan-1')
  const session = { id: 'orphan-1', header: { cwd: 'D:\\work' }, seq: 1, async readEvents() { return [] } }
  // Enter after apply so the plugin captured the store's detach capability;
  // no Agent exists for this Session.
  const detach = h.sessions.enter(session)
  assert.equal(h.sessions.get('orphan-1'), session)
  assert.equal(h.agents.get('orphan-1'), undefined)
  h.listed.push({ sessionId: 'orphan-1', origin: undefined, running: false, updatedAt: 1 })
  h.extra.sessionPersistence = { stat: async () => ({ location: { kind: 'jsonl', path: files.logFile } }) }

  const result = await h.call({ action: 'delete', session_id: 'orphan-1', confirm: true })
  assert.equal(result.deleted, true)
  assert.equal(result.pending, false)
  assert.equal(result.released_live_session, true)
  assert.equal('released_live_agent' in result, false)
  assert.equal(h.sessions.get('orphan-1'), undefined)
  assert.equal(fs.existsSync(files.logDir), false)
  assert.equal(fs.existsSync(files.cacheFile), false)
  assert.equal(fs.existsSync(path.join(h.home, 'storages', 'dsh-byplay.json')), false)
  assert.ok(h.events.some(event => event.name === 'api-session/removed' && event.args[0] === 'orphan-1'))
  detach()
})

test('an idle loaded Session entered before this plugin generation falls back to pending deletion', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'byp-orphan-test-'))
  const h = harness({ home })
  const files = makeArtifacts(home, 'orphan-cold-1')
  const session = { id: 'orphan-cold-1', header: { cwd: 'D:\\work' }, seq: 1, async readEvents() { return [] } }
  // Bypass enter(): simulate a Session that was already live before the
  // plugin generation started, so its detach disposer was never captured.
  h.sessions.set('orphan-cold-1', session)
  h.listed.push({ sessionId: 'orphan-cold-1', origin: undefined, running: false, updatedAt: 1 })
  h.extra.sessionPersistence = { stat: async () => ({ location: { kind: 'jsonl', path: files.logFile } }) }

  const result = await h.call({ action: 'delete', session_id: 'orphan-cold-1', confirm: true })
  assert.equal(result.deleted, false)
  assert.equal(result.pending, true)
  assert.equal(result.archived, true)
  assert.equal(result.pending_reason, 'session-detach-not-captured')
  assert.equal(h.sessions.get('orphan-cold-1'), session)
  assert.equal(fs.existsSync(files.logFile), true)
  const stateFile = path.join(home, 'storages', 'dsh-byplay.json')
  assert.deepEqual(JSON.parse(fs.readFileSync(stateFile, 'utf8')).pendingDelete, ['orphan-cold-1'])
})

test('delete refuses a Session whose Agent creation is still in flight', async () => {
  const h = harness()
  const files = makeArtifacts(h.home, 'starting-1')
  h.listed.push({ sessionId: 'starting-1', origin: undefined, running: false, updatedAt: 1 })
  h.extra.sessionPersistence = { stat: async () => ({ location: { kind: 'jsonl', path: files.logFile } }) }
  let finish
  h.ctx.agents.create = () => new Promise(resolve => { finish = resolve })
  const restore = installAgentHandleCapture(h.ctx)
  const creating = h.ctx.agents.create({ sessionId: 'starting-1' })
  const session = { id: 'starting-1', header: { cwd: 'D:\\work' }, seq: 1, async readEvents() { return [] } }
  // The Session is announced while setup of its Agent is still awaiting.
  const detach = h.sessions.enter(session)

  await assert.rejects(
    () => h.call({ action: 'delete', session_id: 'starting-1', confirm: true }),
    /is still starting; wait for its Agent to finish loading/,
  )
  assert.equal(fs.existsSync(files.logDir), true)
  assert.equal(h.sessions.get('starting-1'), session)
  finish({ agent: { id: 'starting-1' } })
  await creating
  restore()
  detach()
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
