import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type {
  FleetAsk,
  FleetBoard,
  FleetDevice,
  FleetLease,
  FleetRun,
  FleetRunLogEvent,
  FleetSecretField,
  FleetSecretPrompt,
  FleetSnapshot,
  FleetTask,
  FleetTaskDetail,
  FleetUsage
} from './protocol'
import { isLiveRunState } from './ui/present'

const execFileAsync = promisify(execFile)

export interface CliExecResult {
  stdout: string
  stderr: string
}

export type CliRunner = (
  bin: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal }
) => Promise<CliExecResult>

const DEVICE_NAME_RE = /^[a-zA-Z0-9._-]+$/

function readBufferOrString(value: unknown): string {
  if (typeof value === 'string') return value
  if (value instanceof Uint8Array) return new TextDecoder('utf-8').decode(value)
  return ''
}

function cleanCliLines(raw: string): string {
  const lines = raw
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  if (lines.length === 0) return ''
  const strippedFirst = lines[0].replace(/^board:\s*/i, '')
  if (strippedFirst.length > 0) {
    lines[0] = strippedFirst
  }
  return lines.join('\n')
}

export function extractCliErrorMessage(
  err: unknown,
  timeoutMs?: number,
  aborted?: boolean
): string {
  const e = asObj(err)
  if (aborted || e.name === 'AbortError' || e.code === 'ABORT_ERR') {
    return 'Request cancelled'
  }

  const stderrClean = cleanCliLines(readBufferOrString(e.stderr))
  if (stderrClean) return stderrClean

  if (
    e.code === 'ETIMEDOUT' ||
    (e.killed === true && (e.signal === 'SIGTERM' || e.signal === 'SIGKILL'))
  ) {
    if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
      return `Command timed out after ${Math.round(timeoutMs / 1000)}s`
    }
    return 'Command timed out'
  }

  const rawMessage = err instanceof Error ? err.message : String(err)
  if (rawMessage.startsWith('Command failed:')) {
    const rest = rawMessage.split('\n').slice(1).join('\n')
    const cleaned = cleanCliLines(rest)
    if (cleaned) return cleaned
  }
  return rawMessage.trim() || 'Board CLI command failed'
}

export function isSurfaceConflictError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return (
    /\bversion_conflict\b/i.test(msg) ||
    /\bactive_surface_conflict\b/i.test(msg) ||
    /already\s+(?:actively\s+)?surfaced/i.test(msg) ||
    /ownership\s+transitioned\s+during\s+surfacing/i.test(msg)
  )
}

export const defaultCliRunner: CliRunner = async (bin, args, options) => {
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, {
      env: options.env,
      timeout: options.timeoutMs,
      maxBuffer: 12 * 1024 * 1024,
      signal: options.signal
    })
    return { stdout, stderr }
  } catch (err) {
    const message = extractCliErrorMessage(err, options.timeoutMs, options.signal?.aborted)
    throw new Error(message, { cause: err })
  }
}

export function expandHome(inputPath: string, home = homedir()): string {
  const trimmed = inputPath.trim()
  if (trimmed === '~') return home
  if (trimmed.startsWith('~/')) return join(home, trimmed.slice(2))
  return trimmed
}

function boardConfigCandidates(home: string): string[] {
  return [
    join(home, '.local', 'share', 'agent-board', 'config.toml'),
    join(home, '.config', 'board', 'config.toml')
  ]
}

function readTopLevelTomlString(raw: string, key: string): string | null {
  const keyRe = new RegExp(`^\\s*${key}\\s*=\\s*(?:"([^"\\r\\n]+)"|'([^'\\r\\n]+)')\\s*(?:#.*)?$`)
  for (const line of raw.replace(/\r\n/g, '\n').split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    if (trimmed.startsWith('[')) break
    const m = line.match(keyRe)
    if (m) {
      const value = (m[1] ?? m[2] ?? '').trim()
      if (value) return value
    }
  }
  return null
}

export function detectBoardWebUrl(home = homedir()): string | null {
  for (const cfg of boardConfigCandidates(home)) {
    if (!existsSync(cfg)) continue
    try {
      const raw = readFileSync(cfg, 'utf8')
      const value = readTopLevelTomlString(raw, 'server')
      if (value && /^https?:\/\//i.test(value)) {
        return value.replace(/\/+$/, '')
      }
    } catch {
      // Ignore unreadable config file; user can set boardWebUrl override.
    }
  }
  return null
}

