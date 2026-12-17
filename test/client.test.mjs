import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

function loadClient(extra = {}, requireExtras = {}) {
  const code = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  let loaded
  const sandbox = {
    window: { __ModuleLoader__: { load(module) { loaded = module } } },
    console, URL, setTimeout, clearTimeout, AbortController, structuredClone, TextEncoder, TextDecoder,
    ...extra,
  }
  sandbox.globalThis = sandbox
  vm.runInNewContext(code, sandbox, { filename: 'dsh-byplay/client.js' })
  assert.equal(loaded?.id, 'dsh-byplay')
  const React = {
    Fragment: 'Fragment',
    createElement(type, props, ...children) { return { type, props, children } },
    useState(value) { return [value, () => {}] },
    useCallback(fn) { return fn },
    useEffect() {},
    useSyncExternalStore(subscribe, getSnapshot) { return getSnapshot() },
  }
  return loaded.factory((id) => {
    if (id === 'react') return React
    if (Object.prototype.hasOwnProperty.call(requireExtras, id)) return requireExtras[id]
    throw new Error(`unexpected require(${id})`)
  })
}

function applyHarness(overrides = {}) {
  const mod = loadClient(overrides.sandbox, overrides.requireExtras)
  const slots = []
  const providers = []
  const tabs = []
  const retained = []
  const released = []
  let open
  const defaultList = { phase: 'pending', byId: {}, ids: [] }
  const ctx = {
    locale: { register: () => () => {}, bind: () => key => key },
    resources: { register(provider) { providers.push(provider); return () => {} } },
    sidebarRightTabs: { register(definition) { tabs.push(definition); return () => {} } },
    sidebarRight: {
      openResource(...args) { open = args },
      close() {},
      mounted: { getSnapshot: () => overrides.mounted },
    },
    slots: {
      inject(_name, callback) { return callback() },
      register(options, component) { slots.push({ options, component }); return () => {} },
    },
    sessions: {
      list: overrides.list ?? {
        getSnapshot: () => defaultList,
        subscribe: () => () => {},
      },
      retain(id, options) {
        retained.push({ id, options })
        return { sessionId: id, release() { released.push(id) } }
      },
      ...(overrides.binding === undefined ? {} : { binding: overrides.binding }),
      async fork(options) {
        if (typeof overrides.fork === 'function') return overrides.fork(options)
        return 'child'
      },
    },
    uiWorkspace: { openWorkspace() {}, openSession() {} },
    effect(fn) { fn() },
  }
  if (overrides.workspaces !== undefined) {
    ctx.get = name => (name === 'workspaces' ? overrides.workspaces : undefined)
  }
  mod.apply(ctx)
  return { mod, slots, providers, tabs, retained, released, getOpen: () => open }
}

test('client registers the sidebar tab, guide, turn action, delete menu and embedded conversation slots', () => {
  const h = applyHarness()
  assert.deepEqual(Array.from(h.mod.inject), ['sessions', 'resources', 'sidebarRight', 'sidebarRightTabs', 'slots', 'locale', 'uiWorkspace'])
  assert.equal(h.providers[0].protocol, 'byplay')
  assert.equal(h.tabs[0].kind, 'byplay')
  assert.equal(h.tabs[0].guide[0].order, 0)
  const names = h.slots.map(slot => slot.options.name)
  assert.ok(names.includes('sidebar.right.pane.tab'))
  assert.ok(names.includes('sidebar.right.tab.guide.entry'))
  assert.ok(names.includes('byplay.conversation'))
  assert.ok(names.includes('conversation.chat.turnTail'))
  assert.ok(names.includes('sidebar.workspaces.session.menu.item'))
  assert.ok(names.includes('conversation.session.header.actions'))
  const tabBody = h.slots.find(slot => slot.options.name === 'sidebar.right.pane.tab')
  assert.ok(tabBody.options.children['byplay.conversation'])
  const menu = h.slots.find(slot => slot.options.name === 'sidebar.workspaces.session.menu.item')
  assert.equal(menu.options.id, 'dsh-byplay-delete')
  assert.equal(typeof menu.options.inject().deleteSession, 'function')
})

test('right-sidebar resource retains the conversation facet and releases on abort', async () => {
  const h = applyHarness()
  const provider = h.providers[0]
  const controller = new AbortController()
  const stream = provider.open('dsh-resource://byplay/session/session-abc', { signal: controller.signal })
  const first = await stream.next()
  assert.equal(first.done, false)
  assert.equal(first.value.ok, true)
  assert.equal(first.value.value.sessionId, 'session-abc')
  assert.equal(first.value.value.reference.sessionId, 'session-abc')
  assert.equal(h.retained.length, 1)
  assert.equal(h.retained[0].id, 'session-abc')
  assert.equal(h.retained[0].options.source, 'byplay')
  assert.equal(h.retained[0].options.facets.conversation, true)
  assert.equal(h.retained[0].options.signal, controller.signal)
  assert.deepEqual(h.released, [])
  controller.abort()
  const end = await stream.next()
  assert.equal(end.done, true)
  assert.deepEqual(h.released, ['session-abc'])
})

test('right-sidebar resource rejects malformed addresses', async () => {
  const h = applyHarness()
  const provider = h.providers[0]
  const controller = new AbortController()
  const stream = provider.open('dsh-resource://something-else/session/x', { signal: controller.signal })
  await assert.rejects(() => stream.next(), /invalid resource address/)
})

