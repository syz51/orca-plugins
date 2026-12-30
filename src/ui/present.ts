import type { FleetBoard, FleetRun, FleetTask } from '../protocol'

export const UP_NEXT_FRONTIER_SIZE = 20

export interface LiveWorkItem {
  run: FleetRun
  task: FleetTask | null
  title: string
  roleLabel: string
  roleTone: 'worker' | 'review' | 'merge' | 'info' | 'warn'
}

export interface WaitingTaskItem {
  task: FleetTask
  title: string
  reasonLabel: string
  reasonTone: 'review' | 'warn' | 'danger'
}

export interface PartitionedFleetWork {
  liveItems: LiveWorkItem[]
  waitingTasks: WaitingTaskItem[]
  recentRuns: FleetRun[]
}

export interface BoardTiers {
  doing: FleetTask[]
  review: FleetTask[]
  blocked: FleetTask[]
  /** Top-20 ready auto open tasks in v2 dispatch order. */
  upNext: FleetTask[]
  totalReadyAuto: number
  /** Pending Proposal or manual (auto=false) open non-cooled tasks. */
  proposals: FleetTask[]
  /** Ready auto open tasks beyond the Top-20 Up Next frontier. */
  backlogReady: FleetTask[]
  /** Non-ready auto open tasks (waiting on blockers or future not_before). */
  waiting: FleetTask[]
  /** Cooled Icebox tasks. */
  icebox: FleetTask[]
  done: FleetTask[]
  dropped: FleetTask[]
}

export interface TaskTierBadge {
  label: string
  tagClass: string
}

export function isLiveRunState(state: string): boolean {
  return state === 'running' || state === 'queued' || state === 'starting' || state === 'leased'
}

export function humanRunRole(kind: string): { label: string; tone: LiveWorkItem['roleTone'] } {
  switch (kind) {
    case 'worker':
      return { label: 'Coding', tone: 'worker' }
    case 'review':
      return { label: 'Reviewing', tone: 'review' }
    case 'verdict':
      return { label: 'Verdict', tone: 'review' }
    case 'triage':
      return { label: 'Triaging', tone: 'info' }
    case 'curate':
      return { label: 'Curating', tone: 'info' }
    case 'goal':
      return { label: 'Goal review', tone: 'info' }
    case 'merge':
      return { label: 'Merging', tone: 'merge' }
    case 'housekeeping':
      return { label: 'Cleanup', tone: 'info' }
    case 'interactive':
      return { label: 'Interactive', tone: 'warn' }
    default:
      return { label: kind ? kind[0].toUpperCase() + kind.slice(1) : 'Running', tone: 'worker' }
  }
}

export function stripStaleProposalPrefix(title: string, isAcceptedWork: boolean): string {
  const trimmed = title.trim()
  if (!isAcceptedWork) return trimmed
  return trimmed.replace(/^proposal:\s*/i, '').trim() || trimmed
}

export function taskNumber(task: Pick<FleetTask, 'id'>): number {
  const idx = task.id.lastIndexOf('-')
  const num = idx >= 0 ? Number(task.id.slice(idx + 1)) : Number.NaN
  return Number.isFinite(num) ? num : 0
}

function sizeWeight(size: string | null): number {
  switch (size) {
    case 'xs':
      return 1.0
    case 's':
      return 1.5
    case 'm':
      return 3.0
    case 'l':
      return 6.0
    default:
      return 2.0
  }
}

function wsjfScore(task: FleetTask, unblocksCount: number): number {
  const reports = Math.min(task.reportCount, 10)
  const unblocks = Math.min(unblocksCount, 6)
  return (1.0 + 0.5 * reports + 0.5 * unblocks) / sizeWeight(task.size)
}

function buildUnblocksMap(tasks: readonly FleetTask[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const task of tasks) {
    if (task.status === 'done' || task.status === 'dropped') continue
    for (const blocker of task.blockers) {
      counts.set(blocker, (counts.get(blocker) ?? 0) + 1)
    }
  }
  return counts
}

export function isProposalTierTask(
  task: Pick<FleetTask, 'status' | 'auto' | 'isProposal' | 'cooledAt'>
): boolean {
  return task.status === 'open' && task.cooledAt === null && (task.isProposal || !task.auto)
}

