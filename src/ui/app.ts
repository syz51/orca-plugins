import type {
  ActionResult,
  BoardDetailPayload,
  FleetAsk,
  FleetBoard,
  FleetDevice,
  FleetRun,
  FleetStatePayload,
  FleetTask,
  FleetTaskDetail,
  TaskDetailPayload
} from '../protocol'
import {
  cleanAskQuestion,
  cleanRunTitle,
  humanRunRole,
  isLiveRunState,
  partitionFleetWork,
  stripStaleProposalPrefix,
  type LiveWorkItem,
  type WaitingTaskItem
} from './present'

type SurfaceMode = 'dashboard' | 'sidebar'
type SidebarTab = 'now' | 'asks' | 'boards' | 'fleet'
type LiveTimeKind = 'run' | 'ago' | 'countdown'

interface UiState {
  surface: SurfaceMode
  scope: string // 'all' | 'asks' | 'fleet' | <board-slug>
  sidebarTab: SidebarTab
  data: FleetStatePayload | null
  pendingData: FleetStatePayload | null
  boardDetail: Record<string, BoardDetailPayload>
  loadingBoard: string | null
  boardFilter: string
  queueFilter: string
  queueAutoOnly: boolean
  activeTaskId: string | null
  taskHistory: string[]
  taskDetails: Record<string, TaskDetailPayload>
  loadingTaskId: string | null
  noteDrafts: Record<string, string>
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

function formatLiveTime(kind: LiveTimeKind, iso: string | null | undefined, nowMs = Date.now()): string {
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
  if (iso) {
    attrs['data-live-kind'] = kind
    attrs['data-live-iso'] = iso
    if (prefix) attrs['data-live-prefix'] = prefix
  }
  const formatted = iso ? formatLiveTime(kind, iso) : ''
  return el('span', attrs, formatted ? `${prefix}${formatted}` : '')
}

function shortDevice(name: string): string {
  if (name.includes('pro')) return 'Pro'
  if (name.includes('air')) return 'Air'
  return name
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
  return tag === 'input' || tag === 'textarea'
}

function askKindPresentation(kind: string): { label: string; tagClass: string; accentClass: string } {
  if (kind === 'action') return { label: 'Action needed', tagClass: 'tag-warn', accentClass: 'card-accent-warn' }
  if (kind === 'secret') return { label: 'Secret needed', tagClass: 'tag-danger', accentClass: 'card-accent-danger' }
  return { label: 'Decision needed', tagClass: 'tag-review', accentClass: 'card-accent-review' }
}

export function bootFleetApp(surface: SurfaceMode): void {
  const rootEl = document.getElementById('app')
  if (!rootEl) return
  const root: HTMLElement = rootEl

  const state: UiState = {
    surface,
    scope: 'all',
    sidebarTab: 'now',
    data: null,
    pendingData: null,
    boardDetail: {},
    loadingBoard: null,
    boardFilter: '',
    queueFilter: '',
    queueAutoOnly: false,
    activeTaskId: null,
    taskHistory: [],
    taskDetails: {},
    loadingTaskId: null,
    noteDrafts: {},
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

  function tickLiveTimes(): void {
    if (document.hidden) return
    const nowMs = Date.now()
    document.querySelectorAll<HTMLElement>('[data-live-iso]').forEach((node) => {
      const iso = node.getAttribute('data-live-iso')
      const kind = node.getAttribute('data-live-kind') as LiveTimeKind | null
      if (!iso || !kind) return
      const prefix = node.getAttribute('data-live-prefix') ?? ''
      const next = `${prefix}${formatLiveTime(kind, iso, nowMs)}`
      if (node.textContent !== next) {
        node.textContent = next
      }
    })
  }

  function startClock(): void {
    if (clockTimer || document.hidden) return
    tickLiveTimes()
    clockTimer = setInterval(tickLiveTimes, 1000)
  }

  function stopClock(): void {
    if (clockTimer) {
      clearInterval(clockTimer)
      clockTimer = null
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stopClock()
    else startClock()
  })

  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && state.activeTaskId) {
      closeTaskDetail()
    }
  })

  document.addEventListener('focusout', () => {
    setTimeout(() => {
      if (state.pendingData && !isTypingInField()) {
        applyIncomingData(state.pendingData)
        state.pendingData = null
      }
    }, 50)
  })

  function showToast(kind: 'ok' | 'err', text: string): void {
    state.toast = { kind, text }
    if (toastTimer) clearTimeout(toastTimer)
    toastTimer = setTimeout(() => {
      state.toast = null
      render()
    }, 3500)
    render()
  }

  async function runAction(key: string, fn: () => Promise<ActionResult>): Promise<void> {
    if (state.busyAction) return
    state.busyAction = key
    render()
    try {
      const res = await fn()
      showToast(res.ok ? 'ok' : 'err', res.message)
      if (res.ok && state.scope !== 'all' && state.scope !== 'asks' && state.scope !== 'fleet') {
        void loadBoardDetail(state.scope)
      }
      if (res.ok && state.activeTaskId) {
        void fetchTaskDetail(state.activeTaskId)
      }
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : String(err))
    } finally {
      state.busyAction = null
      render()
    }
  }

  async function loadBoardDetail(board: string): Promise<void> {
    state.loadingBoard = board
    render()
    try {
      const detail = (await orca.plugin.request('fleet.boardDetail', {
        board
      })) as BoardDetailPayload
      state.boardDetail[board] = detail
    } catch (err) {
      state.boardDetail[board] = {
        board,
        tasks: [],
        recentDone: [],
        error: err instanceof Error ? err.message : String(err)
      }
    } finally {
      if (state.loadingBoard === board) state.loadingBoard = null
      render()
    }
  }

  async function fetchTaskDetail(taskId: string): Promise<void> {
    state.loadingTaskId = taskId
    render()
    try {
      const res = (await orca.plugin.request('fleet.taskDetail', {
        taskId
      })) as TaskDetailPayload
      state.taskDetails[taskId] = res
    } catch (err) {
      state.taskDetails[taskId] = {
        taskId,
        detail: null,
        error: err instanceof Error ? err.message : String(err)
      }
    } finally {
      if (state.loadingTaskId === taskId) state.loadingTaskId = null
      render()
    }
  }

  function openTaskDetail(taskId: string): void {
    if (state.activeTaskId && state.activeTaskId !== taskId) {
      state.taskHistory.push(state.activeTaskId)
    }
    state.activeTaskId = taskId
    void fetchTaskDetail(taskId)
    render()
  }

  function closeTaskDetail(): void {
    state.activeTaskId = null
    state.taskHistory = []
    render()
  }

  function backTaskDetail(): void {
    const prev = state.taskHistory.pop()
    if (prev) {
      state.activeTaskId = prev
      if (!state.taskDetails[prev]) void fetchTaskDetail(prev)
      render()
    } else {
      closeTaskDetail()
    }
  }

  function selectScope(nextScope: string): void {
    state.scope = nextScope
    state.queueFilter = ''
    if (state.surface === 'sidebar') {
      state.activeTaskId = null
      state.taskHistory = []
      if (nextScope === 'asks') state.sidebarTab = 'asks'
      else if (nextScope === 'fleet') state.sidebarTab = 'fleet'
      else if (nextScope === 'all') state.sidebarTab = 'now'
    }
    if (nextScope !== 'all' && nextScope !== 'asks' && nextScope !== 'fleet') {
      void loadBoardDetail(nextScope)
    }
    render()
  }

  function openExternal(url: string): void {
    if (orca.shell?.openExternal) {
      void orca.shell.openExternal(url).catch(() => undefined)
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
      if ((ev as KeyboardEvent).key === 'Enter') sendSteer()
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
              if (state.confirmCancelRunId === run.id) {
                state.confirmCancelRunId = null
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
                orca.plugin.request('fleet.surface', { taskId: run.taskId! }) as Promise<ActionResult>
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
        onClick: run.taskId ? () => openTaskDetail(run.taskId!) : undefined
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
            void runAction(`surface:${task.id}`, () =>
              orca.plugin.request('fleet.surface', { taskId: task.id }) as Promise<ActionResult>
            )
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
          el('span', { className: 'tag tag-muted mono' }, `${task.priority}${task.size ? ` · ${task.size}` : ''}`)
        ),
        liveTimeEl('ago', task.updatedAt)
      ),
      el('div', { className: 'card-title' }, title),
      el('div', { className: 'card-meta mono' }, `${task.board} · ${task.id}`),
      el('div', { className: 'actions' }, leftActions)
    )
  }

  function renderCompactTaskRow(task: FleetTask, showBoard = false): HTMLElement {
    const isAcceptedWork = task.status === 'doing' || task.status === 'review' || task.status === 'done'
    const title = stripStaleProposalPrefix(task.title, isAcceptedWork)
    const pr = prLabel(task.prUrl)
    return el(
      'button',
      {
        className: 'compact-row',
        type: 'button',
        onClick: () => openTaskDetail(task.id)
      },
      el(
        'div',
        { className: 'compact-row-main' },
        el('span', { className: `dot ${task.status === 'blocked' ? 'dot-red' : task.status === 'done' ? 'dot-green' : priorityDotClass(task.priority)}` }),
        el('span', { className: 'compact-row-title' }, title)
      ),
      el(
        'div',
        { className: 'compact-row-right mono' },
        task.auto && task.status === 'open' ? el('span', { className: 'tag tag-ok' }, 'auto') : null,
        pr ? el('span', { className: 'tag tag-review' }, pr) : null,
        el('span', {}, showBoard ? `${task.board} · ${task.id}` : task.id),
        liveTimeEl('ago', task.updatedAt, 'meta-time mono')
      )
    )
  }

  function renderRecentRunsList(runs: FleetRun[]): HTMLElement {
    return el(
      'div',
      { className: 'compact-list' },
      ...runs.map((run) => {
        const succeeded = run.state === 'succeeded' || run.state === 'completed'
        const failed = run.state === 'failed' || run.state === 'timed_out' || run.state === 'orphaned'
        const statusDot = succeeded ? 'dot-green' : failed ? 'dot-red' : 'dot-muted'
        const role = humanRunRole(run.kind).label
        const title = cleanRunTitle(run, null)
        const stateTag =
          run.state === 'orphaned'
            ? el('span', { className: 'tag tag-danger' }, 'orphaned')
            : failed
              ? el('span', { className: 'tag tag-danger' }, run.state)
              : null
        const innerMain = el(
          'div',
          { className: 'compact-row-main' },
          el('span', { className: `dot ${statusDot}` }),
          el('span', { className: 'compact-row-title' }, title)
        )
        const innerRight = el(
          'div',
          { className: 'compact-row-right mono' },
          stateTag,
          el('span', {}, `${role} · ${shortDevice(run.device)}`),
          liveTimeEl('ago', run.updatedAt ?? run.startedAt, 'meta-time mono')
        )
        if (run.taskId) {
          return el(
            'button',
            {
              className: 'compact-row',
              type: 'button',
              onClick: () => openTaskDetail(run.taskId!)
            },
            innerMain,
            innerRight
          )
        }
        return el('div', { className: 'compact-row compact-row-static' }, innerMain, innerRight)
      })
    )
  }

  function renderAskCard(ask: FleetAsk): HTMLElement {
    const kindUi = askKindPresentation(ask.kind)
    const expanded = Boolean(state.expandedAsks[ask.id])
    const { headline, detail, truncated } = cleanAskQuestion(ask.question, expanded)
    const selectedOpt = state.askSelectedOption[ask.id] ?? (ask.options.length === 1 ? ask.options[0] : '')

    const optList =
      ask.options.length > 0
        ? el(
            'div',
            { className: 'opt-list' },
            ...ask.options.map((opt, idx) =>
              el(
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
            )
          )
        : null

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
      if (ke.key === 'Enter' && (ke.metaKey || ke.ctrlKey)) {
        ke.preventDefault()
        submitAnswer()
      }
    })

    const leftFooter = el('div', { className: 'actions-left' })
    if (ask.task) {
      leftFooter.appendChild(
        el(
          'button',
          {
            className: 'btn btn-ghost',
            type: 'button',
            disabled: Boolean(state.busyAction),
            onClick: () =>
              void runAction(`surface-ask:${ask.id}`, () =>
                orca.plugin.request('fleet.surface', {
                  taskId: ask.task!,
                  askId: ask.id
                }) as Promise<ActionResult>
              )
          },
          'Open Chat'
        )
      )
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
      { className: `card ${kindUi.accentClass}` },
      el(
        'div',
        { className: 'row-top' },
        el(
          'div',
          { className: 'badges' },
          el('span', { className: `tag ${kindUi.tagClass}` }, kindUi.label),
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
      el(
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
      ),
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

    return el(
      'button',
      {
        className: 'tele-strip',
        type: 'button',
        title: 'Click to inspect Quota & Fleet Devices',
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
        fhPct !== null
          ? liveTimeEl('countdown', fh?.resetsAt, 'mono', `${fhPct}% · `)
          : el('span', { className: 'mono' }, '--')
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
        sdPct !== null
          ? liveTimeEl('countdown', sd?.resetsAt, 'mono', `${sdPct}% · `)
          : el('span', { className: 'mono' }, '--')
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
                `${d.freeUnits}/${d.totalUnits} units free · priority ${d.preference}`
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
          d.runners.length > 0 ? el('div', { className: 'card-sub mono' }, d.runners.join(' · ')) : null
        )
      })
    )
  }

  function renderTaskDetailContent(taskId: string): HTMLElement {
    const cached = state.taskDetails[taskId]
    const isLoading = state.loadingTaskId === taskId && !cached
    const liveRun = (state.data?.snapshot.runs ?? []).find(
      (r) => r.taskId === taskId && isLiveRunState(r.state)
    )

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
      el('button', { className: 'btn mono', type: 'button', onClick: () => void fetchTaskDetail(taskId) }, '↻'),
      state.surface === 'dashboard'
        ? el('button', { className: 'btn', type: 'button', onClick: closeTaskDetail }, '✕')
        : null
    )

    const body = el('div', { className: 'detail-body' })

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
                : 'tag-info'

      body.appendChild(
        el(
          'div',
          { className: 'badges' },
          el('span', { className: `tag ${statusClass}` }, d.status),
          el('span', { className: 'tag tag-muted mono' }, `${d.priority}${d.size ? ` · ${d.size}` : ''}`),
          d.auto ? el('span', { className: 'tag tag-ok' }, 'autopilot') : null,
          d.ready ? el('span', { className: 'tag tag-info' }, 'ready') : null,
          d.isProposal ? el('span', { className: 'tag tag-warn' }, 'proposal') : null
        )
      )

      body.appendChild(el('div', { className: 'detail-title' }, d.title))

      body.appendChild(
        el(
          'div',
          { className: 'detail-meta-grid' },
          el('span', {}, `Board: ${d.board}`),
          d.ownerHandle ? el('span', { className: 'mono' }, `Owner: ${d.ownerHandle}`) : null,
          d.createdAt ? liveTimeEl('ago', d.createdAt, 'mono', 'Created ') : null,
          d.updatedAt ? liveTimeEl('ago', d.updatedAt, 'mono', 'Updated ') : null
        )
      )

      const actionBar = el('div', { className: 'btn-group' })
      if (d.status !== 'done') {
        actionBar.appendChild(
          el(
            'button',
            {
              className: 'btn btn-primary',
              type: 'button',
              disabled: Boolean(state.busyAction),
              onClick: () =>
                void runAction(`surface:${d.id}`, () =>
                  orca.plugin.request('fleet.surface', { taskId: d.id }) as Promise<ActionResult>
                )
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
            { className: 'btn', type: 'button', onClick: () => openWebUrl(`/boards/${d.board}/tasks/${d.id}`) },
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
              ...d.children.slice(0, 14).map((c) =>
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
            ? el('button', { className: 'link-chip', type: 'button', onClick: () => openExternal(ev.value) }, `${prLabel(ev.value) ?? ev.value} ↗`)
            : el('span', { className: 'mono', style: 'word-break:break-all;flex:1;' }, ev.kind === 'commit' ? ev.value.slice(0, 12) : ev.value)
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
      { className: state.surface === 'dashboard' ? 'detail-drawer' : 'app-root', onClick: (ev) => ev.stopPropagation() },
      el('div', { className: 'detail-header' }, headerLeft, headerRight),
      body
    )
  }

  function renderBoardZoomView(board: FleetBoard): HTMLElement {
    const snap = state.data!.snapshot
    const detail = state.boardDetail[board.slug]
    const isLoading = state.loadingBoard === board.slug && !detail
    const boardAsks = snap.asks.filter((a) => a.board === board.slug)
    const snapBoardActive = snap.activeTasks.filter((t) => t.board === board.slug)
    const detailActive = (detail?.tasks ?? []).filter((t) => t.status === 'doing' || t.status === 'review')
    const mergedActive = snapBoardActive.length > 0 ? snapBoardActive : detail && !detail.error ? detailActive : []
    const { liveItems, waitingTasks } = partitionFleetWork(snap.runs, mergedActive, board.slug)

    const blockedTasks = (detail?.tasks ?? []).filter((t) => t.status === 'blocked')
    const readyAll = (detail?.tasks ?? []).filter((t) => t.status === 'open' && t.ready)
    const query = state.queueFilter.trim().toLowerCase()
    const readyFiltered = readyAll.filter((t) => {
      if (state.queueAutoOnly && !t.auto) return false
      if (query && !t.title.toLowerCase().includes(query) && !t.id.toLowerCase().includes(query)) return false
      return true
    })
    const recentDone = detail?.recentDone ?? []

    const healthStrip = el(
      'div',
      { className: 'board-health' },
      el('span', { className: 'health-stat' }, el('span', { className: 'dot dot-blue' }), el('strong', {}, String(liveItems.length)), ' running'),
      el('span', { className: 'health-stat' }, el('span', { className: 'dot dot-mauve' }), el('strong', {}, String(board.counts.review)), ' in review'),
      el('span', { className: 'health-stat' }, el('span', { className: 'dot dot-green' }), el('strong', {}, String(board.counts.ready)), ' ready'),
      board.counts.blocked > 0
        ? el('span', { className: 'health-stat' }, el('span', { className: 'dot dot-red' }), el('strong', {}, String(board.counts.blocked)), ' blocked')
        : null,
      board.openAsks > 0
        ? el('span', { className: 'health-stat' }, el('span', { className: 'dot dot-peach' }), el('strong', {}, String(board.openAsks)), ' open asks')
        : null
    )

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

    const queueSection = el('div', { className: 'section-block' })
    const queueSearch = el('input', {
      className: 'text-input',
      id: 'af-queue-filter',
      type: 'text',
      placeholder: 'Filter ready tasks…'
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
    queueSection.appendChild(
      el(
        'div',
        { className: 'sec-hdr' },
        el('span', {}, `Ready Queue (${readyFiltered.length})`),
        el(
          'button',
          {
            className: 'btn',
            type: 'button',
            onClick: () => {
              state.queueAutoOnly = !state.queueAutoOnly
              render()
            }
          },
          state.queueAutoOnly ? 'Autopilot only' : 'All ready'
        )
      )
    )
    if (readyAll.length > 6 || state.queueFilter.length > 0) {
      queueSection.appendChild(queueSearch)
    }
    if (isLoading) {
      queueSection.appendChild(el('div', { className: 'calm-empty' }, `Loading ${board.slug} queue…`))
    } else if (detail?.error) {
      queueSection.appendChild(el('div', { className: 'banner banner-err' }, detail.error))
    } else if (readyFiltered.length === 0) {
      queueSection.appendChild(el('div', { className: 'calm-empty' }, 'No ready tasks match filter.'))
    } else {
      queueSection.appendChild(
        el('div', { className: 'compact-list' }, ...readyFiltered.slice(0, 20).map((t) => renderCompactTaskRow(t)))
      )
    }
    leftCol.appendChild(queueSection)

    const rightCol = el('div', { className: 'col-stack' })
    if (boardAsks.length > 0) {
      const asksSec = el('div', { className: 'section-block' })
      asksSec.appendChild(
        el('div', { className: 'sec-hdr' }, el('span', {}, 'Needs You'), el('span', { className: 'mono' }, String(boardAsks.length)))
      )
      for (const a of boardAsks) asksSec.appendChild(renderAskCard(a))
      rightCol.appendChild(asksSec)
    }

    if (blockedTasks.length > 0) {
      const blkSec = el('div', { className: 'section-block' })
      blkSec.appendChild(
        el('div', { className: 'sec-hdr' }, el('span', {}, 'Blocked'), el('span', { className: 'mono' }, String(blockedTasks.length)))
      )
      blkSec.appendChild(
        el('div', { className: 'compact-list' }, ...blockedTasks.slice(0, 12).map((t) => renderCompactTaskRow(t)))
      )
      rightCol.appendChild(blkSec)
    }

    const doneKey = `shipped:${board.slug}`
    const doneOpen = state.openDetails[doneKey] ?? (boardAsks.length === 0 && blockedTasks.length === 0)
    const doneDetails = el(
      'details',
      {
        className: 'collapsible',
        open: doneOpen,
        onToggle: (ev) => {
          state.openDetails[doneKey] = (ev.currentTarget as HTMLDetailsElement).open
        }
      },
      el('summary', {}, el('span', {}, `Recent Shipped (${recentDone.length})`), el('span', { className: 'mono' }, '▾')),
      recentDone.length > 0
        ? el('div', { className: 'compact-list', style: 'margin-top:6px;' }, ...recentDone.map((t) => renderCompactTaskRow(t)))
        : el('div', { className: 'calm-empty', style: 'margin-top:6px;' }, 'No recently completed tasks.')
    )
    rightCol.appendChild(doneDetails)

    const grid =
      state.surface === 'dashboard'
        ? el('div', { className: 'cols-2' }, leftCol, rightCol)
        : el('div', { className: 'col-stack' }, leftCol, rightCol)

    return el('div', { className: 'col-stack' }, healthStrip, grid)
  }

  function renderDashboard(): void {
    const snap = state.data?.snapshot
    const asks = snap?.asks ?? []
    const boards = snap?.boards ?? []
    const activeBoards = boards.filter((b) => b.status === 'active')
    const pausedBoards = boards.filter((b) => b.status !== 'active')
    const { liveItems, waitingTasks, recentRuns } = partitionFleetWork(snap?.runs ?? [], snap?.activeTasks ?? [])
    const zoomedBoard = boards.find((b) => b.slug === state.scope) ?? null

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
            onClick: () => void orca.plugin.request('fleet.refresh', {})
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
        el('span', { className: 'nav-left' }, el('span', { className: `dot ${liveItems.length > 0 ? 'dot-live dot-blue' : 'dot-green'}` }), el('span', { className: 'nav-name' }, 'All Fleet')),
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
        el('span', { className: 'nav-left' }, el('span', { className: `dot ${asks.length > 0 ? 'dot-peach' : 'dot-muted'}` }), el('span', { className: 'nav-name' }, 'Needs You')),
        asks.length > 0 ? el('span', { className: 'pill pill-warn mono' }, String(asks.length)) : null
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

    rail.appendChild(el('div', { className: 'rail-hdr' }, `Boards (${activeBoards.length})`))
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
    const renderBoardNavItem = (b: FleetBoard) => {
      const hot = b.counts.doing + b.counts.review
      const paused = b.status !== 'active'
      const dotClass = paused
        ? 'dot-muted'
        : b.openAsks > 0
          ? 'dot-peach'
          : hot > 0
            ? 'dot-blue'
            : 'dot-green'
      return el(
        'button',
        {
          className: `nav-item${state.scope === b.slug ? ' active' : ''}${paused ? ' paused' : ''}`,
          type: 'button',
          onClick: () => selectScope(b.slug)
        },
        el('span', { className: 'nav-left' }, el('span', { className: `dot ${dotClass}` }), el('span', { className: 'nav-name' }, b.slug)),
        b.openAsks > 0
          ? el('span', { className: 'pill pill-warn mono' }, String(b.openAsks))
          : hot > 0
            ? el('span', { className: 'pill pill-blue mono' }, String(hot))
            : !paused && b.counts.ready > 0
              ? el('span', { className: 'pill pill-muted mono' }, String(b.counts.ready))
              : null
      )
    }

    for (const b of activeBoards) {
      if (bf && !b.slug.toLowerCase().includes(bf)) continue
      rail.appendChild(renderBoardNavItem(b))
    }

    const matchingPaused = pausedBoards.filter((b) => !bf || b.slug.toLowerCase().includes(bf))
    if (matchingPaused.length > 0) {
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
          ...matchingPaused.map(renderBoardNavItem)
        )
      )
    }

    // Top Command Bar
    const summaryParts: string[] = []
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
      topLeft.appendChild(
        el(
          'span',
          { className: `tag ${zoomedBoard.status === 'active' ? 'tag-ok' : 'tag-muted'}` },
          zoomedBoard.status === 'active' ? (zoomedBoard.autopilot ? 'Autopilot' : 'Active') : 'Paused'
        )
      )
    } else if (state.scope === 'asks') {
      topLeft.appendChild(el('span', { className: 'scope-heading' }, 'Needs You'))
      topLeft.appendChild(el('span', { className: 'tag tag-warn mono' }, `${asks.length} open`))
    } else if (state.scope === 'fleet') {
      topLeft.appendChild(el('span', { className: 'scope-heading' }, 'Quota & Fleet'))
    } else {
      topLeft.appendChild(el('span', { className: 'scope-heading' }, 'All Fleet'))
      topLeft.appendChild(
        el(
          'span',
          { className: `tag ${liveItems.length > 0 ? 'tag-worker' : 'tag-ok'} mono` },
          summaryText
        )
      )
    }

    const topRight = el('div', { className: 'topbar-right' })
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
      const isPaused = zoomedBoard.status !== 'active'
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
    } else if (state.data?.focusedBoard && state.scope !== state.data.focusedBoard) {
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
      topRight.appendChild(
        liveTimeEl('ago', new Date(state.data.updatedAt).toISOString(), 'meta-time mono', 'Synced ')
      )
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
    if (state.toast) {
      canvas.appendChild(
        el('div', { className: `banner ${state.toast.kind === 'ok' ? 'banner-ok' : 'banner-err'}` }, state.toast.text)
      )
    }

    if (!snap) {
      canvas.appendChild(el('div', { className: 'calm-empty' }, 'Loading live fleet state from board…'))
    } else if (zoomedBoard) {
      canvas.appendChild(renderBoardZoomView(zoomedBoard))
    } else if (state.scope === 'asks') {
      if (asks.length === 0) {
        canvas.appendChild(
          el('div', { className: 'calm-empty' }, el('span', { className: 'dot dot-green' }), 'All caught up — nothing waiting on you.')
        )
      } else {
        const list = el('div', { className: 'col-stack' })
        for (const a of asks) list.appendChild(renderAskCard(a))
        canvas.appendChild(list)
      }
    } else if (state.scope === 'fleet') {
      canvas.appendChild(renderFullQuotaCards())
      canvas.appendChild(
        el('div', { className: 'sec-hdr' }, el('span', {}, 'Fleet Devices'), el('span', { className: 'mono' }, `${snap.devices.length} hosts`))
      )
      canvas.appendChild(renderDeviceGrid(snap.devices))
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
          el(
            'div',
            { className: 'sec-hdr' },
            el('span', {}, 'Waiting on Review & Idle'),
            el('span', { className: 'mono' }, String(waitingTasks.length))
          )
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
      askSec.appendChild(
        el(
          'div',
          { className: 'sec-hdr' },
          el('span', {}, 'Needs Your Input'),
          el('span', { className: 'mono' }, asks.length > 0 ? `${asks.length} open` : 'clear')
        )
      )
      if (asks.length === 0) {
        askSec.appendChild(
          el('div', { className: 'calm-empty' }, el('span', { className: 'dot dot-green' }), 'All clear — nothing waiting on you.')
        )
      } else {
        for (const a of asks.slice(0, 8)) askSec.appendChild(renderAskCard(a))
      }
      rightCol.appendChild(askSec)

      canvas.appendChild(el('div', { className: 'cols-2' }, leftCol, rightCol))
    }

    const overlay = state.activeTaskId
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
    if (state.activeTaskId) {
      root.replaceChildren(renderTaskDetailContent(state.activeTaskId))
      return
    }

    const snap = state.data?.snapshot
    const asks = snap?.asks ?? []
    const boards = snap?.boards ?? []
    const activeBoards = boards.filter((b) => b.status === 'active')
    const pausedBoards = boards.filter((b) => b.status !== 'active')
    const { liveItems, waitingTasks, recentRuns } = partitionFleetWork(snap?.runs ?? [], snap?.activeTasks ?? [])
    const zoomedBoard = boards.find((b) => b.slug === state.scope) ?? null

    const header = el(
      'div',
      { className: 'sb-header' },
      el(
        'div',
        { className: 'brand-left' },
        el('span', { className: `dot ${state.data?.error ? 'dot-red' : liveItems.length > 0 ? 'dot-live dot-blue' : 'dot-green'}` }),
        el('span', { style: 'font-weight:650;' }, zoomedBoard ? zoomedBoard.slug : 'Agent Fleet')
      ),
      el(
        'div',
        { className: 'btn-group' },
        zoomedBoard
          ? el('button', { className: 'btn', type: 'button', onClick: () => selectScope('all') }, '← All')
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
                orca.plugin.request('fleet.openDashboard', { scope: state.scope }) as Promise<ActionResult>
              )
          },
          '⤢ Full'
        ),
        el(
          'button',
          {
            className: 'btn btn-ghost mono',
            type: 'button',
            onClick: () => void orca.plugin.request('fleet.refresh', {})
          },
          '↻'
        )
      )
    )

    const tabs = !zoomedBoard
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
                render()
              }
            },
            'Asks',
            asks.length > 0 ? el('span', { className: 'pill pill-warn mono' }, String(asks.length)) : null
          ),
          el(
            'button',
            {
              className: `sb-tab${state.sidebarTab === 'boards' ? ' active' : ''}`,
              type: 'button',
              onClick: () => {
                state.sidebarTab = 'boards'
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
    if (state.toast) {
      body.appendChild(
        el('div', { className: `banner ${state.toast.kind === 'ok' ? 'banner-ok' : 'banner-err'}` }, state.toast.text)
      )
    }

    if (!snap) {
      body.appendChild(el('div', { className: 'calm-empty' }, 'Loading live fleet state…'))
    } else if (zoomedBoard) {
      body.appendChild(renderBoardZoomView(zoomedBoard))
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
      if (asks.length === 0) {
        body.appendChild(
          el('div', { className: 'calm-empty' }, el('span', { className: 'dot dot-green' }), 'All clear — no open asks.')
        )
      } else {
        for (const a of asks) body.appendChild(renderAskCard(a))
      }
    } else if (state.sidebarTab === 'boards') {
      const renderBoardCard = (b: FleetBoard) => {
        const paused = b.status !== 'active'
        const counts = el('div', { className: 'board-counts mono' })
        if (b.counts.doing > 0) counts.appendChild(el('span', { style: 'color:var(--af-blue);font-weight:600;' }, `${b.counts.doing} doing`))
        if (b.counts.review > 0) counts.appendChild(el('span', { style: 'color:var(--af-mauve);font-weight:600;' }, `${b.counts.review} review`))
        if (b.openAsks > 0) counts.appendChild(el('span', { style: 'color:var(--af-peach);font-weight:600;' }, `${b.openAsks} ask`))
        counts.appendChild(el('span', {}, `${b.counts.ready} ready`))

        return el(
          'div',
          {
            className: `board-row${paused ? ' paused' : ''}`,
            onClick: () => selectScope(b.slug)
          },
          el(
            'div',
            { className: 'board-row-left' },
            el('span', { className: `dot ${paused ? 'dot-muted' : b.openAsks > 0 ? 'dot-peach' : 'dot-green'}` }),
            el('div', {}, el('div', { style: 'font-weight:600;' }, b.slug), counts)
          ),
          el(
            'button',
            {
              className: 'btn',
              type: 'button',
              onClick: (ev) => {
                ev.stopPropagation()
                void runAction(`pause:${b.slug}`, () =>
                  orca.plugin.request('fleet.togglePause', {
                    board: b.slug,
                    pause: !paused
                  }) as Promise<ActionResult>
                )
              }
            },
            paused ? 'Resume' : 'Pause'
          )
        )
      }

      for (const b of activeBoards) body.appendChild(renderBoardCard(b))
      if (pausedBoards.length > 0) {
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
            el('div', { className: 'col-stack', style: 'margin-top:6px;' }, ...pausedBoards.map(renderBoardCard))
          )
        )
      }
    } else {
      body.appendChild(renderFullQuotaCards())
      body.appendChild(
        el('div', { className: 'sec-hdr' }, el('span', {}, 'Fleet Devices'), el('span', { className: 'mono' }, `${snap.devices.length} hosts`))
      )
      body.appendChild(renderDeviceGrid(snap.devices))
    }

    root.replaceChildren(el('div', { className: 'app-root' }, header, tabs, body))
  }

  function render(): void {
    const activeEl = document.activeElement as HTMLInputElement | null
    const focusId = activeEl?.id && (activeEl.id === 'af-board-filter' || activeEl.id === 'af-queue-filter') ? activeEl.id : null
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

  function applyIncomingData(payload: FleetStatePayload): void {
    state.data = payload
    if (
      state.data.autoFollowWorkspace &&
      state.data.focusedBoard &&
      state.scope === 'all' &&
      state.surface === 'sidebar'
    ) {
      state.scope = state.data.focusedBoard
    }
    render()
  }

  orca.plugin.on('fleet.updated', (payload) => {
    const incoming = payload as FleetStatePayload
    if (isTypingInField()) {
      state.pendingData = incoming
      return
    }
    applyIncomingData(incoming)
  })

  orca.plugin.on('fleet.focusScope', (payload) => {
    const next = (payload as { scope?: string })?.scope
    if (next) {
      if (surface === 'dashboard') {
        void orca.storage.delete('requestedScope').catch(() => undefined)
      }
      selectScope(next)
    }
  })

  orca.on('theme', () => render())

  startClock()

  void (async () => {
    if (surface === 'dashboard' && orca.document) {
      try {
        const doc = await orca.document.get()
        if (doc.content.kind === 'text' && doc.content.text.trim()) {
          const parsed = JSON.parse(doc.content.text) as { scope?: string }
          if (typeof parsed.scope === 'string' && parsed.scope) {
            state.scope = parsed.scope
          }
        }
      } catch {
        // Ignore empty or non-JSON .fleet files
      }
    }
    try {
      const requested = await orca.storage.get('requestedScope')
      if (typeof requested === 'string' && requested) {
        state.scope = requested
        await orca.storage.delete('requestedScope')
      }
    } catch {
      // Ignore storage read errors
    }

    render()
    try {
      const initial = (await orca.plugin.request('fleet.snapshot', {})) as FleetStatePayload
      applyIncomingData(initial)
      if (state.scope !== 'all' && state.scope !== 'asks' && state.scope !== 'fleet') {
        void loadBoardDetail(state.scope)
      }
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : String(err))
    }
  })()
}