test('archived side branches are not hydrated into the recent-branch guide and are pruned on archive', () => {
  const listState = {
    phase: 'ready',
    ids: ['side-old', 'side-new'],
    byId: {
      'side-old': { id: 'side-old', origin: 'side', parentId: 'main', displayTitle: 'Old', updatedAt: 1 },
      'side-new': { id: 'side-new', origin: 'side', parentId: 'main', displayTitle: 'New', updatedAt: 2 },
    },
  }
  let archivedIds = ['side-old']
  const listeners = new Set()
  const workspaces = {
    list: {
      getSnapshot: () => ({ archivedSessionIds: archivedIds }),
      subscribe(listener) {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
  }
  const h = applyHarness({
    list: { getSnapshot: () => listState, subscribe: () => () => {} },
    workspaces,
  })
  const guide = h.slots.find(slot => slot.options.name === 'sidebar.right.tab.guide.entry')
  const injected = guide.options.inject('main')
  assert.deepEqual(Array.from(injected.getBranchSnapshot().map(entry => entry.sessionId)), ['side-new'])

  archivedIds = ['side-old', 'side-new']
  for (const listener of listeners) listener()
  assert.deepEqual(Array.from(injected.getBranchSnapshot().map(entry => entry.sessionId)), [])
})

test('deleteSession posts to the authenticated Host route and refuses deleting the on-screen Session', async () => {
  const calls = []
  const fetchMock = async (url, init) => {
    calls.push({ url, init })
    return { ok: true, status: 200, async json() { return { ok: true, value: { deleted: true, pending: false } } } }
  }
  const h = applyHarness({ sandbox: { fetch: fetchMock } })
  const menu = h.slots.find(slot => slot.options.name === 'sidebar.workspaces.session.menu.item')
  const result = await menu.options.inject().deleteSession('session-abc')
  assert.equal(result.deleted, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, './api/dsh-byplay/delete')
  assert.equal(calls[0].init.method, 'POST')
  assert.deepEqual(JSON.parse(calls[0].init.body), { sessionId: 'session-abc' })

  const onScreen = applyHarness({ mounted: 'session-abc' })
  const menu2 = onScreen.slots.find(slot => slot.options.name === 'sidebar.workspaces.session.menu.item')
  await assert.rejects(
    () => menu2.options.inject().deleteSession('session-abc'),
    error => error.code === 'current-session',
  )
})

test('the permanent-delete menu row uses the shared MenuItemButton with a leading trash icon and danger styling', () => {
  const MenuItemButton = function MenuItemButton() {}
  const IconTrashOutlineRegular = function IconTrashOutlineRegular() {}
  const h = applyHarness({
    requireExtras: {
      '@deepseek-ai/dsh-client-ui-primitives': { MenuItemButton, IconTrashOutlineRegular },
    },
  })
  const menu = h.slots.find(slot => slot.options.name === 'sidebar.workspaces.session.menu.item')
  const element = menu.component({
    sessionId: 'session-abc',
    displayTitle: 'Example',
    useMenuOpenState: () => [true, () => {}],
    deleteSession: async () => {},
    t: key => key,
  })
  assert.equal(element.type, MenuItemButton)
  assert.equal(element.props.danger, true)
  assert.equal(element.props.icon.type, IconTrashOutlineRegular)
  assert.deepEqual(element.children, ['menu.delete'])
})

test('side-chat entries stay reachable (header + guide) and a mid-first-turn Session can be forked', async () => {
  const forkCalls = []
  const syncCalls = []
  const listSnapshot = {
    phase: 'ready',
    ids: ['main'],
    byId: { main: { id: 'main', displayTitle: 'Main', blank: false, origin: undefined } },
  }
  const entries = [{ type: 'event', event: { type: 'turn/start', seq: 7 } }]
  const h = applyHarness({
    sandbox: {
      fetch: async (url, init) => {
        syncCalls.push({ url, init })
        return {
          ok: true,
          status: 200,
          async json() { return { ok: true, value: { applied: { agentPreset: 'csharp', model: { provider: 'p', model: 'm' }, permissionPreset: 'danger-full-access' }, warnings: [] } } },
        }
      },
    },
    list: { getSnapshot: () => listSnapshot, subscribe: () => () => {} },
    binding: () => ({ eventSource: { getSnapshot: () => ({ entries }) } }),
    fork: async (options) => { forkCalls.push(options); return 'side-child' },
  })
  const header = h.slots.find(slot => slot.options.name === 'conversation.session.header.actions')
  assert.ok(header)
  const headerInjected = header.options.inject()
  assert.equal(headerInjected.canStartSide('main'), true)
  const childId = await headerInjected.startSideSession('main')
  assert.equal(childId, 'side-child')
  assert.deepEqual(JSON.parse(JSON.stringify(forkCalls[0])), {
    sessionId: 'main', increaseTitle: false, origin: 'side', atSeq: 7,
  })
  assert.equal(syncCalls.length, 1)
  assert.equal(syncCalls[0].url, './api/dsh-byplay/sync-branch')
  assert.equal(syncCalls[0].init.method, 'POST')
  assert.deepEqual(JSON.parse(syncCalls[0].init.body), { sourceId: 'main', childId: 'side-child' })
  assert.equal(h.getOpen()[0], 'dsh-resource://byplay/session/side-child')

  const guide = h.slots.find(slot => slot.options.name === 'sidebar.right.tab.guide.entry')
  const guideInjected = guide.options.inject('main')
  assert.equal(guideInjected.canForkNow(), true)
  entries.length = 0
  assert.equal(headerInjected.canStartSide('main'), false)
  assert.equal(guideInjected.canForkNow(), false)
})