export function inDispatchOrder(
  a: FleetTask,
  b: FleetTask,
  unblocks?: ReadonlyMap<string, number>
): number {
  const expDiff = Number(b.expedited) - Number(a.expedited)
  if (expDiff !== 0) return expDiff
  const prio = a.priority.localeCompare(b.priority)
  if (prio !== 0) return prio
  const rankedDiff = Number(a.rank == null) - Number(b.rank == null)
  if (rankedDiff !== 0) return rankedDiff
  if (a.rank !== null && b.rank !== null) {
    const rankDiff = a.rank - b.rank
    if (rankDiff !== 0) return rankDiff
  } else {
    const wsjfDiff =
      wsjfScore(b, unblocks?.get(b.id) ?? 0) - wsjfScore(a, unblocks?.get(a.id) ?? 0)
    if (Math.abs(wsjfDiff) > 1e-9) return wsjfDiff
  }
  return taskNumber(a) - taskNumber(b)
}

export function inProposalOrder(a: FleetTask, b: FleetTask): number {
  return (
    Number(b.expedited) - Number(a.expedited) ||
    a.priority.localeCompare(b.priority) ||
    b.reportCount - a.reportCount ||
    Number(a.rank == null) - Number(b.rank == null) ||
    (a.rank ?? 0) - (b.rank ?? 0) ||
    a.createdAt.localeCompare(b.createdAt) ||
    taskNumber(a) - taskNumber(b)
  )
}

export function partitionBoardTiers(
  tasks: readonly FleetTask[],
  iceboxTasks: readonly FleetTask[] = [],
  doneTasks: readonly FleetTask[] = [],
  droppedTasks: readonly FleetTask[] = []
): BoardTiers {
  const unblocks = buildUnblocksMap(tasks)

  const allReadyAuto = tasks
    .filter(
      (task) =>
        task.status === 'open' &&
        task.cooledAt === null &&
        task.ready &&
        !isProposalTierTask(task)
    )
    .sort((a, b) => inDispatchOrder(a, b, unblocks))
  const frontierIds = new Set(allReadyAuto.slice(0, UP_NEXT_FRONTIER_SIZE).map((t) => t.id))

  const doing: FleetTask[] = []
  const review: FleetTask[] = []
  const blocked: FleetTask[] = []
  const upNext: FleetTask[] = []
  const proposals: FleetTask[] = []
  const backlogReady: FleetTask[] = []
  const waiting: FleetTask[] = []
  const iceboxById = new Map<string, FleetTask>()
  const doneById = new Map<string, FleetTask>()
  const droppedById = new Map<string, FleetTask>()

  for (const task of iceboxTasks) {
    iceboxById.set(task.id, task)
  }
  for (const task of doneTasks) {
    doneById.set(task.id, task)
  }
  for (const task of droppedTasks) {
    droppedById.set(task.id, task)
  }

  for (const task of tasks) {
    if (task.status === 'open' && task.cooledAt !== null) {
      iceboxById.set(task.id, task)
      continue
    }
    switch (task.status) {
      case 'doing':
        doing.push(task)
        break
      case 'review':
        review.push(task)
        break
      case 'blocked':
        blocked.push(task)
        break
      case 'done':
        doneById.set(task.id, task)
        break
      case 'dropped':
        droppedById.set(task.id, task)
        break
      case 'open':
        if (isProposalTierTask(task)) {
          proposals.push(task)
        } else if (task.ready) {
          if (frontierIds.has(task.id)) upNext.push(task)
          else backlogReady.push(task)
        } else {
          waiting.push(task)
        }
        break
    }
  }

  const byDispatch = (a: FleetTask, b: FleetTask) => inDispatchOrder(a, b, unblocks)
  doing.sort(byDispatch)
  review.sort(byDispatch)
  blocked.sort(byDispatch)
  upNext.sort(byDispatch)
  proposals.sort(inProposalOrder)
  backlogReady.sort(byDispatch)
  waiting.sort(byDispatch)

  const icebox = [...iceboxById.values()].sort((a, b) =>
    (b.cooledAt ?? b.updatedAt).localeCompare(a.cooledAt ?? a.updatedAt)
  )
  const done = [...doneById.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  const dropped = [...droppedById.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))

  return {
    doing,
    review,
    blocked,
    upNext,
    totalReadyAuto: upNext.length + backlogReady.length,
    proposals,
    backlogReady,
    waiting,
    icebox,
    done,
    dropped
  }
}

export function taskTierBadge(task: FleetTask): TaskTierBadge {
  if (task.status === 'doing') return { label: 'Doing', tagClass: 'tag-worker' }
  if (task.status === 'review') return { label: 'Review', tagClass: 'tag-review' }
  if (task.status === 'blocked') return { label: 'Blocked', tagClass: 'tag-danger' }
  if (task.status === 'done') return { label: 'Done', tagClass: 'tag-ok' }
  if (task.status === 'dropped') return { label: 'Dropped', tagClass: 'tag-muted' }
  if (task.cooledAt) return { label: 'Icebox', tagClass: 'tag-info' }
  if (task.isProposal) return { label: 'Proposal', tagClass: 'tag-warn' }
  if (!task.auto) return { label: 'Manual', tagClass: 'tag-warn' }
  if (task.ready) return { label: 'Ready', tagClass: 'tag-ok' }
  if (task.notBefore) return { label: 'Scheduled', tagClass: 'tag-info' }
  return { label: 'Waiting', tagClass: 'tag-muted' }
}

