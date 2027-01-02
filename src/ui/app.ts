import type {
  ActionResult,
  AsksListPayload,
  BoardDetailPayload,
  FleetAsk,
  FleetBoard,
  FleetDevice,
  FleetLease,
  FleetRun,
  FleetSecretPrompt,
  FleetSnapshot,
  FleetStatePayload,
  FleetTask,
  FleetTaskDetail,
  RunLogsPayload,
  RunsListPayload,
  SearchResultPayload,
  TaskDetailPayload
} from '../protocol'
import {
  cleanAskQuestion,
  cleanRunTitle,
  humanRunRole,
  isLiveRunState,
  moveBoardInGroup,
  orderBoards,
  partitionBoardTiers,
  partitionFleetWork,
  reorderBoardGroup,
  resolveBoardActiveTasks,
  stripStaleProposalPrefix,
  taskTierBadge,
  type LiveWorkItem,
  type WaitingTaskItem
} from './present'

type SurfaceMode = 'dashboard' | 'sidebar'
type SidebarTab = 'now' | 'asks' | 'boards' | 'fleet'
type BoardTierTab = 'up-next' | 'proposals' | 'backlog' | 'icebox' | 'closed'
type AskFilterStatus = 'open' | 'answered' | 'all'
type RunStateFilter = 'all' | 'live' | 'failed' | 'succeeded'
type SearchTierFilter = 'all' | 'open' | 'proposals' | 'icebox' | 'active' | 'closed'
type LiveTimeKind = 'run' | 'ago' | 'countdown'

const STATIC_SCOPES = new Set(['all', 'asks', 'runs', 'fleet', 'search'])
const SURFACE_REQUEST_TIMEOUT_MS = 90000
const TOAST_OK_MS = 3500
const TOAST_ERR_MS = 12000

interface UiState {
  surface: SurfaceMode
  scope: string // 'all' | 'asks' | 'runs' | 'fleet' | 'search' | <board-slug>
  prevScopeBeforeSearch: string
  prevSidebarTabBeforeSearch: SidebarTab
  sidebarTab: SidebarTab
  data: FleetStatePayload | null
  pendingData: FleetStatePayload | null
  boardDetail: Record<string, BoardDetailPayload>
  loadingBoard: string | null
  boardTab: Record<string, BoardTierTab>
  boardFilter: string
  queueFilter: string
  queuePriority: string // '' | 'p1' | 'p2' | 'p3'
  // Global search
  searchQuery: string
  searchBoard: string // '' = all boards
  searchIncludeIcebox: boolean
  searchTierFilter: SearchTierFilter
  searchResult: SearchResultPayload | null
  searching: boolean
  // Asks history
  asksFilter: AskFilterStatus
  asksCache: Record<string, AsksListPayload>
  loadingAsks: AskFilterStatus | null
  // Runs explorer & logs
  runsList: RunsListPayload | null
  loadingRuns: boolean
  runStateFilter: RunStateFilter
  runKindFilter: string
  runFilterText: string
  activeRunLogId: string | null
  runLogsCache: Record<string, RunLogsPayload>
  loadingRunLogId: string | null
  // Task detail
  activeTaskId: string | null
  taskHistory: string[]
  taskDetails: Record<string, TaskDetailPayload>
  taskRunsCache: Record<string, FleetRun[]>
  loadingTaskId: string | null
  noteDrafts: Record<string, string>
  // Actions & interactive UI state
  boardOrder: string[]
  busyAction: string | null
  toast: { kind: 'ok' | 'err'; text: string } | null
  openSteerRunId: string | null
  steerDrafts: Record<string, string>
  confirmCancelRunId: string | null
  askSelectedOption: Record<number, string>
  askDrafts: Record<number, string>
  expandedAsks: Record<number, boolean>
  openDetails: Record<string, boolean>
  showAllWaiting: boolean
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: Record<string, string | boolean | ((e: Event) => void) | undefined>,
  ...children: (Node | string | null | undefined | false)[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === false) continue
      if (k === 'className' && typeof v === 'string') {
        node.className = v
      } else if (k.startsWith('on') && typeof v === 'function') {
        node.addEventListener(k.slice(2).toLowerCase(), v)
      } else if (v === true) {
        node.setAttribute(k, '')
      } else if (typeof v === 'string') {
        node.setAttribute(k, v)
      }
    }
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue
    node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child)
  }
  return node
}

function formatLiveTime(
  kind: LiveTimeKind,
  iso: string | null | undefined,
  nowMs = Date.now()
): string {
  if (!iso) return ''
  const target = Date.parse(iso)
  if (!Number.isFinite(target)) return ''

  if (kind === 'countdown') {
    const s = Math.max(0, Math.floor((target - nowMs) / 1000))
    if (s < 60) return `${s}s`
    const m = Math.floor(s / 60)
    if (m < 60) return `${m}m`
    const h = Math.floor(m / 60)
    const remM = m % 60
    if (h >= 24) return `${Math.floor(h / 24)}d${h % 24}h`
    return `${h}h${remM > 0 ? `${remM}m` : ''}`
  }

  const s = Math.max(0, Math.floor((nowMs - target) / 1000))
  if (kind === 'run') {
    if (s < 60) return `${s}s`
    const m = Math.floor(s / 60)
    if (m < 60) return `${m}m ${s % 60}s`
    const h = Math.floor(m / 60)
    if (h < 24) return `${h}h ${m % 60}m`
    return `${Math.floor(h / 24)}d ${h % 24}h`
  }

  if (s < 60) return `${s}s ago`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ago`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h ${m % 60}m ago`
  return `${Math.floor(h / 24)}d ${h % 24}h ago`
}

function liveTimeEl(
  kind: LiveTimeKind,
  iso: string | null | undefined,
  className = 'meta-time mono',
  prefix = ''
): HTMLElement {
  const attrs: Record<string, string | undefined> = { className }
  const formatted = iso ? formatLiveTime(kind, iso) : ''
  if (iso && formatted) {
    attrs['data-live-kind'] = kind
    attrs['data-live-iso'] = iso
    if (prefix) attrs['data-live-prefix'] = prefix
  }
  return el('span', attrs, formatted ? `${prefix}${formatted}` : '')
}

function shortDevice(name: string): string {
  if (name.includes('pro')) return 'Pro'
  if (name.includes('air')) return 'Air'
  return name
}

function shortDate(iso: string | null | undefined): string {
  if (!iso) return ''
  return iso.slice(0, 10)
}

function formatCadence(secs: number | null): string | null {
  if (!secs || secs <= 0) return null
  if (secs % 86400 === 0) return `${secs / 86400}d`
  if (secs % 3600 === 0) return `${secs / 3600}h`
  if (secs % 60 === 0) return `${secs / 60}m`
  return `${secs}s`
}

function barFillClass(pct: number): string {
  if (pct >= 80) return 'fill-warn'
  if (pct >= 45) return 'fill-mid'
  return 'fill-ok'
}

function prLabel(url: string | null): string | null {
  if (!url) return null
  const m = url.match(/\/pull\/(\d+)/)
  return m ? `PR #${m[1]}` : 'PR'
}

function priorityDotClass(priority: string): string {
  if (priority === 'p0' || priority === 'p1') return 'dot-red'
  if (priority === 'p2') return 'dot-peach'
  if (priority === 'p3') return 'dot-blue'
  return 'dot-muted'
}

function isTypingInField(): boolean {
  const active = document.activeElement
  if (!active) return false
  const tag = active.tagName.toLowerCase()
  return tag === 'input' || tag === 'textarea' || tag === 'select'
}

function isImeComposingKeyEvent(ke: KeyboardEvent): boolean {
  return Boolean(ke.isComposing) || ke.keyCode === 229
}

function looksLikeTaskId(value: string): boolean {
  return /^[a-z0-9][a-z0-9_-]*-\d+$/i.test(value.trim())
}

function askKindPresentation(kind: string): {
  label: string
  tagClass: string
  accentClass: string
} {
  if (kind === 'action')
    return { label: 'Action needed', tagClass: 'tag-warn', accentClass: 'card-accent-warn' }
  if (kind === 'secret')
    return { label: 'Secret needed', tagClass: 'tag-danger', accentClass: 'card-accent-danger' }
  return { label: 'Decision needed', tagClass: 'tag-review', accentClass: 'card-accent-review' }
}

/** Render `board ls --search` snippet highlighting `[matched]` tokens safely without innerHTML. */
function renderSnippetNode(snippet: string): HTMLElement {
  const box = el('div', { className: 'search-snippet' })
  const parts = snippet.split(/(\[[^\]\n]{1,60}\])/)
  for (const part of parts) {
    if (part.startsWith('[') && part.endsWith(']') && part.length > 2) {
      box.appendChild(el('mark', {}, part.slice(1, -1)))
    } else if (part) {
      box.appendChild(document.createTextNode(part))
    }
  }
  return box
}

