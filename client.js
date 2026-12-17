/**
 * dsh-byplay — browser half.
 *
 * A right-sidebar branch is an ordinary DSH fork created with `origin: 'side'`.
 * Its right-sidebar resource retains the Session with the `conversation` facet,
 * which is what lets DSH's own Conversation assembly follow history, streaming
 * replies and new turns for a Session that is not the main view.
 *
 * No plugin-owned tool guard is installed: the branch inherits and follows
 * DSH's native permission presets, approvals and sandbox policy.
 */

window.__ModuleLoader__.load({
  id: 'dsh-byplay',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const Fragment = React.Fragment
    const { useState, useCallback, useSyncExternalStore, useEffect } = React

    // Use DSH's own baseline primitives for the legacy Session-row menu entry
    // so its row, leading icon and danger colors match the shipped menu rows.
    // A stripped test sandbox without the external simply falls back to a
    // plain role=menuitem button.
    let MenuItemButton
    let IconTrashOutlineRegular
    let IconBranchOutlineRegular
    try {
      const primitives = require('@deepseek-ai/dsh-client-ui-primitives') ?? {}
      MenuItemButton = primitives.MenuItemButton
      IconTrashOutlineRegular = primitives.IconTrashOutlineRegular
      IconBranchOutlineRegular = primitives.IconBranchOutlineRegular
    } catch {
      // Baseline primitives are always present in the real Client module loader.
    }

    const NS = 'byplay'
    const PLUGIN_ID = 'dsh-byplay'
    const KIND = 'byplay'
    const PROTOCOL = 'byplay'
    const PREFIX = `dsh-resource://${PROTOCOL}/session/`
    const SURFACE = 'byplay.conversation'
    const STORE_KEY = 'dsh.byplay.branches.v1'
    const HISTORY_LIMIT = 8

    const zh = {
      'tab.title': '侧聊',
      'guide.title': '侧聊 · 侧栏分支',
      'guide.description': '随时从当前会话最新一轮分叉到右侧栏，并行干活或咨询',
      'guide.busy': '正在创建侧栏分支…',
      'guide.noCompletedTurn': '当前会话还没有可分支的内容；先发送一条消息再试',
      'guide.historyTitle': '最近分支',
      'guide.historyDescription': '仅保存在当前浏览器，点击可重新打开',
      'guide.openFailed': '无法打开分支',
      'turn.open': '侧栏分支',
      'turn.opening': '正在分支…',
      'turn.opened': '已打开',
      'turn.failed': '分支失败',
      'turn.hint': '从这一轮分叉到右侧栏；保留到本轮为止的历史和原生权限',
      'turn.reopenHint': '重新打开这一轮创建的分支',
      'header.sideBranch': '侧栏会话',
      'header.busy': '正在开启…',
      'header.hint': '在右侧栏临时开启一个侧栏会话，和主会话并行干活或咨询',
      'branch.fallbackTitle': '侧栏分支',
      'bar.temporary': '临时会话',
      'bar.new': '新建侧栏会话',
      'bar.newing': '正在新建…',
      'bar.newHint': '从当前主会话最新一轮再开一个侧栏会话',
      'bar.temporaryHint': '重启 DSH 后会自动归档；转为普通会话后可长期保留',
      'bar.promote': '转为普通会话',
      'bar.promoting': '正在转正…',
      'bar.delete': '永久删除',
      'bar.confirmDelete': '确认永久删除',
      'bar.cancel': '取消',
      'bar.deleteHint': '会话日志、投影缓存与工作区记录都会被移除，无法恢复；若会话早于当前插件代已在运行中的 DSH 里加载，会先归档并在下次启动 DSH 时完成物理删除。',
      'bar.promoted': '已转为普通会话',
      'bar.runningHint': '当前轮次运行中；完成后再转正或删除',
      'bar.expired': '该侧栏会话已归档，不会再作为临时会话打开',
      'menu.delete': '永久删除会话',
      'menu.confirmText': '确认永久删除该会话？',
      'menu.confirmHint': '会话日志、投影缓存与工作区记录会被移除，且无法恢复。',
      'menu.confirmAction': '永久删除',
      'menu.cancel': '取消',
      'menu.deleting': '正在删除…',
      'menu.current': '不能删除当前正在查看的会话；请先切换到其他会话',
      'menu.failed': '删除失败',
    }

    const en = {
      'tab.title': 'Byplay',
      'guide.title': 'Byplay · branch to sidebar',
      'guide.description': 'Open a side conversation in the right sidebar at any time — work in parallel or ask a question',
      'guide.busy': 'Creating sidebar branch…',
      'guide.noCompletedTurn': 'Nothing to branch from yet; send a message first',
      'guide.historyTitle': 'Recent branches',
      'guide.historyDescription': 'Saved in this browser only; click to reopen',
      'guide.openFailed': 'Could not open branch',
      'turn.open': 'Sidebar branch',
      'turn.opening': 'Branching…',
      'turn.opened': 'Opened',
      'turn.failed': 'Branch failed',
      'turn.hint': 'Fork at this turn into the right sidebar with its history and native permissions',
      'turn.reopenHint': 'Reopen the branch created from this turn',
      'header.sideBranch': 'Side chat',
      'header.busy': 'Opening…',
      'header.hint': 'Open a temporary side conversation in the right sidebar to work in parallel or ask a question',
      'branch.fallbackTitle': 'Sidebar branch',
      'bar.temporary': 'Temporary',
      'bar.new': 'New side chat',
      'bar.newing': 'Opening…',
      'bar.newHint': 'Start another side conversation from the main Session',
      'bar.temporaryHint': 'Automatically archived after a DSH restart; promote it to keep it as a regular Session',
      'bar.promote': 'Promote to regular Session',
      'bar.promoting': 'Promoting…',
      'bar.delete': 'Delete permanently',
      'bar.confirmDelete': 'Confirm permanent deletion',
      'bar.cancel': 'Cancel',
      'bar.deleteHint': 'The Session log, projection checkpoints and workspace membership are removed permanently. A Session loaded before this plugin generation in the running Host is archived now and physically deleted on the next DSH start.',
      'bar.promoted': 'Promoted to a regular Session',
      'bar.runningHint': 'A turn is running; finish it before promoting or deleting',
      'bar.expired': 'This side conversation is archived and will not open as a temporary Session again',
      'menu.delete': 'Delete Session permanently',
      'menu.confirmText': 'Permanently delete this Session?',
      'menu.confirmHint': 'The Session log, projection checkpoints and workspace membership are removed permanently.',
      'menu.confirmAction': 'Delete permanently',
      'menu.cancel': 'Cancel',
      'menu.deleting': 'Deleting…',
      'menu.current': 'The Session currently on screen cannot be deleted; switch to another Session first',
      'menu.failed': 'Deletion failed',
    }

    //#region branch history (browser-local navigation memory, not session facts)

    /** @type {Map<string, {sessionId: string, parentId: string, atSeq: number | null, title: string, createdAt: number}>} */
    const branches = new Map()
    /** Ids already known to the UI, so a list refresh never reopens a closed branch. */
    const knownSideBranches = new Set()
    let branchSnapshot = []
    const branchListeners = new Set()

    function publishBranches() {
      const all = [...branches.values()].sort((a, b) => b.createdAt - a.createdAt)
      if (all.length > 100) {
        for (const entry of all.slice(100)) branches.delete(entry.sessionId)
        branchSnapshot = all.slice(0, 100)
      } else {
        branchSnapshot = all
      }
      for (const listener of branchListeners) listener()
    }

    function subscribeBranches(listener) {
      branchListeners.add(listener)
      return () => { branchListeners.delete(listener) }
    }

    function getBranchSnapshot() {
      return branchSnapshot
    }

    function persistBranches() {
      try {
        globalThis.localStorage?.setItem(STORE_KEY, JSON.stringify(branchSnapshot))
      } catch {
        // Storage can be disabled; in-memory history still works for this page.
      }
    }

    function rememberBranch(sessionId, parentId, atSeq, title) {
      knownSideBranches.add(sessionId)
      branches.set(sessionId, {
        sessionId,
        parentId,
        atSeq: Number.isFinite(atSeq) ? atSeq : null,
        title: typeof title === 'string' && title !== '' ? title : 'Sidebar branch',
        createdAt: Date.now(),
      })
      publishBranches()
      persistBranches()
    }

    function restoreBranches() {
      let parsed
      try {
        const raw = globalThis.localStorage?.getItem(STORE_KEY)
        if (typeof raw !== 'string' || raw === '') return
        parsed = JSON.parse(raw)
      } catch {
        return
      }
      if (!Array.isArray(parsed)) return
      for (const entry of parsed) {
        if (entry === null || typeof entry !== 'object') continue
        if (typeof entry.sessionId !== 'string' || typeof entry.parentId !== 'string') continue
        knownSideBranches.add(entry.sessionId)
        branches.set(entry.sessionId, {
          sessionId: entry.sessionId,
          parentId: entry.parentId,
          atSeq: typeof entry.atSeq === 'number' && Number.isFinite(entry.atSeq) ? entry.atSeq : null,
          title: typeof entry.title === 'string' ? entry.title : 'Sidebar branch',
          createdAt: typeof entry.createdAt === 'number' && Number.isFinite(entry.createdAt) ? entry.createdAt : 0,
        })
      }
      publishBranches()
    }

    /** Host-confirmed archived Session ids, when the workspaces client service is mounted. */
    function archivedIdSet(ctx) {
      try {
        const snapshot = typeof ctx.get === 'function' ? ctx.get('workspaces')?.list?.getSnapshot?.() : undefined
        return new Set(Array.isArray(snapshot?.archivedSessionIds) ? snapshot.archivedSessionIds : [])
      } catch {
        return new Set()
      }
    }

    /** Forget one side branch from the browser-local recent history. */
    function forgetBranch(sessionId) {
      if (!branches.delete(sessionId)) return
      knownSideBranches.delete(sessionId)
      publishBranches()
      persistBranches()
    }

    /**
     * Soft-cleaned side conversations stay in the Host list (archived), but
     * must disappear from the "recent branches" guide and its saved history.
     */
    function pruneArchivedBranches(ctx) {
      const archived = archivedIdSet(ctx)
      if (archived.size === 0) return
      let changed = false
      for (const id of [...branches.keys()]) {
        if (!archived.has(id)) continue
        branches.delete(id)
        changed = true
      }
      if (changed) {
        publishBranches()
        persistBranches()
      }
    }

    /**
     * Make Host-created right-sidebar branches visible without a custom Remote.
     *
     * The agent tools create origin=side Sessions on the Host. DSH then pushes
     * the new row through the ordinary Session list stream. The first ready
     * snapshot is hydration only (never auto-opens historical branches); later
     * new side rows are remembered and, when forked from the on-screen main
     * Session, opened as a right-sidebar tab just like the UI action does.
     */
    function hydrateSideBranches(ctx, t) {
      const state = ctx.sessions.list.getSnapshot()
      if (state.phase !== 'ready') return
      const archived = archivedIdSet(ctx)
      if (!sideListHydrated) {
        sideListHydrated = true
        let changed = false
        for (const row of Object.values(state.byId)) {
          if (row.origin !== 'side' || typeof row.parentId !== 'string') continue
          knownSideBranches.add(row.id)
          if (archived.has(row.id)) continue
          if (branches.has(row.id)) continue
          branches.set(row.id, {
            sessionId: row.id,
            parentId: row.parentId,
            atSeq: typeof row.updatedAt === 'number' ? row.updatedAt : null,
            title: typeof row.displayTitle === 'string' && row.displayTitle !== '' ? row.displayTitle : t('branch.fallbackTitle'),
            createdAt: typeof row.updatedAt === 'number' ? row.updatedAt : 0,
          })
          changed = true
        }
        if (changed) {
          publishBranches()
          persistBranches()
        }
        return
      }
      const mounted = ctx.sidebarRight.mounted?.getSnapshot?.()
      for (const row of Object.values(state.byId)) {
        if (row.origin !== 'side' || typeof row.parentId !== 'string') continue
        if (archived.has(row.id)) {
          knownSideBranches.add(row.id)
          continue
        }
        if (knownSideBranches.has(row.id)) continue
        const title = typeof row.displayTitle === 'string' && row.displayTitle !== '' ? row.displayTitle : t('branch.fallbackTitle')
        rememberBranch(row.id, row.parentId, typeof row.updatedAt === 'number' ? row.updatedAt : null, title)
        if (mounted === row.parentId) {
          try {
            ctx.sidebarRight.openResource(buildAddress(row.id), { kind: KIND })
          } catch (error) {
            console.warn('[dsh-byplay] could not auto-open sidebar branch', error)
          }
        }
      }
    }

    //#endregion

    //#region resource address and provider

    function buildAddress(sessionId) {
      return `${PREFIX}${encodeURIComponent(sessionId)}`
    }

    function parseAddress(value) {
      let url
      try {
        url = new URL(value)
      } catch {
        return undefined
      }
      if (url.protocol !== 'dsh-resource:' || url.hostname.toLowerCase() !== PROTOCOL) return undefined
      const parts = url.pathname.split('/').filter(Boolean)
      if (parts.length !== 2 || parts[0] !== 'session') return undefined
      try {
        const sessionId = decodeURIComponent(parts[1])
        return sessionId === '' ? undefined : sessionId
      } catch {
        return undefined
      }
    }

    function waitForAbort(signal) {
      if (signal.aborted) return Promise.resolve()
      return new Promise((resolve) => {
        signal.addEventListener('abort', () => resolve(), { once: true })
      })
    }

    /**
     * Retain one branch for as long as its right-sidebar tab lives.
     *
     * `facets.conversation` is the crucial part. Without it DSH keeps the
     * Session object but does not fly its Conversation assembly: inherited
     * history and later assistant replies only appear after the main view has
     * retained the same Session. See DSH upgrade guide v0.2.2-rc.3.
     */
    function resourceProvider(sessions) {
      return {
        protocol: PROTOCOL,
        async *open(address, { signal }) {
          const sessionId = parseAddress(address)
          if (sessionId === undefined) throw new Error(`dsh-byplay: invalid resource address "${address}"`)
          if (signal.aborted) return
          const reference = sessions.retain(sessionId, {
            source: 'byplay',
            facets: { conversation: true },
            signal,
          })
          try {
            yield { ok: true, value: { sessionId, reference } }
            await waitForAbort(signal)
          } finally {
            reference.release()
          }
        },
      }
    }

    //#endregion

    //#region actions

    /**
     * Synchronize the blank fork child with the source Session's effective
     * settings (agent preset, model/effort, permission preset) through the Host.
     * @param {string} sourceId - Source Session id.
     * @param {string} childId - Newly forked child Session id.
     * @returns {Promise<{applied: object, warnings: string[]}>} applied settings and warnings.
     */
    async function syncInheritedSettings(sourceId, childId) {
      const url = './api/dsh-byplay/sync-branch'
      try {
        if (typeof fetch !== 'function') return { applied: {}, warnings: [`could not synchronize inherited settings: fetch is unavailable`] }
        const response = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sourceId, childId }),
        })
        let payload
        try {
          payload = await response.json()
        } catch {
          throw new Error(`settings sync failed (HTTP ${response.status})`)
        }
        if (payload?.ok !== true) {
          throw new Error(payload?.error?.message ?? `settings sync failed (HTTP ${response.status})`)
        }
        const value = payload.value ?? {}
        const warnings = Array.isArray(value.warnings) ? value.warnings.filter(item => typeof item === 'string') : []
        if (warnings.length > 0) console.warn('[dsh-byplay] inherited branch settings were only partially applied', warnings)
        return { applied: value.applied ?? {}, warnings }
      } catch (error) {
        const message = `could not synchronize inherited settings: ${errorText(error)}`
        console.warn('[dsh-byplay]', message)
        return { applied: {}, warnings: [message] }
      }
    }

    /**
     * Fork a session into a side-origin branch and open it in the right sidebar.
     * @param {object} ctx - Client plugin context.
     * @param {string} parentId - Source session id.
     * @param {number | undefined} atSeq - Inclusive boundary; undefined asks DSH for the latest completed turn.
     * @param {(key: string) => string} t - Localized text lookup.
     * @returns {Promise<string>} the new branch session id.
     */
    async function openBranch(ctx, parentId, atSeq, t) {
      const options = { sessionId: parentId, increaseTitle: false, origin: 'side' }
      if (Number.isFinite(atSeq)) options.atSeq = atSeq
      const childId = await ctx.sessions.fork(options)
      await syncInheritedSettings(parentId, childId)
      const parent = ctx.sessions.list?.getSnapshot()?.byId?.[parentId]
      const title = typeof parent?.displayTitle === 'string' && parent.displayTitle !== ''
        ? `${parent.displayTitle} · ${t('turn.open')}`
        : t('branch.fallbackTitle')
      rememberBranch(childId, parentId, atSeq, title)
      ctx.sidebarRight.openResource(buildAddress(childId), { kind: KIND })
      return childId
    }

    //#endregion

    //#region components

    function FixedChatConversationView(props) {
      return h(Fragment, null, props.renderSlot('conversation.session', { view: 'chat' }))
    }

    /**
     * Shared Conversation content in its embedded occurrence, pinned to Chat.
     * Mirrors the shipped right-sidebar chat adapter and uses only its public
     * Factory + standard Session props.
     */
    function ByplayConversation({
      sessionId, useSession, useConversation, useSessions, renderFactorySlot, openWorkspace,
    }) {
      const session = useSession(value => value)
      const conversation = useConversation(value => value)
      const active = conversation.activeTargets.size > 0
        || (!session.blank && !session.awaitingFirstTurn)
        || session.running
      const shellPhase = active ? 'active' : session.promptAttempted ? 'engaging' : 'blank'
      const summaryBlank = useSessions(state => state.byId[sessionId]?.blank)
      const settling = shellPhase === 'blank' && session.openState === 'loading' && summaryBlank !== true
      const hero = shellPhase === 'blank' && (session.openState === 'open' || summaryBlank === true)
      const phase = settling ? 'settling' : hero ? 'hero' : 'active'
      return renderFactorySlot(
        'conversation.content',
        { variant: 'embedded', phase, hero, onWorkspaceSelected: openWorkspace },
        { slots: { views: FixedChatConversationView } },
      )
    }

    function ByplayTab({
      sessionId: sidebarSessionId,
      useResource, useTabInfo, SessionProvider, renderSlot, useSessions, useWorkspaces,
      t, promoteSession, deleteSession, closeTab, newSideBranch, canNewSideBranch,
    }) {
      const { tab } = useTabInfo()
      const resource = useResource(tab.contentId)
      const value = resource?.value
      const sessionId = value?.sessionId
      const summary = useSessions(state => (sessionId === undefined ? undefined : state.byId[sessionId]))
      const archived = useWorkspaces(state => sessionId !== undefined && state.archivedSessionIds.includes(sessionId))
      const [busy, setBusy] = useState('')
      const [confirming, setConfirming] = useState(false)
      const [message, setMessage] = useState('')
      const [failure, setFailure] = useState('')

      useEffect(() => {
        if (archived === true && typeof closeTab === 'function') {
          try {
            closeTab(tab.id)
          } catch (error) {
            console.warn('[dsh-byplay] could not close an archived branch tab', error)
          }
        }
      }, [archived, tab.id])

      if (value?.reference === undefined) {
        return h('div', { className: 'byp-root', 'data-byplay': '' })
      }
      if (archived === true) {
        return h('div', { className: 'byp-root byp-expired', 'data-byplay': '' }, t('bar.expired'))
      }
      const running = summary?.running === true
      const busyBlocked = busy !== '' || running

      const onPromote = async (event) => {
        event.preventDefault()
        event.stopPropagation()
        if (busy !== '') return
        setBusy('promote')
        setFailure('')
        setMessage('')
        try {
          const result = await promoteSession(sessionId, tab.id)
          if (result?.warning) setFailure(result.warning)
          else setMessage(t('bar.promoted'))
        } catch (error) {
          console.error('[dsh-byplay] promote failed', error)
          setFailure(errorText(error))
        } finally {
          setBusy('')
        }
      }
      const onDelete = async (event) => {
        event.preventDefault()
        event.stopPropagation()
        if (busy !== '') return
        setBusy('delete')
        setFailure('')
        try {
          await deleteSession(sessionId)
          setConfirming(false)
          try { closeTab(tab.id) } catch (error) { console.warn('[dsh-byplay] could not close a deleted branch tab', error) }
        } catch (error) {
          console.error('[dsh-byplay] delete failed', error)
          setFailure(errorText(error))
        } finally {
          setBusy('')
        }
      }
      const onNewSide = async (event) => {
        event.preventDefault()
        event.stopPropagation()
        if (busy !== '') return
        setBusy('new')
        setFailure('')
        setMessage('')
        try {
          await newSideBranch()
        } catch (error) {
          console.error('[dsh-byplay] new side branch failed', error)
          setFailure(errorText(error))
        } finally {
          setBusy('')
        }
      }

      return h('div', { className: 'byp-root byp-root-with-bar', 'data-byplay': '' },
        h('div', { className: 'byp-topbar', 'data-byplay-bar': '' },
          h('span', { className: 'byp-temp-badge', title: t('bar.temporaryHint') }, t('bar.temporary')),
          failure !== ''
            ? h('span', { className: 'byp-bar-failure', role: 'alert', title: failure }, failure)
            : message !== '' ? h('span', { className: 'byp-bar-note' }, message) : null,
          h('span', { className: 'byp-topbar-spacer' }),
          h('button', {
            type: 'button',
            className: 'byp-bar-button byp-bar-primary',
            'data-byplay-new': 'tab',
            disabled: busy !== '' || !canNewSideBranch,
            title: canNewSideBranch ? t('bar.newHint') : t('guide.noCompletedTurn'),
            onClick: onNewSide,
          }, busy === 'new' ? t('bar.newing') : t('bar.new')),
          h('button', {
            type: 'button',
            className: 'byp-bar-button byp-bar-primary',
            'data-byplay-promote': '',
            disabled: busyBlocked,
            title: running ? t('bar.runningHint') : t('bar.temporaryHint'),
            onClick: onPromote,
          }, busy === 'promote' ? t('bar.promoting') : t('bar.promote')),
          h('button', {
            type: 'button',
            className: 'byp-bar-button byp-bar-danger',
            'data-byplay-delete': 'tab',
            disabled: busyBlocked,
            title: running ? t('bar.runningHint') : t('bar.deleteHint'),
            onClick: (event) => {
              event.preventDefault()
              event.stopPropagation()
              if (busy === '') {
                setFailure('')
                setConfirming(true)
              }
            },
          }, t('bar.delete')),
        ),
        confirming
          ? h('div', { className: 'byp-confirm-strip', role: 'alertdialog' },
              h('span', { className: 'byp-confirm-text' }, t('bar.deleteHint')),
              h('button', {
                type: 'button',
                className: 'byp-bar-button byp-bar-danger',
                'data-byplay-confirm-delete': 'tab',
                disabled: busy !== '',
                onClick: onDelete,
              }, busy === 'delete' ? t('menu.deleting') : t('bar.confirmDelete')),
              h('button', {
                type: 'button',
                className: 'byp-bar-button',
                'data-byplay-cancel-delete': 'tab',
                disabled: busy !== '',
                onClick: (event) => {
                  event.preventDefault()
                  event.stopPropagation()
                  setConfirming(false)
                  setFailure('')
                },
              }, t('bar.cancel')),
            )
          : null,
        h('div', { className: 'byp-body' },
          h(SessionProvider, { session: value.reference }, renderSlot(SURFACE, {})),
        ),
      )
    }

    /**
     * Legacy session-row menu entry: inline two-step confirmation, then the
     * authenticated Host route permanently deletes the Session.
     */
    function SessionDeleteMenuItem({ sessionId, displayTitle, useMenuOpenState, deleteSession, t }) {
      const [, setMenuOpen] = useMenuOpenState()
      const [phase, setPhase] = useState('idle')
      const [failure, setFailure] = useState('')

      if (phase === 'idle') {
        const openConfirm = () => {
          setFailure('')
          setPhase('confirm')
        }
        if (typeof MenuItemButton === 'function') {
          const icon = typeof IconTrashOutlineRegular === 'function' ? h(IconTrashOutlineRegular, null) : undefined
          return h(MenuItemButton, {
            icon,
            danger: true,
            onSelect: openConfirm,
          }, t('menu.delete'))
        }
        return h('button', {
          type: 'button',
          role: 'menuitem',
          className: 'byp-menu-item',
          'data-byplay-delete': 'menu',
          onClick: (event) => {
            event.preventDefault()
            event.stopPropagation()
            openConfirm()
          },
        }, t('menu.delete'))
      }
      const confirm = async (event) => {
        event.preventDefault()
        event.stopPropagation()
        if (phase === 'busy') return
        setPhase('busy')
        setFailure('')
        try {
          await deleteSession(sessionId)
          setMenuOpen(false)
        } catch (error) {
          console.error('[dsh-byplay] delete failed', error)
          setFailure(error && error.code === 'current-session' ? t('menu.current') : errorText(error))
          setPhase('failed')
        }
      }
      return h('div', { className: 'byp-menu-confirm', role: 'group', 'data-byplay-delete-confirm': '' },
        h('div', { className: 'byp-menu-confirm-title' }, t('menu.confirmText')),
        h('div', { className: 'byp-menu-confirm-target', title: displayTitle }, displayTitle),
        h('div', { className: 'byp-menu-confirm-hint' }, t('menu.confirmHint')),
        failure !== '' ? h('div', { className: 'byp-menu-error', role: 'alert' }, `${t('menu.failed')}: ${failure}`) : null,
        h('div', { className: 'byp-menu-confirm-actions' },
          h('button', {
            type: 'button',
            className: 'byp-menu-confirm-delete',
            'data-byplay-delete-confirm-button': '',
            disabled: phase === 'busy',
            onClick: confirm,
          }, phase === 'busy' ? t('menu.deleting') : t('menu.confirmAction')),
          h('button', {
            type: 'button',
            className: 'byp-menu-cancel',
            disabled: phase === 'busy',
            onClick: (event) => {
              event.preventDefault()
              event.stopPropagation()
              setPhase('idle')
              setFailure('')
            },
          }, t('menu.cancel')),
        ),
      )
    }

    function errorText(error) {
      return error instanceof Error && error.message !== '' ? error.message : String(error)
    }

    /**
     * Whether the Session's loaded event window already contains a completed
     * turn. Avoids advertising the guide action for blank/never-completed
     * Sessions, for which DSH's fork would reject with session/fork-unavailable.
     */
    function hasCompletedTurn(ctx, sessionId) {
      try {
        const entries = ctx.sessions.binding?.(sessionId)?.eventSource?.getSnapshot?.().entries
        return Array.isArray(entries) && entries.some(entry =>
          entry?.type === 'event' && entry?.event?.type === 'turn/end')
      } catch {
        return false
      }
    }

    /** Latest durable event seq currently known for a Session's loaded window. */
    function latestEventSeq(ctx, sessionId) {
      try {
        const entries = ctx.sessions.binding?.(sessionId)?.eventSource?.getSnapshot?.().entries
        if (!Array.isArray(entries)) return undefined
        let latest
        for (const entry of entries) {
          if (entry?.type !== 'event') continue
          const seq = entry?.event?.seq
          if (Number.isSafeInteger(seq)) latest = seq
        }
        return latest
      } catch {
        return undefined
      }
    }

    /**
     * Whether a side conversation can be started from this Session now.
     * A Session running its very first turn has no completed turn yet, but DSH
     * can still fork an explicit open-cut boundary (with synthetic closers).
     */
    function canStartSideBranch(ctx, sessionId) {
      return hasCompletedTurn(ctx, sessionId) || latestEventSeq(ctx, sessionId) !== undefined
    }

    /**
     * Start a new side conversation at any time from the current main Session.
     * Prefer DSH's latest-completed-turn boundary; when the first turn is still
     * running (no turn/end yet), fork the latest loaded event seq explicitly:
     * DSH closes an open cut with synthetic fork closers.
     */
    async function launchSideSession(ctx, sessionId, t) {
      const atSeq = hasCompletedTurn(ctx, sessionId) ? undefined : latestEventSeq(ctx, sessionId)
      return openBranch(ctx, sessionId, atSeq, t)
    }

    /**
     * Right-sidebar guide card: one click branches the on-screen main session
     * at its latest completed turn, plus browser-local recent branches.
     */
    function ByplayGuide({
      entryId, title, description, t, sessionId, launch, openBranchById, getBranchSnapshot: getSnapshot, subscribeBranches: subscribe,
      getSessionList, subscribeSessionList, canForkNow,
      useTabInfo,
    }) {
      const [state, setState] = useState('idle')
      const [failure, setFailure] = useState('')
      const all = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
      const sessionList = useSyncExternalStore(subscribeSessionList, getSessionList, getSessionList)
      // The guide entry receives the same tab-info hook as the guide body;
      // after opening a side conversation this card closes the guide tab so
      // the new branch replaces it instead of living beside it.
      const guideTab = typeof useTabInfo === 'function' ? useTabInfo().tab : undefined
      const recent = all.filter(entry => entry.parentId === sessionId).slice(0, HISTORY_LIMIT)
      const summary = sessionList?.byId?.[sessionId]
      const forkReady = summary !== undefined && summary.blank !== true && canForkNow()
      const unavailable = !forkReady

      const onPick = useCallback(async (event) => {
        event.preventDefault()
        event.stopPropagation()
        if (state === 'busy' || unavailable) return
        setState('busy')
        setFailure('')
        try {
          await launch()
          try {
            guideTab?.actions?.close?.()
          } catch (error) {
            console.warn('[dsh-byplay] could not close the guide tab', error)
          }
          setState('idle')
        } catch (error) {
          console.error('[dsh-byplay] branch launch failed', error)
          setFailure(errorText(error))
          setState('failed')
        }
      }, [guideTab, launch, state, unavailable])

      if (entryId !== 'branch') return null
      const subtitle = state === 'failed'
        ? `${t('guide.openFailed')}: ${failure}`
        : state === 'busy'
          ? t('guide.busy')
          : unavailable ? t('guide.noCompletedTurn') : description
      return h('div', { className: 'byp-guide' },
        h('button', {
          type: 'button',
          className: 'byp-guide-entry',
          'data-byplay-guide': 'branch',
          'data-failed': state === 'failed' ? '' : undefined,
          'data-unavailable': unavailable ? '' : undefined,
          'aria-busy': state === 'busy' ? true : undefined,
          disabled: state === 'busy' || unavailable,
          title: subtitle,
          onClick: onPick,
        },
        h('span', { className: 'byp-guide-icon', 'aria-hidden': 'true' }, '◫'),
          h('span', { className: 'byp-guide-text' },
            h('span', { className: 'byp-guide-title' }, title),
            h('span', {
              className: 'byp-guide-description',
              'data-error': state === 'failed' ? '' : undefined,
              role: state === 'failed' ? 'alert' : undefined,
              'aria-live': state === 'failed' ? 'polite' : undefined,
            }, subtitle),
          )),
        recent.length === 0
          ? null
          : h('div', { className: 'byp-guide-history' },
            h('h3', { className: 'byp-guide-history-title' }, t('guide.historyTitle')),
            h('p', { className: 'byp-guide-history-description' }, t('guide.historyDescription')),
            ...recent.map(entry => h('button', {
              key: entry.sessionId,
              type: 'button',
              className: 'byp-guide-history-item',
              title: entry.title,
              onClick: () => openBranchById(entry.sessionId),
            }, entry.title)),
          ),
      )
    }

    /**
     * Per-user-message action only on listed ordinary sessions in the completed
     * Turn footer. Side branches and subagent sessions do not nest branches.
     */
    function BranchTurnAction({ seq, sessionId, useSessions, t, openFromTurn, openExisting }) {
      const summary = useSessions(state => state.byId[sessionId])
      const [state, setState] = useState('idle')
      const [failure, setFailure] = useState('')
      const [branchId, setBranchId] = useState('')

      const onClick = useCallback(async (event) => {
        event.preventDefault()
        event.stopPropagation()
        if (state === 'busy') return
        if (state === 'done' && branchId !== '') {
          try {
            openExisting(branchId)
            setFailure('')
          } catch (error) {
            console.error('[dsh-byplay] reopen branch failed', error)
            setFailure(errorText(error))
            setState('failed')
          }
          return
        }
        setState('busy')
        setFailure('')
        try {
          const createdId = await openFromTurn(seq)
          setBranchId(typeof createdId === 'string' ? createdId : '')
          setState('done')
        } catch (error) {
          console.error('[dsh-byplay] turn branch failed', error)
          setFailure(errorText(error))
          setState('failed')
        }
      }, [branchId, openExisting, openFromTurn, seq, state])

      if (summary?.origin === 'side' || summary?.origin === 'subagent') return null
      const label = state === 'done'
        ? t('turn.opened')
        : state === 'failed'
          ? t('turn.failed')
          : state === 'busy'
            ? t('turn.opening')
            : t('turn.open')
      const title = state === 'failed'
        ? `${t('turn.failed')}: ${failure}`
        : state === 'done' && branchId !== '' ? t('turn.reopenHint') : t('turn.hint')
      return h(Fragment, null,
        h('button', {
          type: 'button',
          className: 'byp-turn-action',
          'data-byplay-action': 'turn',
          'data-state': state,
          'data-failed': state === 'failed' ? '' : undefined,
          'data-done': state === 'done' ? '' : undefined,
          disabled: state === 'busy',
          title,
          onClick,
        },
        h('span', { className: 'byp-turn-action-icon', 'aria-hidden': 'true' }, '◫'),
        h('span', { className: 'byp-turn-action-label' }, label)),
        state === 'failed' && failure !== ''
          ? h('span', { className: 'byp-turn-error', role: 'alert' }, failure)
          : null)
    }

    /**
     * Always-visible header action: open a fresh side conversation from this
     * Session right away, including while its current turn is streaming.
     */
    function HeaderSideBranchAction({ sessionId, useSessions, t, startSideSession, canStartSide }) {
      const summary = useSessions(state => state.byId[sessionId])
      const [busy, setBusy] = useState(false)
      const [failure, setFailure] = useState('')
      if (summary?.origin === 'side' || summary?.origin === 'subagent') return null
      const canStart = canStartSide(sessionId)
      const onClick = async (event) => {
        event.preventDefault()
        event.stopPropagation()
        if (busy) return
        setBusy(true)
        setFailure('')
        try {
          await startSideSession(sessionId)
        } catch (error) {
          console.error('[dsh-byplay] header side-branch failed', error)
          setFailure(errorText(error))
        } finally {
          setBusy(false)
        }
      }
      const Icon = typeof IconBranchOutlineRegular === 'function'
        ? h(IconBranchOutlineRegular, null)
        : h('span', { className: 'byp-turn-action-icon', 'aria-hidden': 'true' }, '◫')
      return h('button', {
        type: 'button',
        className: 'byp-header-action',
        'data-byplay-header': 'side',
        'data-failed': failure !== '' ? '' : undefined,
        disabled: busy || !canStart,
        'aria-busy': busy ? true : undefined,
        title: failure !== '' ? `${t('turn.failed')}: ${failure}` : canStart ? t('header.hint') : t('guide.noCompletedTurn'),
        onClick,
      }, Icon,
      h('span', { className: 'byp-header-action-label' }, busy ? t('header.busy') : t('header.sideBranch')))
    }

    //#endregion

    //#region styles

    const STYLE_ID = 'dsh-byplay-styles'
    const CSS = `
.byp-root {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
}
.byp-body {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  width: 100%;
  min-width: 0;
  min-height: 0;
}
.byp-header-action {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 6px;
  border: 0;
  border-radius: var(--dsw-radius-sm, 8px);
  background: transparent;
  color: var(--dsw-alias-label-secondary, inherit);
  font: inherit;
  font-size: 12px;
  line-height: 1.4;
  white-space: nowrap;
  cursor: pointer;
}
.byp-header-action:hover:not(:disabled) {
  background: color-mix(in oklab, currentColor 10%, transparent);
  color: var(--dsw-alias-label-primary, inherit);
}
.byp-header-action:disabled { cursor: not-allowed; opacity: 0.45; }
.byp-header-action[data-failed] { color: var(--dsw-alias-state-error-primary, #b42318); }
.byp-header-action > svg { width: 14px; height: 14px; }
.byp-topbar {
  display: flex;
  flex: none;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 8px;
  padding: 5px 10px;
  border-bottom: 1px solid var(--dsw-alias-border-l3, #3a3f4b);
  font-size: 12px;
  line-height: 1.45;
}
.byp-temp-badge {
  display: inline-flex;
  align-items: center;
  padding: 0 7px;
  border: 1px solid var(--dsw-alias-border-l3, #3a3f4b);
  border-radius: 999px;
  color: var(--dsw-alias-label-secondary, inherit);
  font-size: 11px;
  white-space: nowrap;
}
.byp-topbar-spacer { flex: 1 1 auto; }
.byp-bar-button {
  display: inline-flex;
  align-items: center;
  min-height: 24px;
  padding: 0 8px;
  border: 1px solid transparent;
  border-radius: var(--dsw-radius-sm, 8px);
  background: transparent;
  color: var(--dsw-alias-label-secondary, inherit);
  font: inherit;
  font-size: 12px;
  line-height: 1.45;
  white-space: nowrap;
  cursor: pointer;
}
.byp-bar-button:hover:not(:disabled) { background: color-mix(in oklab, currentColor 10%, transparent); color: var(--dsw-alias-label-primary, inherit); }
.byp-bar-button:disabled { cursor: not-allowed; opacity: 0.45; }
.byp-bar-primary { color: var(--dsw-alias-brand-primary, inherit); }
.byp-bar-danger:hover:not(:disabled), .byp-bar-danger { color: var(--dsw-alias-state-error-primary, #b42318); }
.byp-bar-danger:hover:not(:disabled) { background: color-mix(in oklab, var(--dsw-alias-state-error-primary, #b42318) 12%, transparent); }
.byp-bar-note { color: var(--dsw-alias-label-tertiary, inherit); font-size: 11px; }
.byp-bar-failure {
  max-width: 100%;
  color: var(--dsw-alias-state-error-primary, #b42318);
  font-size: 11px;
  overflow-wrap: anywhere;
}
.byp-confirm-strip {
  display: flex;
  flex: none;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 8px;
  padding: 7px 10px;
  border-bottom: 1px solid color-mix(in oklab, var(--dsw-alias-state-error-primary, #b42318) 30%, transparent);
  background: color-mix(in oklab, var(--dsw-alias-state-error-primary, #b42318) 7%, transparent);
  color: var(--dsw-alias-label-secondary, inherit);
  font-size: 12px;
  line-height: 1.5;
}
.byp-confirm-text { flex: 1 1 220px; min-width: 0; overflow-wrap: anywhere; }
.byp-expired {
  align-items: center;
  justify-content: center;
  padding: 24px;
  color: var(--dsw-alias-label-tertiary, inherit);
  font-size: 12px;
  text-align: center;
}
.byp-menu-item {
  display: flex;
  align-items: center;
  width: 100%;
  box-sizing: border-box;
  padding: 6px 10px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 13px;
  line-height: 1.5;
  text-align: start;
  cursor: pointer;
}
.byp-menu-item:hover {
  background: color-mix(in oklab, var(--dsw-alias-state-error-primary, #b42318) 12%, transparent);
  color: var(--dsw-alias-state-error-primary, #b42318);
}
.byp-menu-confirm {
  display: flex;
  flex-direction: column;
  gap: 5px;
  box-sizing: border-box;
  width: 250px;
  max-width: 100%;
  padding: 4px 6px;
  font-size: 12px;
  line-height: 1.5;
  white-space: normal;
}
.byp-menu-confirm-title { font-weight: 600; }
.byp-menu-confirm-target {
  overflow: hidden;
  color: var(--dsw-alias-label-secondary, inherit);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.byp-menu-confirm-hint { color: var(--dsw-alias-label-tertiary, inherit); font-size: 11px; }
.byp-menu-error { color: var(--dsw-alias-state-error-primary, #b42318); font-size: 11px; overflow-wrap: anywhere; }
.byp-menu-confirm-actions { display: flex; gap: 6px; margin-top: 2px; }
.byp-menu-confirm-delete, .byp-menu-cancel {
  min-height: 24px;
  padding: 0 9px;
  border: 1px solid var(--dsw-alias-border-l3, #3a3f4b);
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-primary, inherit);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.byp-menu-confirm-delete {
  border-color: color-mix(in oklab, var(--dsw-alias-state-error-primary, #b42318) 50%, transparent);
  color: var(--dsw-alias-state-error-primary, #b42318);
}
.byp-menu-confirm-delete:disabled, .byp-menu-cancel:disabled { cursor: progress; opacity: 0.55; }
.byp-turn-action {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-height: 28px;
  padding: 0 8px;
  border: 0;
  border-radius: var(--dsw-radius-sm, 8px);
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 12px;
  line-height: 1.45;
  opacity: 0.72;
  cursor: pointer;
}
.byp-turn-action:hover:not(:disabled) {
  background: color-mix(in oklab, currentColor 10%, transparent);
  opacity: 1;
}
.byp-turn-action:disabled { cursor: progress; opacity: 0.5; }
.byp-turn-action[data-done] { color: var(--dsw-alias-brand-primary, inherit); opacity: 1; }
.byp-turn-action[data-failed] { color: var(--dsw-alias-state-error-primary, #b42318); opacity: 1; }
.byp-turn-action-icon { font-size: 13px; line-height: 1; }
.byp-turn-error {
  color: var(--dsw-alias-state-error-primary, #b42318);
  font-size: 12px;
  line-height: 1.4;
  overflow-wrap: anywhere;
}
.byp-guide { display: flex; flex-direction: column; gap: 10px; width: 100%; }
.byp-guide-entry {
  display: flex;
  align-items: center;
  gap: 14px;
  box-sizing: border-box;
  inline-size: 100%;
  min-block-size: 56px;
  padding: 14px 20px;
  border: 0.5px solid var(--dsw-alias-border-l3, #3a3f4b);
  border-radius: var(--dsl-guide-entry-radius, 12px);
  background: var(--dsw-alias-bg-layer-1, #22262e);
  color: var(--dsw-alias-label-primary, inherit);
  font: inherit;
  text-align: start;
  cursor: pointer;
}
.byp-guide-entry:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, #2c313b); }
.byp-guide-entry:disabled { cursor: progress; opacity: 0.72; }
.byp-guide-entry[data-unavailable] { cursor: default; opacity: 0.62; }
.byp-guide-entry[data-failed] { color: var(--dsw-alias-state-error-primary, #b42318); }
.byp-guide-icon {
  flex: none;
  inline-size: 26px;
  font-size: 20px;
  line-height: 1;
  text-align: center;
  color: var(--dsw-alias-label-secondary, inherit);
}
.byp-guide-text { display: flex; flex: 1; flex-direction: column; gap: 3px; min-inline-size: 0; }
.byp-guide-title { font-size: 14px; line-height: 1.4; }
.byp-guide-description {
  display: -webkit-box;
  overflow: hidden;
  color: var(--dsw-alias-label-tertiary, inherit);
  font-size: 11px;
  line-height: 1.4;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow-wrap: anywhere;
}
.byp-guide-description[data-error] {
  display: block;
  color: var(--dsw-alias-state-error-primary, #b42318);
  white-space: normal;
}
.byp-guide-history { display: flex; flex-direction: column; gap: 6px; margin-block-start: 6px; }
.byp-guide-history-title { margin: 0; color: var(--dsw-alias-label-secondary, inherit); font-size: 12px; font-weight: 600; }
.byp-guide-history-description { margin: 0; color: var(--dsw-alias-label-tertiary, inherit); font-size: 11px; }
.byp-guide-history-item {
  overflow: hidden;
  padding: 6px 10px;
  border: 1px solid var(--dsw-alias-border-l3, #3a3f4b);
  border-radius: 8px;
  background: transparent;
  color: var(--dsw-alias-label-secondary, inherit);
  font: inherit;
  font-size: 12px;
  text-align: start;
  text-overflow: ellipsis;
  white-space: nowrap;
  cursor: pointer;
}
.byp-guide-history-item:hover { background: var(--dsw-alias-interactive-bg-hover, #2c313b); }
`
    function mountStyles() {
      if (typeof document === 'undefined' || document.getElementById(STYLE_ID) !== null) return
      const style = document.createElement('style')
      style.id = STYLE_ID
      style.dataset.plugin = PLUGIN_ID
      style.textContent = CSS
      document.head.append(style)
    }
    function unmountStyles() {
      if (typeof document === 'undefined') return
      document.getElementById(STYLE_ID)?.remove()
    }

    //#endregion

    //#region plugin

    const inject = [
      'sessions',
      'resources',
      'sidebarRight',
      'sidebarRightTabs',
      'slots',
      'locale',
      'uiWorkspace',
    ]

    let sideListHydrated = false

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'byplay: dictionaries')
      const t = ctx.locale.bind(NS)

      restoreBranches()
      ctx.effect(() => ctx.resources.register(resourceProvider(ctx.sessions)), 'byplay: resource')

      const workspacesService = () => {
        try {
          return typeof ctx.get === 'function' ? ctx.get('workspaces') : undefined
        } catch {
          return undefined
        }
      }

      /** Ask the Host to permanently delete one Session (or schedule it for the next start). */
      async function requestDeleteSession(sessionId) {
        const mounted = ctx.sidebarRight.mounted?.getSnapshot?.()
        if (mounted === sessionId) {
          const error = new Error('the Session on screen cannot be deleted')
          error.code = 'current-session'
          throw error
        }
        const response = await fetch('./api/dsh-byplay/delete', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId }),
        })
        let payload
        try {
          payload = await response.json()
        } catch {
          throw new Error(`delete failed (HTTP ${response.status})`)
        }
        if (payload?.ok !== true) {
          const error = new Error(payload?.error?.message ?? `delete failed (HTTP ${response.status})`)
          if (payload?.error?.code !== undefined) error.code = payload.error.code
          throw error
        }
        forgetBranch(sessionId)
        return payload.value
      }

      /**
       * Promote a temporary side branch: fork an ordinary Session (it lands in
       * the left list), archive the side Session, close this tab and show the
       * new ordinary Session in the main view.
       */
      async function promoteSession(sessionId, tabId) {
        const childId = await ctx.sessions.fork({ sessionId, increaseTitle: false })
        const inherited = await syncInheritedSettings(sessionId, childId)
        let warning = inherited.warnings.join('; ')
        const workspaces = workspacesService()
        if (workspaces !== undefined) {
          try {
            await workspaces.archiveSession(sessionId)
          } catch (error) {
            const archiveWarning = `已创建普通会话，但旧侧栏会话归档失败：${errorText(error)}`
            warning = warning === '' ? archiveWarning : `${warning}; ${archiveWarning}`
            console.warn('[dsh-byplay] promoted but could not archive the side Session', error)
          }
        }
        forgetBranch(sessionId)
        try {
          ctx.sidebarRight.close(tabId)
        } catch (error) {
          console.warn('[dsh-byplay] could not close the promoted side tab', error)
        }
        try {
          ctx.uiWorkspace.openSession(childId)
        } catch (error) {
          console.warn('[dsh-byplay] promoted but could not open the new ordinary Session', error)
        }
        return { sessionId: childId, warning }
      }

      const syncBranches = () => {
        pruneArchivedBranches(ctx)
        hydrateSideBranches(ctx, t)
      }

      ctx.effect(() => {
        const unsubscribe = ctx.sessions.list.subscribe(syncBranches)
        syncBranches()
        return typeof unsubscribe === 'function' ? unsubscribe : undefined
      }, 'byplay: side branch discovery')

      ctx.effect(() => {
        const workspaces = workspacesService()
        if (workspaces?.list?.subscribe === undefined) return undefined
        const unsubscribe = workspaces.list.subscribe(syncBranches)
        syncBranches()
        return typeof unsubscribe === 'function' ? unsubscribe : undefined
      }, 'byplay: archived branch pruning')

      ctx.effect(() => ctx.sidebarRightTabs.register({
        id: PLUGIN_ID,
        kind: KIND,
        patterns: [`${PREFIX}**`],
        priority: 'extension',
        canOpen: address => parseAddress(address) !== undefined,
        title: (address) => {
          const id = parseAddress(address)
          const summary = id === undefined ? undefined : ctx.sessions.list?.getSnapshot()?.byId?.[id]
          return summary?.displayTitle ?? t('branch.fallbackTitle')
        },
        guide: [{
          id: 'branch',
          // Shipped guide entries use orders 10 (workspace files), 20 (new
          // terminal) and 30 (browser). Order 0 puts the Byplay
          // entry first on the right-sidebar guide page.
          order: 0,
          title: () => t('guide.title'),
          description: () => t('guide.description'),
        }],
      }), 'byplay: sidebar tab type')

      ctx.slots.inject('sidebar.right.tab.guide.entry', () => ctx.slots.register({
        name: 'sidebar.right.tab.guide.entry',
        key: PLUGIN_ID,
        locale: NS,
        inject: (sessionId) => ({
          sessionId,
          launch: () => launchSideSession(ctx, sessionId, t),
          openBranchById: id => ctx.sidebarRight.openResource(buildAddress(id), { kind: KIND }),
          getBranchSnapshot,
          subscribeBranches,
          getSessionList: () => ctx.sessions.list.getSnapshot(),
          subscribeSessionList: listener => ctx.sessions.list.subscribe(listener),
          canForkNow: () => canStartSideBranch(ctx, sessionId),
        }),
      }, ByplayGuide))

      ctx.slots.inject('sidebar.workspaces.session.menu.item', () => ctx.slots.register({
        name: 'sidebar.workspaces.session.menu.item',
        id: `${PLUGIN_ID}-delete`,
        order: 450,
        locale: NS,
        inject: () => ({ deleteSession: requestDeleteSession }),
      }, SessionDeleteMenuItem))

      const ByplayTabWithActions = (props) => h(ByplayTab, {
        ...props,
        t,
        promoteSession,
        deleteSession: requestDeleteSession,
        closeTab: tabId => ctx.sidebarRight.close(tabId),
        newSideBranch: () => launchSideSession(ctx, props.sessionId, t),
        canNewSideBranch: canStartSideBranch(ctx, props.sessionId),
      })

      ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
        name: 'sidebar.right.pane.tab',
        key: PLUGIN_ID,
        children: {
          [SURFACE]: {
            kind: 'single',
            scope: 'session',
            inject: {
              openWorkspace: (workspaceId, adopt) => ctx.uiWorkspace.openWorkspace(workspaceId, adopt),
            },
          },
        },
      }, ByplayTabWithActions))

      ctx.slots.inject(SURFACE, () => ctx.slots.register({
        name: SURFACE,
      }, ByplayConversation))

      ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
        name: 'conversation.chat.turnTail',
        id: `${PLUGIN_ID}-turn`,
        order: 10,
        locale: NS,
        inject: (sessionId) => ({
          openFromTurn: seq => openBranch(ctx, sessionId, seq, t),
          openExisting: id => ctx.sidebarRight.openResource(buildAddress(id), { kind: KIND }),
        }),
      }, BranchTurnAction))

      ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
        name: 'conversation.session.header.actions',
        id: `${PLUGIN_ID}-side`,
        order: 20,
        locale: NS,
        inject: () => ({
          startSideSession: sessionId => launchSideSession(ctx, sessionId, t),
          canStartSide: sessionId => canStartSideBranch(ctx, sessionId),
        }),
      }, HeaderSideBranchAction))

      mountStyles()
      ctx.effect(() => () => unmountStyles(), 'byplay: styles')
      ctx.effect(() => () => {
        branches.clear()
        branchSnapshot = []
        for (const listener of branchListeners) listener()
        branchListeners.clear()
      }, 'byplay: branch history')
    }

    return { name: PLUGIN_ID, inject, apply }
  },
})
