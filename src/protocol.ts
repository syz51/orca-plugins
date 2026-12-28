export interface FleetRun {
  id: string
  board: string | null
  taskId: string | null
  title: string
  kind: string
  origin: string
  runner: string
  device: string
  state: string
  startedAt: string | null
  updatedAt: string | null
  cwd: string | null
  attachHint: string | null
  locks: string[]
}

export interface FleetAsk {
  id: number
  board: string
  task: string | null
  kind: string
  status: string
  question: string
  options: string[]
  agent: string
  createdAt: string
  answer: string | null
  answeredAt: string | null
  answeredVia: string | null
}

export interface FleetSecretField {
  name: string
  label: string
  optional: boolean
}

/** Metadata-only view of an active pending ephemeral secret prompt (never carries secret values). */
export interface FleetSecretPrompt {
  requestId: string
  device: string
  agent: string | null
  label: string
  reason: string
  fields: FleetSecretField[]
  url: string | null
  sudoScope: string | null
  ttlSecs: number
  status: string
  createdAt: string
  expiresAt: string
  webUrl: string | null
}

export interface FleetBoardCounts {
  open: number
  doing: number
  review: number
  blocked: number
  done: number
  dropped: number
  ready: number
  readyAuto: number
}

export interface FleetBoard {
  slug: string
  title: string
  goal: string
  kind: string
  status: string
  autopilot: boolean
  parallelTasks: number
  usageStopAt: number
  deployMode: string
  goalReviewEverySecs: number | null
  homeDevices: string[]
  openAsks: number
  repos: string[]
  counts: FleetBoardCounts
}

export interface FleetTask {
  id: string
  board: string
  title: string
  status: string
  priority: string
  size: string | null
  auto: boolean
  ready: boolean
  isProposal: boolean
  expedited: boolean
  rank: number | null
  reportCount: number
  notBefore: string | null
  cooledAt: string | null
  parent: string | null
  ownerHandle: string | null
  blockers: string[]
  blockedReason: string | null
  prUrl: string | null
  snippet: string | null
  createdAt: string
  updatedAt: string
}

export interface FleetLease {
  id: number
  agent: string
  task: string | null
  repo: string
  glob: string
  createdAt: string
  expiresAt: string
}

export interface FleetRunLogEvent {
  seq: number
  runId: string
  kind: string
  at: string
  summary: string
  meta: Record<string, unknown>
}

export interface FleetUsageWindow {
  percent: number
  resetsAt: string
}

export interface FleetUsage {
  device: string | null
  readAt: string | null
  fiveHour: FleetUsageWindow | null
  sevenDay: FleetUsageWindow | null
}

export interface FleetDevice {
  name: string
  role: string
  status: string
  preference: number
  runners: string[]
  capabilities: string[]
  repos: string[]
  freeUnits: number | null
  totalUnits: number | null
  telemetryAt: string | null
  taints: string[]
}

export interface FleetSnapshot {
  runs: FleetRun[]
  asks: FleetAsk[]
  secrets: FleetSecretPrompt[]
  boards: FleetBoard[]
  feedbackBoard: FleetBoard | null
  activeTasks: FleetTask[]
  leases: FleetLease[]
  usage: FleetUsage | null
  devices: FleetDevice[]
}

export interface FleetStatePayload {
  snapshot: FleetSnapshot
  focusedBoard: string | null
  webUrl: string | null
  updatedAt: number
  error: string | null
  canAnswerAsks: boolean
  autoFollowWorkspace: boolean
  boardOrder: string[]
}

export interface BoardDetailPayload {
  board: string
  tasks: FleetTask[]
  iceboxTasks: FleetTask[]
  recentDone: FleetTask[]
  recentDropped: FleetTask[]
  error: string | null
}

export interface SearchResultPayload {
  query: string
  board: string | null
  tasks: FleetTask[]
  error: string | null
}

export interface AsksListPayload {
  status: string
  board: string | null
  asks: FleetAsk[]
  error: string | null
}

export interface RunsListPayload {
  runs: FleetRun[]
  error: string | null
}

export interface RunLogsPayload {
  runId: string
  events: FleetRunLogEvent[]
  error: string | null
}

export interface FleetTaskNote {
  id: number
  kind: string
  agent: string
  at: string
  text: string
}

export interface FleetTaskEvidence {
  kind: string
  value: string
  exitCode: number | null
  at: string
  agent: string
}

export interface FleetTaskDetail {
  id: string
  board: string
  title: string
  body: string | null
  acceptance: string | null
  summary: string | null
  status: string
  priority: string
  size: string | null
  auto: boolean
  ready: boolean
  isProposal: boolean
  expedited: boolean
  rank: number | null
  reportCount: number
  notBefore: string | null
  cooledAt: string | null
  origin: string | null
  ownerHandle: string | null
  parent: string | null
  blockers: string[]
  blocks: string[]
  children: string[]
  blockedReason: string | null
  prUrl: string | null
  createdAt: string
  updatedAt: string
  notes: FleetTaskNote[]
  evidence: FleetTaskEvidence[]
}

export interface TaskDetailPayload {
  taskId: string
  detail: FleetTaskDetail | null
  error: string | null
}

export interface ActionResult {
  ok: boolean
  message: string
  detail?: Record<string, unknown>
}

declare module 'orca/host' {
  interface PluginRequests {
    'fleet.snapshot': { input: { force?: boolean }; output: FleetStatePayload }
    'fleet.boardDetail': { input: { board: string }; output: BoardDetailPayload }
    'fleet.taskDetail': { input: { taskId: string }; output: TaskDetailPayload }
    'fleet.search': {
      input: { query: string; board?: string; includeIcebox?: boolean }
      output: SearchResultPayload
    }
    'fleet.asks': {
      input: { status?: 'open' | 'answered' | 'withdrawn' | 'all'; board?: string; limit?: number }
      output: AsksListPayload
    }
    'fleet.runs': {
      input: { board?: string; taskId?: string; limit?: number }
      output: RunsListPayload
    }
    'fleet.runLogs': {
      input: { runId: string; limit?: number }
      output: RunLogsPayload
    }
    'fleet.addNote': { input: { taskId: string; text: string }; output: ActionResult }
    'fleet.refresh': { input: Record<string, never>; output: FleetStatePayload }
    'fleet.surface': {
      input: { taskId: string; askId?: number; device?: string }
      output: ActionResult
    }
    'fleet.steer': { input: { runId: string; message: string }; output: ActionResult }
    'fleet.cancel': { input: { runId: string; reason?: string }; output: ActionResult }
    'fleet.answerAsk': { input: { askId: number; answer: string }; output: ActionResult }
    'fleet.togglePause': { input: { board: string; pause: boolean }; output: ActionResult }
    'fleet.setBoardOrder': { input: { order: string[] }; output: ActionResult }
    'fleet.openWorkspace': { input: { board: string }; output: ActionResult }
    'fleet.openDashboard': { input: { scope?: string }; output: ActionResult }
    'fleet.toggleDashboard': { input: Record<string, never>; output: ActionResult }
  }

  interface PluginPanelEvents {
    'fleet.updated': FleetStatePayload
    'fleet.focusScope': { scope: string; surface?: 'dashboard' | 'sidebar' | 'all' }
  }
}