export function bootFleetApp(surface: SurfaceMode): () => void {
  const rootEl = document.getElementById('app')
  if (!rootEl) return () => {}
  const root: HTMLElement = rootEl

  const state: UiState = {
    surface,
    scope: 'all',
    prevScopeBeforeSearch: 'all',
    prevSidebarTabBeforeSearch: 'now',
    sidebarTab: 'now',
    data: null,
    pendingData: null,
    boardDetail: {},
    loadingBoard: null,
    boardTab: {},
    boardFilter: '',
    queueFilter: '',
    queuePriority: '',
    searchQuery: '',
    searchBoard: '',
    searchIncludeIcebox: true,
    searchTierFilter: 'all',
    searchResult: null,
    searching: false,
    asksFilter: 'open',
    asksCache: {},
    loadingAsks: null,
    runsList: null,
    loadingRuns: false,
    runStateFilter: 'all',
    runKindFilter: '',
    runFilterText: '',
    activeRunLogId: null,
    runLogsCache: {},
    loadingRunLogId: null,
    activeTaskId: null,
    taskHistory: [],
    taskDetails: {},
    taskRunsCache: {},
    loadingTaskId: null,
    noteDrafts: {},
    boardOrder: [],
    busyAction: null,
    toast: null,
    openSteerRunId: null,
    steerDrafts: {},
    confirmCancelRunId: null,
    askSelectedOption: {},
    askDrafts: {},
    expandedAsks: {},
    openDetails: {},
    showAllWaiting: false
  }

  let toastTimer: ReturnType<typeof setTimeout> | null = null
  let cancelConfirmTimer: ReturnType<typeof setTimeout> | null = null
  let clockTimer: ReturnType<typeof setInterval> | null = null
  let focusoutTimer: ReturnType<typeof setTimeout> | null = null
  let pointerReleaseTimer: ReturnType<typeof setTimeout> | null = null
  let pointerActive = false
  let disposed = false
  let scopeSeq = 0
  let searchSeq = 0
  let pendingRender = false
  let manualRefreshCount = 0
  let manualRefreshSawUpdated = false
  let lastManualRefreshUpdatedAt = 0
  const inFlightBoardLoads = new Map<string, Promise<void>>()
  const boardLoadSeq = new Map<string, number>()
  const inFlightAsksLoads = new Map<AskFilterStatus, Promise<void>>()
  const asksLoadSeq = new Map<AskFilterStatus, number>()
  let inFlightRunsLoad: Promise<void> | null = null
  let runsLoadSeq = 0
  const inFlightTaskDetails = new Map<string, Promise<void>>()
  const taskDetailSeq = new Map<string, number>()
  const taskDetailWasActive = new Map<string, boolean>()
  const inFlightRunLogs = new Map<string, Promise<void>>()
  const runLogsSeq = new Map<string, number>()
  const runLogWasLive = new Map<string, boolean>()
  let boardOrderSaveSeq = 0
  let boardOrderAckedSeq = 0
  let confirmedBoardOrder: string[] = []
  let activeDrag: {
    slug: string
    group: 'active' | 'paused'
    sourceEl: HTMLElement | null
  } | null = null
  let currentDropTarget: {
    el: HTMLElement
    slug: string
    position: 'before' | 'after'
  } | null = null

  function addClass(node: HTMLElement | null | undefined, cls: string): void {
    if (!node) return
    if (node.classList) {
      node.classList.add(cls)
      return
    }
    const parts = node.className.split(/\s+/).filter(Boolean)
    if (!parts.includes(cls)) {
      parts.push(cls)
      node.className = parts.join(' ')
    }
  }

  function removeClass(node: HTMLElement | null | undefined, cls: string): void {
    if (!node) return
    if (node.classList) {
      node.classList.remove(cls)
      return
    }
    node.className = node.className
      .split(/\s+/)
      .filter((c) => c && c !== cls)
      .join(' ')
  }

  function isDeferringRender(): boolean {
    if (disposed) return false
    return isTypingInField() || activeDrag !== null || pointerActive
  }

  function clearPointerReleaseTimer(): void {
    if (pointerReleaseTimer) {
      clearTimeout(pointerReleaseTimer)
      pointerReleaseTimer = null
    }
  }

  function clearPointerActive(flush: boolean): void {
    clearPointerReleaseTimer()
    if (!pointerActive) return
    pointerActive = false
    if (flush) flushDeferredRender()
  }

  function flushDeferredRender(): void {
    if (disposed || isDeferringRender()) return
    if (state.pendingData) {
      const next = state.pendingData
      const hadPendingRender = pendingRender
      state.pendingData = null
      pendingRender = false
      if (!state.data || next.updatedAt >= state.data.updatedAt) {
        applyIncomingData(next, { refreshActiveDetail: true })
      } else if (hadPendingRender) {
        render()
      }
    } else if (pendingRender) {
      pendingRender = false
      render()
    }
  }

  function clearDropIndicator(): void {
    if (!currentDropTarget) return
    removeClass(currentDropTarget.el, 'drop-before')
    removeClass(currentDropTarget.el, 'drop-after')
    currentDropTarget = null
  }

  function endBoardDrag(flush = true): void {
    clearDropIndicator()
    if (activeDrag) {
      removeClass(activeDrag.sourceEl, 'is-dragging')
      activeDrag = null
    }
    clearPointerActive(false)
    if (flush) flushDeferredRender()
  }

  function computeDropPosition(ev: Event, node: HTMLElement): 'before' | 'after' {
    const rect = typeof node.getBoundingClientRect === 'function' ? node.getBoundingClientRect() : null
    const clientY = typeof (ev as DragEvent).clientY === 'number' ? (ev as DragEvent).clientY : 0
    if (rect && rect.height > 0 && clientY >= rect.top + rect.height / 2) {
      return 'after'
    }
    return 'before'
  }

  async function saveBoardOrder(
    nextOrder: string[],
    opts: { notifyReset?: boolean; focusSlug?: string } = {}
  ): Promise<void> {
    const seq = ++boardOrderSaveSeq
    state.boardOrder = [...nextOrder]
    render()
    if (opts.focusSlug) {
      const focusTarget = root.querySelector<HTMLElement>(`[data-board-slug="${opts.focusSlug}"]`)
      if (focusTarget && typeof focusTarget.focus === 'function') {
        focusTarget.focus()
      }
    }
    try {
      const res = (await orca.plugin.request('fleet.setBoardOrder', {
        order: nextOrder
      })) as ActionResult
      if (disposed || seq !== boardOrderSaveSeq) return
      boardOrderAckedSeq = seq
      if (!res.ok) {
        state.boardOrder = [...confirmedBoardOrder]
        showToast('err', res.message || 'Could not save board order')
        return
      }
      confirmedBoardOrder = [...nextOrder]
      if (state.data) {
        state.data = { ...state.data, boardOrder: [...nextOrder] }
      }
      if (opts.notifyReset) {
        showToast('ok', res.message || 'Reset board order to default')
      }
    } catch (err) {
      if (disposed || seq !== boardOrderSaveSeq) return
      boardOrderAckedSeq = seq
      state.boardOrder = [...confirmedBoardOrder]
      showToast('err', err instanceof Error ? err.message : String(err))
    }
  }

  function attachBoardDragHandlers(
    node: HTMLElement,
    board: FleetBoard,
    group: 'active' | 'paused',
    canDrag: boolean
  ): void {
    node.setAttribute('data-board-slug', board.slug)
    node.setAttribute('data-board-group', group)
    if (!canDrag) return

    node.setAttribute('draggable', 'true')
    addClass(node, 'draggable-board')

    node.addEventListener('dragstart', (ev) => {
      activeDrag = { slug: board.slug, group, sourceEl: node }
      addClass(node, 'is-dragging')
      const dt = (ev as DragEvent).dataTransfer
      if (dt) {
        dt.effectAllowed = 'move'
        try {
          dt.setData('text/plain', board.slug)
        } catch {
          // Some environments restrict setData
        }
      }
    })

    node.addEventListener('dragover', (ev) => {
      if (!activeDrag || activeDrag.group !== group || activeDrag.slug === board.slug) {
        if (currentDropTarget?.el === node) clearDropIndicator()
        return
      }
      ev.preventDefault()
      const dt = (ev as DragEvent).dataTransfer
      if (dt) dt.dropEffect = 'move'
      const position = computeDropPosition(ev, node)
      if (currentDropTarget?.el !== node || currentDropTarget.position !== position) {
        clearDropIndicator()
        addClass(node, position === 'before' ? 'drop-before' : 'drop-after')
        currentDropTarget = { el: node, slug: board.slug, position }
      }
    })

    node.addEventListener('dragleave', (ev) => {
      const related = (ev as DragEvent).relatedTarget as Node | null
      if (related && typeof node.contains === 'function' && node.contains(related)) return
      if (currentDropTarget?.el === node) clearDropIndicator()
    })

    node.addEventListener('drop', (ev) => {
      if (!activeDrag || activeDrag.group !== group) return
      ev.preventDefault()
      const fromSlug = activeDrag.slug
      const position =
        currentDropTarget?.el === node ? currentDropTarget.position : computeDropPosition(ev, node)
      endBoardDrag(false)
      const boards = state.pendingData?.snapshot.boards ?? state.data?.snapshot.boards ?? []
      const nextOrder = reorderBoardGroup(
        boards,
        state.boardOrder,
        group,
        fromSlug,
        board.slug,
        position
      )
      if (nextOrder) {
        void saveBoardOrder(nextOrder)
      }
      flushDeferredRender()
    })

    node.addEventListener('dragend', () => {
      endBoardDrag()
    })

    node.addEventListener('keydown', (ev) => {
      const ke = ev as KeyboardEvent
      if (!ke.altKey || ke.metaKey || ke.ctrlKey || ke.shiftKey) return
      if (ke.key !== 'ArrowUp' && ke.key !== 'ArrowDown') return
      ke.preventDefault()
      const boards = state.data?.snapshot.boards ?? []
      const nextOrder = moveBoardInGroup(
        boards,
        state.boardOrder,
        group,
        board.slug,
        ke.key === 'ArrowUp' ? -1 : 1
      )
      if (nextOrder) {
        void saveBoardOrder(nextOrder, { focusSlug: board.slug })
      }
    })
  }

  function allKnownBoards(): FleetBoard[] {
    const snap = state.data?.snapshot
    if (!snap) return []
    const active = orderBoards(
      snap.boards.filter((b) => b.status === 'active'),
      state.boardOrder
    )
    const paused = orderBoards(
      snap.boards.filter((b) => b.status === 'paused'),
      state.boardOrder
    )
    const closed = snap.boards.filter((b) => b.status !== 'active' && b.status !== 'paused')
    return snap.feedbackBoard
      ? [...active, ...paused, ...closed, snap.feedbackBoard]
      : [...active, ...paused, ...closed]
  }

  function findBoardBySlug(slug: string): FleetBoard | null {
    return allKnownBoards().find((b) => b.slug === slug) ?? null
  }

  function snapshotHasBoard(snap: FleetSnapshot | undefined | null, slug: string): boolean {
    if (!snap) return false
    if (snap.feedbackBoard?.slug === slug) return true
    return snap.boards.some((b) => b.slug === slug)
  }

  function isUnknownBoardInLoadedSnapshot(
    slug: string,
    payload: FleetStatePayload | null = state.data
  ): boolean {
    if (STATIC_SCOPES.has(slug)) return false
    if (!payload || payload.error) return false
    return !snapshotHasBoard(payload.snapshot, slug)
  }

  function tickLiveTimes(): void {
    if (disposed || document.hidden) return
    const nowMs = Date.now()
    document.querySelectorAll<HTMLElement>('[data-live-iso]').forEach((node) => {
      const iso = node.getAttribute('data-live-iso')
      const kind = node.getAttribute('data-live-kind') as LiveTimeKind | null
      if (!iso || !kind) return
      const prefix = node.getAttribute('data-live-prefix') ?? ''
      const formatted = formatLiveTime(kind, iso, nowMs)
      const next = formatted ? `${prefix}${formatted}` : ''
      if (node.textContent !== next) {
        node.textContent = next
      }
    })
  }

  function startClock(): void {
    if (disposed || clockTimer || document.hidden) return
    tickLiveTimes()
    clockTimer = setInterval(tickLiveTimes, 1000)
  }

  function stopClock(): void {
    if (clockTimer) {
      clearInterval(clockTimer)
      clockTimer = null
    }
  }

  const onDocumentVisibilityChange = (): void => {
    if (disposed) return
    if (document.hidden) stopClock()
    else startClock()
  }

  const onDocumentKeyDown = (ev: KeyboardEvent): void => {
    if (disposed || isImeComposingKeyEvent(ev)) return
    if (
      !ev.repeat &&
      ev.ctrlKey &&
      !ev.metaKey &&
      !ev.altKey &&
      !ev.shiftKey &&
      (ev.code === 'Space' || ev.key === ' ')
    ) {
      ev.preventDefault()
      void (orca.plugin.request('fleet.toggleDashboard', {}) as Promise<ActionResult>)
        .then((res) => {
          if (disposed) return
          if (res && !res.ok && res.message) showToast('err', res.message)
        })
        .catch((err) => {
          if (disposed) return
          showToast('err', err instanceof Error ? err.message : String(err))
        })
      return
    }
    if (ev.key === 'Escape') {
      if (state.activeRunLogId) {
        closeRunLogs()
        return
      }
      if (state.activeTaskId) {
        closeTaskDetail()
        return
      }
      if (state.scope === 'search' && !isTypingInField()) {
        exitSearchScope()
        return
      }
    }
    if (
      ev.key === '/' &&
      !ev.metaKey &&
      !ev.ctrlKey &&
      !ev.altKey &&
      !state.activeRunLogId &&
      !state.activeTaskId &&
      !isTypingInField()
    ) {
      const input = (document.getElementById('af-global-search') ??
        document.getElementById('af-search-page-input')) as HTMLInputElement | null
      if (input) {
        ev.preventDefault()
        input.focus()
        input.select()
      }
    }
  }

  const onDocumentFocusOut = (): void => {
    if (disposed) return
    if (focusoutTimer) clearTimeout(focusoutTimer)
    focusoutTimer = setTimeout(() => {
      focusoutTimer = null
      if (disposed) return
      flushDeferredRender()
    }, 50)
  }

  const onDocumentPointerDown = (ev: Event): void => {
    if (disposed) return
    const button = (ev as MouseEvent | undefined)?.button
    if (typeof button === 'number' && button !== 0) return
    clearPointerReleaseTimer()
    pointerActive = true
  }

  const onDocumentPointerUp = (): void => {
    if (disposed || !pointerActive) return
    clearPointerReleaseTimer()
    pointerReleaseTimer = setTimeout(() => {
      pointerReleaseTimer = null
      if (disposed) return
      pointerActive = false
      flushDeferredRender()
    }, 0)
  }

  const onDocumentPointerCancel = (): void => {
    if (disposed) return
    clearPointerActive(true)
  }

  const onWindowBlur = (): void => {
    if (disposed) return
    clearPointerActive(true)
  }

  const onDocumentDragEnd = (): void => {
    if (disposed) return
    if (activeDrag) {
      endBoardDrag()
    } else if (pointerActive) {
      clearPointerActive(true)
    }
  }

  const win = typeof window !== 'undefined' ? window : null

  document.addEventListener('visibilitychange', onDocumentVisibilityChange)
  document.addEventListener('keydown', onDocumentKeyDown)
  document.addEventListener('focusout', onDocumentFocusOut)
  document.addEventListener('pointerdown', onDocumentPointerDown, true)
  document.addEventListener('mousedown', onDocumentPointerDown, true)
  document.addEventListener('pointerup', onDocumentPointerUp, true)
  document.addEventListener('mouseup', onDocumentPointerUp, true)
  document.addEventListener('pointercancel', onDocumentPointerCancel, true)
  document.addEventListener('dragend', onDocumentDragEnd)
  win?.addEventListener('blur', onWindowBlur)

  function dismissToast(): void {
    if (toastTimer) {
      clearTimeout(toastTimer)
      toastTimer = null
    }
    if (!state.toast) return
    state.toast = null
    render()
  }

  function showToast(kind: 'ok' | 'err', text: string): void {
    if (disposed) return
    state.toast = { kind, text }
    if (toastTimer) clearTimeout(toastTimer)
    toastTimer = setTimeout(() => {
      if (disposed) return
      toastTimer = null
      state.toast = null
      if (isDeferringRender()) {
        pendingRender = true
        return
      }
      render()
    }, kind === 'err' ? TOAST_ERR_MS : TOAST_OK_MS)
    render()
  }

  function renderToastBanner(): HTMLElement | null {
    if (!state.toast) return null
    const isErr = state.toast.kind === 'err'
    return el(
      'div',
      {
        className: `banner ${isErr ? 'banner-err' : 'banner-ok'}`,
        role: isErr ? 'alert' : 'status'
      },
      el('span', { className: 'banner-text' }, state.toast.text),
      el(
        'button',
        {
          className: 'banner-dismiss',
          type: 'button',
          'aria-label': 'Dismiss notification',
          title: 'Dismiss',
          onClick: () => dismissToast()
        },
        '×'
      )
    )
  }

  function requestSurface(input: {
    taskId: string
    askId?: number
    device?: string
  }): Promise<ActionResult> {
    return orca.plugin.request('fleet.surface', input, {
      timeoutMs: SURFACE_REQUEST_TIMEOUT_MS
    }) as Promise<ActionResult>
  }

  function isViewingNonOpenAsks(): boolean {
    if (state.asksFilter === 'open') return false
    if (state.surface === 'dashboard') return state.scope === 'asks'
    return STATIC_SCOPES.has(state.scope) && state.scope !== 'search' && state.sidebarTab === 'asks'
  }

  function renderAfterFetch(silent: boolean): void {
    if (disposed) return
    if (silent && isDeferringRender()) {
      pendingRender = true
      return
    }
    render()
  }

  async function runAction(key: string, fn: () => Promise<ActionResult>): Promise<void> {
    if (disposed || state.busyAction) return
    state.busyAction = key
    render()
    try {
      const res = await fn()
      if (disposed) return
      showToast(res.ok ? 'ok' : 'err', res.message)
      if (res.ok && !STATIC_SCOPES.has(state.scope) && !isUnknownBoardInLoadedSnapshot(state.scope)) {
        const cached = state.boardDetail[state.scope]
        void loadBoardDetail(state.scope, {
          silent: Boolean(cached && !cached.error),
          force: true
        })
      }
      if (res.ok && state.activeTaskId) {
        const cached = state.taskDetails[state.activeTaskId]
        void fetchTaskDetail(state.activeTaskId, {
          silent: Boolean(cached?.detail && !cached.error),
          force: true
        })
      }
      if (res.ok && isViewingNonOpenAsks()) {
        const cached = state.asksCache[state.asksFilter]
        void loadAsks(state.asksFilter, {
          silent: Boolean(cached && !cached.error),
          force: true
        })
      }
      if (res.ok && state.surface === 'dashboard' && state.scope === 'runs') {
        void loadRuns({
          silent: Boolean(state.runsList && !state.runsList.error),
          force: true
        })
      }
      if (res.ok && state.activeRunLogId) {
        const cached = state.runLogsCache[state.activeRunLogId]
        void fetchRunLogs(state.activeRunLogId, {
          silent: Boolean(cached && !cached.error),
          force: true
        })
      }
    } catch (err) {
      if (disposed) return
      showToast('err', err instanceof Error ? err.message : String(err))
    } finally {
      state.busyAction = null
      render()
    }
  }

  async function loadBoardDetail(
    board: string,
    opts: { silent?: boolean; force?: boolean } = {}
  ): Promise<void> {
    const silent = Boolean(opts.silent)
    const existing = inFlightBoardLoads.get(board)
    if (existing && !opts.force) {
      if (!silent) {
        state.loadingBoard = board
        render()
      }
      return existing
    }

    const seq = (boardLoadSeq.get(board) ?? 0) + 1
    boardLoadSeq.set(board, seq)
    if (!silent) {
      state.loadingBoard = board
      render()
    }

    let task: Promise<void> | undefined
    task = (async () => {
      try {
        const detail = (await orca.plugin.request('fleet.boardDetail', {
          board
        })) as BoardDetailPayload
        if (boardLoadSeq.get(board) !== seq) return
        const prev = state.boardDetail[board]
        if (!silent || !detail.error || !prev || prev.error) {
          state.boardDetail[board] = detail
        }
      } catch (err) {
        if (boardLoadSeq.get(board) !== seq) return
        const prev = state.boardDetail[board]
        if (!silent || !prev || prev.error) {
          state.boardDetail[board] = {
            board,
            tasks: [],
            iceboxTasks: [],
            recentDone: [],
            recentDropped: [],
            error: err instanceof Error ? err.message : String(err)
          }
        }
      } finally {
        if (inFlightBoardLoads.get(board) === task) {
          inFlightBoardLoads.delete(board)
        }
        if (boardLoadSeq.get(board) === seq) {
          if (state.loadingBoard === board) {
            state.loadingBoard = null
          }
          renderAfterFetch(silent)
        }
      }
    })()

    inFlightBoardLoads.set(board, task)
    return task
  }

  async function runGlobalSearch(
    query: string,
    opts: { board?: string; switchScope?: boolean } = {}
  ): Promise<void> {
    const trimmed = query.trim()
    state.searchQuery = query
    if (opts.board !== undefined) state.searchBoard = opts.board
    if (state.searchBoard && isUnknownBoardInLoadedSnapshot(state.searchBoard)) {
      state.searchBoard = ''
    }
    if (opts.switchScope !== false) {
      clearOpenDrawers()
      if (state.scope !== 'search') {
        scopeSeq += 1
        recordScopeBeforeSearch()
        state.scope = 'search'
      }
    }
    const reqId = ++searchSeq
    if (!trimmed) {
      state.searchResult = null
      state.searching = false
      render()
      return
    }
    state.searching = true
    render()
    try {
      const res = (await orca.plugin.request('fleet.search', {
        query: trimmed,
        board: state.searchBoard || undefined,
        includeIcebox: state.searchIncludeIcebox
      })) as SearchResultPayload
      if (reqId !== searchSeq) return
      state.searchResult = res
    } catch (err) {
      if (reqId !== searchSeq) return
      state.searchResult = {
        query: trimmed,
        board: state.searchBoard || null,
        tasks: [],
        error: err instanceof Error ? err.message : String(err)
      }
    } finally {
      if (reqId === searchSeq) {
        state.searching = false
        render()
      }
    }
  }

  async function loadAsks(
    status: AskFilterStatus,
    opts: { silent?: boolean; force?: boolean } = {}
  ): Promise<void> {
    const silent = Boolean(opts.silent)
    if (!silent) {
      state.asksFilter = status
    }
    if (status === 'open') {
      if (!silent) render()
      return
    }
    const existing = inFlightAsksLoads.get(status)
    if (existing && !opts.force) {
      if (!silent) {
        state.loadingAsks = status
        render()
      }
      return existing
    }

    const seq = (asksLoadSeq.get(status) ?? 0) + 1
    asksLoadSeq.set(status, seq)
    if (!silent) {
      state.loadingAsks = status
      render()
    }

    let task: Promise<void> | undefined
    task = (async () => {
      try {
        const res = (await orca.plugin.request('fleet.asks', {
          status,
          limit: 80
        })) as AsksListPayload
        if (asksLoadSeq.get(status) !== seq) return
        const prev = state.asksCache[status]
        if (!silent || !res.error || !prev || prev.error) {
          state.asksCache[status] = res
        }
      } catch (err) {
        if (asksLoadSeq.get(status) !== seq) return
        const prev = state.asksCache[status]
        if (!silent || !prev || prev.error) {
          state.asksCache[status] = {
            status,
            board: null,
            asks: [],
            error: err instanceof Error ? err.message : String(err)
          }
        }
      } finally {
        if (inFlightAsksLoads.get(status) === task) {
          inFlightAsksLoads.delete(status)
        }
        if (asksLoadSeq.get(status) === seq) {
          if (state.loadingAsks === status) {
            state.loadingAsks = null
          }
          renderAfterFetch(silent)
        }
      }
    })()

    inFlightAsksLoads.set(status, task)
    return task
  }

  async function loadRuns(opts: { silent?: boolean; force?: boolean } = {}): Promise<void> {
    const silent = Boolean(opts.silent)
    if (inFlightRunsLoad && !opts.force) {
      if (!silent) {
        state.loadingRuns = true
        render()
      }
      return inFlightRunsLoad
    }

    const seq = ++runsLoadSeq
    if (!silent) {
      state.loadingRuns = true
      render()
    }

    let task: Promise<void> | undefined
    task = (async () => {
      try {
        const res = (await orca.plugin.request('fleet.runs', {
          limit: 120
        })) as RunsListPayload
        if (runsLoadSeq !== seq) return
        const prev = state.runsList
        if (!silent || !res.error || !prev || prev.error) {
          state.runsList = res
        }
      } catch (err) {
        if (runsLoadSeq !== seq) return
        const prev = state.runsList
        if (!silent || !prev || prev.error) {
          state.runsList = {
            runs: [],
            error: err instanceof Error ? err.message : String(err)
          }
        }
      } finally {
        if (inFlightRunsLoad === task) {
          inFlightRunsLoad = null
        }
        if (runsLoadSeq === seq) {
          state.loadingRuns = false
          renderAfterFetch(silent)
        }
      }
    })()

    inFlightRunsLoad = task
    return task
  }

  function isRunCurrentlyLive(runId: string): boolean {
    const snapRuns = state.data?.snapshot.runs
    if (snapRuns) {
      const snapRun = snapRuns.find((r) => r.id === runId)
      return snapRun ? isLiveRunState(snapRun.state) : false
    }
    const fallbackRun =
      (state.runsList?.runs ?? []).find((r) => r.id === runId) ??
      Object.values(state.taskRunsCache)
        .flat()
        .find((r) => r.id === runId)
    return fallbackRun ? isLiveRunState(fallbackRun.state) : false
  }

  function isTerminalTaskStatus(status: string | null | undefined): boolean {
    return status === 'done' || status === 'dropped'
  }

  function isTaskCurrentlyActive(taskId: string): boolean {
    const snap = state.data?.snapshot
    if (snap) {
      if (snap.runs.some((r) => r.taskId === taskId && isLiveRunState(r.state))) {
        return true
      }
      const activeSnapTask = snap.activeTasks.find((t) => t.id === taskId)
      if (activeSnapTask && !isTerminalTaskStatus(activeSnapTask.status)) {
        return true
      }
    }
    const cachedDetail = state.taskDetails[taskId]?.detail
    if (cachedDetail) {
      return !isTerminalTaskStatus(cachedDetail.status)
    }
    return false
  }

  function refreshActiveDetailView(opts: { silent?: boolean; force?: boolean } = {}): Promise<void> | null {
    const tasks: Promise<void>[] = []

    if (!STATIC_SCOPES.has(state.scope) && !isUnknownBoardInLoadedSnapshot(state.scope)) {
      const cached = state.boardDetail[state.scope]
      tasks.push(
        loadBoardDetail(state.scope, {
          silent: opts.silent ?? Boolean(cached && !cached.error),
          force: opts.force
        })
      )
    } else if (state.surface === 'dashboard' && state.scope === 'runs') {
      tasks.push(
        loadRuns({
          silent: opts.silent ?? Boolean(state.runsList && !state.runsList.error),
          force: opts.force
        })
      )
    } else if (isViewingNonOpenAsks()) {
      const cached = state.asksCache[state.asksFilter]
      tasks.push(
        loadAsks(state.asksFilter, {
          silent: opts.silent ?? Boolean(cached && !cached.error),
          force: opts.force
        })
      )
    }

    if (state.activeRunLogId) {
      const runId = state.activeRunLogId
      const cached = state.runLogsCache[runId]
      const hasValidCache = Boolean(cached && !cached.error)
      const isLive = isRunCurrentlyLive(runId)
      const wasLive = runLogWasLive.get(runId) ?? false
      const transitionedToTerminal = wasLive && !isLive
      runLogWasLive.set(runId, isLive)
      if (opts.force || isLive || transitionedToTerminal || !hasValidCache) {
        tasks.push(
          fetchRunLogs(runId, {
            silent: opts.silent ?? hasValidCache,
            force: Boolean(opts.force || transitionedToTerminal)
          })
        )
      }
    }

    if (state.activeTaskId) {
      const taskId = state.activeTaskId
      const cached = state.taskDetails[taskId]
      const hasValidCache = Boolean(cached?.detail && !cached.error)
      const isActive = isTaskCurrentlyActive(taskId)
      const wasActive = taskDetailWasActive.get(taskId) ?? false
      const transitionedToTerminal = wasActive && !isActive
      taskDetailWasActive.set(taskId, isActive)
      if (opts.force || isActive || transitionedToTerminal || !hasValidCache) {
        tasks.push(
          fetchTaskDetail(taskId, {
            silent: opts.silent ?? hasValidCache,
            force: Boolean(opts.force || transitionedToTerminal)
          })
        )
      }
    }

    if (tasks.length === 0) return null
    if (tasks.length === 1) return tasks[0]
    return Promise.all(tasks).then(() => undefined)
  }

  async function refreshCurrentView(): Promise<void> {
    if (disposed) return
    manualRefreshCount += 1
    if (manualRefreshCount === 1) {
      manualRefreshSawUpdated = false
    }
    const detailPromise = refreshActiveDetailView({ force: true })
    const snapshotPromise = (async () => {
      try {
        const res = (await orca.plugin.request('fleet.refresh', {})) as FleetStatePayload | undefined
        if (disposed) return
        if (res && typeof res === 'object' && 'snapshot' in res) {
          if (
            !manualRefreshSawUpdated &&
            !isSnapshotStale(res) &&
            typeof res.updatedAt === 'number' &&
            res.updatedAt > 0
          ) {
            lastManualRefreshUpdatedAt = res.updatedAt
          }
          acceptIncomingSnapshot(res, { refreshActiveDetail: false })
        }
      } catch (err) {
        if (disposed) return
        showToast('err', err instanceof Error ? err.message : String(err))
      } finally {
        manualRefreshCount = Math.max(0, manualRefreshCount - 1)
      }
    })()
    await Promise.all(detailPromise ? [snapshotPromise, detailPromise] : [snapshotPromise])
  }

  async function fetchRunLogs(
    runId: string,
    opts: { silent?: boolean; force?: boolean } = {}
  ): Promise<void> {
    const silent = Boolean(opts.silent)
    const existing = inFlightRunLogs.get(runId)
    if (existing && !opts.force) {
      if (!silent) {
        state.loadingRunLogId = runId
        render()
      }
      return existing
    }

    const seq = (runLogsSeq.get(runId) ?? 0) + 1
    runLogsSeq.set(runId, seq)
    if (!silent) {
      state.loadingRunLogId = runId
      render()
    }

    let task: Promise<void> | undefined
    task = (async () => {
      try {
        const res = (await orca.plugin.request('fleet.runLogs', {
          runId,
          limit: 200
        })) as RunLogsPayload
        if (runLogsSeq.get(runId) !== seq) return
        const prev = state.runLogsCache[runId]
        if (!silent || !res.error || !prev || prev.error) {
          state.runLogsCache[runId] = res
        }
      } catch (err) {
        if (runLogsSeq.get(runId) !== seq) return
        const prev = state.runLogsCache[runId]
        if (!silent || !prev || prev.error) {
          state.runLogsCache[runId] = {
            runId,
            events: [],
            error: err instanceof Error ? err.message : String(err)
          }
        }
      } finally {
        if (inFlightRunLogs.get(runId) === task) {
          inFlightRunLogs.delete(runId)
        }
        if (runLogsSeq.get(runId) === seq) {
          if (state.loadingRunLogId === runId) state.loadingRunLogId = null
          renderAfterFetch(silent)
        }
      }
    })()

    inFlightRunLogs.set(runId, task)
    return task
  }

  function openRunLogs(runId: string): void {
    if (state.activeRunLogId && state.activeRunLogId !== runId) {
      runLogWasLive.delete(state.activeRunLogId)
    }
    state.activeRunLogId = runId
    runLogWasLive.set(runId, isRunCurrentlyLive(runId))
    const cached = state.runLogsCache[runId]
    void fetchRunLogs(runId, { silent: Boolean(cached && !cached.error) })
    render()
  }

  function closeRunLogs(): void {
    if (state.activeRunLogId) {
      runLogWasLive.delete(state.activeRunLogId)
    }
    state.activeRunLogId = null
    render()
  }

  async function fetchTaskDetail(
    taskId: string,
    opts: { silent?: boolean; force?: boolean } = {}
  ): Promise<void> {
    const silent = Boolean(opts.silent)
    const existing = inFlightTaskDetails.get(taskId)
    if (existing && !opts.force) {
      if (!silent) {
        state.loadingTaskId = taskId
        render()
      }
      return existing
    }

    const seq = (taskDetailSeq.get(taskId) ?? 0) + 1
    taskDetailSeq.set(taskId, seq)
    if (!silent) {
      state.loadingTaskId = taskId
      render()
    }

    let task: Promise<void> | undefined
    task = (async () => {
      try {
        const [res, runsRes] = await Promise.all([
          orca.plugin.request('fleet.taskDetail', { taskId }) as Promise<TaskDetailPayload>,
          (orca.plugin.request('fleet.runs', { taskId, limit: 15 }) as Promise<RunsListPayload>).catch(
            () => ({ runs: [], error: 'runs request failed' })
          )
        ])
        if (taskDetailSeq.get(taskId) !== seq) return
        const prev = state.taskDetails[taskId]
        if (!silent || (Boolean(res.detail) && !res.error) || !prev || !prev.detail || prev.error) {
          state.taskDetails[taskId] = res
        }
        if (Array.isArray(runsRes?.runs) && !runsRes.error) {
          state.taskRunsCache[taskId] = runsRes.runs
        }
        if (state.activeTaskId === taskId) {
          taskDetailWasActive.set(taskId, isTaskCurrentlyActive(taskId))
        }
      } catch (err) {
        if (taskDetailSeq.get(taskId) !== seq) return
        const prev = state.taskDetails[taskId]
        if (!silent || !prev || !prev.detail || prev.error) {
          state.taskDetails[taskId] = {
            taskId,
            detail: null,
            error: err instanceof Error ? err.message : String(err)
          }
        }
      } finally {
        if (inFlightTaskDetails.get(taskId) === task) {
          inFlightTaskDetails.delete(taskId)
        }
        if (taskDetailSeq.get(taskId) === seq) {
          if (state.loadingTaskId === taskId) state.loadingTaskId = null
          renderAfterFetch(silent)
        }
      }
    })()

    inFlightTaskDetails.set(taskId, task)
    return task
  }

  function openTaskDetail(taskId: string): void {
    if (state.activeTaskId && state.activeTaskId !== taskId) {
      taskDetailWasActive.delete(state.activeTaskId)
      state.taskHistory.push(state.activeTaskId)
    }
    state.activeTaskId = taskId
    taskDetailWasActive.set(taskId, isTaskCurrentlyActive(taskId))
    const cached = state.taskDetails[taskId]
    void fetchTaskDetail(taskId, { silent: Boolean(cached?.detail && !cached.error) })
    render()
  }

  function closeTaskDetail(): void {
    if (state.activeTaskId) {
      taskDetailWasActive.delete(state.activeTaskId)
    }
    state.activeTaskId = null
    state.taskHistory = []
    render()
  }

  function backTaskDetail(): void {
    const prev = state.taskHistory.pop()
    if (prev) {
      if (state.activeTaskId) {
        taskDetailWasActive.delete(state.activeTaskId)
      }
      state.activeTaskId = prev
      taskDetailWasActive.set(prev, isTaskCurrentlyActive(prev))
      const cached = state.taskDetails[prev]
      void fetchTaskDetail(prev, { silent: Boolean(cached?.detail && !cached.error) })
      render()
    } else {
      closeTaskDetail()
    }
  }

  function clearOpenDrawers(): void {
    if (state.activeTaskId) taskDetailWasActive.delete(state.activeTaskId)
    if (state.activeRunLogId) runLogWasLive.delete(state.activeRunLogId)
    state.activeTaskId = null
    state.activeRunLogId = null
    state.taskHistory = []
  }

  function recordScopeBeforeSearch(): void {
    if (isUnknownBoardInLoadedSnapshot(state.scope)) {
      state.prevScopeBeforeSearch = 'all'
      state.prevSidebarTabBeforeSearch = 'now'
      return
    }
    state.prevScopeBeforeSearch = state.scope
    if (state.scope === 'all') {
      state.prevSidebarTabBeforeSearch = state.sidebarTab === 'boards' ? 'boards' : 'now'
    } else if (state.scope === 'asks') {
      state.prevSidebarTabBeforeSearch = 'asks'
    } else if (state.scope === 'fleet') {
      state.prevSidebarTabBeforeSearch = 'fleet'
    } else {
      state.prevSidebarTabBeforeSearch = 'now'
    }
  }

  function exitSearchScope(): void {
    const targetScope = state.prevScopeBeforeSearch || 'all'
    selectScope(targetScope, {
      sidebarTab: targetScope === 'all' ? state.prevSidebarTabBeforeSearch : undefined
    })
  }

  function selectScope(nextScope: string, opts: { sidebarTab?: SidebarTab } = {}): void {
    if (disposed) return
    const unknownBoard = isUnknownBoardInLoadedSnapshot(nextScope)
    const resolvedScope = unknownBoard ? 'all' : nextScope
    scopeSeq += 1
    if (resolvedScope === 'search' && state.scope !== 'search') {
      recordScopeBeforeSearch()
    }
    state.scope = resolvedScope
    state.queueFilter = ''
    state.queuePriority = ''
    clearOpenDrawers()
    if (state.surface === 'sidebar') {
      if (resolvedScope === 'asks') state.sidebarTab = 'asks'
      else if (resolvedScope === 'fleet') state.sidebarTab = 'fleet'
      else if (resolvedScope === 'all') {
        state.sidebarTab = !unknownBoard && opts.sidebarTab === 'boards' ? 'boards' : 'now'
      }
    }
    if (resolvedScope === 'runs') {
      void loadRuns({ silent: Boolean(state.runsList && !state.runsList.error) })
    } else if (resolvedScope === 'asks' && state.asksFilter !== 'open') {
      const cached = state.asksCache[state.asksFilter]
      void loadAsks(state.asksFilter, { silent: Boolean(cached && !cached.error) })
    } else if (!STATIC_SCOPES.has(resolvedScope)) {
      const cached = state.boardDetail[resolvedScope]
      void loadBoardDetail(resolvedScope, { silent: Boolean(cached && !cached.error) })
    }
    render()
  }

  function openExternal(url: string): void {
    const trimmed = url.trim()
    if (!/^https?:\/\//i.test(trimmed)) {
      showToast('err', 'Invalid external URL — only http(s) links are allowed')
      return
    }
    if (orca.shell?.openExternal) {
      void orca.shell.openExternal(trimmed).catch(() => undefined)
    } else {
      showToast('err', 'Opening external URLs requires the Orca desktop app')
    }
  }

  function openWebUrl(pathSuffix = ''): void {
    const base = state.data?.webUrl
    if (!base) {
      showToast('err', 'Board Web URL not detected — set boardWebUrl in plugin settings')
      return
    }
    openExternal(`${base}${pathSuffix}`)
  }

  function resolveSecretFormUrl(secret: FleetSecretPrompt): string | null {
    if (secret.webUrl && /^https?:\/\//i.test(secret.webUrl)) {
      return secret.webUrl
    }
    const base = state.data?.webUrl
    if (base && /^https?:\/\//i.test(base)) {
      return `${base}/secrets/${encodeURIComponent(secret.requestId)}`
    }
    return null
  }

  function renderSecretCard(secret: FleetSecretPrompt): HTMLElement {
    const formUrl = resolveSecretFormUrl(secret)
    const fieldsSummary =
      secret.fields.length > 0
        ? secret.fields
            .map((f) => `${f.label || f.name}${f.optional ? ' (optional)' : ''}`)
            .join(', ')
        : null
    const metaParts: string[] = [secret.device]
    if (secret.agent) metaParts.push(secret.agent)
    metaParts.push(secret.requestId)

    const leftActions = el('div', { className: 'actions-left' })
    if (formUrl) {
      leftActions.appendChild(
        el(
          'button',
          {
            className: 'btn btn-secret',
            type: 'button',
            onClick: () => openExternal(formUrl)
          },
          'Open Secure Form ↗'
        )
      )
    } else {
      leftActions.appendChild(
        el(
          'span',
          { className: 'card-meta' },
          'Set boardWebUrl in settings to open the secure form.'
        )
      )
    }

    const rightActions = el(
      'div',
      { className: 'actions-right' },
      el('span', { className: 'secret-safe-hint' }, 'Zero-plaintext web form')
    )

    return el(
      'div',
      { className: 'card card-accent-danger secret-card', 'data-secret-id': secret.requestId },
      el(
        'div',
        { className: 'row-top' },
        el(
          'div',
          { className: 'badges' },
          el('span', { className: 'dot dot-live dot-red' }),
          el('span', { className: 'tag tag-danger' }, 'Secret Requested'),
          el(
            'span',
            { className: 'tag tag-muted', title: secret.device },
            shortDevice(secret.device)
          ),
          secret.sudoScope
            ? el('span', { className: 'tag tag-warn mono' }, secret.sudoScope)
            : null
        ),
        secret.expiresAt
          ? liveTimeEl('countdown', secret.expiresAt, 'meta-time meta-time-live mono', 'Expires ')
          : null
      ),
      el('div', { className: 'card-title' }, secret.label || 'Secret requested'),
      secret.reason ? el('div', { className: 'secret-reason' }, secret.reason) : null,
      fieldsSummary ? el('div', { className: 'card-sub' }, `Fields: ${fieldsSummary}`) : null,
      secret.url ? el('div', { className: 'card-meta mono' }, `Target: ${secret.url}`) : null,
      el('div', { className: 'card-meta mono' }, metaParts.join(' · ')),
      el('div', { className: 'actions' }, leftActions, rightActions)
    )
  }

  function renderPendingSecretsSection(secrets: FleetSecretPrompt[]): HTMLElement | null {
    if (secrets.length === 0) return null
    const sec = el('div', { className: 'section-block secret-section' })
    sec.appendChild(
      el(
        'div',
        { className: 'sec-hdr secret-sec-hdr' },
        el(
          'span',
          { className: 'sec-hdr-left' },
          el('span', { className: 'dot dot-live dot-red' }),
          el('span', {}, secrets.length === 1 ? 'Secret Requested' : 'Secrets Requested')
        ),
        el('span', { className: 'pill pill-danger mono' }, String(secrets.length))
      )
    )
    for (const s of secrets) {
      sec.appendChild(renderSecretCard(s))
    }
    return sec
  }

  async function copyText(value: string, label: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(value)
      showToast('ok', `Copied ${label}`)
    } catch {
      showToast('err', `Could not copy ${label}`)
    }
  }

  function renderSteerDrawer(run: FleetRun): HTMLElement {
    const input = el('input', {
      className: 'text-input',
      type: 'text',
      placeholder: `Send instruction to ${run.taskId ?? run.kind}…`
    })
    input.value = state.steerDrafts[run.id] ?? ''
    input.addEventListener('input', () => {
      state.steerDrafts[run.id] = input.value
    })
    input.addEventListener('click', (ev) => ev.stopPropagation())
    const sendSteer = () => {
      const msg = (state.steerDrafts[run.id] ?? '').trim()
      if (!msg) return
      void runAction(`steer:${run.id}`, async () => {
        const res = (await orca.plugin.request('fleet.steer', {
          runId: run.id,
          message: msg
        })) as ActionResult
        if (res.ok) {
          state.steerDrafts[run.id] = ''
          state.openSteerRunId = null
        }
        return res
      })
    }
    input.addEventListener('keydown', (ev) => {
      const ke = ev as KeyboardEvent
      if (isImeComposingKeyEvent(ke)) return
      if (ke.key === 'Enter') sendSteer()
    })
    return el(
      'div',
      { className: 'drawer', onClick: (ev) => ev.stopPropagation() },
      el(
        'div',
        { className: 'input-row' },
        input,
        el(
          'button',
          {
            className: 'btn btn-primary',
            type: 'button',
            disabled: Boolean(state.busyAction),
            onClick: sendSteer
          },
          'Send'
        )
      )
    )
  }

  function renderCancelButton(run: FleetRun): HTMLElement {
    const isCancelConfirm = state.confirmCancelRunId === run.id
    return el(
      'button',
      {
        className: 'btn btn-danger',
        type: 'button',
        disabled: Boolean(state.busyAction),
        onClick: (ev) => {
          ev.stopPropagation()
          if (!isCancelConfirm) {
            state.confirmCancelRunId = run.id
            if (cancelConfirmTimer) clearTimeout(cancelConfirmTimer)
            cancelConfirmTimer = setTimeout(() => {
              if (disposed) return
              if (state.confirmCancelRunId === run.id) {
                state.confirmCancelRunId = null
                if (isDeferringRender()) {
                  pendingRender = true
                  return
                }
                render()
              }
            }, 4000)
            render()
            return
          }
          state.confirmCancelRunId = null
          void runAction(`cancel:${run.id}`, () =>
            orca.plugin.request('fleet.cancel', {
              runId: run.id,
              reason: 'Cancelled from Orca Agent Fleet'
            }) as Promise<ActionResult>
          )
        }
      },
      isCancelConfirm ? 'Confirm stop?' : 'Stop'
    )
  }

  function renderLiveWorkCard(item: LiveWorkItem): HTMLElement {
    const { run, task, title, roleLabel, roleTone } = item
    const isSteerOpen = state.openSteerRunId === run.id
    const tagClass = `tag-${roleTone}`
    const accentClass = `card-accent-${roleTone}`
    const dotClass =
      roleTone === 'review'
        ? 'dot-mauve'
        : roleTone === 'merge'
          ? 'dot-green'
          : roleTone === 'warn'
            ? 'dot-peach'
            : 'dot-blue'

    const metaParts: string[] = []
    if (run.board) metaParts.push(run.board)
    if (run.taskId) metaParts.push(run.taskId)
    if (task?.priority) metaParts.push(`${task.priority}${task.size ? ` · ${task.size}` : ''}`)

    const leftActions = el('div', { className: 'actions-left' })
    if (run.taskId) {
      leftActions.appendChild(
        el(
          'button',
          {
            className: 'btn btn-primary',
            type: 'button',
            disabled: Boolean(state.busyAction),
            onClick: (ev) => {
              ev.stopPropagation()
              void runAction(`surface:${run.taskId}`, () =>
                requestSurface({ taskId: run.taskId! })
              )
            }
          },
          'Open Chat'
        )
      )
    }
    leftActions.appendChild(
      el(
        'button',
        {
          className: 'btn',
          type: 'button',
          onClick: (ev) => {
            ev.stopPropagation()
            state.openSteerRunId = isSteerOpen ? null : run.id
            render()
          }
        },
        isSteerOpen ? 'Close steer' : 'Steer'
      )
    )
    leftActions.appendChild(
      el(
        'button',
        {
          className: 'btn btn-ghost',
          type: 'button',
          onClick: (ev) => {
            ev.stopPropagation()
            openRunLogs(run.id)
          }
        },
        'Logs'
      )
    )
    if (task?.prUrl) {
      leftActions.appendChild(
        el(
          'button',
          {
            className: 'btn',
            type: 'button',
            onClick: (ev) => {
              ev.stopPropagation()
              openExternal(task.prUrl!)
            }
          },
          `${prLabel(task.prUrl) ?? 'PR'} ↗`
        )
      )
    }

    const rightActions = el('div', { className: 'actions-right' }, renderCancelButton(run))

    return el(
      'div',
      {
        className: `card ${accentClass}${run.taskId ? ' card-clickable' : ''}`,
        onClick: run.taskId ? () => openTaskDetail(run.taskId!) : () => openRunLogs(run.id)
      },
      el(
        'div',
        { className: 'row-top' },
        el(
          'div',
          { className: 'badges' },
          el('span', { className: `dot dot-live ${dotClass}` }),
          el('span', { className: `tag ${tagClass}` }, roleLabel),
          el('span', { className: 'tag tag-muted' }, shortDevice(run.device)),
          run.state === 'queued' ? el('span', { className: 'tag tag-warn' }, 'Queued') : null
        ),
        liveTimeEl('run', run.startedAt, 'meta-time meta-time-live mono')
      ),
      el('div', { className: 'card-title' }, title),
      metaParts.length > 0 ? el('div', { className: 'card-meta mono' }, metaParts.join(' · ')) : null,
      el('div', { className: 'actions' }, leftActions, rightActions),
      isSteerOpen ? renderSteerDrawer(run) : null
    )
  }

  function renderWaitingCard(item: WaitingTaskItem): HTMLElement {
    const { task, title, reasonLabel, reasonTone } = item
    const tagClass = `tag-${reasonTone}`
    const accentClass = `card-accent-${reasonTone}`
    const pr = prLabel(task.prUrl)

    const leftActions = el('div', { className: 'actions-left' })
    if (task.prUrl) {
      leftActions.appendChild(
        el(
          'button',
          {
            className: 'btn btn-primary',
            type: 'button',
            onClick: (ev) => {
              ev.stopPropagation()
              openExternal(task.prUrl!)
            }
          },
          `${pr ?? 'PR'} ↗`
        )
      )
    }
    leftActions.appendChild(
      el(
        'button',
        {
          className: task.prUrl ? 'btn' : 'btn btn-primary',
          type: 'button',
          disabled: Boolean(state.busyAction),
          onClick: (ev) => {
            ev.stopPropagation()
            void runAction(`surface:${task.id}`, () => requestSurface({ taskId: task.id }))
          }
        },
        'Open Chat'
      )
    )

    return el(
      'div',
      {
        className: `card card-clickable ${accentClass}`,
        onClick: () => openTaskDetail(task.id)
      },
      el(
        'div',
        { className: 'row-top' },
        el(
          'div',
          { className: 'badges' },
          el('span', { className: `tag ${tagClass}` }, reasonLabel),
          el(
            'span',
            { className: 'tag tag-muted mono' },
            `${task.priority}${task.size ? ` · ${task.size}` : ''}`
          )
        ),
        liveTimeEl('ago', task.updatedAt)
      ),
      el('div', { className: 'card-title' }, title),
      el('div', { className: 'card-meta mono' }, `${task.board} · ${task.id}`),
      el('div', { className: 'actions' }, leftActions)
    )
  }

  function renderCompactTaskRow(
    task: FleetTask,
    opts: { showBoard?: boolean; showTierBadge?: boolean; subtitle?: string | null; showSnippet?: boolean } = {}
  ): HTMLElement {
    const isAcceptedWork =
      task.status === 'doing' || task.status === 'review' || task.status === 'done'
    const title = stripStaleProposalPrefix(task.title, isAcceptedWork)
    const pr = prLabel(task.prUrl)
    const tier = opts.showTierBadge ? taskTierBadge(task) : null

    const dotClass =
      task.status === 'blocked'
        ? 'dot-red'
        : task.status === 'done'
          ? 'dot-green'
          : task.status === 'dropped' || task.cooledAt
            ? 'dot-muted'
            : priorityDotClass(task.priority)

    const leftCol = el(
      'div',
      { className: 'compact-row-col' },
      el(
        'div',
        { className: 'compact-row-main' },
        el('span', { className: `dot ${dotClass}` }),
        el('span', { className: 'compact-row-title' }, title)
      ),
      opts.subtitle ? el('div', { className: 'compact-row-sub mono' }, opts.subtitle) : null,
      opts.showSnippet && task.snippet ? renderSnippetNode(task.snippet) : null
    )

    const rightCol = el(
      'div',
      { className: 'compact-row-right mono' },
      task.expedited ? el('span', { className: 'tag tag-danger' }, 'expedited') : null,
      tier ? el('span', { className: `tag ${tier.tagClass}` }, tier.label) : null,
      !tier && task.auto && task.status === 'open' && !task.cooledAt
        ? el('span', { className: 'tag tag-ok' }, 'auto')
        : null,
      !tier && task.isProposal && task.status === 'open'
        ? el('span', { className: 'tag tag-warn' }, 'proposal')
        : null,
      task.reportCount > 0
        ? el('span', { className: 'tag tag-muted' }, `${task.reportCount}r`)
        : null,
      el('span', { className: 'tag tag-muted' }, `${task.priority}${task.size ? `·${task.size}` : ''}`),
      pr ? el('span', { className: 'tag tag-review' }, pr) : null,
      el('span', {}, opts.showBoard ? `${task.board} · ${task.id}` : task.id),
      liveTimeEl('ago', task.cooledAt ?? task.updatedAt, 'meta-time mono')
    )

    return el(
      'button',
      {
        className: 'compact-row',
        type: 'button',
        onClick: () => openTaskDetail(task.id)
      },
      leftCol,
      rightCol
    )
  }

  function renderRecentRunsList(
    runs: FleetRun[],
    opts: { showBoard?: boolean; openLogsOnClick?: boolean } = {}
  ): HTMLElement {
    const showBoard = Boolean(opts.showBoard)
    const openLogsOnClick = Boolean(opts.openLogsOnClick)
    return el(
      'div',
      { className: 'compact-list' },
      ...runs.map((run) => {
        const live = isLiveRunState(run.state)
        const succeeded = run.state === 'succeeded' || run.state === 'completed'
        const failed = run.state === 'failed' || run.state === 'timed_out' || run.state === 'orphaned'
        const statusDot = live
          ? 'dot-live dot-blue'
          : succeeded
            ? 'dot-green'
            : failed
              ? 'dot-red'
              : 'dot-muted'
        const role = humanRunRole(run.kind).label
        const title = cleanRunTitle(run, null)
        const stateTag = live
          ? el('span', { className: 'tag tag-worker' }, run.state)
          : failed
            ? el('span', { className: 'tag tag-danger' }, run.state)
            : run.state === 'cancelled'
              ? el('span', { className: 'tag tag-muted' }, 'cancelled')
              : null

        const innerMain = el(
          'div',
          { className: 'compact-row-col' },
          el(
            'div',
            { className: 'compact-row-main' },
            el('span', { className: `dot ${statusDot}` }),
            el('span', { className: 'compact-row-title' }, title)
          ),
          showBoard || run.taskId
            ? el(
                'div',
                { className: 'compact-row-sub mono' },
                [run.board, run.taskId, run.id.slice(0, 14)].filter(Boolean).join(' · ')
              )
            : null
        )

        const innerRight = el(
          'div',
          { className: 'compact-row-right mono' },
          stateTag,
          el('span', {}, `${role} · ${shortDevice(run.device)}`),
          liveTimeEl('ago', run.updatedAt ?? run.startedAt, 'meta-time mono'),
          el(
            'button',
            {
              className: 'link-chip',
              type: 'button',
              onClick: (ev) => {
                ev.stopPropagation()
                openRunLogs(run.id)
              }
            },
            'Logs'
          )
        )

        return el(
          'div',
          {
            className: 'compact-row',
            style: 'cursor:pointer;',
            onClick: () => (!openLogsOnClick && run.taskId ? openTaskDetail(run.taskId) : openRunLogs(run.id))
          },
          innerMain,
          innerRight
        )
      })
    )
  }

  function renderAskCard(ask: FleetAsk): HTMLElement {
    const isOpen = ask.status === 'open'
    const kindUi = askKindPresentation(ask.kind)
    const expanded = Boolean(state.expandedAsks[ask.id])
    const { headline, detail, truncated } = cleanAskQuestion(ask.question, expanded)
    const canAnswerInline = state.data?.canAnswerAsks !== false
    const selectedOpt = canAnswerInline
      ? (state.askSelectedOption[ask.id] ?? (ask.options.length === 1 ? ask.options[0] : ''))
      : ''

    const optList =
      isOpen && ask.options.length > 0
        ? el(
            'div',
            { className: 'opt-list' },
            ...ask.options.map((opt, idx) =>
              canAnswerInline
                ? el(
                    'button',
                    {
                      className: `opt-btn${selectedOpt === opt ? ' selected' : ''}`,
                      type: 'button',
                      onClick: () => {
                        state.askSelectedOption[ask.id] = selectedOpt === opt ? '' : opt
                        render()
                      }
                    },
                    el('span', { className: 'opt-num mono' }, `${idx + 1}.`),
                    el('span', {}, opt)
                  )
                : el(
                    'div',
                    { className: 'opt-btn', style: 'cursor:default;' },
                    el('span', { className: 'opt-num mono' }, `${idx + 1}.`),
                    el('span', {}, opt)
                  )
            )
          )
        : null

    let replyRow: HTMLElement | null = null
    if (isOpen) {
      if (state.data && !state.data.canAnswerAsks) {
        replyRow = el(
          'div',
          { className: 'input-row' },
          el(
            'div',
            { className: 'card-meta', style: 'flex:1;' },
            'Configure a --approver or --user token in boardUserHome to answer inline.'
          ),
          state.data.webUrl
            ? el(
                'button',
                {
                  className: 'btn btn-primary',
                  type: 'button',
                  onClick: () => openWebUrl(`/asks/${ask.id}`)
                },
                'Answer in Web UI ↗'
              )
            : null
        )
      } else {
        const replyInput = el('input', {
          className: 'text-input',
          type: 'text',
          placeholder: selectedOpt ? 'Optional note (⌘↵ sends)…' : 'Write a reply (⌘↵ sends)…'
        })
        replyInput.value = state.askDrafts[ask.id] ?? ''
        replyInput.addEventListener('input', () => {
          state.askDrafts[ask.id] = replyInput.value
        })

        const submitAnswer = () => {
          const note = (state.askDrafts[ask.id] ?? '').trim()
          const finalAnswer = selectedOpt && note ? `${selectedOpt} — ${note}` : note || selectedOpt
          if (!finalAnswer) {
            showToast('err', 'Pick an option or write a reply first')
            return
          }
          void runAction(`answer:${ask.id}`, async () => {
            const res = (await orca.plugin.request('fleet.answerAsk', {
              askId: ask.id,
              answer: finalAnswer
            })) as ActionResult
            if (res.ok) {
              delete state.askDrafts[ask.id]
              delete state.askSelectedOption[ask.id]
            }
            return res
          })
        }

        replyInput.addEventListener('keydown', (ev) => {
          const ke = ev as KeyboardEvent
          if (isImeComposingKeyEvent(ke)) return
          if (ke.key === 'Enter' && (ke.metaKey || ke.ctrlKey)) {
            ke.preventDefault()
            submitAnswer()
          }
        })

        replyRow = el(
          'div',
          { className: 'input-row' },
          replyInput,
          el(
            'button',
            {
              className: 'btn btn-primary',
              type: 'button',
              disabled: Boolean(state.busyAction),
              onClick: submitAnswer
            },
            selectedOpt && !(state.askDrafts[ask.id] ?? '').trim() ? 'Send Option' : 'Answer'
          )
        )
      }
    }

    const answeredBox =
      !isOpen && ask.answer
        ? el(
            'div',
            { className: 'ask-answered-box' },
            el(
              'div',
              { className: 'row-top' },
              el('span', { className: 'tag tag-ok' }, ask.status),
              ask.answeredAt
                ? liveTimeEl(
                    'ago',
                    ask.answeredAt,
                    'meta-time mono',
                    ask.answeredVia ? `${ask.answeredVia} · ` : ''
                  )
                : null
            ),
            el('div', { className: 'note-text' }, ask.answer)
          )
        : !isOpen
          ? el('div', { className: 'card-meta mono' }, `Status: ${ask.status}`)
          : null

    const leftFooter = el('div', { className: 'actions-left' })
    if (ask.task) {
      if (isOpen) {
        leftFooter.appendChild(
          el(
            'button',
            {
              className: 'btn btn-ghost',
              type: 'button',
              disabled: Boolean(state.busyAction),
              onClick: () =>
                void runAction(`surface-ask:${ask.id}`, () =>
                  requestSurface({
                    taskId: ask.task!,
                    askId: ask.id
                  })
                )
            },
            'Open Chat'
          )
        )
      }
      leftFooter.appendChild(
        el(
          'button',
          {
            className: 'btn btn-ghost',
            type: 'button',
            onClick: () => openTaskDetail(ask.task!)
          },
          'Task Details'
        )
      )
    }

    const rightFooter = el('div', { className: 'actions-right' })
    if (truncated || expanded) {
      rightFooter.appendChild(
        el(
          'button',
          {
            className: 'btn btn-ghost',
            type: 'button',
            onClick: () => {
              state.expandedAsks[ask.id] = !expanded
              render()
            }
          },
          expanded ? 'Less' : 'More'
        )
      )
    }
    if (state.data?.webUrl) {
      rightFooter.appendChild(
        el(
          'button',
          {
            className: 'btn btn-ghost',
            type: 'button',
            onClick: () => openWebUrl(`/asks/${ask.id}`)
          },
          'Web ↗'
        )
      )
    }

    return el(
      'div',
      { className: `card ${isOpen ? kindUi.accentClass : ''}` },
      el(
        'div',
        { className: 'row-top' },
        el(
          'div',
          { className: 'badges' },
          el('span', { className: `tag ${isOpen ? kindUi.tagClass : 'tag-muted'}` }, isOpen ? kindUi.label : ask.status),
          ask.task
            ? el(
                'button',
                {
                  className: 'link-chip',
                  type: 'button',
                  onClick: () => openTaskDetail(ask.task!)
                },
                ask.task
              )
            : el('span', { className: 'mono card-sub' }, ask.board),
          el('span', { className: 'mono card-sub' }, `#${ask.id}`)
        ),
        liveTimeEl('ago', ask.createdAt)
      ),
      el('div', { className: 'ask-headline' }, headline),
      detail ? el('div', { className: 'ask-detail' }, detail) : null,
      optList,
      replyRow,
      answeredBox,
      el('div', { className: 'actions' }, leftFooter, rightFooter)
    )
  }

  function renderTelemetryStrip(): HTMLElement {
    const snap = state.data?.snapshot
    const fh = snap?.usage?.fiveHour
    const sd = snap?.usage?.sevenDay
    const fhPct = fh ? Math.round(fh.percent) : null
    const sdPct = sd ? Math.round(sd.percent) : null
    const runners = (snap?.devices ?? []).filter((d) => d.role === 'runner')
    const runnerText =
      runners
        .map((d) =>
          d.freeUnits !== null && d.totalUnits !== null
            ? `${shortDevice(d.name)} ${d.freeUnits}/${d.totalUnits}u`
            : `${shortDevice(d.name)} ${d.status}`
        )
        .join(' · ') || 'No runners'

    const renderQuotaValue = (pct: number | null, resetsAt: string | null | undefined): HTMLElement => {
      if (pct === null) return el('span', { className: 'mono' }, '--')
      return formatLiveTime('countdown', resetsAt)
        ? liveTimeEl('countdown', resetsAt, 'mono', `${pct}% · `)
        : el('span', { className: 'mono' }, `${pct}%`)
    }

    return el(
      'button',
      {
        className: 'tele-strip',
        type: 'button',
        title: 'Click to inspect Quota, Devices & Leases',
        onClick: () => selectScope('fleet')
      },
      el(
        'span',
        { className: 'tele-item' },
        el('span', { className: 'tele-label' }, '5h'),
        el(
          'span',
          { className: 'mini-track' },
          el('span', {
            className: `bar-fill ${barFillClass(fhPct ?? 0)}`,
            style: `display:block;width:${Math.max(fhPct ? 6 : 0, Math.min(100, fhPct ?? 0))}%`
          })
        ),
        renderQuotaValue(fhPct, fh?.resetsAt)
      ),
      el('span', { className: 'tele-sep' }),
      el(
        'span',
        { className: 'tele-item' },
        el('span', { className: 'tele-label' }, '7d'),
        el(
          'span',
          { className: 'mini-track' },
          el('span', {
            className: `bar-fill ${barFillClass(sdPct ?? 0)}`,
            style: `display:block;width:${Math.max(sdPct ? 6 : 0, Math.min(100, sdPct ?? 0))}%`
          })
        ),
        renderQuotaValue(sdPct, sd?.resetsAt)
      ),
      el('span', { className: 'tele-sep' }),
      el('span', { className: 'tele-item mono' }, runnerText)
    )
  }

  function renderFullQuotaCards(): HTMLElement {
    const snap = state.data?.snapshot
    const fh = snap?.usage?.fiveHour
    const sd = snap?.usage?.sevenDay
    const fhPct = fh ? Math.round(fh.percent) : null
    const sdPct = sd ? Math.round(sd.percent) : null

    return el(
      'div',
      { className: 'quota-grid' },
      el(
        'div',
        { className: 'stat-card' },
        el(
          'div',
          { className: 'stat-top' },
          el('span', { className: 'stat-title' }, '5-Hour Window'),
          fh?.resetsAt ? liveTimeEl('countdown', fh.resetsAt, 'meta-time mono', 'Resets in ') : null
        ),
        el('div', { className: 'stat-big mono' }, fhPct !== null ? `${fhPct}%` : '--'),
        el(
          'div',
          { className: 'bar-track' },
          el('div', {
            className: `bar-fill ${barFillClass(fhPct ?? 0)}`,
            style: `width:${Math.max(fhPct ? 4 : 0, Math.min(100, fhPct ?? 0))}%`
          })
        )
      ),
      el(
        'div',
        { className: 'stat-card' },
        el(
          'div',
          { className: 'stat-top' },
          el('span', { className: 'stat-title' }, '7-Day Rolling Window'),
          sd?.resetsAt ? liveTimeEl('countdown', sd.resetsAt, 'meta-time mono', 'Resets in ') : null
        ),
        el('div', { className: 'stat-big mono' }, sdPct !== null ? `${sdPct}%` : '--'),
        el(
          'div',
          { className: 'bar-track' },
          el('div', {
            className: `bar-fill ${barFillClass(sdPct ?? 0)}`,
            style: `width:${Math.max(sdPct ? 4 : 0, Math.min(100, sdPct ?? 0))}%`
          })
        )
      )
    )
  }

  function renderDeviceGrid(devices: FleetDevice[]): HTMLElement {
    if (devices.length === 0) {
      return el('div', { className: 'calm-empty' }, 'No fleet devices reported yet.')
    }
    return el(
      'div',
      { className: 'dev-grid' },
      ...devices.map((d) => {
        const usedPct =
          d.freeUnits !== null && d.totalUnits !== null && d.totalUnits > 0
            ? Math.round(((d.totalUnits - d.freeUnits) / d.totalUnits) * 100)
            : null
        return el(
          'div',
          { className: 'dev-card' },
          el(
            'div',
            { className: 'dev-name' },
            el(
              'span',
              { className: 'brand-left' },
              el('span', { className: `dot ${d.status === 'online' ? 'dot-green' : 'dot-muted'}` }),
              el('span', {}, d.name)
            ),
            el('span', { className: `tag ${d.status === 'online' ? 'tag-ok' : 'tag-muted'}` }, d.status)
          ),
          d.freeUnits !== null && d.totalUnits !== null
            ? el(
                'div',
                { className: 'card-meta mono' },
                `${d.freeUnits}/${d.totalUnits} units free · priority ${d.preference}${d.repos.length > 0 ? ` · ${d.repos.length} repos` : ''}`
              )
            : el('div', { className: 'card-meta mono' }, d.role),
          usedPct !== null
            ? el(
                'div',
                { className: 'bar-track' },
                el('div', {
                  className: `bar-fill ${barFillClass(usedPct)}`,
                  style: `width:${Math.max(usedPct > 0 ? 6 : 0, Math.min(100, usedPct))}%`
                })
              )
            : null,
          d.runners.length > 0 ? el('div', { className: 'card-sub mono' }, d.runners.join(' · ')) : null,
          d.taints.length > 0 ? el('div', { className: 'card-sub mono' }, `taints: ${d.taints.join(', ')}`) : null
        )
      })
    )
  }

  function renderLeasesSection(leases: FleetLease[]): HTMLElement {
    const sec = el('div', { className: 'section-block' })
    sec.appendChild(
      el(
        'div',
        { className: 'sec-hdr' },
        el('span', {}, 'Active File Leases'),
        el('span', { className: 'mono' }, String(leases.length))
      )
    )
    if (leases.length === 0) {
      sec.appendChild(
        el('div', { className: 'calm-empty' }, el('span', { className: 'dot dot-green' }), 'No active file leases held.')
      )
      return sec
    }
    const list = el('div', { className: 'lease-list' })
    for (const l of leases) {
      const repoShort = l.repo.split('/').slice(-1)[0] || l.repo
      list.appendChild(
        el(
          'div',
          { className: 'lease-row' },
          el(
            'div',
            { className: 'badges', style: 'flex:1;min-width:0;' },
            el('span', { className: 'tag tag-muted mono' }, repoShort),
            el('span', { className: 'lease-glob mono' }, l.glob)
          ),
          el(
            'div',
            { className: 'badges mono' },
            l.task
              ? el(
                  'button',
                  { className: 'link-chip', type: 'button', onClick: () => openTaskDetail(l.task!) },
                  l.task
                )
              : null,
            el('span', { className: 'card-sub' }, l.agent.slice(0, 18)),
            liveTimeEl('countdown', l.expiresAt, 'meta-time mono', 'exp ')
          )
        )
      )
    }
    sec.appendChild(list)
    return sec
  }

  function renderRunLogDrawer(runId: string): HTMLElement {
    const cached = state.runLogsCache[runId]
    const isLoading = state.loadingRunLogId === runId && (!cached || Boolean(cached.error))
    const run =
      (state.surface === 'dashboard' && state.scope === 'runs'
        ? (state.runsList?.runs ?? []).find((r) => r.id === runId)
        : undefined) ??
      (state.data?.snapshot.runs ?? []).find((r) => r.id === runId) ??
      (state.runsList?.runs ?? []).find((r) => r.id === runId) ??
      Object.values(state.taskRunsCache)
        .flat()
        .find((r) => r.id === runId) ??
      null

    const header = el(
      'div',
      { className: 'detail-header' },
      el(
        'div',
        { className: 'badges' },
        state.surface === 'sidebar'
          ? el('button', { className: 'btn', type: 'button', onClick: closeRunLogs }, '← Back')
          : null,
        el('span', { className: 'mono', style: 'font-weight:650;' }, `Run Logs · ${runId.slice(0, 18)}`)
      ),
      el(
        'div',
        { className: 'btn-group' },
        el('button', { className: 'btn', type: 'button', onClick: () => void copyText(runId, 'run ID') }, 'Copy ID'),
        el('button', { className: 'btn mono', type: 'button', onClick: () => void fetchRunLogs(runId, { force: true }) }, '↻'),
        state.surface === 'dashboard'
          ? el('button', { className: 'btn', type: 'button', onClick: closeRunLogs }, '✕')
          : null
      )
    )

    const body = el('div', { className: 'detail-body' })
    const toastInDrawer = renderToastBanner()
    if (toastInDrawer) body.appendChild(toastInDrawer)
    if (run) {
      const role = humanRunRole(run.kind)
      const isLive = isLiveRunState(run.state)
      body.appendChild(
        el(
          'div',
          { className: 'badges' },
          el('span', { className: `tag tag-${role.tone}` }, role.label),
          el('span', { className: `tag ${isLive ? 'tag-worker' : run.state === 'succeeded' ? 'tag-ok' : 'tag-muted'}` }, run.state),
          el('span', { className: 'tag tag-muted mono' }, `${shortDevice(run.device)} · ${run.runner}`),
          run.taskId
            ? el(
                'button',
                {
                  className: 'link-chip',
                  type: 'button',
                  onClick: () => {
                    closeRunLogs()
                    openTaskDetail(run.taskId!)
                  }
                },
                run.taskId
              )
            : null
        )
      )
      body.appendChild(el('div', { className: 'detail-title' }, cleanRunTitle(run, null)))
      if (isLive) {
        const isSteerOpen = state.openSteerRunId === run.id
        const leftActions = el('div', { className: 'actions-left' })
        if (run.taskId) {
          leftActions.appendChild(
            el(
              'button',
              {
                className: 'btn btn-primary',
                type: 'button',
                disabled: Boolean(state.busyAction),
                onClick: () =>
                  void runAction(`surface:${run.taskId}`, () =>
                    requestSurface({ taskId: run.taskId! })
                  )
              },
              'Open Chat'
            )
          )
        }
        leftActions.appendChild(
          el(
            'button',
            {
              className: 'btn',
              type: 'button',
              onClick: () => {
                state.openSteerRunId = isSteerOpen ? null : run.id
                render()
              }
            },
            isSteerOpen ? 'Close steer' : 'Steer'
          )
        )
        if (state.data?.webUrl) {
          leftActions.appendChild(
            el(
              'button',
              { className: 'btn', type: 'button', onClick: () => openWebUrl(`/runs/${runId}`) },
              'Open Run in Web ↗'
            )
          )
        }
        body.appendChild(
          el(
            'div',
            { className: 'detail-run-banner' },
            el(
              'div',
              { className: 'actions' },
              leftActions,
              el('div', { className: 'actions-right' }, renderCancelButton(run))
            ),
            isSteerOpen ? renderSteerDrawer(run) : null
          )
        )
      } else if (state.data?.webUrl) {
        body.appendChild(
          el(
            'div',
            { className: 'btn-group' },
            el('button', { className: 'btn', type: 'button', onClick: () => openWebUrl(`/runs/${runId}`) }, 'Open Run in Web ↗')
          )
        )
      }
    }

    if (isLoading) {
      body.appendChild(el('div', { className: 'calm-empty' }, 'Loading structured run events…'))
    } else if (cached?.error) {
      body.appendChild(el('div', { className: 'banner banner-err' }, cached.error))
    } else if (!cached || cached.events.length === 0) {
      body.appendChild(
        el('div', { className: 'calm-empty' }, 'No structured log events recorded for this run yet.')
      )
    } else {
      body.appendChild(
        el(
          'div',
          { className: 'sec-hdr' },
          el('span', {}, 'Structured Events'),
          el('span', { className: 'mono' }, `${cached.events.length} events`)
        )
      )
      const list = el('div', { className: 'log-list' })
      for (const ev of cached.events) {
        const kindTone =
          ev.kind.includes('err') || ev.kind.includes('fail')
            ? 'tag-danger'
            : ev.kind === 'phase'
              ? 'tag-worker'
              : ev.kind.includes('tool')
                ? 'tag-review'
                : 'tag-muted'
        list.appendChild(
          el(
            'div',
            { className: 'log-row' },
            el(
              'div',
              { className: 'row-top' },
              el(
                'div',
                { className: 'badges' },
                el('span', { className: 'mono card-sub' }, `#${ev.seq}`),
                el('span', { className: `tag ${kindTone}` }, ev.kind)
              ),
              liveTimeEl('ago', ev.at)
            ),
            el('div', { className: 'log-summary' }, ev.summary || JSON.stringify(ev.meta))
          )
        )
      }
      body.appendChild(list)
    }

    return el(
      'div',
      {
        className: state.surface === 'dashboard' ? 'detail-drawer' : 'app-root',
        onClick: (ev) => ev.stopPropagation()
      },
      header,
      body
    )
  }

  function renderTaskDetailContent(taskId: string): HTMLElement {
    const cached = state.taskDetails[taskId]
    const isLoading =
      state.loadingTaskId === taskId && (!cached || !cached.detail || Boolean(cached.error))
    const liveRun = (state.data?.snapshot.runs ?? []).find(
      (r) => r.taskId === taskId && isLiveRunState(r.state)
    )
    const taskRuns =
      state.taskRunsCache[taskId] ??
      (state.data?.snapshot.runs ?? []).filter((r) => r.taskId === taskId)

    const headerLeft = el(
      'div',
      { className: 'badges' },
      state.taskHistory.length > 0 || state.surface === 'sidebar'
        ? el(
            'button',
            { className: 'btn', type: 'button', onClick: backTaskDetail },
            state.taskHistory.length > 0 ? '← Back' : '← Close'
          )
        : null,
      el('span', { className: 'mono', style: 'font-weight:650;' }, taskId)
    )

    const headerRight = el(
      'div',
      { className: 'btn-group' },
      el('button', { className: 'btn', type: 'button', onClick: () => void copyText(taskId, taskId) }, 'Copy ID'),
      el('button', { className: 'btn mono', type: 'button', onClick: () => void fetchTaskDetail(taskId, { force: true }) }, '↻'),
      state.surface === 'dashboard'
        ? el('button', { className: 'btn', type: 'button', onClick: closeTaskDetail }, '✕')
        : null
    )

    const body = el('div', { className: 'detail-body' })
    const toastInDrawer = renderToastBanner()
    if (toastInDrawer) body.appendChild(toastInDrawer)

    if (liveRun) {
      const role = humanRunRole(liveRun.kind)
      const isSteerOpen = state.openSteerRunId === liveRun.id
      const locksText =
        liveRun.locks.length > 0
          ? `Locks: ${liveRun.locks.map((l) => l.split(':path:').pop()).join(', ')}`
          : null
      body.appendChild(
        el(
          'div',
          { className: 'detail-run-banner' },
          el(
            'div',
            { className: 'row-top' },
            el(
              'div',
              { className: 'badges' },
              el('span', { className: 'dot dot-live dot-blue' }),
              el('span', { className: `tag tag-${role.tone}` }, `${role.label} live`),
              el('span', { className: 'tag tag-muted mono' }, `${shortDevice(liveRun.device)} · ${liveRun.runner}`)
            ),
            liveTimeEl('run', liveRun.startedAt, 'meta-time meta-time-live mono')
          ),
          locksText ? el('div', { className: 'card-meta mono' }, locksText) : null,
          el(
            'div',
            { className: 'actions' },
            el(
              'div',
              { className: 'actions-left' },
              el(
                'button',
                {
                  className: 'btn',
                  type: 'button',
                  onClick: () => {
                    state.openSteerRunId = isSteerOpen ? null : liveRun.id
                    render()
                  }
                },
                isSteerOpen ? 'Close steer' : 'Steer worker'
              ),
              el(
                'button',
                {
                  className: 'btn btn-ghost',
                  type: 'button',
                  onClick: () => openRunLogs(liveRun.id)
                },
                'View Logs'
              )
            ),
            el('div', { className: 'actions-right' }, renderCancelButton(liveRun))
          ),
          isSteerOpen ? renderSteerDrawer(liveRun) : null
        )
      )
    }

    if (isLoading) {
      body.appendChild(el('div', { className: 'calm-empty' }, `Loading ${taskId}…`))
    } else if (cached?.error) {
      body.appendChild(el('div', { className: 'banner banner-err' }, cached.error))
    } else if (cached?.detail) {
      const d: FleetTaskDetail = cached.detail
      const statusClass =
        d.status === 'review'
          ? 'tag-review'
          : d.status === 'doing'
            ? 'tag-worker'
            : d.status === 'blocked'
              ? 'tag-danger'
              : d.status === 'done'
                ? 'tag-ok'
                : d.status === 'dropped'
                  ? 'tag-muted'
                  : 'tag-info'

      body.appendChild(
        el(
          'div',
          { className: 'badges' },
          el('span', { className: `tag ${statusClass}` }, d.status),
          el('span', { className: 'tag tag-muted mono' }, `${d.priority}${d.size ? ` · ${d.size}` : ''}`),
          d.expedited ? el('span', { className: 'tag tag-danger' }, 'expedited') : null,
          d.rank !== null ? el('span', { className: 'tag tag-muted mono' }, `rank #${d.rank}`) : null,
          d.auto ? el('span', { className: 'tag tag-ok' }, 'autopilot') : el('span', { className: 'tag tag-warn' }, 'manual'),
          d.ready ? el('span', { className: 'tag tag-info' }, 'ready') : null,
          d.isProposal ? el('span', { className: 'tag tag-warn' }, 'proposal') : null,
          d.cooledAt ? el('span', { className: 'tag tag-info' }, 'icebox') : null,
          d.reportCount > 0 ? el('span', { className: 'tag tag-muted mono' }, `${d.reportCount} reports`) : null
        )
      )

      body.appendChild(el('div', { className: 'detail-title' }, d.title))

      body.appendChild(
        el(
          'div',
          { className: 'detail-meta-grid' },
          el('span', {}, `Board: ${d.board}`),
          d.ownerHandle ? el('span', { className: 'mono' }, `Owner: ${d.ownerHandle}`) : null,
          d.origin ? el('span', { className: 'mono' }, `Origin: ${d.origin}`) : null,
          d.notBefore ? el('span', { className: 'mono' }, `Waiting until: ${shortDate(d.notBefore)}`) : null,
          d.cooledAt ? liveTimeEl('ago', d.cooledAt, 'mono', 'Cooled ') : null,
          d.createdAt ? liveTimeEl('ago', d.createdAt, 'mono', 'Created ') : null,
          d.updatedAt ? liveTimeEl('ago', d.updatedAt, 'mono', 'Updated ') : null
        )
      )

      const actionBar = el('div', { className: 'btn-group' })
      if (d.status !== 'done' && d.status !== 'dropped') {
        actionBar.appendChild(
          el(
            'button',
            {
              className: 'btn btn-primary',
              type: 'button',
              disabled: Boolean(state.busyAction),
              onClick: () =>
                void runAction(`surface:${d.id}`, () => requestSurface({ taskId: d.id }))
            },
            'Open Chat in Orca'
          )
        )
      }
      if (d.prUrl) {
        actionBar.appendChild(
          el(
            'button',
            { className: 'btn', type: 'button', onClick: () => openExternal(d.prUrl!) },
            `${prLabel(d.prUrl) ?? 'PR'} ↗`
          )
        )
      }
      if (state.data?.webUrl) {
        actionBar.appendChild(
          el(
            'button',
            { className: 'btn', type: 'button', onClick: () => openWebUrl(`/tasks/${d.id}`) },
            'Open in Web ↗'
          )
        )
      }
      body.appendChild(actionBar)

      if (d.parent || d.blockers.length > 0 || d.blocks.length > 0 || d.children.length > 0) {
        const relStack = el('div', { className: 'col-stack' })
        if (d.parent) {
          relStack.appendChild(
            el(
              'div',
              { className: 'detail-rel-row' },
              el('span', {}, 'Parent:'),
              el('button', { className: 'link-chip', type: 'button', onClick: () => openTaskDetail(d.parent!) }, d.parent)
            )
          )
        }
        if (d.blockers.length > 0) {
          relStack.appendChild(
            el(
              'div',
              { className: 'detail-rel-row' },
              el('span', {}, 'Blocked by:'),
              ...d.blockers.map((b) =>
                el('button', { className: 'link-chip', type: 'button', onClick: () => openTaskDetail(b) }, b)
              )
            )
          )
        }
        if (d.blocks.length > 0) {
          relStack.appendChild(
            el(
              'div',
              { className: 'detail-rel-row' },
              el('span', {}, 'Blocks:'),
              ...d.blocks.map((b) =>
                el('button', { className: 'link-chip', type: 'button', onClick: () => openTaskDetail(b) }, b)
              )
            )
          )
        }
        if (d.children.length > 0) {
          relStack.appendChild(
            el(
              'div',
              { className: 'detail-rel-row' },
              el('span', {}, `Sub-tasks (${d.children.length}):`),
              ...d.children.slice(0, 16).map((c) =>
                el('button', { className: 'link-chip', type: 'button', onClick: () => openTaskDetail(c) }, c)
              )
            )
          )
        }
        body.appendChild(relStack)
      }

      if (d.blockedReason) {
        body.appendChild(el('div', { className: 'banner banner-err' }, `Blocked: ${d.blockedReason}`))
      }

      if (d.summary) {
        body.appendChild(el('div', { className: 'sec-hdr' }, el('span', {}, 'Summary')))
        body.appendChild(el('div', { className: 'detail-prose' }, d.summary))
      }

      if (d.body) {
        body.appendChild(el('div', { className: 'sec-hdr' }, el('span', {}, 'Description')))
        body.appendChild(el('div', { className: 'detail-prose' }, d.body))
      }

      if (d.acceptance) {
        body.appendChild(el('div', { className: 'sec-hdr' }, el('span', {}, 'Acceptance Criteria')))
        body.appendChild(el('div', { className: 'detail-prose' }, d.acceptance))
      }

      if (taskRuns.length > 0) {
        body.appendChild(
          el(
            'div',
            { className: 'sec-hdr' },
            el('span', {}, 'Runs'),
            el('span', { className: 'mono' }, String(taskRuns.length))
          )
        )
        body.appendChild(renderRecentRunsList(taskRuns.slice(0, 8), { openLogsOnClick: true }))
      }

      if (d.evidence.length > 0) {
        body.appendChild(
          el('div', { className: 'sec-hdr' }, el('span', {}, 'Evidence'), el('span', { className: 'mono' }, String(d.evidence.length)))
        )
        const evList = el('div', { className: 'col-stack' })
        for (const ev of d.evidence) {
          const isPr = ev.kind === 'pr' && /^https?:\/\//i.test(ev.value)
          const badgeClass =
            ev.kind === 'check'
              ? ev.exitCode === 0
                ? 'tag-ok'
                : 'tag-danger'
              : ev.kind === 'pr'
                ? 'tag-review'
                : 'tag-muted'
          const badgeText =
            ev.kind === 'check' && ev.exitCode !== null ? `check · ${ev.exitCode}` : ev.kind
          const valNode = isPr
            ? el(
                'button',
                { className: 'link-chip', type: 'button', onClick: () => openExternal(ev.value) },
                `${prLabel(ev.value) ?? ev.value} ↗`
              )
            : el(
                'span',
                { className: 'mono', style: 'word-break:break-all;flex:1;' },
                ev.kind === 'commit' ? ev.value.slice(0, 12) : ev.value
              )
          evList.appendChild(
            el(
              'div',
              { className: 'ev-row' },
              el('div', { className: 'badges', style: 'flex:1;' }, el('span', { className: `tag ${badgeClass}` }, badgeText), valNode),
              liveTimeEl('ago', ev.at)
            )
          )
        }
        body.appendChild(evList)
      }

      body.appendChild(
        el('div', { className: 'sec-hdr' }, el('span', {}, 'Notes & Decisions'), el('span', { className: 'mono' }, String(d.notes.length)))
      )
      const noteInput = el('input', {
        className: 'text-input',
        type: 'text',
        placeholder: `Add a note to ${d.id} (⌘↵ sends)…`
      })
      noteInput.value = state.noteDrafts[d.id] ?? ''
      noteInput.addEventListener('input', () => {
        state.noteDrafts[d.id] = noteInput.value
      })
      const sendNote = () => {
        const text = (state.noteDrafts[d.id] ?? '').trim()
        if (!text) return
        void runAction(`note:${d.id}`, async () => {
          const res = (await orca.plugin.request('fleet.addNote', {
            taskId: d.id,
            text
          })) as ActionResult
          if (res.ok) state.noteDrafts[d.id] = ''
          return res
        })
      }
      noteInput.addEventListener('keydown', (ev) => {
        const ke = ev as KeyboardEvent
        if (isImeComposingKeyEvent(ke)) return
        if (ke.key === 'Enter' && (ke.metaKey || ke.ctrlKey)) {
          ke.preventDefault()
          sendNote()
        }
      })
      body.appendChild(
        el(
          'div',
          { className: 'input-row' },
          noteInput,
          el(
            'button',
            { className: 'btn btn-primary', type: 'button', disabled: Boolean(state.busyAction), onClick: sendNote },
            'Add Note'
          )
        )
      )

      if (d.notes.length === 0) {
        body.appendChild(el('div', { className: 'calm-empty' }, 'No notes recorded yet.'))
      } else {
        const noteList = el('div', { className: 'col-stack' })
        for (const n of d.notes) {
          const kindClass =
            n.kind === 'decision' ? 'tag-review' : n.kind === 'finding' ? 'tag-warn' : 'tag-muted'
          const itemClass =
            n.kind === 'decision'
              ? 'note-item note-decision'
              : n.kind === 'finding'
                ? 'note-item note-finding'
                : 'note-item'
          noteList.appendChild(
            el(
              'div',
              { className: itemClass },
              el(
                'div',
                { className: 'row-top' },
                el(
                  'div',
                  { className: 'badges' },
                  el('span', { className: `tag ${kindClass}` }, n.kind),
                  el('span', { className: 'mono card-sub' }, n.agent)
                ),
                liveTimeEl('ago', n.at)
              ),
              el('div', { className: 'note-text' }, n.text)
            )
          )
        }
        body.appendChild(noteList)
      }
    }

    return el(
      'div',
      {
        className: state.surface === 'dashboard' ? 'detail-drawer' : 'app-root',
        onClick: (ev) => ev.stopPropagation()
      },
      el('div', { className: 'detail-header' }, headerLeft, headerRight),
      body
    )
  }

  function renderBoardZoomView(board: FleetBoard): HTMLElement {
    const snap = state.data!.snapshot
    const detail = state.boardDetail[board.slug]
    const hasDetail = Boolean(detail && !detail.error)
    const isLoading = state.loadingBoard === board.slug && !hasDetail
    const boardAsks = snap.asks.filter((a) => a.board === board.slug)
    const mergedActive = resolveBoardActiveTasks(
      board,
      snap.activeTasks,
      detail?.tasks,
      Boolean(detail?.error)
    )
    const { liveItems, waitingTasks } = partitionFleetWork(snap.runs, mergedActive, board.slug)

    const tiers = partitionBoardTiers(
      detail?.tasks ?? [],
      detail?.iceboxTasks ?? [],
      detail?.recentDone ?? [],
      detail?.recentDropped ?? []
    )

    const activeTab: BoardTierTab = state.boardTab[board.slug] ?? 'up-next'
    const query = state.queueFilter.trim().toLowerCase()
    const matchesLocalFilter = (t: FleetTask): boolean => {
      if (state.queuePriority && t.priority !== state.queuePriority) return false
      if (query && !t.title.toLowerCase().includes(query) && !t.id.toLowerCase().includes(query)) {
        return false
      }
      return true
    }

    const upNextFiltered = tiers.upNext.filter(matchesLocalFilter)
    const proposalsFiltered = tiers.proposals.filter(matchesLocalFilter)
    const backlogReadyFiltered = tiers.backlogReady.filter(matchesLocalFilter)
    const waitingFiltered = tiers.waiting.filter(matchesLocalFilter)
    const iceboxFiltered = tiers.icebox.filter(matchesLocalFilter)
    const doneFiltered = tiers.done.filter(matchesLocalFilter)
    const droppedFiltered = tiers.dropped.filter(matchesLocalFilter)

    const backlogCount = tiers.backlogReady.length + tiers.waiting.length
    const closedCount = tiers.done.length + tiers.dropped.length

    const healthStrip = el(
      'div',
      { className: 'board-health' },
      el('span', { className: 'health-stat' }, el('span', { className: 'dot dot-blue' }), el('strong', {}, String(liveItems.length)), ' running'),
      el('span', { className: 'health-stat' }, el('span', { className: 'dot dot-mauve' }), el('strong', {}, String(board.counts.review)), ' review'),
      el('span', { className: 'health-stat' }, el('span', { className: 'dot dot-green' }), el('strong', {}, String(board.counts.ready)), ' ready'),
      hasDetail
        ? el('span', { className: 'health-stat' }, el('span', { className: 'dot dot-peach' }), el('strong', {}, String(tiers.proposals.length)), ' proposals')
        : null,
      hasDetail
        ? el('span', { className: 'health-stat' }, el('span', { className: 'dot dot-muted' }), el('strong', {}, String(backlogCount)), ' backlog')
        : null,
      hasDetail
        ? el('span', { className: 'health-stat' }, el('span', { className: 'dot dot-muted' }), el('strong', {}, String(tiers.icebox.length)), ' icebox')
        : null,
      board.counts.blocked > 0
        ? el('span', { className: 'health-stat' }, el('span', { className: 'dot dot-red' }), el('strong', {}, String(board.counts.blocked)), ' blocked')
        : null,
      board.openAsks > 0
        ? el('span', { className: 'health-stat' }, el('span', { className: 'dot dot-peach' }), el('strong', {}, String(board.openAsks)), ' asks')
        : null
    )

    const cadence = formatCadence(board.goalReviewEverySecs)
    const configBits = [
      board.autopilot ? `autopilot · ${board.parallelTasks}x` : `manual · ${board.parallelTasks}x`,
      `stop ${board.usageStopAt}%`,
      `${board.deployMode} deploy`,
      cadence ? `goal every ${cadence}` : null,
      board.homeDevices.length > 0 ? `home ${board.homeDevices.map(shortDevice).join(', ')}` : null
    ].filter(Boolean)

    const goalBox = board.goal
      ? el(
          'details',
          {
            className: 'collapsible board-goal-box',
            open: Boolean(state.openDetails[`goal:${board.slug}`]),
            onToggle: (ev) => {
              state.openDetails[`goal:${board.slug}`] = (ev.currentTarget as HTMLDetailsElement).open
            }
          },
          el(
            'summary',
            {},
            el('span', {}, 'Board Goal & Settings'),
            el('span', { className: 'mono' }, `${configBits.join(' · ')} ▾`)
          ),
          el('div', { className: 'board-goal-text' }, board.goal)
        )
      : null

    const tierTabs = el(
      'div',
      { className: 'tier-tabs' },
      ...(
        [
          { id: 'up-next' as BoardTierTab, label: 'Up Next', count: tiers.upNext.length },
          { id: 'proposals' as BoardTierTab, label: 'Proposals', count: tiers.proposals.length },
          { id: 'backlog' as BoardTierTab, label: 'Backlog', count: backlogCount },
          { id: 'icebox' as BoardTierTab, label: 'Icebox', count: tiers.icebox.length },
          { id: 'closed' as BoardTierTab, label: 'Closed', count: closedCount }
        ] as const
      ).map((tab) =>
        el(
          'button',
          {
            className: `tier-tab${activeTab === tab.id ? ' active' : ''}`,
            type: 'button',
            onClick: () => {
              state.boardTab[board.slug] = tab.id
              render()
            }
          },
          tab.label,
          hasDetail
            ? el('span', { className: 'pill pill-muted mono' }, String(tab.count))
            : null
        )
      )
    )

    const queueSearch = el('input', {
      className: 'text-input',
      id: 'af-queue-filter',
      type: 'text',
      placeholder: `Filter ${board.slug} tasks by ID or title… (Enter for deep search)`
    })
    queueSearch.value = state.queueFilter
    queueSearch.addEventListener('input', (ev) => {
      state.queueFilter = queueSearch.value
      if (!(ev as InputEvent).isComposing) render()
    })
    queueSearch.addEventListener('compositionend', () => {
      state.queueFilter = queueSearch.value
      render()
    })
    queueSearch.addEventListener('keydown', (ev) => {
      const ke = ev as KeyboardEvent
      if (isImeComposingKeyEvent(ke)) return
      if (ke.key === 'Enter' && queueSearch.value.trim()) {
        void runGlobalSearch(queueSearch.value.trim(), { board: board.slug, switchScope: true })
      }
    })

    const filterBar = el(
      'div',
      { className: 'filter-bar' },
      queueSearch,
      el(
        'div',
        { className: 'filter-pills' },
        ...(['', 'p1', 'p2', 'p3'] as const).map((p) =>
          el(
            'button',
            {
              className: `filter-pill mono${state.queuePriority === p ? ' active' : ''}`,
              type: 'button',
              onClick: () => {
                state.queuePriority = p
                render()
              }
            },
            p ? p.toUpperCase() : 'All'
          )
        ),
        state.queueFilter.trim()
          ? el(
              'button',
              {
                className: 'btn',
                type: 'button',
                onClick: () =>
                  void runGlobalSearch(state.queueFilter.trim(), {
                    board: board.slug,
                    switchScope: true
                  })
              },
              'Search bodies & notes'
            )
          : null
      )
    )

    const bodyStack = el('div', { className: 'col-stack' }, healthStrip, goalBox, tierTabs, filterBar)

    if (isLoading) {
      bodyStack.appendChild(el('div', { className: 'calm-empty' }, `Loading ${board.slug} tasks (Up Next, Proposals, Backlog, Icebox, Closed)…`))
      return bodyStack
    }
    if (detail?.error) {
      bodyStack.appendChild(el('div', { className: 'banner banner-err' }, detail.error))
      if (activeTab !== 'up-next') return bodyStack
    }

    if (activeTab === 'up-next') {
      const leftCol = el('div', { className: 'col-stack' })

      const activeSection = el('div', { className: 'section-block' })
      activeSection.appendChild(
        el(
          'div',
          { className: 'sec-hdr' },
          el('span', {}, 'Active Now'),
          el('span', { className: 'mono' }, `${liveItems.length} running · ${waitingTasks.length} waiting`)
        )
      )
      if (liveItems.length === 0 && waitingTasks.length === 0) {
        activeSection.appendChild(
          el('div', { className: 'calm-empty' }, el('span', { className: 'dot dot-green' }), `No active runs on ${board.slug}.`)
        )
      } else {
        for (const item of liveItems) activeSection.appendChild(renderLiveWorkCard(item))
        for (const item of waitingTasks) activeSection.appendChild(renderWaitingCard(item))
      }
      leftCol.appendChild(activeSection)

      if (hasDetail) {
        const queueSection = el('div', { className: 'section-block' })
        queueSection.appendChild(
          el(
            'div',
            { className: 'sec-hdr' },
            el('span', {}, `Up Next Frontier (${upNextFiltered.length})`),
            el(
              'span',
              { className: 'mono' },
              tiers.totalReadyAuto > tiers.upNext.length
                ? `top ${tiers.upNext.length} of ${tiers.totalReadyAuto} ready auto`
                : 'dispatch order'
            )
          )
        )
        if (upNextFiltered.length === 0) {
          queueSection.appendChild(
            el(
              'div',
              { className: 'calm-empty' },
              tiers.proposals.length > 0
                ? `No ready autopilot tasks — ${tiers.proposals.length} pending in Proposals tab.`
                : 'No ready autopilot tasks match filter.'
            )
          )
        } else {
          queueSection.appendChild(
            el('div', { className: 'compact-list' }, ...upNextFiltered.map((t) => renderCompactTaskRow(t)))
          )
        }
        leftCol.appendChild(queueSection)
      }

      const rightCol = el('div', { className: 'col-stack' })
      if (boardAsks.length > 0) {
        const asksSec = el('div', { className: 'section-block' })
        asksSec.appendChild(
          el('div', { className: 'sec-hdr' }, el('span', {}, 'Needs You'), el('span', { className: 'mono' }, String(boardAsks.length)))
        )
        for (const a of boardAsks) asksSec.appendChild(renderAskCard(a))
        rightCol.appendChild(asksSec)
      }

      if (hasDetail) {
        if (tiers.blocked.length > 0) {
          const blkSec = el('div', { className: 'section-block' })
          blkSec.appendChild(
            el('div', { className: 'sec-hdr' }, el('span', {}, 'Blocked'), el('span', { className: 'mono' }, String(tiers.blocked.length)))
          )
          blkSec.appendChild(
            el(
              'div',
              { className: 'compact-list' },
              ...tiers.blocked.slice(0, 15).map((t) =>
                renderCompactTaskRow(t, { subtitle: t.blockedReason ?? undefined })
              )
            )
          )
          rightCol.appendChild(blkSec)
        }

        const doneKey = `shipped:${board.slug}`
        const doneOpen = state.openDetails[doneKey] ?? (boardAsks.length === 0 && tiers.blocked.length === 0)
        rightCol.appendChild(
          el(
            'details',
            {
              className: 'collapsible',
              open: doneOpen,
              onToggle: (ev) => {
                state.openDetails[doneKey] = (ev.currentTarget as HTMLDetailsElement).open
              }
            },
            el('summary', {}, el('span', {}, `Recent Shipped (${Math.min(10, tiers.done.length)})`), el('span', { className: 'mono' }, '▾')),
            tiers.done.length > 0
              ? el('div', { className: 'compact-list', style: 'margin-top:6px;' }, ...tiers.done.slice(0, 10).map((t) => renderCompactTaskRow(t)))
              : el('div', { className: 'calm-empty', style: 'margin-top:6px;' }, 'No recently completed tasks.')
          )
        )
      }

      const hasRightCol = boardAsks.length > 0 || hasDetail
      const grid = hasRightCol
        ? state.surface === 'dashboard'
          ? el('div', { className: 'cols-2' }, leftCol, rightCol)
          : el('div', { className: 'col-stack' }, leftCol, rightCol)
        : leftCol
      bodyStack.appendChild(grid)
    } else if (activeTab === 'proposals') {
      const sec = el('div', { className: 'section-block' })
      sec.appendChild(
        el(
          'div',
          { className: 'sec-hdr' },
          el('span', {}, `Proposals & Manual Queue (${proposalsFiltered.length})`),
          el('span', { className: 'mono' }, 'awaiting verdict or owner')
        )
      )
      if (proposalsFiltered.length === 0) {
        sec.appendChild(
          el('div', { className: 'calm-empty' }, el('span', { className: 'dot dot-green' }), 'No pending proposals or manual tasks match filter.')
        )
      } else {
        sec.appendChild(
          el(
            'div',
            { className: 'compact-list' },
            ...proposalsFiltered.map((t) => {
              const subParts: string[] = []
              if (t.blockers.length > 0) subParts.push(`Blocked by ${t.blockers.join(', ')}`)
              if (t.notBefore) subParts.push(`Until ${shortDate(t.notBefore)}`)
              return renderCompactTaskRow(t, {
                showTierBadge: true,
                subtitle: subParts.length > 0 ? subParts.join(' · ') : null
              })
            })
          )
        )
      }
      bodyStack.appendChild(sec)
    } else if (activeTab === 'backlog') {
      const readySec = el('div', { className: 'section-block' })
      readySec.appendChild(
        el(
          'div',
          { className: 'sec-hdr' },
          el('span', {}, `Ready Beyond Top 20 (${backlogReadyFiltered.length})`),
          el('span', { className: 'mono' }, 'dispatch order')
        )
      )
      if (backlogReadyFiltered.length === 0) {
        readySec.appendChild(el('div', { className: 'calm-empty' }, 'No additional ready tasks beyond Top 20.'))
      } else {
        readySec.appendChild(
          el('div', { className: 'compact-list' }, ...backlogReadyFiltered.map((t) => renderCompactTaskRow(t)))
        )
      }

      const waitSec = el('div', { className: 'section-block' })
      waitSec.appendChild(
        el(
          'div',
          { className: 'sec-hdr' },
          el('span', {}, `Waiting on Blockers or Scheduled (${waitingFiltered.length})`),
          el('span', { className: 'mono' }, 'not yet ready')
        )
      )
      if (waitingFiltered.length === 0) {
        waitSec.appendChild(el('div', { className: 'calm-empty' }, 'No waiting or scheduled tasks match filter.'))
      } else {
        waitSec.appendChild(
          el(
            'div',
            { className: 'compact-list' },
            ...waitingFiltered.map((t) => {
              const reasons: string[] = []
              if (t.notBefore) reasons.push(`Until ${shortDate(t.notBefore)}`)
              if (t.blockers.length > 0) reasons.push(`Waiting on ${t.blockers.slice(0, 3).join(', ')}`)
              if (t.parent) reasons.push(`Parent ${t.parent}`)
              return renderCompactTaskRow(t, {
                showTierBadge: true,
                subtitle: reasons.join(' · ') || null
              })
            })
          )
        )
      }

      bodyStack.appendChild(readySec)
      bodyStack.appendChild(waitSec)
    } else if (activeTab === 'icebox') {
      const sec = el('div', { className: 'section-block' })
      sec.appendChild(
        el(
          'div',
          { className: 'sec-hdr' },
          el('span', {}, `Icebox (${iceboxFiltered.length})`),
          el('span', { className: 'mono' }, 'cooled open tasks · newest cooled first')
        )
      )
      if (iceboxFiltered.length === 0) {
        sec.appendChild(el('div', { className: 'calm-empty' }, 'No cooled Icebox tasks match filter.'))
      } else {
        sec.appendChild(
          el(
            'div',
            { className: 'compact-list' },
            ...iceboxFiltered.slice(0, 120).map((t) =>
              renderCompactTaskRow(t, {
                showTierBadge: true,
                subtitle: t.cooledAt ? `Cooled ${shortDate(t.cooledAt)}` : null
              })
            )
          )
        )
        if (iceboxFiltered.length > 120) {
          sec.appendChild(
            el(
              'div',
              { className: 'card-meta mono' },
              `Showing first 120 of ${iceboxFiltered.length} Icebox tasks — type in the filter bar to narrow down.`
            )
          )
        }
      }
      bodyStack.appendChild(sec)
    } else {
      // Closed (Shipped + Dropped)
      const shippedSec = el('div', { className: 'section-block' })
      shippedSec.appendChild(
        el('div', { className: 'sec-hdr' }, el('span', {}, `Shipped (${doneFiltered.length})`), el('span', { className: 'mono' }, 'recent done'))
      )
      if (doneFiltered.length === 0) {
        shippedSec.appendChild(el('div', { className: 'calm-empty' }, 'No recent shipped tasks match filter.'))
      } else {
        shippedSec.appendChild(
          el('div', { className: 'compact-list' }, ...doneFiltered.map((t) => renderCompactTaskRow(t, { showTierBadge: true })))
        )
      }

      const droppedSec = el('div', { className: 'section-block' })
      droppedSec.appendChild(
        el('div', { className: 'sec-hdr' }, el('span', {}, `Dropped (${droppedFiltered.length})`), el('span', { className: 'mono' }, 'recent dropped'))
      )
      if (droppedFiltered.length === 0) {
        droppedSec.appendChild(el('div', { className: 'calm-empty' }, 'No recent dropped tasks match filter.'))
      } else {
        droppedSec.appendChild(
          el('div', { className: 'compact-list' }, ...droppedFiltered.map((t) => renderCompactTaskRow(t, { showTierBadge: true })))
        )
      }

      bodyStack.appendChild(shippedSec)
      bodyStack.appendChild(droppedSec)
    }

    return bodyStack
  }

  function renderSearchView(): HTMLElement {
    const stack = el('div', { className: 'col-stack' })
    const queryTrimmed = state.searchQuery.trim()

    const searchInput = el('input', {
      className: 'text-input',
      id: 'af-search-page-input',
      type: 'text',
      placeholder: 'Search IDs, titles, bodies, acceptance checks, and notes across boards…'
    })
    searchInput.value = state.searchQuery
    searchInput.addEventListener('input', () => {
      state.searchQuery = searchInput.value
    })
    searchInput.addEventListener('keydown', (ev) => {
      const ke = ev as KeyboardEvent
      if (isImeComposingKeyEvent(ke)) return
      if (ke.key === 'Enter') {
        void runGlobalSearch(searchInput.value, { switchScope: true })
      }
    })

    const boards = allKnownBoards()
    const boardSelect = el('select', { className: 'btn', style: 'font-family:inherit;' })
    boardSelect.appendChild(el('option', { value: '' }, 'All boards'))
    for (const b of boards) {
      const opt = el('option', { value: b.slug }, b.slug) as HTMLOptionElement
      if (state.searchBoard === b.slug) opt.selected = true
      boardSelect.appendChild(opt)
    }
    boardSelect.addEventListener('change', () => {
      state.searchBoard = (boardSelect as HTMLSelectElement).value
      if (state.searchQuery.trim()) {
        void runGlobalSearch(state.searchQuery, { board: state.searchBoard, switchScope: true })
      } else {
        render()
      }
    })

    stack.appendChild(
      el(
        'div',
        { className: 'filter-bar' },
        searchInput,
        boardSelect,
        el(
          'button',
          {
            className: `filter-pill${state.searchIncludeIcebox ? ' active' : ''}`,
            type: 'button',
            onClick: () => {
              state.searchIncludeIcebox = !state.searchIncludeIcebox
              if (state.searchQuery.trim()) {
                void runGlobalSearch(state.searchQuery, { switchScope: true })
              } else {
                render()
              }
            }
          },
          'Include Icebox'
        ),
        el(
          'button',
          {
            className: 'btn btn-primary',
            type: 'button',
            onClick: () => void runGlobalSearch(state.searchQuery, { switchScope: true })
          },
          'Search'
        ),
        looksLikeTaskId(queryTrimmed)
          ? el(
              'button',
              {
                className: 'btn',
                type: 'button',
                onClick: () => openTaskDetail(queryTrimmed)
              },
              `Open ${queryTrimmed}`
            )
          : null
      )
    )

    const tierFilterPills = el(
      'div',
      { className: 'filter-pills' },
      ...(
        [
          { id: 'all' as SearchTierFilter, label: 'All results' },
          { id: 'active' as SearchTierFilter, label: 'Doing / Review / Blocked' },
          { id: 'open' as SearchTierFilter, label: 'Open / Ready / Waiting' },
          { id: 'proposals' as SearchTierFilter, label: 'Proposals / Manual' },
          { id: 'icebox' as SearchTierFilter, label: 'Icebox' },
          { id: 'closed' as SearchTierFilter, label: 'Done / Dropped' }
        ] as const
      ).map((p) =>
        el(
          'button',
          {
            className: `filter-pill${state.searchTierFilter === p.id ? ' active' : ''}`,
            type: 'button',
            onClick: () => {
              state.searchTierFilter = p.id
              render()
            }
          },
          p.label
        )
      )
    )
    stack.appendChild(tierFilterPills)

    if (state.searching) {
      stack.appendChild(el('div', { className: 'calm-empty' }, `Searching for "${queryTrimmed}"…`))
      return stack
    }
    if (state.searchResult?.error) {
      stack.appendChild(el('div', { className: 'banner banner-err' }, state.searchResult.error))
      return stack
    }
    if (!state.searchResult) {
      stack.appendChild(
        el(
          'div',
          { className: 'calm-empty' },
          'Type any task ID, keyword, or phrase and press Enter to search across every board, including Icebox, Done, Dropped, bodies, and notes.'
        )
      )
      return stack
    }

    const filtered = state.searchResult.tasks.filter((t) => {
      switch (state.searchTierFilter) {
        case 'active':
          return t.status === 'doing' || t.status === 'review' || t.status === 'blocked'
        case 'open':
          return t.status === 'open' && !t.cooledAt && !t.isProposal && t.auto
        case 'proposals':
          return t.status === 'open' && !t.cooledAt && (t.isProposal || !t.auto)
        case 'icebox':
          return t.status === 'open' && Boolean(t.cooledAt)
        case 'closed':
          return t.status === 'done' || t.status === 'dropped'
        default:
          return true
      }
    })

    stack.appendChild(
      el(
        'div',
        { className: 'sec-hdr' },
        el('span', {}, `Matches for "${state.searchResult.query}"`),
        el('span', { className: 'mono' }, `${filtered.length} of ${state.searchResult.tasks.length}`)
      )
    )

    if (filtered.length === 0) {
      stack.appendChild(el('div', { className: 'calm-empty' }, 'No matching tasks found.'))
    } else {
      stack.appendChild(
        el(
          'div',
          { className: 'compact-list' },
          ...filtered.map((t) =>
            renderCompactTaskRow(t, {
              showBoard: !state.searchBoard,
              showTierBadge: true,
              showSnippet: true
            })
          )
        )
      )
    }
    return stack
  }

  function renderRunsView(): HTMLElement {
    const stack = el('div', { className: 'col-stack' })
    const runs =
      state.runsList && !state.runsList.error
        ? state.runsList.runs
        : state.data?.snapshot.runs ?? []

    const textInput = el('input', {
      className: 'text-input',
      id: 'af-runs-filter',
      type: 'text',
      placeholder: 'Filter runs by board, task ID, title, or device…'
    })
    textInput.value = state.runFilterText
    textInput.addEventListener('input', (ev) => {
      state.runFilterText = textInput.value
      if (!(ev as InputEvent).isComposing) render()
    })
    textInput.addEventListener('compositionend', () => {
      state.runFilterText = textInput.value
      render()
    })

    stack.appendChild(
      el(
        'div',
        { className: 'filter-bar' },
        textInput,
        el(
          'div',
          { className: 'filter-pills' },
          ...(
            [
              { id: 'all' as RunStateFilter, label: 'All' },
              { id: 'live' as RunStateFilter, label: 'Live' },
              { id: 'failed' as RunStateFilter, label: 'Failed' },
              { id: 'succeeded' as RunStateFilter, label: 'Succeeded' }
            ] as const
          ).map((s) =>
            el(
              'button',
              {
                className: `filter-pill${state.runStateFilter === s.id ? ' active' : ''}`,
                type: 'button',
                onClick: () => {
                  state.runStateFilter = s.id
                  render()
                }
              },
              s.label
            )
          )
        ),
        el(
          'div',
          { className: 'filter-pills' },
          ...(['', 'worker', 'review', 'verdict', 'goal', 'curate', 'interactive'] as const).map((k) =>
            el(
              'button',
              {
                className: `filter-pill${state.runKindFilter === k ? ' active' : ''}`,
                type: 'button',
                onClick: () => {
                  state.runKindFilter = k
                  render()
                }
              },
              k || 'Any role'
            )
          )
        ),
        el(
          'button',
          {
            className: 'btn mono',
            type: 'button',
            onClick: () =>
              void loadRuns({
                silent: Boolean(state.runsList && !state.runsList.error),
                force: true
              })
          },
          '↻ Refresh'
        )
      )
    )

    if (state.loadingRuns && (!state.runsList || Boolean(state.runsList.error))) {
      stack.appendChild(el('div', { className: 'calm-empty' }, 'Loading fleet run history…'))
      return stack
    }
    if (state.runsList?.error) {
      stack.appendChild(el('div', { className: 'banner banner-err' }, state.runsList.error))
      if (runs.length === 0) return stack
    }

    const q = state.runFilterText.trim().toLowerCase()
    const filtered = runs.filter((r) => {
      if (state.runStateFilter === 'live' && !isLiveRunState(r.state)) return false
      if (
        state.runStateFilter === 'failed' &&
        r.state !== 'failed' &&
        r.state !== 'timed_out' &&
        r.state !== 'orphaned'
      ) {
        return false
      }
      if (
        state.runStateFilter === 'succeeded' &&
        r.state !== 'succeeded' &&
        r.state !== 'completed'
      ) {
        return false
      }
      if (state.runKindFilter && r.kind !== state.runKindFilter) return false
      if (q) {
        const hay = `${r.board ?? ''} ${r.taskId ?? ''} ${r.title} ${r.device} ${r.id}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })

    stack.appendChild(
      el(
        'div',
        { className: 'sec-hdr' },
        el('span', {}, 'Unified Fleet Runs'),
        el('span', { className: 'mono' }, `${filtered.length} of ${runs.length} · click Logs to inspect events`)
      )
    )

    if (filtered.length === 0) {
      stack.appendChild(el('div', { className: 'calm-empty' }, 'No runs match filter.'))
    } else {
      stack.appendChild(renderRecentRunsList(filtered, { showBoard: true }))
    }
    return stack
  }

  function renderAsksView(
    openAsks: FleetAsk[],
    pendingSecrets: FleetSecretPrompt[] = [],
    opts: { includeSecrets?: boolean } = {}
  ): HTMLElement {
    const stack = el('div', { className: 'col-stack' })

    if (opts.includeSecrets && pendingSecrets.length > 0) {
      const secNode = renderPendingSecretsSection(pendingSecrets)
      if (secNode) stack.appendChild(secNode)
    }

    stack.appendChild(
      el(
        'div',
        { className: 'tier-tabs' },
        ...(
          [
            { id: 'open' as AskFilterStatus, label: `Open (${openAsks.length})` },
            { id: 'answered' as AskFilterStatus, label: 'Answered' },
            { id: 'all' as AskFilterStatus, label: 'All History' }
          ] as const
        ).map((tab) =>
          el(
            'button',
            {
              className: `tier-tab${state.asksFilter === tab.id ? ' active' : ''}`,
              type: 'button',
              onClick: () => void loadAsks(tab.id)
            },
            tab.label
          )
        )
      )
    )

    if (state.asksFilter === 'open') {
      if (openAsks.length === 0) {
        stack.appendChild(
          el(
            'div',
            { className: 'calm-empty' },
            el('span', { className: `dot ${pendingSecrets.length > 0 ? 'dot-muted' : 'dot-green'}` }),
            pendingSecrets.length > 0
              ? 'No open board asks — respond to the pending secret request above.'
              : 'All caught up — nothing waiting on you.'
          )
        )
      } else {
        for (const a of openAsks) stack.appendChild(renderAskCard(a))
      }
      return stack
    }

    const cached = state.asksCache[state.asksFilter]
    if (state.loadingAsks === state.asksFilter && (!cached || Boolean(cached.error))) {
      stack.appendChild(el('div', { className: 'calm-empty' }, 'Loading ask history…'))
      return stack
    }
    if (cached?.error) {
      stack.appendChild(el('div', { className: 'banner banner-err' }, cached.error))
      return stack
    }
    const list = cached?.asks ?? []
    if (list.length === 0) {
      stack.appendChild(el('div', { className: 'calm-empty' }, `No ${state.asksFilter} asks found.`))
    } else {
      for (const a of list) stack.appendChild(renderAskCard(a))
    }
    return stack
  }

  function renderDashboard(): void {
    const snap = state.data?.snapshot
    const asks = snap?.asks ?? []
    const secrets = snap?.secrets ?? []
    const needsCount = asks.length + secrets.length
    const boards = snap?.boards ?? []
    const activeBoards = orderBoards(
      boards.filter((b) => b.status === 'active'),
      state.boardOrder
    )
    const pausedBoards = orderBoards(
      boards.filter((b) => b.status === 'paused'),
      state.boardOrder
    )
    const closedBoards = boards.filter((b) => b.status !== 'active' && b.status !== 'paused')
    const { liveItems, waitingTasks, recentRuns } = partitionFleetWork(
      snap?.runs ?? [],
      snap?.activeTasks ?? []
    )
    const zoomedBoard = findBoardBySlug(state.scope)

    // Left Rail
    const rail = el('aside', { className: 'rail' })
    rail.appendChild(
      el(
        'div',
        { className: 'rail-brand' },
        el(
          'div',
          { className: 'brand-left' },
          el('span', { className: `dot ${state.data?.error ? 'dot-red' : 'dot-green'}` }),
          el('span', {}, 'Agent Fleet')
        ),
        el(
          'button',
          {
            className: 'btn btn-ghost mono',
            type: 'button',
            title: 'Refresh now',
            onClick: () => void refreshCurrentView()
          },
          '↻'
        )
      )
    )

    rail.appendChild(el('div', { className: 'rail-hdr' }, 'Views'))
    rail.appendChild(
      el(
        'button',
        {
          className: `nav-item${state.scope === 'all' ? ' active' : ''}`,
          type: 'button',
          onClick: () => selectScope('all')
        },
        el(
          'span',
          { className: 'nav-left' },
          el('span', { className: `dot ${liveItems.length > 0 ? 'dot-live dot-blue' : 'dot-green'}` }),
          el('span', { className: 'nav-name' }, 'All Fleet')
        ),
        liveItems.length > 0 ? el('span', { className: 'pill pill-blue mono' }, String(liveItems.length)) : null
      )
    )
    rail.appendChild(
      el(
        'button',
        {
          className: `nav-item${state.scope === 'asks' ? ' active' : ''}`,
          type: 'button',
          onClick: () => selectScope('asks')
        },
        el(
          'span',
          { className: 'nav-left' },
          el(
            'span',
            {
              className: `dot ${secrets.length > 0 ? 'dot-live dot-red' : asks.length > 0 ? 'dot-peach' : 'dot-muted'}`
            }
          ),
          el('span', { className: 'nav-name' }, 'Needs You')
        ),
        needsCount > 0
          ? el(
              'span',
              { className: `pill ${secrets.length > 0 ? 'pill-danger' : 'pill-warn'} mono` },
              String(needsCount)
            )
          : null
      )
    )
    rail.appendChild(
      el(
        'button',
        {
          className: `nav-item${state.scope === 'search' ? ' active' : ''}`,
          type: 'button',
          onClick: () => selectScope('search')
        },
        el('span', { className: 'nav-left' }, el('span', { className: 'dot dot-muted' }), el('span', { className: 'nav-name' }, 'Search All')),
        state.searchResult ? el('span', { className: 'pill pill-muted mono' }, String(state.searchResult.tasks.length)) : null
      )
    )
    rail.appendChild(
      el(
        'button',
        {
          className: `nav-item${state.scope === 'runs' ? ' active' : ''}`,
          type: 'button',
          onClick: () => selectScope('runs')
        },
        el('span', { className: 'nav-left' }, el('span', { className: 'dot dot-muted' }), el('span', { className: 'nav-name' }, 'Runs & Logs')),
        (snap?.runs.length ?? 0) > 0 ? el('span', { className: 'pill pill-muted mono' }, String(snap!.runs.length)) : null
      )
    )
    const sdPct = snap?.usage?.sevenDay ? Math.round(snap.usage.sevenDay.percent) : null
    rail.appendChild(
      el(
        'button',
        {
          className: `nav-item${state.scope === 'fleet' ? ' active' : ''}`,
          type: 'button',
          onClick: () => selectScope('fleet')
        },
        el('span', { className: 'nav-left' }, el('span', { className: 'dot dot-muted' }), el('span', { className: 'nav-name' }, 'Quota & Fleet')),
        sdPct !== null && sdPct >= 75 ? el('span', { className: 'pill pill-warn mono' }, `${sdPct}%`) : null
      )
    )

    rail.appendChild(
      el(
        'div',
        { className: 'rail-hdr rail-hdr-row' },
        el('span', {}, `Boards (${activeBoards.length})`),
        state.boardOrder.length > 0
          ? el(
              'button',
              {
                className: 'rail-reset-btn',
                type: 'button',
                title: 'Reset board order to default activity sort',
                onClick: () => void saveBoardOrder([], { notifyReset: true })
              },
              'Reset'
            )
          : null
      )
    )
    const boardSearch = el('input', {
      className: 'rail-search',
      id: 'af-board-filter',
      type: 'text',
      placeholder: 'Filter boards…'
    })
    boardSearch.value = state.boardFilter
    boardSearch.addEventListener('input', (ev) => {
      state.boardFilter = boardSearch.value
      if (!(ev as InputEvent).isComposing) render()
    })
    boardSearch.addEventListener('compositionend', () => {
      state.boardFilter = boardSearch.value
      render()
    })
    rail.appendChild(boardSearch)

    const bf = state.boardFilter.trim().toLowerCase()
    const renderBoardNavItem = (
      b: FleetBoard,
      dragGroup: 'active' | 'paused' | null,
      canDrag: boolean
    ) => {
      const hot = b.counts.doing + b.counts.review
      const isPaused = b.status === 'paused'
      const isClosed = b.status !== 'active' && b.status !== 'paused'
      const inactive = isPaused || isClosed
      const dotClass = inactive
        ? 'dot-muted'
        : b.openAsks > 0
          ? 'dot-peach'
          : hot > 0
            ? 'dot-blue'
            : 'dot-green'
      const btn = el(
        'button',
        {
          className: `nav-item${state.scope === b.slug ? ' active' : ''}${isClosed ? ' closed' : isPaused ? ' paused' : ''}`,
          type: 'button',
          title: canDrag ? 'Drag to reorder (or Alt+↑/↓)' : undefined,
          'data-board-slug': b.slug,
          'data-board-status': b.status,
          onClick: () => selectScope(b.slug)
        },
        el(
          'span',
          { className: 'nav-left' },
          canDrag ? el('span', { className: 'drag-grip', 'aria-hidden': 'true' }, '⋮⋮') : null,
          el('span', { className: `dot ${dotClass}` }),
          el('span', { className: 'nav-name' }, b.slug)
        ),
        b.openAsks > 0
          ? el('span', { className: 'pill pill-warn mono' }, String(b.openAsks))
          : hot > 0
            ? el('span', { className: 'pill pill-blue mono' }, String(hot))
            : !inactive && b.counts.ready > 0
              ? el('span', { className: 'pill pill-muted mono' }, String(b.counts.ready))
              : null
      )
      if (dragGroup) {
        attachBoardDragHandlers(btn, b, dragGroup, canDrag)
      }
      return btn
    }

    const canDragActive = !bf && activeBoards.length > 1
    for (const b of activeBoards) {
      if (bf && !b.slug.toLowerCase().includes(bf)) continue
      rail.appendChild(renderBoardNavItem(b, 'active', canDragActive))
    }

    const matchingPaused = pausedBoards.filter((b) => !bf || b.slug.toLowerCase().includes(bf))
    if (matchingPaused.length > 0) {
      const canDragPaused = !bf && pausedBoards.length > 1
      const pausedOpen =
        Boolean(bf) ||
        matchingPaused.some((b) => b.slug === state.scope) ||
        Boolean(state.openDetails['rail:paused'])
      rail.appendChild(
        el(
          'details',
          {
            className: 'rail-paused-group',
            open: pausedOpen,
            onToggle: (ev) => {
              state.openDetails['rail:paused'] = (ev.currentTarget as HTMLDetailsElement).open
            }
          },
          el('summary', {}, el('span', {}, `Paused (${matchingPaused.length})`), el('span', { className: 'mono' }, '▾')),
          ...matchingPaused.map((b) => renderBoardNavItem(b, 'paused', canDragPaused))
        )
      )
    }

    const matchingClosed = closedBoards.filter((b) => !bf || b.slug.toLowerCase().includes(bf))
    if (matchingClosed.length > 0) {
      const closedOpen =
        Boolean(bf) ||
        matchingClosed.some((b) => b.slug === state.scope) ||
        Boolean(state.openDetails['rail:closed'])
      rail.appendChild(
        el(
          'details',
          {
            className: 'rail-paused-group rail-closed-group',
            open: closedOpen,
            onToggle: (ev) => {
              state.openDetails['rail:closed'] = (ev.currentTarget as HTMLDetailsElement).open
            }
          },
          el('summary', {}, el('span', {}, `Closed (${matchingClosed.length})`), el('span', { className: 'mono' }, '▾')),
          ...matchingClosed.map((b) => renderBoardNavItem(b, null, false))
        )
      )
    }

    if (snap?.feedbackBoard && (!bf || 'board-feedback'.includes(bf) || 'feedback'.includes(bf))) {
      rail.appendChild(el('div', { className: 'rail-hdr' }, 'System'))
      rail.appendChild(renderBoardNavItem(snap.feedbackBoard, null, false))
    }

    // Top Command Bar
    const summaryParts: string[] = []
    if (secrets.length > 0) {
      summaryParts.push(`${secrets.length} ${secrets.length === 1 ? 'secret' : 'secrets'}`)
    }
    if (liveItems.length > 0) summaryParts.push(`${liveItems.length} running`)
    if (waitingTasks.length > 0) summaryParts.push(`${waitingTasks.length} waiting`)
    if (asks.length > 0) summaryParts.push(`${asks.length} ${asks.length === 1 ? 'ask' : 'asks'}`)
    const summaryText = summaryParts.length > 0 ? summaryParts.join(' · ') : 'All quiet'

    const topLeft = el('div', { className: 'topbar-left' })
    if (zoomedBoard) {
      topLeft.appendChild(
        el('button', { className: 'btn btn-ghost', type: 'button', onClick: () => selectScope('all') }, '← All')
      )
      topLeft.appendChild(el('span', { className: 'scope-heading' }, zoomedBoard.slug))
      const zoomStatusLabel =
        zoomedBoard.status === 'active'
          ? zoomedBoard.autopilot
            ? `Autopilot ${zoomedBoard.parallelTasks}x`
            : 'Active'
          : zoomedBoard.status === 'paused'
            ? 'Paused'
            : 'Closed'
      const zoomStatusTagClass =
        zoomedBoard.status === 'active'
          ? 'tag-ok'
          : zoomedBoard.status === 'paused'
            ? 'tag-warn'
            : 'tag-muted'
      topLeft.appendChild(
        el('span', { className: `tag ${zoomStatusTagClass}` }, zoomStatusLabel)
      )
    } else if (state.scope === 'asks') {
      topLeft.appendChild(el('span', { className: 'scope-heading' }, 'Needs You'))
      if (secrets.length > 0) {
        topLeft.appendChild(
          el(
            'span',
            { className: 'tag tag-danger mono' },
            `${secrets.length} ${secrets.length === 1 ? 'secret' : 'secrets'}`
          )
        )
      }
      topLeft.appendChild(el('span', { className: 'tag tag-warn mono' }, `${asks.length} open`))
    } else if (state.scope === 'runs') {
      topLeft.appendChild(el('span', { className: 'scope-heading' }, 'Runs & Logs'))
    } else if (state.scope === 'search') {
      topLeft.appendChild(
        el('button', { className: 'btn btn-ghost', type: 'button', onClick: () => exitSearchScope() }, '← Back')
      )
      topLeft.appendChild(el('span', { className: 'scope-heading' }, 'Search Fleet'))
    } else if (state.scope === 'fleet') {
      topLeft.appendChild(el('span', { className: 'scope-heading' }, 'Quota, Devices & Leases'))
    } else {
      topLeft.appendChild(el('span', { className: 'scope-heading' }, 'All Fleet'))
      topLeft.appendChild(
        el(
          'span',
          {
            className: `tag ${secrets.length > 0 ? 'tag-danger' : liveItems.length > 0 ? 'tag-worker' : 'tag-ok'} mono`
          },
          summaryText
        )
      )
    }

    // Quick Search Box in Topbar
    const quickSearchInput = el('input', {
      className: 'global-search-input',
      id: 'af-global-search',
      type: 'text',
      placeholder: 'Search tasks, proposals, notes…'
    })
    quickSearchInput.value = state.searchQuery
    quickSearchInput.addEventListener('input', () => {
      state.searchQuery = quickSearchInput.value
    })
    quickSearchInput.addEventListener('keydown', (ev) => {
      const ke = ev as KeyboardEvent
      if (isImeComposingKeyEvent(ke)) return
      if (ke.key === 'Enter') {
        const val = quickSearchInput.value.trim()
        if (!val) return
        if (looksLikeTaskId(val) && (ke.metaKey || ke.ctrlKey)) {
          openTaskDetail(val)
        } else {
          void runGlobalSearch(val, { board: '', switchScope: true })
        }
      }
    })
    const quickSearchBox =
      state.scope !== 'search'
        ? el('div', { className: 'global-search-wrap' }, quickSearchInput, el('span', { className: 'kbd-hint mono' }, '/'))
        : null

    const topRight = el('div', { className: 'topbar-right' })
    if (quickSearchBox) topRight.appendChild(quickSearchBox)

    if (zoomedBoard) {
      topRight.appendChild(
        el(
          'button',
          {
            className: 'btn',
            type: 'button',
            onClick: () =>
              void runAction(`ws:${zoomedBoard.slug}`, () =>
                orca.plugin.request('fleet.openWorkspace', { board: zoomedBoard.slug }) as Promise<ActionResult>
              )
          },
          'Open Workspace'
        )
      )
      if (
        zoomedBoard.slug !== 'board-feedback' &&
        (zoomedBoard.status === 'active' || zoomedBoard.status === 'paused')
      ) {
        const isPaused = zoomedBoard.status === 'paused'
        topRight.appendChild(
          el(
            'button',
            {
              className: isPaused ? 'btn btn-primary' : 'btn',
              type: 'button',
              disabled: Boolean(state.busyAction),
              onClick: () =>
                void runAction(`pause:${zoomedBoard.slug}`, () =>
                  orca.plugin.request('fleet.togglePause', {
                    board: zoomedBoard.slug,
                    pause: !isPaused
                  }) as Promise<ActionResult>
                )
            },
            isPaused ? 'Resume' : 'Pause'
          )
        )
      }
    } else if (state.data?.focusedBoard && state.scope !== state.data.focusedBoard && state.scope !== 'search') {
      topRight.appendChild(
        el(
          'button',
          {
            className: 'btn',
            type: 'button',
            onClick: () => selectScope(state.data!.focusedBoard!)
          },
          `This repo (${state.data.focusedBoard})`
        )
      )
    }

    if (state.scope !== 'fleet') {
      topRight.appendChild(renderTelemetryStrip())
    }
    if (state.data?.updatedAt) {
      topRight.appendChild(liveTimeEl('ago', new Date(state.data.updatedAt).toISOString(), 'meta-time mono', 'Synced '))
    }
    if (state.data?.webUrl) {
      topRight.appendChild(
        el(
          'button',
          {
            className: 'btn btn-ghost',
            type: 'button',
            onClick: () => openWebUrl(zoomedBoard ? `/boards/${zoomedBoard.slug}` : '')
          },
          'Web ↗'
        )
      )
    }

    const topbar = el('header', { className: 'topbar' }, topLeft, topRight)
    const canvas = el('main', { className: 'main-canvas' })

    if (state.data?.error) {
      canvas.appendChild(el('div', { className: 'banner banner-err' }, state.data.error))
    }
    if (!state.activeTaskId && !state.activeRunLogId) {
      const toastNode = renderToastBanner()
      if (toastNode) canvas.appendChild(toastNode)
    }

    if (!snap) {
      canvas.appendChild(el('div', { className: 'calm-empty' }, 'Loading live fleet state from board…'))
    } else if (zoomedBoard) {
      canvas.appendChild(renderBoardZoomView(zoomedBoard))
    } else if (state.scope === 'search') {
      canvas.appendChild(renderSearchView())
    } else if (state.scope === 'runs') {
      canvas.appendChild(renderRunsView())
    } else if (state.scope === 'asks') {
      canvas.appendChild(renderAsksView(asks, secrets, { includeSecrets: true }))
    } else if (state.scope === 'fleet') {
      canvas.appendChild(renderFullQuotaCards())
      canvas.appendChild(
        el('div', { className: 'sec-hdr' }, el('span', {}, 'Fleet Devices'), el('span', { className: 'mono' }, `${snap.devices.length} hosts`))
      )
      canvas.appendChild(renderDeviceGrid(snap.devices))
      canvas.appendChild(renderLeasesSection(snap.leases))
    } else {
      // Main All Fleet 2-column operator view
      const leftCol = el('div', { className: 'col-stack' })

      const runningSec = el('div', { className: 'section-block' })
      runningSec.appendChild(
        el(
          'div',
          { className: 'sec-hdr' },
          el('span', { className: 'sec-hdr-left' }, 'Running Now'),
          el('span', { className: 'mono' }, `${liveItems.length} live`)
        )
      )
      if (liveItems.length === 0) {
        runningSec.appendChild(
          el('div', { className: 'calm-empty' }, el('span', { className: 'dot dot-green' }), 'No agents running right now.')
        )
      } else {
        for (const item of liveItems) runningSec.appendChild(renderLiveWorkCard(item))
      }
      leftCol.appendChild(runningSec)

      if (waitingTasks.length > 0) {
        const waitLimit = state.showAllWaiting ? waitingTasks.length : 10
        const waitSec = el('div', { className: 'section-block' })
        waitSec.appendChild(
          el('div', { className: 'sec-hdr' }, el('span', {}, 'Waiting on Review & Idle'), el('span', { className: 'mono' }, String(waitingTasks.length)))
        )
        for (const item of waitingTasks.slice(0, waitLimit)) waitSec.appendChild(renderWaitingCard(item))
        if (waitingTasks.length > 10) {
          waitSec.appendChild(
            el(
              'button',
              {
                className: 'btn',
                type: 'button',
                onClick: () => {
                  state.showAllWaiting = !state.showAllWaiting
                  render()
                }
              },
              state.showAllWaiting ? 'Show fewer' : `Show all ${waitingTasks.length} waiting`
            )
          )
        }
        leftCol.appendChild(waitSec)
      }

      if (recentRuns.length > 0) {
        const recentOpen = state.openDetails['dash:recent'] ?? liveItems.length === 0
        const recentSec = el(
          'details',
          {
            className: 'collapsible',
            open: recentOpen,
            onToggle: (ev) => {
              state.openDetails['dash:recent'] = (ev.currentTarget as HTMLDetailsElement).open
            }
          },
          el('summary', {}, el('span', {}, `Recently Finished (${recentRuns.length})`), el('span', { className: 'mono' }, '▾')),
          el('div', { style: 'margin-top:6px;' }, renderRecentRunsList(recentRuns))
        )
        leftCol.appendChild(recentSec)
      }

      const rightCol = el('div', { className: 'col-stack' })
      const askSec = el('div', { className: 'section-block' })
      const needsLabel =
        secrets.length > 0 && asks.length > 0
          ? `${secrets.length} ${secrets.length === 1 ? 'secret' : 'secrets'} · ${asks.length} open`
          : secrets.length > 0
            ? `${secrets.length} ${secrets.length === 1 ? 'secret' : 'secrets'}`
            : asks.length > 0
              ? `${asks.length} open`
              : 'clear'
      askSec.appendChild(
        el(
          'div',
          { className: 'sec-hdr' },
          el('span', {}, 'Needs Your Input'),
          el('span', { className: 'mono' }, needsLabel)
        )
      )
      if (secrets.length === 0 && asks.length === 0) {
        askSec.appendChild(
          el('div', { className: 'calm-empty' }, el('span', { className: 'dot dot-green' }), 'All clear — nothing waiting on you.')
        )
      } else {
        for (const s of secrets) askSec.appendChild(renderSecretCard(s))
        for (const a of asks.slice(0, 8)) askSec.appendChild(renderAskCard(a))
        if (asks.length > 8) {
          askSec.appendChild(
            el(
              'button',
              {
                className: 'btn',
                type: 'button',
                onClick: () => {
                  state.asksFilter = 'open'
                  selectScope('asks')
                }
              },
              `View all ${asks.length} open asks →`
            )
          )
        }
      }
      rightCol.appendChild(askSec)

      canvas.appendChild(el('div', { className: 'cols-2' }, leftCol, rightCol))
    }

    const overlay = state.activeRunLogId
      ? el(
          'div',
          { className: 'detail-overlay', onClick: closeRunLogs },
          renderRunLogDrawer(state.activeRunLogId)
        )
      : state.activeTaskId
        ? el(
            'div',
            { className: 'detail-overlay', onClick: closeTaskDetail },
            renderTaskDetailContent(state.activeTaskId)
          )
        : null

    const mainShell = el('div', { className: 'main-shell' }, topbar, canvas)
    root.replaceChildren(
      el('div', { className: 'app-root' }, el('div', { className: 'dashboard-layout' }, rail, mainShell), overlay)
    )
  }

  function renderSidebar(): void {
    if (state.activeRunLogId) {
      root.replaceChildren(renderRunLogDrawer(state.activeRunLogId))
      return
    }
    if (state.activeTaskId) {
      root.replaceChildren(renderTaskDetailContent(state.activeTaskId))
      return
    }
    const snap = state.data?.snapshot
    const asks = snap?.asks ?? []
    const secrets = snap?.secrets ?? []
    const needsCount = asks.length + secrets.length
    const boards = snap?.boards ?? []
    const activeBoards = orderBoards(
      boards.filter((b) => b.status === 'active'),
      state.boardOrder
    )
    const pausedBoards = orderBoards(
      boards.filter((b) => b.status === 'paused'),
      state.boardOrder
    )
    const closedBoards = boards.filter((b) => b.status !== 'active' && b.status !== 'paused')
    const { liveItems, waitingTasks, recentRuns } = partitionFleetWork(
      snap?.runs ?? [],
      snap?.activeTasks ?? []
    )
    const zoomedBoard = findBoardBySlug(state.scope)
    const fullScope = zoomedBoard
      ? zoomedBoard.slug
      : state.scope === 'search'
        ? 'all'
        : state.sidebarTab === 'asks'
          ? 'asks'
          : state.sidebarTab === 'fleet'
            ? 'fleet'
            : 'all'

    const header = el(
      'div',
      { className: 'sb-header' },
      el(
        'div',
        { className: 'brand-left' },
        el(
          'span',
          {
            className: `dot ${state.data?.error ? 'dot-red' : secrets.length > 0 ? 'dot-live dot-red' : liveItems.length > 0 ? 'dot-live dot-blue' : 'dot-green'}`
          }
        ),
        el('span', { className: 'nav-name', style: 'font-weight:650;' }, zoomedBoard ? zoomedBoard.slug : state.scope === 'search' ? 'Search' : 'Agent Fleet'),
        zoomedBoard && zoomedBoard.status !== 'active'
          ? el(
              'span',
              { className: `tag ${zoomedBoard.status === 'paused' ? 'tag-warn' : 'tag-muted'}` },
              zoomedBoard.status === 'paused' ? 'Paused' : 'Closed'
            )
          : null
      ),
      el(
        'div',
        { className: 'btn-group' },
        zoomedBoard
          ? el('button', { className: 'btn', type: 'button', onClick: () => selectScope('all') }, '← All')
          : state.scope === 'search'
            ? el(
                'button',
                {
                  className: 'btn',
                  type: 'button',
                  onClick: () => exitSearchScope()
                },
                '← Back'
              )
            : state.data?.focusedBoard
              ? el('button', { className: 'btn', type: 'button', onClick: () => selectScope(state.data!.focusedBoard!) }, 'This repo')
              : null,
        el(
          'button',
          {
            className: 'btn btn-primary',
            type: 'button',
            onClick: () =>
              void runAction('open-full', () =>
                orca.plugin.request('fleet.openDashboard', { scope: fullScope }) as Promise<ActionResult>
              )
          },
          '⤢ Full'
        ),
        el(
          'button',
          {
            className: 'btn btn-ghost mono',
            type: 'button',
            title: 'Refresh now',
            onClick: () => void refreshCurrentView()
          },
          '↻'
        )
      )
    )

    const tabs =
      !zoomedBoard && state.scope !== 'search'
        ? el(
            'div',
            { className: 'sb-tabs' },
            el(
              'button',
              {
                className: `sb-tab${state.sidebarTab === 'now' ? ' active' : ''}`,
                type: 'button',
                onClick: () => {
                  state.sidebarTab = 'now'
                  state.scope = 'all'
                  render()
                }
              },
              'Now',
              liveItems.length > 0 ? el('span', { className: 'pill pill-blue mono' }, String(liveItems.length)) : null
            ),
            el(
              'button',
              {
                className: `sb-tab${state.sidebarTab === 'asks' ? ' active' : ''}`,
                type: 'button',
                onClick: () => {
                  state.sidebarTab = 'asks'
                  state.scope = 'asks'
                  if (state.asksFilter !== 'open') {
                    const cached = state.asksCache[state.asksFilter]
                    void loadAsks(state.asksFilter, {
                      silent: Boolean(cached && !cached.error)
                    })
                  }
                  render()
                }
              },
              'Asks',
              needsCount > 0
                ? el(
                    'span',
                    { className: `pill ${secrets.length > 0 ? 'pill-danger' : 'pill-warn'} mono` },
                    String(needsCount)
                  )
                : null
            ),
            el(
              'button',
              {
                className: `sb-tab${state.sidebarTab === 'boards' ? ' active' : ''}`,
                type: 'button',
                onClick: () => {
                  state.sidebarTab = 'boards'
                  state.scope = 'all'
                  render()
                }
              },
              'Boards'
            ),
            el(
              'button',
              {
                className: `sb-tab${state.sidebarTab === 'fleet' ? ' active' : ''}`,
                type: 'button',
                onClick: () => {
                  state.sidebarTab = 'fleet'
                  state.scope = 'fleet'
                  render()
                }
              },
              'Fleet'
            )
          )
        : null

    const body = el('div', { className: 'sidebar-canvas' })
    if (state.data?.error) {
      body.appendChild(el('div', { className: 'banner banner-err' }, state.data.error))
    }
    if (!state.activeTaskId && !state.activeRunLogId) {
      const toastNode = renderToastBanner()
      if (toastNode) body.appendChild(toastNode)
    }

    if (secrets.length > 0) {
      const secNode = renderPendingSecretsSection(secrets)
      if (secNode) body.appendChild(secNode)
    }

    if (!snap) {
      body.appendChild(el('div', { className: 'calm-empty' }, 'Loading live fleet state…'))
    } else if (zoomedBoard) {
      body.appendChild(renderBoardZoomView(zoomedBoard))
    } else if (state.scope === 'search') {
      body.appendChild(renderSearchView())
    } else if (state.sidebarTab === 'now') {
      const runSec = el('div', { className: 'section-block' })
      runSec.appendChild(
        el('div', { className: 'sec-hdr' }, el('span', {}, 'Running Now'), el('span', { className: 'mono' }, `${liveItems.length} live`))
      )
      if (liveItems.length === 0) {
        runSec.appendChild(
          el('div', { className: 'calm-empty' }, el('span', { className: 'dot dot-green' }), 'No agents running right now.')
        )
      } else {
        for (const item of liveItems) runSec.appendChild(renderLiveWorkCard(item))
      }
      body.appendChild(runSec)

      if (waitingTasks.length > 0) {
        const waitLimit = state.showAllWaiting ? waitingTasks.length : 8
        const waitSec = el('div', { className: 'section-block' })
        waitSec.appendChild(
          el('div', { className: 'sec-hdr' }, el('span', {}, 'Waiting'), el('span', { className: 'mono' }, String(waitingTasks.length)))
        )
        for (const item of waitingTasks.slice(0, waitLimit)) waitSec.appendChild(renderWaitingCard(item))
        if (waitingTasks.length > 8) {
          waitSec.appendChild(
            el(
              'button',
              {
                className: 'btn',
                type: 'button',
                onClick: () => {
                  state.showAllWaiting = !state.showAllWaiting
                  render()
                }
              },
              state.showAllWaiting ? 'Show fewer' : `Show all ${waitingTasks.length} waiting`
            )
          )
        }
        body.appendChild(waitSec)
      }

      if (recentRuns.length > 0) {
        const sbRecentOpen = state.openDetails['sb:recent'] ?? liveItems.length === 0
        body.appendChild(
          el(
            'details',
            {
              className: 'collapsible',
              open: sbRecentOpen,
              onToggle: (ev) => {
                state.openDetails['sb:recent'] = (ev.currentTarget as HTMLDetailsElement).open
              }
            },
            el('summary', {}, el('span', {}, `Recently Finished (${recentRuns.length})`), el('span', { className: 'mono' }, '▾')),
            el('div', { style: 'margin-top:6px;' }, renderRecentRunsList(recentRuns))
          )
        )
      }
    } else if (state.sidebarTab === 'asks') {
      body.appendChild(renderAsksView(asks, secrets, { includeSecrets: false }))
    } else if (state.sidebarTab === 'boards') {
      const sbSearch = el('input', {
        className: 'text-input',
        id: 'af-global-search',
        type: 'text',
        placeholder: 'Search tasks across boards (Enter)…'
      })
      sbSearch.value = state.searchQuery
      sbSearch.addEventListener('input', () => {
        state.searchQuery = sbSearch.value
      })
      sbSearch.addEventListener('keydown', (ev) => {
        const ke = ev as KeyboardEvent
        if (isImeComposingKeyEvent(ke)) return
        if (ke.key === 'Enter' && sbSearch.value.trim()) {
          void runGlobalSearch(sbSearch.value.trim(), { board: '', switchScope: true })
        }
      })
      body.appendChild(sbSearch)

      const renderBoardCard = (
        b: FleetBoard,
        dragGroup: 'active' | 'paused' | null,
        canDrag: boolean
      ) => {
        const isPaused = b.status === 'paused'
        const isClosed = b.status !== 'active' && b.status !== 'paused'
        const inactive = isPaused || isClosed
        const canTogglePause = b.slug !== 'board-feedback' && (b.status === 'active' || isPaused)
        const counts = el('div', { className: 'board-counts mono' })
        if (b.counts.doing > 0) counts.appendChild(el('span', { style: 'color:var(--af-blue);font-weight:600;' }, `${b.counts.doing} doing`))
        if (b.counts.review > 0) counts.appendChild(el('span', { style: 'color:var(--af-mauve);font-weight:600;' }, `${b.counts.review} review`))
        if (b.openAsks > 0) counts.appendChild(el('span', { style: 'color:var(--af-peach);font-weight:600;' }, `${b.openAsks} ask`))
        counts.appendChild(el('span', {}, `${b.counts.ready} ready`))
        if (b.counts.open > b.counts.ready) {
          counts.appendChild(el('span', {}, `${b.counts.open} open`))
        }

        const row = el(
          'div',
          {
            className: `board-row${isClosed ? ' closed' : isPaused ? ' paused' : ''}`,
            title: canDrag ? 'Drag to reorder' : undefined,
            'data-board-slug': b.slug,
            'data-board-status': b.status,
            onClick: () => selectScope(b.slug)
          },
          el(
            'div',
            { className: 'board-row-left' },
            canDrag ? el('span', { className: 'drag-grip', 'aria-hidden': 'true' }, '⋮⋮') : null,
            el('span', { className: `dot ${inactive ? 'dot-muted' : b.openAsks > 0 ? 'dot-peach' : 'dot-green'}` }),
            el('div', {}, el('div', { style: 'font-weight:600;' }, b.slug), counts)
          ),
          canTogglePause
            ? el(
                'button',
                {
                  className: 'btn',
                  type: 'button',
                  onClick: (ev) => {
                    ev.stopPropagation()
                    void runAction(`pause:${b.slug}`, () =>
                      orca.plugin.request('fleet.togglePause', {
                        board: b.slug,
                        pause: !isPaused
                      }) as Promise<ActionResult>
                    )
                  }
                },
                isPaused ? 'Resume' : 'Pause'
              )
            : null
        )
        if (dragGroup) {
          attachBoardDragHandlers(row, b, dragGroup, canDrag)
        }
        return row
      }

      if (state.boardOrder.length > 0) {
        body.appendChild(
          el(
            'div',
            { className: 'sec-hdr' },
            el('span', {}, `Boards (${activeBoards.length})`),
            el(
              'button',
              {
                className: 'rail-reset-btn',
                type: 'button',
                title: 'Reset board order to default activity sort',
                onClick: () => void saveBoardOrder([], { notifyReset: true })
              },
              'Reset order'
            )
          )
        )
      }

      const canDragActiveSb = activeBoards.length > 1
      for (const b of activeBoards) body.appendChild(renderBoardCard(b, 'active', canDragActiveSb))
      if (pausedBoards.length > 0) {
        const canDragPausedSb = pausedBoards.length > 1
        body.appendChild(
          el(
            'details',
            {
              className: 'collapsible',
              open: Boolean(state.openDetails['sb:paused']),
              onToggle: (ev) => {
                state.openDetails['sb:paused'] = (ev.currentTarget as HTMLDetailsElement).open
              }
            },
            el('summary', {}, el('span', {}, `Paused (${pausedBoards.length})`), el('span', { className: 'mono' }, '▾')),
            el(
              'div',
              { className: 'col-stack', style: 'margin-top:6px;' },
              ...pausedBoards.map((b) => renderBoardCard(b, 'paused', canDragPausedSb))
            )
          )
        )
      }
      if (closedBoards.length > 0) {
        body.appendChild(
          el(
            'details',
            {
              className: 'collapsible sb-closed-group',
              open: Boolean(state.openDetails['sb:closed']),
              onToggle: (ev) => {
                state.openDetails['sb:closed'] = (ev.currentTarget as HTMLDetailsElement).open
              }
            },
            el('summary', {}, el('span', {}, `Closed (${closedBoards.length})`), el('span', { className: 'mono' }, '▾')),
            el(
              'div',
              { className: 'col-stack', style: 'margin-top:6px;' },
              ...closedBoards.map((b) => renderBoardCard(b, null, false))
            )
          )
        )
      }
      if (snap.feedbackBoard) {
        body.appendChild(el('div', { className: 'sec-hdr' }, el('span', {}, 'System')))
        body.appendChild(renderBoardCard(snap.feedbackBoard, null, false))
      }
    } else {
      body.appendChild(renderFullQuotaCards())
      body.appendChild(
        el('div', { className: 'sec-hdr' }, el('span', {}, 'Fleet Devices'), el('span', { className: 'mono' }, `${snap.devices.length} hosts`))
      )
      body.appendChild(renderDeviceGrid(snap.devices))
      body.appendChild(renderLeasesSection(snap.leases))
    }

    root.replaceChildren(el('div', { className: 'app-root' }, header, tabs, body))
  }

  function render(): void {
    if (disposed) return
    if (activeDrag) {
      endBoardDrag(false)
    }
    pendingRender = false
    const activeEl = document.activeElement as HTMLInputElement | null
    const focusIds = new Set([
      'af-board-filter',
      'af-queue-filter',
      'af-global-search',
      'af-search-page-input',
      'af-runs-filter'
    ])
    const focusId = activeEl?.id && focusIds.has(activeEl.id) ? activeEl.id : null
    const selStart = focusId ? activeEl?.selectionStart ?? null : null
    const selEnd = focusId ? activeEl?.selectionEnd ?? null : null

    const scrollSelectors = ['.rail', '.main-canvas', '.sidebar-canvas', '.detail-body']
    const savedScroll = new Map<string, number>()
    for (const sel of scrollSelectors) {
      const node = root.querySelector(sel)
      if (node && node.scrollTop > 0) savedScroll.set(sel, node.scrollTop)
    }

    if (state.surface === 'dashboard') renderDashboard()
    else renderSidebar()

    for (const [sel, top] of savedScroll) {
      const node = root.querySelector(sel)
      if (node) node.scrollTop = top
    }

    if (focusId) {
      const nextEl = document.getElementById(focusId) as HTMLInputElement | null
      if (nextEl) {
        nextEl.focus()
        if (selStart !== null && selEnd !== null) {
          nextEl.setSelectionRange(selStart, selEnd)
        }
      }
    }
  }

  function latestSnapshotUpdatedAt(): number {
    const dataUpdatedAt =
      state.data && typeof state.data.updatedAt === 'number' ? state.data.updatedAt : -Infinity
    const pendingUpdatedAt =
      state.pendingData && typeof state.pendingData.updatedAt === 'number'
        ? state.pendingData.updatedAt
        : -Infinity
    return Math.max(dataUpdatedAt, pendingUpdatedAt)
  }

  function isSnapshotStale(incoming: FleetStatePayload): boolean {
    const incomingUpdatedAt = typeof incoming.updatedAt === 'number' ? incoming.updatedAt : -Infinity
    return incomingUpdatedAt < latestSnapshotUpdatedAt()
  }

  function acceptIncomingSnapshot(
    incoming: FleetStatePayload,
    opts: { refreshActiveDetail?: boolean } = {}
  ): 'applied' | 'deferred' | 'stale' {
    if (disposed || isSnapshotStale(incoming)) return 'stale'
    if (isDeferringRender()) {
      state.pendingData = incoming
      return 'deferred'
    }
    applyIncomingData(incoming, opts)
    return 'applied'
  }

  function applyIncomingData(
    payload: FleetStatePayload,
    opts: { refreshActiveDetail?: boolean } = {}
  ): void {
    if (disposed) return
    state.data = payload
    if (
      state.pendingData &&
      typeof payload.updatedAt === 'number' &&
      typeof state.pendingData.updatedAt === 'number' &&
      payload.updatedAt >= state.pendingData.updatedAt
    ) {
      state.pendingData = null
    }
    confirmedBoardOrder = Array.isArray(payload.boardOrder) ? [...payload.boardOrder] : []
    if (boardOrderSaveSeq === boardOrderAckedSeq) {
      state.boardOrder = [...confirmedBoardOrder]
    }
    let autoFollowed = false
    if (
      state.data.autoFollowWorkspace &&
      state.data.focusedBoard &&
      state.scope === 'all' &&
      state.surface === 'sidebar'
    ) {
      state.scope = state.data.focusedBoard
      autoFollowed = true
    }
    if (isUnknownBoardInLoadedSnapshot(state.scope)) {
      state.scope = 'all'
      state.queueFilter = ''
      state.queuePriority = ''
      if (state.surface === 'sidebar') state.sidebarTab = 'now'
      autoFollowed = false
    }
    if (isUnknownBoardInLoadedSnapshot(state.prevScopeBeforeSearch)) {
      state.prevScopeBeforeSearch = 'all'
      state.prevSidebarTabBeforeSearch = 'now'
    }
    if (state.searchBoard && isUnknownBoardInLoadedSnapshot(state.searchBoard)) {
      state.searchBoard = ''
    }
    if (autoFollowed) {
      const cached = state.boardDetail[state.scope]
      const hasCached = Boolean(cached && !cached.error)
      if (hasCached || inFlightBoardLoads.has(state.scope)) {
        render()
      }
      void loadBoardDetail(state.scope, { silent: hasCached })
      return
    }
    render()
    if (opts.refreshActiveDetail) {
      void refreshActiveDetailView({ silent: true })
    }
  }

  const fleetUpdatedSub = orca.plugin.on('fleet.updated', (payload) => {
    if (disposed) return
    const incoming = payload as FleetStatePayload
    if (isSnapshotStale(incoming)) return
    let fromManualRefresh = false
    if (!isDeferringRender()) {
      if (manualRefreshCount > 0) {
        manualRefreshSawUpdated = true
        fromManualRefresh = true
      } else if (incoming.updatedAt > 0 && incoming.updatedAt === lastManualRefreshUpdatedAt) {
        lastManualRefreshUpdatedAt = 0
        fromManualRefresh = true
      }
    }
    acceptIncomingSnapshot(incoming, { refreshActiveDetail: !fromManualRefresh })
  })

  const fleetFocusScopeSub = orca.plugin.on('fleet.focusScope', (payload) => {
    if (disposed) return
    const msg = payload as { scope?: string; surface?: 'dashboard' | 'sidebar' | 'all' } | undefined
    const target = msg?.surface
    if (target && target !== 'all' && target !== surface) return
    const next = msg?.scope
    if (next) {
      if (surface === 'dashboard') {
        void orca.storage.delete('requestedScope').catch(() => undefined)
      }
      selectScope(next)
    }
  })

  const themeSub = orca.on('theme', () => {
    if (disposed) return
    if (isDeferringRender()) {
      pendingRender = true
      return
    }
    render()
  })

  startClock()

  const bootScopeSeq = scopeSeq
  void (async () => {
    if (surface === 'dashboard' && orca.document) {
      try {
        const doc = await orca.document.get()
        if (disposed) return
        if (scopeSeq === bootScopeSeq && doc.content.kind === 'text' && doc.content.text.trim()) {
          const parsed = JSON.parse(doc.content.text) as { scope?: string }
          if (typeof parsed.scope === 'string' && parsed.scope) {
            state.scope = parsed.scope
          }
        }
      } catch {
        // Ignore empty or non-JSON .fleet files
      }
      if (disposed) return
    }
    if (surface === 'dashboard') {
      try {
        const requested = await orca.storage.get('requestedScope')
        if (disposed) return
        if (typeof requested === 'string' && requested) {
          if (scopeSeq === bootScopeSeq) {
            state.scope = requested
          }
          await orca.storage.delete('requestedScope')
          if (disposed) return
        }
      } catch {
        // Ignore storage read errors
      }
      if (disposed) return
    }

    if (disposed) return
    if (isDeferringRender()) {
      pendingRender = true
    } else {
      render()
    }
    try {
      const initial = (await orca.plugin.request('fleet.snapshot', {})) as FleetStatePayload
      if (disposed) return
      const outcome = acceptIncomingSnapshot(initial)
      const silentLoad = outcome === 'deferred' || isDeferringRender()
      const bootSnapshot = state.pendingData ?? state.data ?? initial
      if (state.scope === 'runs') {
        void loadRuns({ silent: Boolean(state.runsList && !state.runsList.error) || silentLoad })
      } else if (
        !STATIC_SCOPES.has(state.scope) &&
        !isUnknownBoardInLoadedSnapshot(state.scope, bootSnapshot)
      ) {
        const cached = state.boardDetail[state.scope]
        void loadBoardDetail(state.scope, {
          silent: Boolean(cached && !cached.error) || silentLoad
        })
      }
    } catch (err) {
      if (disposed) return
      showToast('err', err instanceof Error ? err.message : String(err))
    }
  })()

  return () => {
    if (disposed) return
    disposed = true
    stopClock()
    if (toastTimer) {
      clearTimeout(toastTimer)
      toastTimer = null
    }
    if (cancelConfirmTimer) {
      clearTimeout(cancelConfirmTimer)
      cancelConfirmTimer = null
    }
    if (focusoutTimer) {
      clearTimeout(focusoutTimer)
      focusoutTimer = null
    }
    clearPointerActive(false)
    clearDropIndicator()
    activeDrag = null
    pendingRender = false
    document.removeEventListener('visibilitychange', onDocumentVisibilityChange)
    document.removeEventListener('keydown', onDocumentKeyDown)
    document.removeEventListener('focusout', onDocumentFocusOut)
    document.removeEventListener('pointerdown', onDocumentPointerDown, true)
    document.removeEventListener('mousedown', onDocumentPointerDown, true)
    document.removeEventListener('pointerup', onDocumentPointerUp, true)
    document.removeEventListener('mouseup', onDocumentPointerUp, true)
    document.removeEventListener('pointercancel', onDocumentPointerCancel, true)
    document.removeEventListener('dragend', onDocumentDragEnd)
    win?.removeEventListener('blur', onWindowBlur)
    fleetUpdatedSub?.dispose?.()
    fleetFocusScopeSub?.dispose?.()
    themeSub?.dispose?.()
  }
}