export function cleanRunTitle(run: FleetRun, task: FleetTask | null): string {
  if (task?.title) {
    return stripStaleProposalPrefix(
      task.title,
      task.status === 'doing' || task.status === 'review' || task.status === 'done'
    )
  }
  let text = (run.title || '').trim()
  if (!text) return run.taskId ?? run.id

  // Strip common daemon run prefixes like "work agent-board-1086 " or "review agent-desktop-146: "
  if (run.taskId) {
    const escaped = run.taskId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    text = text.replace(
      new RegExp(`^(?:work|review|verdict|merge|triage|fix|goal)\\s+${escaped}[:\\s-]*`, 'i'),
      ''
    )
    if (text.toLowerCase().startsWith(run.taskId.toLowerCase())) {
      text = text.slice(run.taskId.length).replace(/^[:\s-]+/, '')
    }
  } else {
    text = text.replace(/^(?:curate|housekeeping)\s+/i, (m) => {
      const verb = m.trim().toLowerCase()
      return verb === 'curate' ? 'Curating ' : 'Housekeeping '
    })
  }

  text = stripStaleProposalPrefix(
    text,
    run.kind === 'worker' || run.kind === 'review' || run.kind === 'merge'
  )
  return text || run.title || run.id
}

export function cleanAskQuestion(
  question: string,
  expanded: boolean
): { headline: string; detail: string; truncated: boolean } {
  const full = question.trim().replace(/^what it is:\s*/i, '')
  if (!full) return { headline: '', detail: '', truncated: false }

  const firstBreak = full.indexOf('\n')
  const firstLine = (firstBreak === -1 ? full : full.slice(0, firstBreak)).trim()
  const restRaw = firstBreak === -1 ? '' : full.slice(firstBreak + 1).replace(/^\n+/, '')

  if (expanded) {
    return {
      headline: firstLine,
      detail: restRaw,
      truncated: false
    }
  }

  const headlineCut = firstLine.length > 180 ? `${firstLine.slice(0, 178).trimEnd()}…` : firstLine
  const restLines = restRaw.split('\n')
  const restPreviewLines = restLines.slice(0, 3).join('\n').trim()
  const detailCut =
    restPreviewLines.length > 180
      ? `${restPreviewLines.slice(0, 178).trimEnd()}…`
      : restPreviewLines
  const truncated =
    headlineCut !== firstLine ||
    (restRaw.length > 0 && (restLines.length > 3 || detailCut !== restRaw.trim()))

  return {
    headline: headlineCut,
    detail: detailCut,
    truncated
  }
}

export function resolveBoardActiveTasks(
  board: Pick<FleetBoard, 'slug' | 'counts'>,
  snapActiveTasks: readonly FleetTask[],
  detailTasks: readonly FleetTask[] | null | undefined,
  detailHasError = false
): FleetTask[] {
  const expectedActive = board.counts.doing + board.counts.review
  if (expectedActive <= 0) return []

  const snapBoardActive: FleetTask[] = []
  const seen = new Set<string>()
  for (const task of snapActiveTasks) {
    if (task.board !== board.slug) continue
    if (task.status !== 'doing' && task.status !== 'review') continue
    if (seen.has(task.id)) continue
    seen.add(task.id)
    snapBoardActive.push(task)
  }

  if (
    snapBoardActive.length >= expectedActive ||
    detailHasError ||
    !detailTasks ||
    detailTasks.length === 0
  ) {
    return snapBoardActive
  }

  const merged = [...snapBoardActive]
  for (const task of detailTasks) {
    if (task.board !== board.slug) continue
    if (task.status !== 'doing' && task.status !== 'review') continue
    if (seen.has(task.id)) continue
    seen.add(task.id)
    merged.push(task)
  }
  return merged
}

