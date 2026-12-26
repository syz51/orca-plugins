import type { FleetRun, FleetTask } from '../protocol'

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

export function cleanRunTitle(run: FleetRun, task: FleetTask | null): string {
  if (task?.title) {
    return stripStaleProposalPrefix(task.title, task.status === 'doing' || task.status === 'review' || task.status === 'done')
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

  text = stripStaleProposalPrefix(text, run.kind === 'worker' || run.kind === 'review' || run.kind === 'merge')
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
