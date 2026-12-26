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

type SurfaceMode = 'dashboard' | 'sidebar'
type SidebarTab = 'active' | 'asks' | 'boards' | 'fleet'
type LiveTimeKind = 'run' | 'ago' | 'countdown'

interface UiState {
  surface: SurfaceMode
  scope: string // 'all' | 'asks' | 'fleet' | <board-slug>
  sidebarTab: SidebarTab
  data: FleetStatePayload | null
  pendingData: FleetStatePayload | null
  boardDetail: Record<string, BoardDetailPayload>
  loadingBoard: string | null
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
  queueAutoOnly: boolean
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

  // 'ago' — low-churn granularity for tasks, asks, notes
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

function summarizeQuestion(q: string, expanded: boolean): { text: string; truncated: boolean } {
  const lines = q.trim().split('\n')
  const firstPara = lines.slice(0, 3).join('\n')
  if (expanded || q.length <= 240) return { text: q.trim(), truncated: false }
  const cut = firstPara.length > 220 ? `${firstPara.slice(0, 220).trimEnd()}…` : `${firstPara}…`
  return { text: cut, truncated: true }
}

function prLabel(url: string | null): string | null {
  if (!url) return null
  const m = url.match(/\/pull\/(\d+)/)
  return m ? `PR #${m[1]}` : 'PR'
}

function isTypingInField(): boolean {
  const active = document.activeElement
  if (!active) return false
  const tag = active.tagName.toLowerCase()
  return tag === 'input' || tag === 'textarea'
}

export function bootFleetApp(surface: SurfaceMode): void {
  const rootEl = document.getElementById('app')
  if (!rootEl) return
  const root: HTMLElement = rootEl

  const state: UiState = {
    surface,
    scope: 'all',
    sidebarTab: 'active',
    data: null,
    pendingData: null,
    boardDetail: {},
    loadingBoard: null,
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
    queueAutoOnly: false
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
    if (document.hidden) {
      stopClock()
    } else {
      startClock()
    }
  })

  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && state.activeTaskId) {
      closeTaskDetail()
    }
  })

  document.addEventListener('focusout', () => {
    // Apply any deferred snapshot update once the user leaves an input field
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
    if (state.surface === 'sidebar') {
      state.activeTaskId = null
      state.taskHistory = []
      if (nextScope === 'asks') state.sidebarTab = 'asks'
      else if (nextScope === 'fleet') state.sidebarTab = 'fleet'
      else if (nextScope === 'all') state.sidebarTab = 'active'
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

  function renderRunCard(run: FleetRun): HTMLElement {
    const kindClass =
      run.kind === 'review' ? 'tag-review' : run.kind === 'merge' ? 'tag-merge' : 'tag-worker'
    const isSteerOpen = state.openSteerRunId === run.id
    const isCancelConfirm = state.confirmCancelRunId === run.id
    const subParts: string[] = []
    if (run.board) subParts.push(run.board)
    if (run.locks.length > 0) subParts.push(`Lock: ${run.locks[0].split(':path:').pop()}`)

    const actions = el('div', { className: 'actions' })
    if (run.taskId) {
      actions.appendChild(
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
          'Surface in Orca'
        )
      )
      actions.appendChild(
        el(
          'button',
          {
            className: 'btn',
            type: 'button',
            onClick: (ev) => {
              ev.stopPropagation()
              openTaskDetail(run.taskId!)
            }
          },
          'Details'
        )
      )
    }

    actions.appendChild(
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

    if (run.taskId) {
      actions.appendChild(
        el(
          'button',
          {
            className: 'btn',
            type: 'button',
            onClick: (ev) => {
              ev.stopPropagation()
              void copyText(run.taskId!, run.taskId!)
            }
          },
          'Copy ID'
        )
      )
    }

    if (state.data?.webUrl && run.taskId && run.board) {
      actions.appendChild(
        el(
          'button',
          {
            className: 'btn',
            type: 'button',
            onClick: (ev) => {
              ev.stopPropagation()
              openWebUrl(`/boards/${run.board}/tasks/${run.taskId}`)
            }
          },
          'Web ↗'
        )
      )
    }

    actions.appendChild(
      el(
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
        isCancelConfirm ? 'Confirm cancel?' : 'Cancel'
      )
    )

    let steerDrawer: HTMLElement | null = null
    if (isSteerOpen) {
      const input = el('input', {
        className: 'text-input',
        type: 'text',
        placeholder: `Steer ${run.taskId ?? run.id}…`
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
      steerDrawer = el(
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

    return el(
      'div',
      {
        className: `card${run.taskId ? ' card-clickable' : ''}`,
        onClick: run.taskId ? () => openTaskDetail(run.taskId!) : undefined
      },
      el(
        'div',
        { className: 'row-top' },
        el(
          'div',
          { className: 'badges' },
          el('span', { className: `tag ${kindClass}` }, run.kind),
          el('span', { className: 'tag tag-muted' }, `${shortDevice(run.device)} · ${run.runner}`),
          run.taskId
            ? el(
                'button',
                {
                  className: 'link-chip',
                  type: 'button',
                  onClick: (ev) => {
                    ev.stopPropagation()
                    openTaskDetail(run.taskId!)
                  }
                },
                run.taskId
              )
            : el('span', { className: 'mono card-sub' }, run.id.slice(0, 12))
        ),
        liveTimeEl('run', run.startedAt)
      ),
      el('div', { className: 'card-title' }, run.title),
      subParts.length > 0 ? el('div', { className: 'card-sub' }, subParts.join(' · ')) : null,
      actions,
      steerDrawer
    )
  }

  function renderTaskCard(task: FleetTask): HTMLElement {
    const statusClass =
      task.status === 'review'
        ? 'tag-review'
        : task.status === 'doing'
          ? 'tag-worker'
          : task.status === 'blocked'
            ? 'tag-danger'
            : task.status === 'done'
              ? 'tag-ok'
              : 'tag-info'
    const pr = prLabel(task.prUrl)

    const actions = el('div', { className: 'actions' })
    actions.appendChild(
      el(
        'button',
        {
          className: 'btn',
          type: 'button',
          onClick: (ev) => {
            ev.stopPropagation()
            openTaskDetail(task.id)
          }
        },
        'Details'
      )
    )
    if (task.status !== 'done') {
      actions.appendChild(
        el(
          'button',
          {
            className: 'btn btn-primary',
            type: 'button',
            disabled: Boolean(state.busyAction),
            onClick: (ev) => {
              ev.stopPropagation()
              void runAction(`surface:${task.id}`, () =>
                orca.plugin.request('fleet.surface', { taskId: task.id }) as Promise<ActionResult>
              )
            }
          },
          'Surface in Orca'
        )
      )
    }
    actions.appendChild(
      el(
        'button',
        {
          className: 'btn',
          type: 'button',
          onClick: (ev) => {
            ev.stopPropagation()
            void copyText(task.id, task.id)
          }
        },
        'Copy ID'
      )
    )
    if (task.prUrl) {
      actions.appendChild(
        el(
          'button',
          {
            className: 'btn',
            type: 'button',
            onClick: (ev) => {
              ev.stopPropagation()
              if (task.prUrl) openExternal(task.prUrl)
            }
          },
          `${pr ?? 'PR'} ↗`
        )
      )
    } else if (state.data?.webUrl) {
      actions.appendChild(
        el(
          'button',
          {
            className: 'btn',
            type: 'button',
            onClick: (ev) => {
              ev.stopPropagation()
              openWebUrl(`/boards/${task.board}/tasks/${task.id}`)
            }
          },
          'Web ↗'
        )
      )
    }

    return el(
      'div',
      {
        className: 'card card-clickable',
        onClick: () => openTaskDetail(task.id)
      },
      el(
        'div',
        { className: 'row-top' },
        el(
          'div',
          { className: 'badges' },
          el('span', { className: `tag ${statusClass}` }, task.status),
          el('span', { className: 'tag tag-muted mono' }, `${task.priority}${task.size ? ` · ${task.size}` : ''}`),
          task.auto ? el('span', { className: 'tag tag-ok' }, 'auto') : null,
          pr ? el('span', { className: 'tag tag-ok mono' }, pr) : null,
          el('span', { className: 'mono card-sub' }, task.id)
        ),
        liveTimeEl('ago', task.updatedAt)
      ),
      el('div', { className: 'card-title' }, task.title),
      task.blockers.length > 0
        ? el('div', { className: 'card-sub' }, `Blocked by: ${task.blockers.join(', ')}`)
        : task.blockedReason
          ? el('div', { className: 'card-sub' }, task.blockedReason)
          : null,
      actions
    )
  }

  function renderAskCard(ask: FleetAsk): HTMLElement {
    const kindClass =
      ask.kind === 'action' ? 'tag-warn' : ask.kind === 'secret' ? 'tag-danger' : 'tag-review'
    const expanded = Boolean(state.expandedAsks[ask.id])
    const { text, truncated } = summarizeQuestion(ask.question, expanded)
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
                    state.askSelectedOption[ask.id] = opt
                    render()
                  }
                },
                `${idx + 1}. ${opt}`
              )
            )
          )
        : null

    const replyInput = el('input', {
      className: 'text-input',
      type: 'text',
      placeholder: selectedOpt ? 'Optional note (⌘↵ sends)…' : 'Type answer (⌘↵ sends)…'
    })
    replyInput.value = state.askDrafts[ask.id] ?? ''
    replyInput.addEventListener('input', () => {
      state.askDrafts[ask.id] = replyInput.value
    })

    const submitAnswer = () => {
      const note = (state.askDrafts[ask.id] ?? '').trim()
      const finalAnswer = selectedOpt && note ? `${selectedOpt} — ${note}` : note || selectedOpt
      if (!finalAnswer) {
        showToast('err', 'Select an option or enter a reply first')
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

    const actions = el('div', { className: 'actions' })
    if (ask.task) {
      actions.appendChild(
        el(
          'button',
          {
            className: 'btn btn-primary',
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
          'Surface with Ask'
        )
      )
      actions.appendChild(
        el(
          'button',
          {
            className: 'btn',
            type: 'button',
            onClick: () => openTaskDetail(ask.task!)
          },
          'Task Details'
        )
      )
    }
    if (truncated || expanded) {
      actions.appendChild(
        el(
          'button',
          {
            className: 'btn',
            type: 'button',
            onClick: () => {
              state.expandedAsks[ask.id] = !expanded
              render()
            }
          },
          expanded ? 'Show less' : 'Expand'
        )
      )
    }
    if (state.data?.webUrl) {
      actions.appendChild(
        el(
          'button',
          {
            className: 'btn',
            type: 'button',
            onClick: () => openWebUrl(`/asks/${ask.id}`)
          },
          'Web ↗'
        )
      )
    }

    return el(
      'div',
      { className: 'card' },
      el(
        'div',
        { className: 'row-top' },
        el(
          'div',
          { className: 'badges' },
          el('span', { className: `tag ${kindClass}` }, ask.kind),
          el('span', { className: 'mono card-sub' }, `#${ask.id}`),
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
            : el('span', { className: 'mono card-sub' }, ask.board)
        ),
        liveTimeEl('ago', ask.createdAt)
      ),
      el('div', { className: 'ask-q' }, text),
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
          'Answer'
        )
      ),
      actions
    )
  }

  function renderTaskDetailContent(taskId: string): HTMLElement {
    const cached = state.taskDetails[taskId]
    const isLoading = state.loadingTaskId === taskId && !cached

    const headerLeft = el(
      'div',
      { className: 'badges' },
      state.taskHistory.length > 0 || state.surface === 'sidebar'
        ? el(
            'button',
            { className: 'btn', type: 'button', onClick: backTaskDetail },
            state.taskHistory.length > 0 ? '← Prev' : '← Back'
          )
        : null,
      el('span', { className: 'mono', style: 'font-weight:650;' }, taskId)
    )

    const headerRight = el(
      'div',
      { className: 'btn-group' },
      el(
        'button',
        { className: 'btn mono', type: 'button', onClick: () => void fetchTaskDetail(taskId) },
        '↻'
      ),
      state.surface === 'dashboard'
        ? el('button', { className: 'btn', type: 'button', onClick: closeTaskDetail }, '✕')
        : null
    )

    const body = el('div', { className: 'detail-body' })
    if (isLoading) {
      body.appendChild(el('div', { className: 'empty-state' }, `Loading ${taskId}…`))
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
          d.auto ? el('span', { className: 'tag tag-ok' }, 'auto') : null,
          d.ready ? el('span', { className: 'tag tag-info' }, 'ready') : null,
          d.isProposal ? el('span', { className: 'tag tag-warn' }, 'proposal') : null
        )
      )

      body.appendChild(el('div', { className: 'detail-title' }, d.title))

      const meta = el(
        'div',
        { className: 'detail-meta-grid' },
        el('span', {}, `Board: ${d.board}`),
        d.ownerHandle ? el('span', { className: 'mono' }, `Owner: ${d.ownerHandle}`) : null,
        d.createdAt ? liveTimeEl('ago', d.createdAt, 'mono', 'Created ') : null,
        d.updatedAt ? liveTimeEl('ago', d.updatedAt, 'mono', 'Updated ') : null
      )
      body.appendChild(meta)

      const actionBar = el('div', { className: 'actions' })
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
            'Surface in Orca'
          )
        )
      }
      actionBar.appendChild(
        el('button', { className: 'btn', type: 'button', onClick: () => void copyText(d.id, d.id) }, 'Copy ID')
      )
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

      // Relations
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
              el('span', {}, `Children (${d.children.length}):`),
              ...d.children.slice(0, 12).map((c) =>
                el('button', { className: 'link-chip', type: 'button', onClick: () => openTaskDetail(c) }, c)
              )
            )
          )
        }
        body.appendChild(relStack)
      }

      if (d.blockedReason) {
        body.appendChild(el('div', { className: 'banner banner-err' }, `Blocked reason: ${d.blockedReason}`))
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

      // Add Note Composer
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
        body.appendChild(el('div', { className: 'empty-state' }, 'No notes recorded yet.'))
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

  function renderTelemetryRibbon(): HTMLElement {
    const snap = state.data?.snapshot
    const fh = snap?.usage?.fiveHour
    const sd = snap?.usage?.sevenDay
    const fhPct = fh ? Math.round(fh.percent) : null
    const sdPct = sd ? Math.round(sd.percent) : null

    const runners = (snap?.devices ?? []).filter((d) => d.role === 'runner')
    const onlineCount = (snap?.devices ?? []).filter((d) => d.status === 'online').length
    const runnerSummary =
      runners
        .map((d) =>
          d.freeUnits !== null && d.totalUnits !== null
            ? `${shortDevice(d.name)} ${d.freeUnits}/${d.totalUnits}u`
            : `${shortDevice(d.name)} ${d.status}`
        )
        .join(' · ') || 'Waiting for device telemetry'

    return el(
      'div',
      { className: 'ribbon' },
      el(
        'div',
        { className: 'stat-card' },
        el(
          'div',
          { className: 'stat-top' },
          el('span', {}, '5h Quota'),
          fhPct !== null
            ? liveTimeEl('countdown', fh?.resetsAt, 'stat-val mono', `${fhPct}% · `)
            : el('span', { className: 'stat-val mono' }, '--')
        ),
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
          el('span', {}, '7d Rolling'),
          sdPct !== null
            ? liveTimeEl('countdown', sd?.resetsAt, 'stat-val mono', `${sdPct}% · `)
            : el('span', { className: 'stat-val mono' }, '--')
        ),
        el(
          'div',
          { className: 'bar-track' },
          el('div', {
            className: `bar-fill ${barFillClass(sdPct ?? 0)}`,
            style: `width:${Math.max(sdPct ? 4 : 0, Math.min(100, sdPct ?? 0))}%`
          })
        )
      ),
      el(
        'div',
        { className: 'stat-card' },
        el(
          'div',
          { className: 'stat-top' },
          el('span', {}, 'Fleet Devices'),
          el('span', { className: 'stat-val mono' }, `${onlineCount} online`)
        ),
        el('div', { className: 'card-sub mono' }, runnerSummary)
      )
    )
  }

  function renderDeviceGrid(devices: FleetDevice[]): HTMLElement {
    if (devices.length === 0) {
      return el('div', { className: 'empty-state' }, 'No fleet devices reported yet.')
    }
    return el(
      'div',
      { className: 'dev-grid' },
      ...devices.map((d) =>
        el(
          'div',
          { className: 'dev-card' },
          el(
            'div',
            { className: 'dev-name' },
            el('span', { className: `dot ${d.status === 'online' ? 'dot-green' : 'dot-muted'}` }),
            el('span', {}, d.name)
          ),
          el(
            'div',
            { className: 'card-sub mono' },
            d.freeUnits !== null && d.totalUnits !== null
              ? `${d.freeUnits}/${d.totalUnits}u free · pref ${d.preference}`
              : `${d.role} · ${d.status}`
          ),
          d.runners.length > 0 ? el('div', { className: 'card-sub' }, d.runners.join(', ')) : null
        )
      )
    )
  }

  function renderBoardZoomView(board: FleetBoard): HTMLElement {
    const snap = state.data!.snapshot
    const boardRuns = snap.runs.filter(
      (r) => r.board === board.slug && (r.state === 'running' || r.state === 'queued')
    )
    const boardAsks = snap.asks.filter((a) => a.board === board.slug)
    const detail = state.boardDetail[board.slug]
    const isLoading = state.loadingBoard === board.slug && !detail

    const activeTasks = (detail?.tasks ?? []).filter((t) => t.status === 'doing' || t.status === 'review')
    const blockedTasks = (detail?.tasks ?? []).filter((t) => t.status === 'blocked')
    const readyAll = (detail?.tasks ?? []).filter((t) => t.status === 'open' && t.ready)
    const readyTasks = state.queueAutoOnly ? readyAll.filter((t) => t.auto) : readyAll
    const recentDone = detail?.recentDone ?? []

    const leftCol = el('div', { className: 'col-stack' })
    leftCol.appendChild(
      el(
        'div',
        { className: 'sec-hdr' },
        el('span', {}, 'Active & In Review'),
        el('span', { className: 'mono' }, `${boardRuns.length} runs · ${activeTasks.length} tasks`)
      )
    )
    if (boardRuns.length === 0 && activeTasks.length === 0) {
      leftCol.appendChild(el('div', { className: 'empty-state' }, `No active runs on ${board.slug}.`))
    } else {
      for (const r of boardRuns) leftCol.appendChild(renderRunCard(r))
      for (const t of activeTasks) leftCol.appendChild(renderTaskCard(t))
    }

    const queueHeader = el(
      'div',
      { className: 'sec-hdr' },
      el('span', {}, 'Ready Queue'),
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
        state.queueAutoOnly ? `Auto only (${readyTasks.length})` : `All ready (${readyAll.length})`
      )
    )
    leftCol.appendChild(queueHeader)

    if (isLoading) {
      leftCol.appendChild(el('div', { className: 'empty-state' }, `Loading ${board.slug} queue…`))
    } else if (detail?.error) {
      leftCol.appendChild(el('div', { className: 'banner banner-err' }, detail.error))
    } else if (readyTasks.length === 0) {
      leftCol.appendChild(el('div', { className: 'empty-state' }, 'No ready tasks match filter.'))
    } else {
      for (const t of readyTasks.slice(0, 15)) leftCol.appendChild(renderTaskCard(t))
    }

    const rightCol = el('div', { className: 'col-stack' })
    if (boardAsks.length > 0) {
      rightCol.appendChild(
        el(
          'div',
          { className: 'sec-hdr' },
          el('span', {}, 'Open Asks'),
          el('span', { className: 'mono' }, String(boardAsks.length))
        )
      )
      for (const a of boardAsks) rightCol.appendChild(renderAskCard(a))
    }

    if (blockedTasks.length > 0) {
      rightCol.appendChild(
        el(
          'div',
          { className: 'sec-hdr' },
          el('span', {}, 'Blocked'),
          el('span', { className: 'mono' }, String(blockedTasks.length))
        )
      )
      for (const t of blockedTasks.slice(0, 10)) rightCol.appendChild(renderTaskCard(t))
    }

    const doneDetails = el(
      'details',
      { className: 'collapsible', open: boardAsks.length === 0 && blockedTasks.length === 0 },
      el(
        'summary',
        {},
        el('span', {}, `Recent Shipped (${recentDone.length})`),
        el('span', { className: 'mono' }, '▾')
      ),
      el(
        'div',
        { className: 'col-stack' },
        ...(recentDone.length > 0
          ? recentDone.map((t) => renderTaskCard(t))
          : [el('div', { className: 'empty-state' }, 'No recent completed tasks loaded.')])
      )
    )
    rightCol.appendChild(doneDetails)

    return state.surface === 'dashboard'
      ? el('div', { className: 'cols-2' }, leftCol, rightCol)
      : el('div', { className: 'col-stack' }, leftCol, rightCol)
  }

  function renderDashboard(): void {
    const snap = state.data?.snapshot
    const running = (snap?.runs ?? []).filter((r) => r.state === 'running' || r.state === 'queued')
    const asks = snap?.asks ?? []
    const boards = snap?.boards ?? []
    const activeTasks = snap?.activeTasks ?? []
    const activeBoardsCount = boards.filter((b) => b.status === 'active').length
    const zoomedBoard = boards.find((b) => b.slug === state.scope) ?? null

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
            className: 'btn mono',
            type: 'button',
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
        el('span', { className: 'nav-left' }, el('span', { className: 'dot dot-green' }), el('span', { className: 'nav-name' }, 'All Fleet')),
        running.length > 0 ? el('span', { className: 'pill pill-blue mono' }, String(running.length)) : null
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
        el('span', { className: 'nav-left' }, el('span', { className: 'dot dot-peach' }), el('span', { className: 'nav-name' }, 'Needs You')),
        asks.length > 0 ? el('span', { className: 'pill pill-warn mono' }, String(asks.length)) : null
      )
    )
    rail.appendChild(
      el(
        'button',
        {
          className: `nav-item${state.scope === 'fleet' ? ' active' : ''}`,
          type: 'button',
          onClick: () => selectScope('fleet')
        },
        el('span', { className: 'nav-left' }, el('span', { className: 'dot dot-blue' }), el('span', { className: 'nav-name' }, 'Quota & Fleet'))
      )
    )

    rail.appendChild(el('div', { className: 'rail-hdr' }, 'Boards (Zoom)'))
    for (const b of boards) {
      const hot = b.counts.doing + b.counts.review
      const paused = b.status !== 'active'
      rail.appendChild(
        el(
          'button',
          {
            className: `nav-item${state.scope === b.slug ? ' active' : ''}${paused ? ' paused' : ''}`,
            type: 'button',
            onClick: () => selectScope(b.slug)
          },
          el(
            'span',
            { className: 'nav-left' },
            el('span', { className: `dot ${paused ? 'dot-muted' : hot > 0 ? 'dot-blue' : 'dot-green'}` }),
            el('span', { className: 'nav-name' }, b.slug)
          ),
          b.openAsks > 0
            ? el('span', { className: 'pill pill-warn mono' }, String(b.openAsks))
            : hot > 0
              ? el('span', { className: 'pill pill-blue mono' }, String(hot))
              : paused
                ? el('span', { className: 'mono card-sub' }, 'paused')
                : b.counts.ready > 0
                  ? el('span', { className: 'pill pill-muted mono' }, String(b.counts.ready))
                  : null
        )
      )
    }

    const main = el('main', { className: 'main-canvas' })
    main.appendChild(renderTelemetryRibbon())

    if (state.data?.error) {
      main.appendChild(el('div', { className: 'banner banner-err' }, state.data.error))
    }
    if (state.toast) {
      main.appendChild(
        el('div', { className: `banner ${state.toast.kind === 'ok' ? 'banner-ok' : 'banner-err'}` }, state.toast.text)
      )
    }

    const scopeBtns = el('div', { className: 'btn-group' })
    if (state.data?.updatedAt) {
      scopeBtns.appendChild(
        liveTimeEl('ago', new Date(state.data.updatedAt).toISOString(), 'meta-time mono', 'Synced ')
      )
    }
    if (state.data?.focusedBoard && state.scope !== state.data.focusedBoard) {
      scopeBtns.appendChild(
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
    if (zoomedBoard) {
      scopeBtns.appendChild(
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
      scopeBtns.appendChild(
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
          isPaused ? 'Resume Board' : 'Pause Board'
        )
      )
      scopeBtns.appendChild(
        el('button', { className: 'btn', type: 'button', onClick: () => selectScope('all') }, '← All Fleet')
      )
    }
    if (state.data?.webUrl) {
      scopeBtns.appendChild(
        el(
          'button',
          {
            className: 'btn',
            type: 'button',
            onClick: () => openWebUrl(zoomedBoard ? `/boards/${zoomedBoard.slug}` : '')
          },
          'Board Web ↗'
        )
      )
    }

    const titleEl = zoomedBoard
      ? el(
          'div',
          { className: 'scope-title' },
          el('span', {}, zoomedBoard.slug),
          el(
            'span',
            { className: `tag ${zoomedBoard.status === 'active' ? 'tag-ok' : 'tag-muted'}` },
            zoomedBoard.status === 'active'
              ? `active${zoomedBoard.autopilot ? ' · autopilot' : ''}`
              : 'paused'
          )
        )
      : state.scope === 'asks'
        ? el('div', { className: 'scope-title' }, el('span', {}, 'Needs You'), el('span', { className: 'tag tag-warn mono' }, `${asks.length} open`))
        : state.scope === 'fleet'
          ? el('div', { className: 'scope-title' }, el('span', {}, 'Quota & Fleet Devices'))
          : el(
              'div',
              { className: 'scope-title' },
              el('span', {}, 'All Fleet'),
              el('span', { className: 'tag tag-ok mono' }, `${activeBoardsCount} active boards`)
            )

    main.appendChild(el('div', { className: 'scope-bar' }, titleEl, scopeBtns))

    if (!snap) {
      main.appendChild(el('div', { className: 'empty-state' }, 'Loading live fleet state from board…'))
    } else if (zoomedBoard) {
      main.appendChild(renderBoardZoomView(zoomedBoard))
    } else if (state.scope === 'asks') {
      if (asks.length === 0) {
        main.appendChild(el('div', { className: 'empty-state' }, 'No open asks waiting on you.'))
      } else {
        const list = el('div', { className: 'col-stack' })
        for (const a of asks) list.appendChild(renderAskCard(a))
        main.appendChild(list)
      }
    } else if (state.scope === 'fleet') {
      main.appendChild(
        el('div', { className: 'sec-hdr' }, el('span', {}, 'Registered Devices'), el('span', { className: 'mono' }, `${snap.devices.length} hosts`))
      )
      main.appendChild(renderDeviceGrid(snap.devices))
    } else {
      const leftCol = el('div', { className: 'col-stack' })
      leftCol.appendChild(
        el(
          'div',
          { className: 'sec-hdr' },
          el('span', {}, 'Running Workers & Judges'),
          el('span', { className: 'mono' }, `${running.length} live`)
        )
      )
      if (running.length === 0) {
        leftCol.appendChild(el('div', { className: 'empty-state' }, 'No active runs right now.'))
      } else {
        for (const r of running) leftCol.appendChild(renderRunCard(r))
      }

      if (activeTasks.length > 0) {
        leftCol.appendChild(
          el(
            'div',
            { className: 'sec-hdr' },
            el('span', {}, 'Ongoing Tasks (Doing / Review)'),
            el('span', { className: 'mono' }, String(activeTasks.length))
          )
        )
        for (const t of activeTasks.slice(0, 12)) leftCol.appendChild(renderTaskCard(t))
      }

      const rightCol = el('div', { className: 'col-stack' })
      rightCol.appendChild(
        el(
          'div',
          { className: 'sec-hdr' },
          el('span', {}, 'Needs You (Open Asks)'),
          el('span', { className: 'mono' }, `${asks.length} open`)
        )
      )
      if (asks.length === 0) {
        rightCol.appendChild(el('div', { className: 'empty-state' }, 'All caught up — zero open asks.'))
      } else {
        for (const a of asks.slice(0, 8)) rightCol.appendChild(renderAskCard(a))
      }

      main.appendChild(el('div', { className: 'cols-2' }, leftCol, rightCol))
    }

    const overlay = state.activeTaskId
      ? el(
          'div',
          { className: 'detail-overlay', onClick: closeTaskDetail },
          renderTaskDetailContent(state.activeTaskId)
        )
      : null

    root.replaceChildren(
      el('div', { className: 'app-root' }, el('div', { className: 'dashboard-layout' }, rail, main), overlay)
    )
  }

  function renderSidebar(): void {
    if (state.activeTaskId) {
      root.replaceChildren(renderTaskDetailContent(state.activeTaskId))
      return
    }

    const snap = state.data?.snapshot
    const running = (snap?.runs ?? []).filter((r) => r.state === 'running' || r.state === 'queued')
    const asks = snap?.asks ?? []
    const boards = snap?.boards ?? []
    const activeTasks = snap?.activeTasks ?? []
    const zoomedBoard = boards.find((b) => b.slug === state.scope) ?? null

    const header = el(
      'div',
      { className: 'sb-header' },
      el(
        'div',
        { className: 'brand-left' },
        el('span', { className: `dot ${state.data?.error ? 'dot-red' : 'dot-green'}` }),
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
            className: 'btn mono',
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
              className: `sb-tab${state.sidebarTab === 'active' ? ' active' : ''}`,
              type: 'button',
              onClick: () => {
                state.sidebarTab = 'active'
                render()
              }
            },
            'Active',
            running.length > 0 ? el('span', { className: 'pill pill-blue mono' }, String(running.length)) : null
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
      body.appendChild(el('div', { className: 'empty-state' }, 'Loading live fleet state…'))
    } else if (zoomedBoard) {
      body.appendChild(renderBoardZoomView(zoomedBoard))
    } else if (state.sidebarTab === 'active') {
      body.appendChild(
        el('div', { className: 'sec-hdr' }, el('span', {}, 'Running Now'), el('span', { className: 'mono' }, `${running.length} live`))
      )
      if (running.length === 0) {
        body.appendChild(el('div', { className: 'empty-state' }, 'No active runs right now.'))
      } else {
        for (const r of running) body.appendChild(renderRunCard(r))
      }
      if (activeTasks.length > 0) {
        body.appendChild(
          el('div', { className: 'sec-hdr' }, el('span', {}, 'Doing / Review'), el('span', { className: 'mono' }, String(activeTasks.length)))
        )
        for (const t of activeTasks.slice(0, 10)) body.appendChild(renderTaskCard(t))
      }
    } else if (state.sidebarTab === 'asks') {
      if (asks.length === 0) {
        body.appendChild(el('div', { className: 'empty-state' }, 'No open asks waiting on you.'))
      } else {
        for (const a of asks) body.appendChild(renderAskCard(a))
      }
    } else if (state.sidebarTab === 'boards') {
      for (const b of boards) {
        const paused = b.status !== 'active'
        const counts = el('div', { className: 'board-counts mono' })
        if (b.counts.doing > 0) counts.appendChild(el('span', { style: 'color:var(--af-blue);font-weight:600;' }, `${b.counts.doing} doing`))
        if (b.counts.review > 0) counts.appendChild(el('span', { style: 'color:var(--af-mauve);font-weight:600;' }, `${b.counts.review} review`))
        if (b.openAsks > 0) counts.appendChild(el('span', { style: 'color:var(--af-peach);font-weight:600;' }, `${b.openAsks} ask`))
        counts.appendChild(el('span', {}, `${b.counts.ready} ready`))

        body.appendChild(
          el(
            'div',
            {
              className: `board-row${paused ? ' paused' : ''}`,
              onClick: () => selectScope(b.slug)
            },
            el(
              'div',
              { className: 'board-row-left' },
              el('span', { className: `dot ${paused ? 'dot-muted' : 'dot-green'}` }),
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
        )
      }
    } else {
      body.appendChild(renderTelemetryRibbon())
      body.appendChild(
        el('div', { className: 'sec-hdr' }, el('span', {}, 'Fleet Devices'), el('span', { className: 'mono' }, `${snap.devices.length} hosts`))
      )
      body.appendChild(renderDeviceGrid(snap.devices))
    }

    root.replaceChildren(el('div', { className: 'app-root' }, header, tabs, body))
  }

  function render(): void {
    if (state.surface === 'dashboard') renderDashboard()
    else renderSidebar()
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
      if (mode === 'dashboard') {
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