export type BoardUserAuthMode = 'user' | 'approver' | 'none'

export const APPROVAL_SAID_MAX_CHARS = 500

const AGENT_SESSION_ENV_VARS = [
  'T3CODE_THREAD_ID',
  'ORCA_AGENT_SESSION_ID',
  'BOARD_AGENT',
  'BOARD_PARENT_AGENT',
  'CLAUDE_CODE_SESSION_ID',
  'OPENCODE_SESSION_ID',
  'ANTIGRAVITY_CONVERSATION_ID',
  'ACP_SESSION_ID',
  'PI_SESSION_ID',
  'HERDER_SESSION_ID'
] as const

function readBoardConfigField(configPath: string, key: string): string | null {
  if (!existsSync(configPath)) return null
  try {
    return readTopLevelTomlString(readFileSync(configPath, 'utf8'), key)
  } catch {
    return null
  }
}

export function detectBoardDevice(home = homedir(), boardHome?: string): string | null {
  const candidates: string[] = []
  const explicitHome =
    boardHome?.trim() || (home === homedir() ? process.env.BOARD_HOME?.trim() : undefined)
  if (explicitHome) {
    candidates.push(join(expandHome(explicitHome, home), 'config.toml'))
  }
  candidates.push(...boardConfigCandidates(home))
  for (const cfg of candidates) {
    const value = readBoardConfigField(cfg, 'device')
    if (value && DEVICE_NAME_RE.test(value)) {
      return value
    }
  }
  return null
}

export function resolvePluginAgentId(home = homedir(), boardHome?: string): string {
  const device = detectBoardDevice(home, boardHome)
  if (!device) return 'script:orca-agent-fleet'
  const safe = device.replace(/[^A-Za-z0-9._-]/g, '-').replace(/^-+|-+$/g, '')
  return safe ? `script:orca-agent-fleet-${safe}` : 'script:orca-agent-fleet'
}

export function detectBoardUserAuthMode(
  userHomePath: string,
  home = homedir()
): BoardUserAuthMode {
  const resolved = expandHome(userHomePath, home)
  if (!resolved) return 'none'
  const tokenPath = join(resolved, 'token')
  if (!existsSync(tokenPath)) return 'none'
  try {
    if (!readFileSync(tokenPath, 'utf8').trim()) return 'none'
  } catch {
    return 'none'
  }
  const device = readBoardConfigField(join(resolved, 'config.toml'), 'device')
  if (device && /(?:^|-)approver$/i.test(device)) {
    return 'approver'
  }
  return 'user'
}

export function hasBoardUserToken(userHomePath: string, home = homedir()): boolean {
  return detectBoardUserAuthMode(userHomePath, home) === 'user'
}

export function truncateApprovalSaid(text: string, maxChars = APPROVAL_SAID_MAX_CHARS): string {
  const trimmed = text.trim()
  const chars = Array.from(trimmed)
  if (chars.length <= maxChars) return trimmed
  if (maxChars <= 1) return chars.slice(0, Math.max(0, maxChars)).join('')
  return `${chars.slice(0, maxChars - 1).join('')}…`
}