export function partitionFleetWork(
  runs: FleetRun[],
  activeTasks: FleetTask[],
  boardSlug?: string | null
): PartitionedFleetWork {
  const scopedRuns = boardSlug ? runs.filter((r) => r.board === boardSlug) : runs
  const scopedTasks = boardSlug ? activeTasks.filter((t) => t.board === boardSlug) : activeTasks

  const taskById = new Map<string, FleetTask>()
  for (const t of scopedTasks) {
    taskById.set(t.id, t)
  }

  const liveRuns = scopedRuns.filter((r) => isLiveRunState(r.state))
  const liveTaskIds = new Set<string>()
  const liveItems: LiveWorkItem[] = liveRuns.map((run) => {
    const matched = run.taskId ? (taskById.get(run.taskId) ?? null) : null
    if (run.taskId) liveTaskIds.add(run.taskId)
    const role = humanRunRole(run.kind)
    return {
      run,
      task: matched,
      title: cleanRunTitle(run, matched),
      roleLabel: role.label,
      roleTone: role.tone
    }
  })

  // Deduplicate: only tasks in doing/review without an active live run appear in Waiting.
  const waitingTasks: WaitingTaskItem[] = scopedTasks
    .filter((t) => (t.status === 'doing' || t.status === 'review') && !liveTaskIds.has(t.id))
    .map((task) => {
      const title = stripStaleProposalPrefix(task.title, true)
      if (task.status === 'review') {
        return {
          task,
          title,
          reasonLabel: task.prUrl ? 'In review · PR ready' : 'Waiting on review & CI',
          reasonTone: 'review' as const
        }
      }
      return {
        task,
        title,
        reasonLabel: 'Claimed · no active worker',
        reasonTone: 'warn' as const
      }
    })
    .sort((a, b) => {
      if (a.task.status !== b.task.status) {
        return a.task.status === 'review' ? -1 : 1
      }
      return b.task.updatedAt.localeCompare(a.task.updatedAt)
    })

  // Recent completed/failed/cancelled runs for operator situational awareness.
  const recentRuns = scopedRuns
    .filter((r) => !isLiveRunState(r.state) && r.state !== 'waiting_external')
    .sort((a, b) => (b.updatedAt ?? b.startedAt ?? '').localeCompare(a.updatedAt ?? a.startedAt ?? ''))
    .slice(0, 6)

  return { liveItems, waitingTasks, recentRuns }
}

export function orderBoards(
  boards: readonly FleetBoard[],
  customOrder: readonly string[]
): FleetBoard[] {
  if (customOrder.length === 0 || boards.length <= 1) return [...boards]
  const rank = new Map<string, number>()
  for (let i = 0; i < customOrder.length; i += 1) {
    if (!rank.has(customOrder[i])) rank.set(customOrder[i], i)
  }
  return boards
    .map((board, idx) => ({ board, idx, customIdx: rank.get(board.slug) }))
    .sort((a, b) => {
      if (a.customIdx !== undefined && b.customIdx !== undefined) {
        return a.customIdx - b.customIdx
      }
      if (a.customIdx !== undefined) return -1
      if (b.customIdx !== undefined) return 1
      return a.idx - b.idx
    })
    .map((entry) => entry.board)
}

export function reorderBoardGroup(
  allBoards: readonly FleetBoard[],
  currentOrder: readonly string[],
  group: 'active' | 'paused',
  fromSlug: string,
  toSlug: string,
  position: 'before' | 'after'
): string[] | null {
  if (!fromSlug || !toSlug || fromSlug === toSlug) return null
  const groupBoards = orderBoards(
    allBoards.filter((b) => (group === 'active' ? b.status === 'active' : b.status === 'paused')),
    currentOrder
  )
  const currentSlugs = groupBoards.map((b) => b.slug)
  if (!currentSlugs.includes(fromSlug) || !currentSlugs.includes(toSlug)) return null

  const nextGroup = currentSlugs.filter((s) => s !== fromSlug)
  const targetIdx = nextGroup.indexOf(toSlug)
  const insertIdx = position === 'after' ? targetIdx + 1 : targetIdx
  nextGroup.splice(insertIdx, 0, fromSlug)

  const changed = nextGroup.some((slug, idx) => slug !== currentSlugs[idx])
  if (!changed) return null

  const groupSet = new Set(nextGroup)
  const preserved = currentOrder.filter((slug) => !groupSet.has(slug))
  return group === 'active' ? [...nextGroup, ...preserved] : [...preserved, ...nextGroup]
}

export function moveBoardInGroup(
  allBoards: readonly FleetBoard[],
  currentOrder: readonly string[],
  group: 'active' | 'paused',
  slug: string,
  delta: -1 | 1
): string[] | null {
  const groupBoards = orderBoards(
    allBoards.filter((b) => (group === 'active' ? b.status === 'active' : b.status === 'paused')),
    currentOrder
  )
  const idx = groupBoards.findIndex((b) => b.slug === slug)
  if (idx === -1) return null
  const neighborIdx = idx + delta
  if (neighborIdx < 0 || neighborIdx >= groupBoards.length) return null
  return reorderBoardGroup(
    allBoards,
    currentOrder,
    group,
    slug,
    groupBoards[neighborIdx].slug,
    delta < 0 ? 'before' : 'after'
  )
}