function asObj(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function asStr(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function asOptStr(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function asNum(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function asOptNum(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function asStrArr(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((x): x is string => typeof x === 'string') : []
}

function asSafeHttpUrl(value: unknown): string | null {
  const s = asOptStr(value)?.trim()
  return s && /^https?:\/\//i.test(s) ? s : null
}

function parseSecretFields(raw: unknown): FleetSecretField[] {
  if (!Array.isArray(raw)) return []
  return raw
    .map((item) => {
      const o = asObj(item)
      const name = asStr(o.name).trim()
      const label = asStr(o.label, name).trim()
      return {
        name,
        label: label || name,
        optional: Boolean(o.optional)
      }
    })
    .filter((f) => f.name.length > 0 || f.label.length > 0)
}

export function parseSecrets(raw: unknown): FleetSecretPrompt[] {
  if (!Array.isArray(raw)) return []
  return raw
    .map((item) => {
      const o = asObj(item)
      return {
        requestId: asStr(o.request_id).trim(),
        device: asStr(o.device, 'unknown').trim() || 'unknown',
        agent: asOptStr(o.agent),
        label: asStr(o.label).trim(),
        reason: asStr(o.reason).trim(),
        fields: parseSecretFields(o.fields),
        url: asSafeHttpUrl(o.url),
        sudoScope: asOptStr(o.sudo_scope),
        ttlSecs: asNum(o.ttl_secs, 900),
        status: asStr(o.status, 'pending').trim().toLowerCase() || 'pending',
        createdAt: asStr(o.created_at),
        expiresAt: asStr(o.expires_at),
        webUrl: asSafeHttpUrl(o.web_url)
      }
    })
    .filter((s) => s.requestId.length > 0 && s.status === 'pending')
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.requestId.localeCompare(b.requestId))
}

export function parseRuns(raw: unknown): FleetRun[] {
  if (!Array.isArray(raw)) return []
  return raw.map((item) => {
    const o = asObj(item)
    const rawLocks = Array.isArray(o.conflict_locks) ? o.conflict_locks : []
    const locks = rawLocks
      .map((l) => asStr(asObj(l).key))
      .filter((k) => k.length > 0 && !k.endsWith(':write'))
    return {
      id: asStr(o.id),
      board: asOptStr(o.board),
      taskId: asOptStr(o.task_id),
      title: asStr(o.title, asStr(o.id)),
      kind: asStr(o.kind, 'worker'),
      origin: asStr(o.origin, 'managed'),
      runner: asStr(o.runner, 'acp'),
      device: asStr(o.device, 'unknown'),
      state: asStr(o.state, 'unknown'),
      startedAt: asOptStr(o.started_at) ?? asOptStr(o.created_at),
      updatedAt: asOptStr(o.updated_at),
      cwd: asOptStr(o.cwd),
      attachHint: asOptStr(o.attach_hint),
      locks
    }
  })
}

export function parseAsks(raw: unknown): FleetAsk[] {
  if (!Array.isArray(raw)) return []
  return raw
    .map((item) => {
      const o = asObj(item)
      return {
        id: asNum(o.id),
        board: asStr(o.board),
        task: asOptStr(o.task),
        kind: asStr(o.kind, 'decision'),
        status: asStr(o.status, 'open'),
        question: asStr(o.question),
        options: asStrArr(o.options),
        agent: asStr(o.agent),
        createdAt: asStr(o.created_at),
        answer: asOptStr(o.answer),
        answeredAt: asOptStr(o.answered_at),
        answeredVia: asOptStr(o.answered_via)
      }
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}

function parseSingleBoard(item: unknown): FleetBoard {
  const o = asObj(item)
  const c = asObj(o.counts)
  return {
    slug: asStr(o.slug),
    title: asStr(o.title, asStr(o.slug)),
    goal: asStr(o.goal),
    kind: asStr(o.kind, 'project'),
    status: asStr(o.status, 'active'),
    autopilot: Boolean(o.autopilot),
    parallelTasks: asNum(o.parallel_tasks, 1),
    usageStopAt: asNum(o.usage_stop_at, 90),
    deployMode: asStr(o.deploy_mode, 'auto'),
    goalReviewEverySecs: asOptNum(o.goal_review_every_secs),
    homeDevices: asStrArr(o.home_devices),
    openAsks: asNum(o.open_asks, 0),
    repos: asStrArr(o.repos),
    counts: {
      open: asNum(c.open),
      doing: asNum(c.doing),
      review: asNum(c.review),
      blocked: asNum(c.blocked),
      done: asNum(c.done),
      dropped: asNum(c.dropped),
      ready: asNum(c.ready),
      readyAuto: asNum(c.ready_auto)
    }
  }
}

export function parseBoards(raw: unknown): FleetBoard[] {
  if (!Array.isArray(raw)) return []
  return raw
    .map(parseSingleBoard)
    .filter((b) => b.slug.length > 0 && b.slug !== 'board-feedback')
    .sort((a, b) => {
      const aActive = a.status === 'active' ? 0 : 1
      const bActive = b.status === 'active' ? 0 : 1
      if (aActive !== bActive) return aActive - bActive
      const aHot = a.counts.doing + a.counts.review + a.openAsks
      const bHot = b.counts.doing + b.counts.review + b.openAsks
      if (aHot !== bHot) return bHot - aHot
      return a.slug.localeCompare(b.slug)
    })
}

export function parseFeedbackBoard(raw: unknown): FleetBoard | null {
  if (!Array.isArray(raw)) return null
  for (const item of raw) {
    const b = parseSingleBoard(item)
    if (b.slug === 'board-feedback') return b
  }
  return null
}

export function parseTasks(raw: unknown): FleetTask[] {
  if (!Array.isArray(raw)) return []
  return raw.map((item) => {
    const o = asObj(item)
    const fb = asObj(o.feedback)
    const reportCount = Math.max(asNum(o.report_count, 0), asNum(fb.reports, 0))
    return {
      id: asStr(o.id),
      board: asStr(o.board),
      title: asStr(o.title),
      status: asStr(o.status, 'open'),
      priority: asStr(o.effective_priority, asStr(o.priority, 'p3')),
      size: asOptStr(o.size),
      auto: Boolean(o.auto),
      ready: Boolean(o.ready),
      isProposal: typeof o.proposal === 'boolean' ? o.proposal : Boolean(o.is_proposal),
      expedited: Boolean(o.expedited),
      rank: asOptNum(o.rank),
      reportCount,
      notBefore: asOptStr(o.not_before),
      cooledAt: asOptStr(o.cooled_at),
      parent: asOptStr(o.parent),
      ownerHandle: asOptStr(o.owner_handle) ?? asOptStr(o.owner),
      blockers: asStrArr(o.blockers),
      blockedReason: asOptStr(o.blocked_reason),
      prUrl: asOptStr(o.pr_url),
      snippet: asOptStr(o.snippet),
      createdAt: asStr(o.created_at),
      updatedAt: asStr(o.updated_at)
    }
  })
}

export function parseLeases(raw: unknown): FleetLease[] {
  if (!Array.isArray(raw)) return []
  return raw
    .map((item) => {
      const o = asObj(item)
      return {
        id: asNum(o.id),
        agent: asStr(o.agent),
        task: asOptStr(o.task),
        repo: asStr(o.repo),
        glob: asStr(o.glob),
        createdAt: asStr(o.created_at),
        expiresAt: asStr(o.expires_at)
      }
    })
    .filter((l) => l.glob.length > 0)
    .sort((a, b) => a.repo.localeCompare(b.repo) || a.glob.localeCompare(b.glob))
}

export function parseRunLogs(raw: unknown): FleetRunLogEvent[] {
  if (!Array.isArray(raw)) return []
  return raw
    .map((item) => {
      const o = asObj(item)
      return {
        seq: asNum(o.seq),
        runId: asStr(o.run_id),
        kind: asStr(o.kind, 'event'),
        at: asStr(o.at),
        summary: asStr(o.summary),
        meta: asObj(o.meta)
      }
    })
    .sort((a, b) => a.seq - b.seq)
}

export function parseTaskDetail(raw: unknown): FleetTaskDetail | null {
  const root = asObj(raw)
  const t = asObj(root.task)
  const id = asStr(t.id)
  if (!id) return null

  const handles = asObj(root.handles)
  const resolveHandle = (agentId: string): string => {
    const mapped = handles[agentId]
    return typeof mapped === 'string' && mapped.length > 0 ? mapped : agentId
  }

  const rawEvidence = Array.isArray(root.evidence) ? root.evidence : []
  const evidence = rawEvidence.map((item) => {
    const e = asObj(item)
    return {
      kind: asStr(e.kind, 'note'),
      value: asStr(e.value),
      exitCode: asOptNum(e.exit_code),
      at: asStr(e.at),
      agent: resolveHandle(asStr(e.agent))
    }
  })

  const rawNotes = Array.isArray(root.notes) ? root.notes : []
  const notes = rawNotes
    .map((item) => {
      const n = asObj(item)
      return {
        id: asNum(n.id),
        kind: asStr(n.kind, 'note'),
        agent: resolveHandle(asStr(n.agent)),
        at: asStr(n.at),
        text: asStr(n.text)
      }
    })
    .sort((a, b) => b.at.localeCompare(a.at))

  const prEvidence = evidence.find((e) => e.kind === 'pr' && /^https?:\/\//i.test(e.value))
  const fb = asObj(t.feedback)
  const reportCount = Math.max(asNum(t.report_count, 0), asNum(fb.reports, 0))

  return {
    id,
    board: asStr(t.board),
    title: asStr(t.title),
    body: asOptStr(t.body),
    acceptance: asOptStr(t.acceptance),
    summary: asOptStr(t.summary),
    status: asStr(t.status, 'open'),
    priority: asStr(t.effective_priority, asStr(t.priority, 'p3')),
    size: asOptStr(t.size),
    auto: Boolean(t.auto),
    ready: Boolean(t.ready),
    isProposal: typeof t.proposal === 'boolean' ? t.proposal : Boolean(t.is_proposal),
    expedited: Boolean(t.expedited),
    rank: asOptNum(t.rank),
    reportCount,
    notBefore: asOptStr(t.not_before),
    cooledAt: asOptStr(t.cooled_at),
    origin: asOptStr(t.origin),
    ownerHandle:
      asOptStr(t.owner_handle) ?? (asOptStr(t.owner) ? resolveHandle(asStr(t.owner)) : null),
    parent: asOptStr(t.parent),
    blockers: asStrArr(t.blockers),
    blocks: asStrArr(root.blocks),
    children: asStrArr(root.children),
    blockedReason: asOptStr(t.blocked_reason),
    prUrl: asOptStr(t.pr_url) ?? prEvidence?.value ?? null,
    createdAt: asStr(t.created_at),
    updatedAt: asStr(t.updated_at),
    notes,
    evidence
  }
}

export function parseUsage(raw: unknown): FleetUsage | null {
  const o = asObj(raw)
  if (!o.five_hour && !o.seven_day) return null
  const fh = asObj(o.five_hour)
  const sd = asObj(o.seven_day)
  return {
    device: asOptStr(o.device),
    readAt: asOptStr(o.read_at),
    fiveHour:
      typeof fh.percent === 'number' && typeof fh.resets_at === 'string'
        ? { percent: fh.percent, resetsAt: fh.resets_at }
        : null,
    sevenDay:
      typeof sd.percent === 'number' && typeof sd.resets_at === 'string'
        ? { percent: sd.percent, resetsAt: sd.resets_at }
        : null
  }
}

export function parseDevices(raw: unknown): FleetDevice[] {
  if (!Array.isArray(raw)) return []
  return raw
    .map((item) => {
      const o = asObj(item)
      const cap = asObj(o.capacity)
      const rawTaints = Array.isArray(o.taints) ? o.taints : []
      const taints = rawTaints
        .map((t) => {
          const to = asObj(t)
          return `${asStr(to.key)}=${asStr(to.value)}`
        })
        .filter((s) => s !== '=')
      return {
        name: asStr(o.name),
        role: asStr(o.role, 'runner'),
        status: asStr(o.status, 'offline'),
        preference: asNum(o.preference, 0),
        runners: asStrArr(o.runners),
        capabilities: asStrArr(o.capabilities),
        repos: asStrArr(o.repos),
        freeUnits: asOptNum(o.free_units) ?? asOptNum(cap.free_units),
        totalUnits:
          asOptNum(o.total_units) ?? asOptNum(cap.weight_units) ?? asOptNum(cap.total_units),
        telemetryAt: asOptStr(o.telemetry_at),
        taints
      }
    })
    .filter((d) => d.name.length > 0 && !d.name.endsWith('-approver') && d.name !== 'mcp-http')
    .sort((a, b) => {
      const aRun = a.role === 'runner' ? 0 : 1
      const bRun = b.role === 'runner' ? 0 : 1
      if (aRun !== bRun) return aRun - bRun
      return b.preference - a.preference || a.name.localeCompare(b.name)
    })
}

export function matchBoardForWorkspace(
  workspacePath: string | null | undefined,
  workspaceName: string | null | undefined,
  boards: FleetBoard[]
): string | null {
  const candidates = new Set<string>()
  if (workspacePath) {
    const clean = workspacePath.replace(/\/+$/, '')
    const base = clean.split('/').pop()
    if (base) candidates.add(base.toLowerCase())
    if (clean.endsWith('/.config')) candidates.add('dotfiles')
  }
  if (workspaceName) {
    candidates.add(workspaceName.toLowerCase())
  }
  if (candidates.size === 0) return null

  for (const board of boards) {
    if (candidates.has(board.slug.toLowerCase())) return board.slug
    for (const repo of board.repos) {
      const repoName = repo.split('/').pop()?.toLowerCase()
      if (repoName && candidates.has(repoName)) return board.slug
    }
  }
  return null
}

export function formatCountdown(isoDate: string | null | undefined, nowMs = Date.now()): string {
  if (!isoDate) return ''
  const target = Date.parse(isoDate)
  if (!Number.isFinite(target)) return ''
  const diffSec = Math.max(0, Math.floor((target - nowMs) / 1000))
  if (diffSec < 60) return '<1m'
  const hours = Math.floor(diffSec / 3600)
  const mins = Math.floor((diffSec % 3600) / 60)
  if (hours >= 24) {
    const days = Math.floor(hours / 24)
    return `${days}d${hours % 24}h`
  }
  if (hours > 0) return `${hours}h${mins > 0 ? `${mins}m` : ''}`
  return `${mins}m`
}

export interface StatusBarPresentation {
  fleet: { text: string; tone: 'neutral' | 'accent' | 'warning' | 'danger'; tooltip: string }
  quota: { text: string; tone: 'neutral' | 'accent' | 'warning' | 'danger'; tooltip: string }
}

export function computeStatusBar(
  snapshot: FleetSnapshot | null,
  error: string | null,
  nowMs = Date.now()
): StatusBarPresentation {
  if (error || !snapshot) {
    return {
      fleet: {
        text: 'Fleet offline',
        tone: 'danger',
        tooltip: error ? `Agent Fleet error: ${error.slice(0, 180)}` : 'Board server unreachable'
      },
      quota: {
        text: 'Quota --',
        tone: 'neutral',
        tooltip: 'Waiting for board usage reading'
      }
    }
  }

  const running = snapshot.runs.filter((r) => isLiveRunState(r.state))
  const openAsks = snapshot.asks.length
  const pendingSecrets = (snapshot.secrets ?? []).length
  const parts: string[] = []
  if (pendingSecrets > 0) {
    parts.push(`${pendingSecrets} ${pendingSecrets === 1 ? 'secret' : 'secrets'}`)
  }
  if (running.length > 0) parts.push(`${running.length} active`)
  if (openAsks > 0) parts.push(`${openAsks} ${openAsks === 1 ? 'ask' : 'asks'}`)
  const fleetText = parts.length > 0 ? parts.join(' · ') : 'Fleet idle'

  let fleetTone: 'neutral' | 'accent' | 'warning' | 'danger' = 'neutral'
  if (pendingSecrets > 0) fleetTone = 'danger'
  else if (openAsks > 0) fleetTone = 'warning'
  else if (running.length > 0) fleetTone = 'accent'

  const doingTotal = snapshot.boards.reduce((s, b) => s + b.counts.doing, 0)
  const reviewTotal = snapshot.boards.reduce((s, b) => s + b.counts.review, 0)
  const secretTooltipPart =
    pendingSecrets > 0
      ? `${pendingSecrets} pending ${pendingSecrets === 1 ? 'secret' : 'secrets'}, `
      : ''
  const fleetTooltip = `Agent Fleet: ${secretTooltipPart}${running.length} active runs, ${doingTotal} doing, ${reviewTotal} review, ${openAsks} open asks`

  const u = snapshot.usage
  if (!u || (!u.fiveHour && !u.sevenDay)) {
    return {
      fleet: { text: fleetText, tone: fleetTone, tooltip: fleetTooltip },
      quota: { text: 'Quota --', tone: 'neutral', tooltip: 'No Antigravity usage reading yet' }
    }
  }

  const fhPct = u.fiveHour ? Math.round(u.fiveHour.percent) : null
  const sdPct = u.sevenDay ? Math.round(u.sevenDay.percent) : null
  const showFiveHour = fhPct !== null && (fhPct >= 50 || sdPct === null)
  const primaryPct = showFiveHour ? fhPct! : sdPct!
  const primaryReset = showFiveHour
    ? formatCountdown(u.fiveHour?.resetsAt, nowMs)
    : formatCountdown(u.sevenDay?.resetsAt, nowMs)
  const primaryLabel = showFiveHour ? '5h' : 'wk'

  let quotaTone: 'neutral' | 'accent' | 'warning' | 'danger' = 'neutral'
  if (primaryPct >= 90) quotaTone = 'danger'
  else if (primaryPct >= 75) quotaTone = 'warning'

  const quotaText = `${primaryPct}% ${primaryLabel}${primaryReset ? ` · ${primaryReset}` : ''}`
  const quotaTooltip = [
    u.fiveHour
      ? `5h: ${Math.round(u.fiveHour.percent)}% (resets ${formatCountdown(u.fiveHour.resetsAt, nowMs)})`
      : null,
    u.sevenDay
      ? `7d: ${Math.round(u.sevenDay.percent)}% (resets ${formatCountdown(u.sevenDay.resetsAt, nowMs)})`
      : null
  ]
    .filter(Boolean)
    .join(' · ')

  return {
    fleet: { text: fleetText, tone: fleetTone, tooltip: fleetTooltip },
    quota: { text: quotaText, tone: quotaTone, tooltip: quotaTooltip }
  }
}

export class BoardClient {
  constructor(
    private readonly runner: CliRunner = defaultCliRunner,
    private readonly home: string = homedir()
  ) {}

  async runJson(
    binPath: string,
    args: string[],
    opts: {
      boardHome?: string
      boardUserHome?: string
      isolateAgentEnv?: boolean
      timeoutMs?: number
      signal?: AbortSignal
      positionalArgs?: string[]
    } = {}
  ): Promise<unknown> {
    const bin = expandHome(binPath || '~/.cargo/bin/board', this.home)
    const env: NodeJS.ProcessEnv = { ...process.env }
    if (opts.boardHome) {
      env.BOARD_HOME = expandHome(opts.boardHome, this.home)
      delete env.BOARD_TOKEN
    }
    if (opts.boardUserHome) {
      env.BOARD_USER_HOME = expandHome(opts.boardUserHome, this.home)
    }
    if (opts.isolateAgentEnv) {
      for (const key of AGENT_SESSION_ENV_VARS) {
        delete env[key]
      }
    }
    const sepIdx = args.indexOf('--')
    const optionArgs = sepIdx === -1 ? args : args.slice(0, sepIdx)
    const trailingPositional = [
      ...(sepIdx === -1 ? [] : args.slice(sepIdx + 1)),
      ...(opts.positionalArgs ?? [])
    ]
    const cliArgs = optionArgs.includes('--json') ? [...optionArgs] : [...optionArgs, '--json']
    if (sepIdx !== -1 || trailingPositional.length > 0) {
      cliArgs.push('--', ...trailingPositional)
    }
    const { stdout } = await this.runner(bin, cliArgs, {
      env,
      timeoutMs: opts.timeoutMs ?? 15000,
      signal: opts.signal
    })
    const trimmed = stdout.trim()
    if (!trimmed) return null
    return JSON.parse(trimmed)
  }

  async fetchSnapshot(binPath: string, signal?: AbortSignal): Promise<FleetSnapshot> {
    const [runsRaw, asksRaw, boardsRaw, activeTasksRaw, leasesRaw, usageRaw, devicesRaw] =
      await Promise.all([
        this.runJson(binPath, ['runs', '--limit', '40'], { signal }),
        this.runJson(binPath, ['asks', '--status', 'open', '--limit', '40'], { signal }),
        this.runJson(binPath, ['boards'], { signal }),
        this.runJson(binPath, ['ls', '--status', 'doing,review', '--limit', '40'], { signal }).catch(
          () => []
        ),
        this.runJson(binPath, ['leases'], { signal }).catch(() => []),
        this.runJson(binPath, ['usage'], { signal }).catch(() => null),
        this.runJson(binPath, ['devices'], { signal }).catch(() => [])
      ])
    return {
      runs: parseRuns(runsRaw),
      asks: parseAsks(asksRaw),
      secrets: [],
      boards: parseBoards(boardsRaw),
      feedbackBoard: parseFeedbackBoard(boardsRaw),
      activeTasks: parseTasks(activeTasksRaw),
      leases: parseLeases(leasesRaw),
      usage: parseUsage(usageRaw),
      devices: parseDevices(devicesRaw)
    }
  }

  async fetchSecrets(
    binPath: string,
    opts: { boardHome: string; signal?: AbortSignal }
  ): Promise<FleetSecretPrompt[]> {
    const raw = await this.runJson(binPath, ['secrets'], {
      boardHome: opts.boardHome,
      isolateAgentEnv: true,
      signal: opts.signal
    })
    return parseSecrets(raw)
  }

  async fetchBoardDetail(
    binPath: string,
    board: string,
    signal?: AbortSignal
  ): Promise<{
    tasks: FleetTask[]
    iceboxTasks: FleetTask[]
    recentDone: FleetTask[]
    recentDropped: FleetTask[]
  }> {
    const [openRaw, iceboxRaw, doneRaw, droppedRaw] = await Promise.all([
      this.runJson(binPath, ['ls', '--board', board, '--open', '--limit', '500'], { signal }),
      this.runJson(binPath, ['ls', '--board', board, '--icebox', '--limit', '500'], {
        signal
      }).catch(() => []),
      this.runJson(
        binPath,
        ['ls', '--board', board, '--status', 'done', '--since', '30d', '--limit', '200'],
        { signal }
      ).catch(() => []),
      this.runJson(
        binPath,
        ['ls', '--board', board, '--status', 'dropped', '--since', '30d', '--limit', '100'],
        { signal }
      ).catch(() => [])
    ])
    return {
      tasks: parseTasks(openRaw),
      iceboxTasks: parseTasks(iceboxRaw),
      recentDone: parseTasks(doneRaw),
      recentDropped: parseTasks(droppedRaw)
    }
  }

  async searchTasks(
    binPath: string,
    opts: { query: string; board?: string; includeIcebox?: boolean; limit?: number },
    signal?: AbortSignal
  ): Promise<FleetTask[]> {
    const query = opts.query.trim()
    if (!query) return []
    const limit = String(opts.limit ?? 60)
    const baseArgs = ['ls', '--search', query, '--limit', limit]
    if (opts.board) baseArgs.push('--board', opts.board)

    const iceboxArgs = [...baseArgs, '--icebox']
    const [mainRaw, iceboxRaw] = await Promise.all([
      this.runJson(binPath, baseArgs, { signal }),
      opts.includeIcebox !== false
        ? this.runJson(binPath, iceboxArgs, { signal }).catch(() => [])
        : Promise.resolve([])
    ])

    const seen = new Set<string>()
    const merged: FleetTask[] = []
    for (const task of [...parseTasks(mainRaw), ...parseTasks(iceboxRaw)]) {
      if (!task.id || seen.has(task.id)) continue
      seen.add(task.id)
      merged.push(task)
    }
    return merged
  }

  async fetchAsks(
    binPath: string,
    opts: { status?: string; board?: string; limit?: number } = {},
    signal?: AbortSignal
  ): Promise<FleetAsk[]> {
    const args = ['asks', '--status', opts.status ?? 'open', '--limit', String(opts.limit ?? 60)]
    if (opts.board) args.push('--board', opts.board)
    const raw = await this.runJson(binPath, args, { signal })
    return parseAsks(raw)
  }

  async fetchRuns(
    binPath: string,
    opts: { board?: string; taskId?: string; limit?: number } = {},
    signal?: AbortSignal
  ): Promise<FleetRun[]> {
    const args = ['runs', '--limit', String(opts.limit ?? 100)]
    if (opts.board) args.push('--board', opts.board)
    if (opts.taskId) args.push('--task', opts.taskId)
    const raw = await this.runJson(binPath, args, { signal })
    return parseRuns(raw)
  }

  async fetchRunLogs(
    binPath: string,
    runId: string,
    limit = 120,
    signal?: AbortSignal
  ): Promise<FleetRunLogEvent[]> {
    const raw = await this.runJson(binPath, ['logs', runId, '--limit', String(limit)], { signal })
    return parseRunLogs(raw)
  }

  async fetchTaskDetail(
    binPath: string,
    taskId: string,
    signal?: AbortSignal
  ): Promise<FleetTaskDetail | null> {
    const raw = await this.runJson(binPath, ['show', taskId], { signal })
    return parseTaskDetail(raw)
  }
}
