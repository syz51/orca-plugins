import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  BoardClient,
  DEFAULT_RUN_LOGS_LIMIT,
  computeStatusBar,
  detectBoardDevice,
  detectBoardUserAuthMode,
  detectBoardWebUrl,
  expandHome,
  isSurfaceConflictError,
  matchBoardForWorkspace,
  resolvePluginAgentId,
  truncateApprovalSaid,
  type BoardUserAuthMode,
  type CliRunner,
  type HttpJsonGetter
} from './board-cli'
import type { ActionResult, FleetSecretPrompt, FleetSnapshot, FleetStatePayload } from './protocol'

const EMPTY_SNAPSHOT: FleetSnapshot = {
  runs: [],
  asks: [],
  secrets: [],
  boards: [],
  feedbackBoard: null,
  activeTasks: [],
  leases: [],
  usage: null,
  devices: []
}

interface PluginSettings {
  boardBin: string
  boardUserHome: string
  boardWebUrl: string
  pollIntervalSec: number
  notifyOnNewAsk: boolean
  autoFollowWorkspace: boolean
}

const RUN_ID_RE = /^[a-zA-Z0-9:._-]+$/
const BOARD_SLUG_RE = /^[a-zA-Z0-9_-]+$/
const DEVICE_NAME_RE = /^[a-zA-Z0-9._-]+$/
const BOARD_ORDER_STORAGE_KEY = 'boardOrder'
const MAX_BOARD_ORDER_ITEMS = 500
const MAX_NOTIFIED_SECRET_IDS = 500
const SURFACE_CLI_TIMEOUT_MS = 85000
const DEFAULT_FOCUS_RETRY_DELAYS_MS = [250, 500]
const ACTIVE_MANAGED_RUN_STATES = new Set([
  'queued',
  'leased',
  'starting',
  'running',
  'waiting_external'
])

interface WorkspaceLike {
  id: string
  kind: string
  name: string
  project?: string | null
  path: string
  branch: string | null
  hostId: string | null
  status?: {
    state: string
    unread: boolean
    terminalCount: number
    lastActivityAt: number | null
  }
}

function isLocalHostId(hostId: string | null): boolean {
  return hostId === 'local' || hostId === null
}

function isHomeWorkspaceEntry(w: Pick<WorkspaceLike, 'name' | 'project' | 'path'>): boolean {
  return (
    w.path.endsWith('/orca/projects/Home') ||
    w.name === 'Home' ||
    w.name === 'My Workspace' ||
    w.project === 'Home'
  )
}

export function normalizeFsPath(inputPath: string): string {
  let resolved = inputPath.trim().replace(/\/+$/, '') || '/'
  try {
    if (existsSync(resolved)) {
      resolved = realpathSync(resolved).replace(/\/+$/, '') || '/'
    }
  } catch {
    // Fall back to lexical normalization when the path does not exist locally.
  }
  return resolved.replace(/^\/private(\/(?:var|tmp)(?:\/|$))/, '$1')
}

function matchesTaskBranch(branch: string | null | undefined, taskId: string): boolean {
  if (!branch) return false
  const b = branch.trim().toLowerCase()
  const id = taskId.toLowerCase()
  if (!b) return false
  return (
    b === id ||
    b.startsWith(`${id}-`) ||
    b === `task/${id}` ||
    b.startsWith(`task/${id}-`) ||
    b === `surface/${id}` ||
    b.startsWith(`surface/${id}-`) ||
    b.endsWith(`/${id}`) ||
    b.includes(`/${id}-`)
  )
}

function matchesTaskName(name: string | null | undefined, taskId: string): boolean {
  if (!name) return false
  const n = name.trim().toLowerCase()
  const id = taskId.toLowerCase()
  if (!n) return false
  return (
    n === id ||
    n.startsWith(`${id} `) ||
    n.startsWith(`${id}—`) ||
    n.startsWith(`${id}-`) ||
    n.startsWith(`${id}:`) ||
    n.startsWith(`${id}/`) ||
    n === `task-${id}` ||
    n.startsWith(`task-${id}-`) ||
    n === `surface-${id}` ||
    n.startsWith(`surface-${id}-`) ||
    matchesTaskBranch(n, taskId)
  )
}

function matchesTaskWorktreeBase(worktreePath: string | null | undefined, taskId: string): boolean {
  if (!worktreePath) return false
  const base = basename(worktreePath.replace(/\/+$/, '')).toLowerCase()
  const id = taskId.toLowerCase()
  if (!base) return false
  return (
    base === id ||
    base.startsWith(`${id}-`) ||
    base === `task-${id}` ||
    base.startsWith(`task-${id}-`) ||
    base === `surface-${id}` ||
    base.startsWith(`surface-${id}-`)
  )
}

function isActiveWorkspaceStatus(w: WorkspaceLike): boolean {
  const st = w.status?.state
  return st === 'working' || st === 'permission' || st === 'active' || (w.status?.terminalCount ?? 0) > 0
}

function rankWorkspaceMatch<T extends WorkspaceLike>(a: T, b: T, taskId: string): number {
  const aActive = isActiveWorkspaceStatus(a) ? 1 : 0
  const bActive = isActiveWorkspaceStatus(b) ? 1 : 0
  if (aActive !== bActive) return bActive - aActive

  const aLast = a.status?.lastActivityAt ?? 0
  const bLast = b.status?.lastActivityAt ?? 0
  if (aLast !== bLast) return bLast - aLast

  const aWt = a.kind === 'worktree' ? 1 : 0
  const bWt = b.kind === 'worktree' ? 1 : 0
  if (aWt !== bWt) return bWt - aWt

  const aBranch = matchesTaskBranch(a.branch, taskId) ? 1 : 0
  const bBranch = matchesTaskBranch(b.branch, taskId) ? 1 : 0
  if (aBranch !== bBranch) return bBranch - aBranch

  const aKey = (a.branch ?? a.name ?? '').toLowerCase()
  const bKey = (b.branch ?? b.name ?? '').toLowerCase()
  return bKey.localeCompare(aKey)
}

export function findWorkspaceForTask<T extends WorkspaceLike>(
  workspaces: readonly T[],
  taskId: string,
  hints: {
    worktreePath?: string | null
    branch?: string | null
    knownCwds?: readonly string[]
  } = {}
): T | undefined {
  const local = workspaces.filter((w) => isLocalHostId(w.hostId))
  if (local.length === 0) return undefined

  if (hints.worktreePath) {
    const targetPath = normalizeFsPath(hints.worktreePath)
    const exactPath = local.find((w) => normalizeFsPath(w.path) === targetPath)
    if (exactPath) return exactPath
  }

  if (hints.branch) {
    const targetBranch = hints.branch.trim().toLowerCase()
    if (targetBranch) {
      const exactBranch = local.find(
        (w) => (w.branch ?? '').trim().toLowerCase() === targetBranch
      )
      if (exactBranch) return exactBranch
    }
  }

  if (hints.knownCwds && hints.knownCwds.length > 0) {
    const cwdSet = new Set(hints.knownCwds.filter(Boolean).map((p) => normalizeFsPath(p)))
    const cwdMatches = local.filter((w) => {
      if (isHomeWorkspaceEntry(w)) return false
      if (!cwdSet.has(normalizeFsPath(w.path))) return false
      const br = (w.branch ?? '').trim().toLowerCase()
      if (w.kind === 'worktree' && (br === 'main' || br === 'master')) return false
      return true
    })
    if (cwdMatches.length > 0) {
      return [...cwdMatches].sort((a, b) => rankWorkspaceMatch(a, b, taskId))[0]
    }
  }

  const tokenMatches = local.filter(
    (w) =>
      !isHomeWorkspaceEntry(w) &&
      (matchesTaskBranch(w.branch, taskId) ||
        matchesTaskName(w.name, taskId) ||
        matchesTaskWorktreeBase(w.path, taskId))
  )
  if (tokenMatches.length === 0) return undefined
  return [...tokenMatches].sort((a, b) => rankWorkspaceMatch(a, b, taskId))[0]
}

function waitMs(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve()
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function createCallerAbortError(): Error {
  const err = new Error('Request cancelled')
  err.name = 'AbortError'
  return err
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(createCallerAbortError())
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(createCallerAbortError())
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (err) => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      }
    )
  })
}

function sanitizeStoredBoardOrder(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    if (!BOARD_SLUG_RE.test(item) || item === 'board-feedback' || seen.has(item)) continue
    seen.add(item)
    out.push(item)
    if (out.length >= MAX_BOARD_ORDER_ITEMS) break
  }
  return out
}

function validateBoardOrderInput(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_BOARD_ORDER_ITEMS) return null
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string' || !BOARD_SLUG_RE.test(item) || item === 'board-feedback') {
      return null
    }
    if (!seen.has(item)) {
      seen.add(item)
      out.push(item)
    }
  }
  return out
}

const DEFAULT_SETTINGS: PluginSettings = {
  boardBin: '~/.cargo/bin/board',
  boardUserHome: '~/.local/share/agent-board-user',
  boardWebUrl: '',
  pollIntervalSec: 8,
  notifyOnNewAsk: false,
  autoFollowWorkspace: false
}

const TOGGLE_DEBOUNCE_MS = 350

function extractErrorText(err: unknown): string {
  const parts: string[] = []
  if (err instanceof Error && err.message) parts.push(err.message)
  else if (err !== undefined && err !== null) parts.push(String(err))
  if (err && typeof err === 'object' && 'stderr' in err) {
    const stderr = (err as { stderr?: unknown }).stderr
    if (typeof stderr === 'string' && stderr.trim() && !parts.some((p) => p.includes(stderr.trim()))) {
      parts.push(stderr.trim())
    }
  }
  return parts.join('\n')
}

function isApproverOnlyError(err: unknown): boolean {
  return /approver tokens may only call approved-change endpoints/i.test(extractErrorText(err))
}

function isUnregisteredAgentError(err: unknown): boolean {
  return /is not registered/i.test(extractErrorText(err))
}

function isUserOnlyError(err: unknown): boolean {
  return /only the user may do this/i.test(extractErrorText(err))
}

function extractCrossDeviceOwner(err: unknown): string | null {
  const text = extractErrorText(err)
  const m =
    text.match(/\brun\s+\S+\s+belongs\s+to\s+device\s+([a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*)/i) ??
    text.match(
      /\bonly\s+the\s+user\s+or\s+device\s+([a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*)\s+may\s+(?:steer|cancel)\b/i
    )
  return m ? m[1] : null
}

function extractSurfaceCrossDeviceRequirement(err: unknown): {
  needsUser: boolean
  remoteDevice: string | null
} {
  const text = extractErrorText(err)
  const foreignRunMatch = text.match(
    /\bwhile\s+active\s+managed\s+run\s+\S+\s+belongs\s+to\s+device\s+([a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*)/i
  )
  if (foreignRunMatch) {
    return { needsUser: true, remoteDevice: foreignRunMatch[1] }
  }
  const foreignOwnerMatch = text.match(
    /\bcannot\s+take\s+over\s+doing\s+task\s+\S+\s+owned\s+by\s+\S+\s+on\s+device\s+([a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*)/i
  )
  if (foreignOwnerMatch) {
    return { needsUser: true, remoteDevice: foreignOwnerMatch[1] }
  }
  if (isUserOnlyError(err) || /\bauthenticate\s+with\s+a\s+`?--user`?\s+token\b/i.test(text)) {
    return { needsUser: true, remoteDevice: null }
  }
  return { needsUser: false, remoteDevice: null }
}

let activeStop: (() => void) | null = null

export function createWorker(
  opts: {
    runner?: CliRunner
    httpGet?: HttpJsonGetter
    home?: string
    disableTimer?: boolean
    now?: () => number
    focusRetryDelaysMs?: number[]
  } = {}
) {
  return function activateWorker(orca: OrcaWorkerApi): void {
    const home = opts.home ?? homedir()
    const now = opts.now ?? Date.now
    const focusRetryDelaysMs = opts.focusRetryDelaysMs ?? DEFAULT_FOCUS_RETRY_DELAYS_MS
    const client = new BoardClient(opts.runner, home, { httpGet: opts.httpGet })

    let settings: PluginSettings = { ...DEFAULT_SETTINGS }
    let snapshot: FleetSnapshot = EMPTY_SNAPSHOT
    let updatedAt = 0
    let lastError: string | null = null
    let consecutiveFailures = 0
    let focusedBoard: string | null = null
    let boardOrder: string[] = []
    let boardOrderWriteChain: Promise<void> = Promise.resolve()
    let boardOrderSeq = 0
    let lastNonFleetWorkspaceId: string | null = null
    let lastToggleAt = -TOGGLE_DEBOUNCE_MS
    let seenAskIds: Set<number> | null = null
    const notifiedSecretIds = new Set<string>()
    let secretsFallbackLoggedKey: string | null = null
    let pollTimer: ReturnType<typeof setInterval> | null = null
    let inFlight: Promise<FleetStatePayload> | null = null
    let activePollController: AbortController | null = null
    let pendingFreshRefresh: Promise<FleetStatePayload> | null = null
    let settingsReloading = false
    let settingsReloadDeferred: {
      promise: Promise<FleetStatePayload>
      resolve: (value: FleetStatePayload) => void
    } | null = null
    let settingsSeq = 0
    let workspaceSyncSeq = 0
    let registeredAgentId: string | null = null
    let registerInFlight: Promise<void> | null = null
    let authGeneration = 0
    const detectedApproverHomes = new Set<string>()
    let disposed = false

    const resolveWebUrl = (): string | null => {
      const explicit = settings.boardWebUrl.trim().replace(/\/+$/, '')
      if (explicit && /^https?:\/\//i.test(explicit)) return explicit
      return detectBoardWebUrl(home)
    }

    const resolveAnswerAuthMode = (): BoardUserAuthMode => {
      const detected = detectBoardUserAuthMode(settings.boardUserHome, home)
      if (detected === 'user') {
        const resolved = expandHome(settings.boardUserHome, home)
        if (resolved && detectedApproverHomes.has(resolved)) return 'approver'
      }
      return detected
    }

    const getPluginAgentId = (): string => resolvePluginAgentId(home)

    const ensurePluginAgentRegistered = async (
      agentId: string,
      signal?: AbortSignal
    ): Promise<void> => {
      if (registeredAgentId === agentId) return
      if (signal?.aborted) throw new Error('Aborted')
      if (!registerInFlight) {
        const gen = authGeneration
        registerInFlight = client
          .runJson(settings.boardBin, ['leases', '--mine', '--agent', agentId, '--register'], {
            isolateAgentEnv: true
          })
          .then(() => {
            if (authGeneration === gen) {
              registeredAgentId = agentId
            }
          })
          .finally(() => {
            registerInFlight = null
          })
      }
      await registerInFlight
      if (signal?.aborted) throw new Error('Aborted')
    }

    const buildState = (): FleetStatePayload => ({
      snapshot,
      focusedBoard,
      webUrl: resolveWebUrl(),
      updatedAt,
      error: lastError,
      canAnswerAsks: resolveAnswerAuthMode() !== 'none',
      autoFollowWorkspace: settings.autoFollowWorkspace,
      boardOrder: [...boardOrder]
    })

    const loadBoardOrder = async (): Promise<void> => {
      try {
        const raw = await orca.storage.get(BOARD_ORDER_STORAGE_KEY)
        boardOrder = sanitizeStoredBoardOrder(raw)
      } catch {
        boardOrder = []
      }
    }

    const loadSettings = async (): Promise<void> => {
      const seq = ++settingsSeq
      try {
        const raw = await orca.settings.get()
        if (seq !== settingsSeq || disposed) return
        settings = {
          boardBin:
            typeof raw.boardBin === 'string' && raw.boardBin.trim()
              ? raw.boardBin
              : DEFAULT_SETTINGS.boardBin,
          boardUserHome:
            typeof raw.boardUserHome === 'string' ? raw.boardUserHome : DEFAULT_SETTINGS.boardUserHome,
          boardWebUrl: typeof raw.boardWebUrl === 'string' ? raw.boardWebUrl : DEFAULT_SETTINGS.boardWebUrl,
          pollIntervalSec:
            typeof raw.pollIntervalSec === 'number' &&
            raw.pollIntervalSec >= 3 &&
            raw.pollIntervalSec <= 60
              ? Math.floor(raw.pollIntervalSec)
              : DEFAULT_SETTINGS.pollIntervalSec,
          notifyOnNewAsk: Boolean(raw.notifyOnNewAsk),
          autoFollowWorkspace: Boolean(raw.autoFollowWorkspace)
        }
      } catch {
        if (seq !== settingsSeq || disposed) return
        settings = { ...DEFAULT_SETTINGS }
      }
    }

    const findHomeWorkspace = <
      T extends {
        id: string
        kind: string
        name: string
        project?: string | null
        path: string
        hostId: string | null
      }
    >(
      workspaces: readonly T[]
    ): T | undefined => {
      return (
        workspaces.find((w) => isLocalHostId(w.hostId) && isHomeWorkspaceEntry(w)) ??
        workspaces.find((w) => isLocalHostId(w.hostId) && w.kind === 'folder')
      )
    }

    const rememberPreviousWorkspace = async (
      workspaceId: string | undefined,
      homeId: string | undefined
    ): Promise<void> => {
      if (!workspaceId || !homeId || workspaceId === homeId) return
      if (lastNonFleetWorkspaceId === workspaceId) return
      lastNonFleetWorkspaceId = workspaceId
      await orca.storage.set('lastNonFleetWorkspaceId', workspaceId).catch(() => undefined)
    }

    const syncFocusedWorkspace = async (): Promise<boolean> => {
      const seq = ++workspaceSyncSeq
      try {
        const ctx = await orca.host.call('workspace.readContext')
        if (disposed || seq !== workspaceSyncSeq) return false
        if (!ctx) {
          focusedBoard = null
          return true
        }
        const wsList = await orca.host
          .call('workspace.list')
          .catch(() => ({ workspaces: [], truncated: false }))
        if (disposed || seq !== workspaceSyncSeq) return false
        const homeWs = findHomeWorkspace(wsList.workspaces)
        await rememberPreviousWorkspace(ctx.workspaceId, homeWs?.id)
        if (disposed || seq !== workspaceSyncSeq) return false
        const matchedWs = ctx.workspaceId
          ? wsList.workspaces.find((w) => w.id === ctx.workspaceId)
          : undefined
        focusedBoard = matchBoardForWorkspace(
          matchedWs?.path,
          matchedWs?.project ?? ctx.displayName,
          snapshot.boards
        )
        return true
      } catch {
        // Ignore transient workspace read errors
        return false
      }
    }

    const updateStatusBar = async (): Promise<void> => {
      if (disposed) return
      const bar = computeStatusBar(updatedAt > 0 ? snapshot : null, lastError, Date.now(), {
        consecutiveFailures
      })
      await Promise.all([
        orca.host.call('statusBar.update', { id: 'fleet', ...bar.fleet }).catch(() => undefined),
        orca.host.call('statusBar.update', { id: 'quota', ...bar.quota }).catch(() => undefined)
      ])
    }

    const pollPendingSecrets = async (signal?: AbortSignal): Promise<FleetSecretPrompt[]> => {
      if (resolveAnswerAuthMode() !== 'user') return []
      const userHome = expandHome(settings.boardUserHome, home)
      if (!userHome) return []
      const gen = authGeneration
      try {
        const items = await client.fetchSecrets(settings.boardBin, {
          boardHome: userHome,
          signal
        })
        secretsFallbackLoggedKey = null
        return items
      } catch (err) {
        if (signal?.aborted || disposed) return []
        if (isApproverOnlyError(err) && authGeneration === gen) {
          detectedApproverHomes.add(userHome)
        }
        const fallbackKey = `${settings.boardBin}|${userHome}`
        if (secretsFallbackLoggedKey !== fallbackKey) {
          secretsFallbackLoggedKey = fallbackKey
          orca.log(`secrets poll unavailable, falling back to empty: ${extractErrorText(err)}`)
        }
        return []
      }
    }

    const runSinglePoll = (): Promise<FleetStatePayload> => {
      if (disposed) return Promise.resolve(buildState())
      const controller = new AbortController()
      activePollController = controller
      let pollPromise: Promise<FleetStatePayload> | null = null
      pollPromise = (async () => {
        let shouldPublish = true
        try {
          try {
            const [baseSnapshot, secrets] = await Promise.all([
              client.fetchSnapshot(settings.boardBin, controller.signal),
              pollPendingSecrets(controller.signal)
            ])
            if (disposed || controller.signal.aborted) {
              shouldPublish = false
            } else {
              const next: FleetSnapshot = { ...baseSnapshot, secrets }
              const prevAsks = seenAskIds
              snapshot = next
              updatedAt = Date.now()
              lastError = null
              consecutiveFailures = 0
              seenAskIds = new Set(next.asks.map((a) => a.id))

              const newSecrets = next.secrets.filter((s) => !notifiedSecretIds.has(s.requestId))
              for (const s of newSecrets) {
                notifiedSecretIds.add(s.requestId)
              }
              while (notifiedSecretIds.size > MAX_NOTIFIED_SECRET_IDS) {
                const oldest = notifiedSecretIds.values().next().value
                if (oldest === undefined) break
                notifiedSecretIds.delete(oldest)
              }
              if (newSecrets.length > 0 && !disposed) {
                const first = newSecrets[0]
                const summary = first.label || first.requestId
                const title =
                  newSecrets.length === 1
                    ? `Secret requested (${first.device})`
                    : `${newSecrets.length} secrets requested`
                const detail = first.reason ? `${summary} — ${first.reason}` : summary
                const body = (
                  newSecrets.length === 1
                    ? `${detail} · Open Agent Fleet to submit securely.`
                    : `${summary} (${first.device}) + ${newSecrets.length - 1} more · Open Agent Fleet.`
                ).slice(0, 180)
                void orca.host
                  .call('notifications.show', { title, body })
                  .catch(() => undefined)
              }

              if (settings.notifyOnNewAsk && prevAsks && !disposed) {
                const added = next.asks.filter((a) => !prevAsks.has(a.id))
                if (added.length > 0) {
                  const first = added[0]
                  void orca.host
                    .call('notifications.show', {
                      title: `Board ask #${first.id} (${first.board})`,
                      body: first.question.slice(0, 140)
                    })
                    .catch(() => undefined)
                }
              }
              await syncFocusedWorkspace()
              if (disposed || controller.signal.aborted) {
                shouldPublish = false
              }
            }
          } catch (err) {
            if (disposed || controller.signal.aborted) {
              shouldPublish = false
            } else {
              consecutiveFailures += 1
              lastError = err instanceof Error ? err.message : String(err)
              orca.log(`refresh failed (${consecutiveFailures}): ${lastError}`)
            }
          }

          if (!shouldPublish || disposed || controller.signal.aborted) {
            return buildState()
          }
          await updateStatusBar()
          if (disposed || controller.signal.aborted) {
            return buildState()
          }
          const payload = buildState()
          orca.panels.post('fleet.updated', payload)
          return payload
        } finally {
          if (activePollController === controller) {
            activePollController = null
          }
          if (inFlight === pollPromise) {
            inFlight = null
          }
        }
      })()
      inFlight = pollPromise
      return pollPromise
    }

    const refresh = (
      refreshOpts: { fresh?: boolean; signal?: AbortSignal } = {}
    ): Promise<FleetStatePayload> => {
      const { fresh = false, signal } = refreshOpts
      if (signal?.aborted) {
        return Promise.reject(createCallerAbortError())
      }
      if (disposed) {
        return Promise.resolve(buildState())
      }
      if (settingsReloading && settingsReloadDeferred) {
        return raceWithAbort(settingsReloadDeferred.promise, signal)
      }

      let target: Promise<FleetStatePayload>
      if (fresh) {
        if (pendingFreshRefresh) {
          target = pendingFreshRefresh
        } else if (inFlight) {
          const prev = inFlight
          const queued = prev.then(() => {
            if (pendingFreshRefresh === queued) {
              pendingFreshRefresh = null
            }
            if (disposed) {
              return buildState()
            }
            if (settingsReloading && settingsReloadDeferred) {
              return settingsReloadDeferred.promise
            }
            return runSinglePoll()
          })
          pendingFreshRefresh = queued
          target = queued
        } else {
          target = runSinglePoll()
        }
      } else if (inFlight) {
        target = inFlight
      } else if (pendingFreshRefresh) {
        target = pendingFreshRefresh
      } else {
        target = runSinglePoll()
      }

      return raceWithAbort(target, signal)
    }

    const openHomeDashboard = async (
      homeWs: { id: string; path: string } | undefined,
      scope?: string
    ): Promise<ActionResult> => {
      if (!homeWs) {
        return {
          ok: false,
          message: 'No Home workspace found. Use tab bar + → Agent Fleet Dashboard in any workspace.'
        }
      }

      try {
        const fleetFile = join(homeWs.path, 'Agent Fleet.fleet')
        if (!existsSync(homeWs.path)) mkdirSync(homeWs.path, { recursive: true })
        if (!existsSync(fleetFile)) {
          writeFileSync(fleetFile, JSON.stringify({ scope: 'all' }) + '\n', 'utf8')
        }

        if (scope) {
          await orca.storage.set('requestedScope', scope).catch(() => undefined)
        } else {
          await orca.storage.delete('requestedScope').catch(() => undefined)
        }

        await orca.host.call('workspace.open', { workspaceId: homeWs.id })
        await orca.host.call('editor.open', {
          workspaceId: homeWs.id,
          path: 'Agent Fleet.fleet'
        })
        if (scope) {
          orca.panels.post('fleet.focusScope', { scope, surface: 'dashboard' })
        }
        return { ok: true, message: 'Opened Agent Fleet Dashboard' }
      } catch (err) {
        if (scope) {
          await orca.storage.delete('requestedScope').catch(() => undefined)
        }
        const msg = err instanceof Error ? err.message : String(err)
        return {
          ok: false,
          message: `Open via tab bar + → Agent Fleet Dashboard (${msg})`
        }
      }
    }

    const openDashboardTab = async (scope?: string): Promise<ActionResult> => {
      try {
        const [ctx, { workspaces }] = await Promise.all([
          orca.host.call('workspace.readContext').catch(() => null),
          orca.host.call('workspace.list')
        ])
        const homeWs = findHomeWorkspace(workspaces)
        await rememberPreviousWorkspace(ctx?.workspaceId, homeWs?.id)
        return await openHomeDashboard(homeWs, scope)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        return {
          ok: false,
          message: `Open via tab bar + → Agent Fleet Dashboard (${msg})`
        }
      }
    }

    const toggleDashboard = async (): Promise<ActionResult> => {
      const nowMs = now()
      if (nowMs - lastToggleAt < TOGGLE_DEBOUNCE_MS) {
        return { ok: true, message: 'Agent Fleet' }
      }
      lastToggleAt = nowMs

      try {
        const [ctx, { workspaces }] = await Promise.all([
          orca.host.call('workspace.readContext').catch(() => null),
          orca.host.call('workspace.list')
        ])
        const homeWs = findHomeWorkspace(workspaces)

        if (homeWs && ctx?.workspaceId === homeWs.id) {
          let targetId = lastNonFleetWorkspaceId
          if (!targetId) {
            const stored = await orca.storage.get('lastNonFleetWorkspaceId').catch(() => null)
            if (typeof stored === 'string' && stored) targetId = stored
          }
          if (targetId && targetId !== homeWs.id && workspaces.some((w) => w.id === targetId)) {
            try {
              await orca.host.call('workspace.open', { workspaceId: targetId })
              return { ok: true, message: 'Returned to previous workspace' }
            } catch {
              // Fall through to workspace history back
            }
          }
          await orca.host.call('commands.run', { action: 'worktree.history.back' })
          return { ok: true, message: 'Returned to previous workspace' }
        }

        await rememberPreviousWorkspace(ctx?.workspaceId, homeWs?.id)
        return await openHomeDashboard(homeWs)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        return { ok: false, message: `Could not toggle Agent Fleet (${msg})` }
      }
    }

    const ensureSettingsReloadDeferred = (): {
      promise: Promise<FleetStatePayload>
      resolve: (value: FleetStatePayload) => void
    } => {
      if (!settingsReloadDeferred) {
        let resolve!: (value: FleetStatePayload) => void
        const promise = new Promise<FleetStatePayload>((r) => {
          resolve = r
        })
        settingsReloadDeferred = { promise, resolve }
      }
      return settingsReloadDeferred
    }

    const stopTimer = (): void => {
      if (pollTimer) {
        clearInterval(pollTimer)
        pollTimer = null
      }
    }

    const restartTimer = (): void => {
      stopTimer()
      if (opts.disableTimer || disposed) return
      pollTimer = setInterval(() => {
        if (!disposed && !settingsReloading) void refresh()
      }, settings.pollIntervalSec * 1000)
    }

    const initPromise = Promise.all([loadSettings(), loadBoardOrder()]).then(() => undefined)

    orca.panels.handle('fleet.snapshot', async (input, { signal }) => {
      await raceWithAbort(initPromise, signal)
      if (input?.force || updatedAt === 0) {
        return refresh({ fresh: Boolean(input?.force), signal })
      }
      return buildState()
    })

    orca.panels.handle('fleet.refresh', async (_input, { signal }) => {
      await raceWithAbort(initPromise, signal)
      return refresh({ fresh: true, signal })
    })

    orca.panels.handle('fleet.boardDetail', async ({ board }, { signal }) => {
      await initPromise
      if (!board || !/^[a-zA-Z0-9_-]+$/.test(board)) {
        return {
          board: board ?? '',
          tasks: [],
          iceboxTasks: [],
          recentDone: [],
          recentDropped: [],
          error: 'Invalid board slug'
        }
      }
      try {
        const detail = await client.fetchBoardDetail(settings.boardBin, board, signal)
        return { board, ...detail, error: null }
      } catch (err) {
        return {
          board,
          tasks: [],
          iceboxTasks: [],
          recentDone: [],
          recentDropped: [],
          error: err instanceof Error ? err.message : String(err)
        }
      }
    })

    orca.panels.handle('fleet.search', async ({ query, board, includeIcebox }, { signal }) => {
      await initPromise
      const trimmed = query?.trim() ?? ''
      if (!trimmed) {
        return { query: '', board: board ?? null, tasks: [], error: null }
      }
      if (board && !/^[a-zA-Z0-9_-]+$/.test(board)) {
        return { query: trimmed, board, tasks: [], error: 'Invalid board slug' }
      }
      try {
        const tasks = await client.searchTasks(
          settings.boardBin,
          { query: trimmed, board, includeIcebox },
          signal
        )
        return { query: trimmed, board: board ?? null, tasks, error: null }
      } catch (err) {
        return {
          query: trimmed,
          board: board ?? null,
          tasks: [],
          error: err instanceof Error ? err.message : String(err)
        }
      }
    })

    orca.panels.handle('fleet.asks', async ({ status, board, limit }, { signal }) => {
      await initPromise
      const safeStatus =
        status === 'answered' || status === 'withdrawn' || status === 'all' ? status : 'open'
      if (board && !/^[a-zA-Z0-9_-]+$/.test(board)) {
        return { status: safeStatus, board, asks: [], error: 'Invalid board slug' }
      }
      try {
        const asks = await client.fetchAsks(
          settings.boardBin,
          { status: safeStatus, board, limit },
          signal
        )
        return { status: safeStatus, board: board ?? null, asks, error: null }
      } catch (err) {
        return {
          status: safeStatus,
          board: board ?? null,
          asks: [],
          error: err instanceof Error ? err.message : String(err)
        }
      }
    })

    orca.panels.handle('fleet.runs', async ({ board, taskId, limit }, { signal }) => {
      await initPromise
      if (board && !/^[a-zA-Z0-9_-]+$/.test(board)) {
        return { runs: [], error: 'Invalid board slug' }
      }
      if (taskId && !/^[a-zA-Z0-9_-]+$/.test(taskId)) {
        return { runs: [], error: 'Invalid task ID' }
      }
      try {
        const runs = await client.fetchRuns(settings.boardBin, { board, taskId, limit }, signal)
        return { runs, error: null }
      } catch (err) {
        return { runs: [], error: err instanceof Error ? err.message : String(err) }
      }
    })

    orca.panels.handle('fleet.runLogs', async ({ runId, limit }, { signal }) => {
      await initPromise
      if (!runId || !RUN_ID_RE.test(runId)) {
        return { runId: runId ?? '', events: [], error: 'Invalid run ID' }
      }
      try {
        const events = await client.fetchRunLogs(
          settings.boardBin,
          runId,
          limit ?? DEFAULT_RUN_LOGS_LIMIT,
          signal
        )
        return { runId, events, error: null }
      } catch (err) {
        return {
          runId,
          events: [],
          error: err instanceof Error ? err.message : String(err)
        }
      }
    })

    orca.panels.handle('fleet.taskDetail', async ({ taskId }, { signal }) => {
      await initPromise
      if (!taskId || !/^[a-zA-Z0-9_-]+$/.test(taskId)) {
        return { taskId: taskId ?? '', detail: null, error: 'Invalid task ID' }
      }
      try {
        const detail = await client.fetchTaskDetail(settings.boardBin, taskId, signal)
        if (!detail) return { taskId, detail: null, error: `Task ${taskId} not found` }
        return { taskId, detail, error: null }
      } catch (err) {
        return {
          taskId,
          detail: null,
          error: err instanceof Error ? err.message : String(err)
        }
      }
    })

    orca.panels.handle('fleet.addNote', async ({ taskId, text }, { signal }) => {
      await initPromise
      const trimmed = text?.trim() ?? ''
      if (!taskId || !/^[a-zA-Z0-9_-]+$/.test(taskId) || !trimmed) {
        return { ok: false, message: 'Task ID and note text are required' }
      }
      const agentId = getPluginAgentId()
      const gen = authGeneration
      try {
        await client.runJson(settings.boardBin, ['note', '--agent', agentId, '--register'], {
          isolateAgentEnv: true,
          positionalArgs: [taskId, trimmed],
          signal
        })
        if (authGeneration === gen) {
          registeredAgentId = agentId
        }
        return { ok: true, message: `Added note to ${taskId}` }
      } catch (err) {
        return { ok: false, message: err instanceof Error ? err.message : String(err) }
      }
    })

    const collectTaskCwds = (
      runs: typeof snapshot.runs,
      taskId: string,
      localDevice: string | null,
      interactiveOnly: boolean
    ): string[] => {
      const cwds: string[] = []
      for (const run of runs) {
        if (run.taskId !== taskId || !run.cwd) continue
        if (localDevice && run.device && run.device !== localDevice) continue
        if (interactiveOnly) {
          const isInteractive =
            run.origin === 'interactive' ||
            run.runner === 'orca' ||
            Boolean(run.attachHint && run.attachHint.toLowerCase().includes('orca'))
          if (!isInteractive) continue
        }
        if (!cwds.includes(run.cwd)) cwds.push(run.cwd)
      }
      return cwds
    }

    const tryFocusWorkspaceForTask = async (
      taskId: string,
      hints: {
        worktreePath?: string | null
        branch?: string | null
        knownCwds?: readonly string[]
      },
      retryDelays: readonly number[],
      signal?: AbortSignal
    ): Promise<WorkspaceLike | null> => {
      const attempts = [0, ...retryDelays]
      for (let i = 0; i < attempts.length; i += 1) {
        if (attempts[i] > 0) {
          await waitMs(attempts[i], signal)
          if (signal?.aborted) return null
        }
        const wsList = await orca.host
          .call('workspace.list')
          .catch(() => ({ workspaces: [], truncated: false }))
        const match = findWorkspaceForTask(wsList.workspaces, taskId, hints)
        if (!match) continue
        try {
          await orca.host.call('workspace.open', { workspaceId: match.id })
          return match
        } catch (openErr) {
          orca.log(
            `workspace.open failed for ${match.id}: ${openErr instanceof Error ? openErr.message : String(openErr)}`
          )
          return null
        }
      }
      return null
    }

    const formatCrossDeviceSurfaceError = (
      taskId: string,
      remoteDevice: string | null,
      targetingRemoteDevice: boolean,
      authModeOverride?: BoardUserAuthMode
    ): string => {
      const webUrl = resolveWebUrl()
      const authMode = authModeOverride ?? resolveAnswerAuthMode()
      const configuredUserHome = settings.boardUserHome.trim()
      const userHomeLabel = configuredUserHome
        ? `boardUserHome (${configuredUserHome})`
        : 'boardUserHome'
      const targetPhrase = remoteDevice
        ? targetingRemoteDevice
          ? `surface ${taskId} on ${remoteDevice}`
          : `surface ${taskId} (active on ${remoteDevice})`
        : `surface ${taskId}`
      const prefix =
        authMode === 'approver'
          ? `Cannot ${targetPhrase}: ${userHomeLabel} has a scoped --approver token, and cross-device surfacing requires a --user token.`
          : `Cannot ${targetPhrase}: cross-device surfacing requires a --user token in ${userHomeLabel}.`
      if (webUrl) {
        return remoteDevice
          ? `${prefix} Use Board Web UI (${webUrl}/tasks/${taskId}) or surface from ${remoteDevice}.`
          : `${prefix} Use Board Web UI (${webUrl}/tasks/${taskId}).`
      }
      return remoteDevice
        ? `${prefix} Surface from ${remoteDevice} or use the Board Web UI.`
        : `${prefix} Use the Board Web UI.`
    }

    orca.panels.handle('fleet.surface', async ({ taskId, askId, device }, { signal }) => {
      await initPromise
      if (!taskId || !/^[a-zA-Z0-9_-]+$/.test(taskId)) {
        return { ok: false, message: 'Invalid task ID' }
      }
      const explicitDevice = typeof device === 'string' ? device.trim() : ''
      if (explicitDevice && !DEVICE_NAME_RE.test(explicitDevice)) {
        return { ok: false, message: 'Invalid device name' }
      }

      const gen = authGeneration
      const userHome = expandHome(settings.boardUserHome, home)
      const authMode = resolveAnswerAuthMode()
      const localDevice = detectBoardDevice(home)
      const targetDevice = explicitDevice || localDevice
      const targetingLocal =
        !explicitDevice || (localDevice !== null && explicitDevice === localDevice)

      if (targetingLocal) {
        const knownCwds = collectTaskCwds(snapshot.runs, taskId, localDevice, true)
        const existing = await tryFocusWorkspaceForTask(taskId, { knownCwds }, [], signal)
        if (existing) {
          return {
            ok: true,
            message: `Opened existing chat for ${taskId}`,
            detail: {
              reused: true,
              focused: true,
              workspaceId: existing.id,
              worktree: existing.path,
              branch: existing.branch
            }
          }
        }
      }

      const args = ['task', 'surface', taskId]
      if (typeof askId === 'number' && Number.isInteger(askId) && askId > 0) {
        args.push('--ask-id', String(askId))
      }
      if (targetDevice) {
        args.push('--device', targetDevice)
      }

      const remoteManagedRun = localDevice
        ? snapshot.runs.find(
            (r) =>
              r.taskId === taskId &&
              r.origin === 'managed' &&
              ACTIVE_MANAGED_RUN_STATES.has(r.state) &&
              Boolean(r.device && r.device !== 'unknown' && r.device !== localDevice)
          )
        : undefined
      const proactiveRemoteDevice = !targetingLocal
        ? explicitDevice
        : (remoteManagedRun?.device ?? null)
      const isKnownCrossDevice = Boolean(proactiveRemoteDevice)

      const execDefault = () =>
        client.runJson(settings.boardBin, args, {
          isolateAgentEnv: true,
          timeoutMs: SURFACE_CLI_TIMEOUT_MS,
          signal
        }) as Promise<Record<string, unknown> | null>

      const execUser = () =>
        client.runJson(settings.boardBin, args, {
          boardHome: userHome,
          isolateAgentEnv: true,
          timeoutMs: SURFACE_CLI_TIMEOUT_MS,
          signal
        }) as Promise<Record<string, unknown> | null>

      const finishSurface = async (out: Record<string, unknown> | null): Promise<ActionResult> => {
        void refresh({ fresh: true })

        const hostKind = typeof out?.host_kind === 'string' ? out.host_kind : 'Orca'
        const surfacedDevice = typeof out?.device === 'string' ? out.device : targetDevice
        const shouldFocusLocal =
          targetingLocal && (!surfacedDevice || !localDevice || surfacedDevice === localDevice)

        if (shouldFocusLocal) {
          const worktreePath =
            typeof out?.worktree === 'string'
              ? out.worktree
              : typeof out?.cwd === 'string'
                ? out.cwd
                : null
          const branch = typeof out?.branch === 'string' ? out.branch : null
          const retries = worktreePath || branch ? focusRetryDelaysMs : []
          const focused = await tryFocusWorkspaceForTask(
            taskId,
            { worktreePath, branch },
            retries,
            signal
          )
          if (focused) {
            return {
              ok: true,
              message: `Opened ${taskId} in ${hostKind}`,
              detail: {
                ...(out ?? {}),
                workspaceId: focused.id,
                focused: true
              }
            }
          }
        }

        return {
          ok: true,
          message:
            !shouldFocusLocal && surfacedDevice
              ? `Surfaced ${taskId} on ${surfacedDevice} (${hostKind})`
              : `Surfaced ${taskId} in ${hostKind}`,
          detail: out ? { ...out, focused: false } : undefined
        }
      }

      try {
        if (isKnownCrossDevice && authMode === 'user' && userHome) {
          try {
            const out = await execUser()
            return await finishSurface(out)
          } catch (err) {
            if (isApproverOnlyError(err)) {
              if (authGeneration === gen) detectedApproverHomes.add(userHome)
              const out = await execDefault()
              return await finishSurface(out)
            }
            throw err
          }
        }

        try {
          const out = await execDefault()
          return await finishSurface(out)
        } catch (err) {
          const req = extractSurfaceCrossDeviceRequirement(err)
          if (req.needsUser && authMode === 'user' && userHome) {
            try {
              const out = await execUser()
              return await finishSurface(out)
            } catch (userErr) {
              if (isApproverOnlyError(userErr)) {
                if (authGeneration === gen) detectedApproverHomes.add(userHome)
                return {
                  ok: false,
                  message: formatCrossDeviceSurfaceError(
                    taskId,
                    req.remoteDevice ?? proactiveRemoteDevice,
                    !targetingLocal,
                    'approver'
                  )
                }
              }
              throw userErr
            }
          }
          throw err
        }
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err)
        const conflictDeviceMatch = errMsg.match(
          /\b(?:in|to)\s+interactive\s+session\s+[^\n]+?\bon\s+([a-zA-Z0-9._-]+)\b/i
        )
        const conflictOnOtherDevice = Boolean(
          conflictDeviceMatch && localDevice && conflictDeviceMatch[1] !== localDevice
        )
        if (targetingLocal && !conflictOnOtherDevice && isSurfaceConflictError(err)) {
          const freshRuns = await client
            .fetchRuns(settings.boardBin, { taskId, limit: 10 }, signal)
            .catch(() => snapshot.runs)
          const knownCwds = collectTaskCwds(freshRuns, taskId, localDevice, false)
          const existing = await tryFocusWorkspaceForTask(taskId, { knownCwds }, [], signal)
          if (existing) {
            void refresh({ fresh: true })
            return {
              ok: true,
              message: `Opened existing chat for ${taskId}`,
              detail: {
                reused: true,
                conflictRecovered: true,
                focused: true,
                workspaceId: existing.id,
                worktree: existing.path,
                branch: existing.branch
              }
            }
          }
        }
        const req = extractSurfaceCrossDeviceRequirement(err)
        if (req.needsUser) {
          return {
            ok: false,
            message: formatCrossDeviceSurfaceError(
              taskId,
              req.remoteDevice ?? proactiveRemoteDevice,
              !targetingLocal
            )
          }
        }
        return { ok: false, message: errMsg }
      }
    })

    const formatCrossDeviceRunControlError = (
      action: 'steer' | 'cancel',
      runId: string,
      ownerDevice: string
    ): string => {
      const webUrl = resolveWebUrl()
      const authMode = resolveAnswerAuthMode()
      const userHomeLabel = settings.boardUserHome.trim() || 'boardUserHome'
      const prefix =
        authMode === 'approver'
          ? `Cannot ${action} ${runId} on ${ownerDevice}: ${userHomeLabel} has a scoped --approver token, and cross-device ${action} requires a --user token.`
          : `Cannot ${action} ${runId} on ${ownerDevice}: cross-device ${action} requires a --user token in ${userHomeLabel}.`
      if (webUrl) {
        return `${prefix} Use Board Web UI (${webUrl}/runs/${runId}) or ${action} from ${ownerDevice}.`
      }
      return `${prefix} ${action === 'steer' ? 'Steer' : 'Cancel'} from ${ownerDevice} or use the Board Web UI.`
    }

    const runControlCommand = async (
      action: 'steer' | 'cancel',
      runId: string,
      args: string[],
      positionalArgs: string[],
      signal?: AbortSignal
    ): Promise<ActionResult> => {
      const gen = authGeneration
      const userHome = expandHome(settings.boardUserHome, home)
      const authMode = resolveAnswerAuthMode()
      const localDevice = detectBoardDevice(home)
      const knownRun = snapshot.runs.find((r) => r.id === runId)
      const knownRunDevice =
        knownRun?.device && knownRun.device !== 'unknown' ? knownRun.device : null
      const isKnownRemote = Boolean(localDevice && knownRunDevice && knownRunDevice !== localDevice)

      const execDefault = () =>
        client.runJson(settings.boardBin, args, {
          isolateAgentEnv: true,
          positionalArgs,
          signal
        }) as Promise<Record<string, unknown> | null>

      const execUser = () =>
        client.runJson(settings.boardBin, args, {
          boardHome: userHome,
          isolateAgentEnv: true,
          positionalArgs,
          signal
        }) as Promise<Record<string, unknown> | null>

      const okResult = (out: Record<string, unknown> | null): ActionResult => {
        void refresh({ fresh: true })
        return {
          ok: true,
          message: action === 'steer' ? `Sent steer to ${runId}` : `Cancelled ${runId}`,
          detail: out ?? undefined
        }
      }

      try {
        if (isKnownRemote && authMode === 'user' && userHome) {
          try {
            const out = await execUser()
            return okResult(out)
          } catch (err) {
            if (isApproverOnlyError(err)) {
              if (authGeneration === gen) detectedApproverHomes.add(userHome)
              const out = await execDefault()
              return okResult(out)
            }
            throw err
          }
        }

        try {
          const out = await execDefault()
          return okResult(out)
        } catch (err) {
          const ownerDevice = extractCrossDeviceOwner(err)
          if (ownerDevice && authMode === 'user' && userHome) {
            try {
              const out = await execUser()
              return okResult(out)
            } catch (userErr) {
              if (isApproverOnlyError(userErr)) {
                if (authGeneration === gen) detectedApproverHomes.add(userHome)
                return {
                  ok: false,
                  message: formatCrossDeviceRunControlError(action, runId, ownerDevice)
                }
              }
              throw userErr
            }
          }
          throw err
        }
      } catch (err) {
        const ownerDevice = extractCrossDeviceOwner(err)
        if (ownerDevice) {
          return {
            ok: false,
            message: formatCrossDeviceRunControlError(action, runId, ownerDevice)
          }
        }
        return { ok: false, message: err instanceof Error ? err.message : String(err) }
      }
    }

    orca.panels.handle('fleet.steer', async ({ runId, message }, { signal }) => {
      await initPromise
      const trimmed = message?.trim() ?? ''
      if (!runId || !trimmed) return { ok: false, message: 'Run ID and message are required' }
      if (!RUN_ID_RE.test(runId)) return { ok: false, message: 'Invalid run ID' }
      return runControlCommand('steer', runId, ['steer'], [runId, trimmed], signal)
    })

    orca.panels.handle('fleet.cancel', async ({ runId, reason }, { signal }) => {
      await initPromise
      if (!runId) return { ok: false, message: 'Run ID is required' }
      if (!RUN_ID_RE.test(runId)) return { ok: false, message: 'Invalid run ID' }
      const args = ['cancel']
      const trimmedReason = reason?.trim()
      if (trimmedReason) args.push(`--reason=${trimmedReason}`)
      return runControlCommand('cancel', runId, args, [runId], signal)
    })

    const answerAskWithApprover = async (
      askId: number,
      trimmed: string,
      userHome: string,
      signal?: AbortSignal
    ): Promise<Record<string, unknown> | null> => {
      const agentId = getPluginAgentId()
      const said = truncateApprovalSaid(trimmed)
      const runApproved = () =>
        client.runJson(
          settings.boardBin,
          ['approved', 'answer', '--agent', agentId, `--said=${said}`],
          {
            boardUserHome: userHome,
            isolateAgentEnv: true,
            positionalArgs: [String(askId), trimmed],
            signal
          }
        ) as Promise<Record<string, unknown> | null>

      await ensurePluginAgentRegistered(agentId, signal)
      try {
        return await runApproved()
      } catch (err) {
        if (isUnregisteredAgentError(err)) {
          registeredAgentId = null
          await ensurePluginAgentRegistered(agentId, signal)
          return await runApproved()
        }
        throw err
      }
    }

    orca.panels.handle('fleet.answerAsk', async ({ askId, answer }, { signal }) => {
      await initPromise
      const trimmed = answer?.trim() ?? ''
      if (!Number.isInteger(askId) || askId <= 0 || !trimmed) {
        return { ok: false, message: 'Ask ID and answer are required' }
      }
      const gen = authGeneration
      const userHome = expandHome(settings.boardUserHome, home)
      const authMode = resolveAnswerAuthMode()
      try {
        let out: Record<string, unknown> | null
        if (authMode === 'approver' && userHome) {
          out = await answerAskWithApprover(askId, trimmed, userHome, signal)
        } else if (authMode === 'user' && userHome) {
          try {
            out = (await client.runJson(settings.boardBin, ['answer'], {
              boardHome: userHome,
              isolateAgentEnv: true,
              positionalArgs: [String(askId), trimmed],
              signal
            })) as Record<string, unknown> | null
          } catch (err) {
            if (isApproverOnlyError(err)) {
              if (authGeneration === gen) detectedApproverHomes.add(userHome)
              out = await answerAskWithApprover(askId, trimmed, userHome, signal)
            } else {
              throw err
            }
          }
        } else {
          out = (await client.runJson(settings.boardBin, ['answer'], {
            isolateAgentEnv: true,
            positionalArgs: [String(askId), trimmed],
            signal
          })) as Record<string, unknown> | null
        }
        await refresh({ fresh: true })
        return { ok: true, message: `Answered ask #${askId}`, detail: out ?? undefined }
      } catch (err) {
        if (authMode === 'none' && isUserOnlyError(err)) {
          const webUrl = resolveWebUrl()
          return {
            ok: false,
            message: webUrl
              ? `Inline ask replies require a --approver or --user token in ${settings.boardUserHome}. Answer via Web UI (${webUrl}/asks/${askId}).`
              : `Inline ask replies require a --approver or --user token in ${settings.boardUserHome}.`
          }
        }
        const msg = err instanceof Error ? err.message : String(err)
        return { ok: false, message: msg }
      }
    })

    const togglePauseResultIncludesBoard = (raw: unknown, board: string): boolean => {
      if (!Array.isArray(raw)) return false
      return raw.some((item) => {
        if (typeof item === 'string') return item === board
        if (item && typeof item === 'object' && !Array.isArray(item)) {
          return (item as Record<string, unknown>).slug === board
        }
        return false
      })
    }

    const closedBoardToggleError = (board: string, pause: boolean): ActionResult => ({
      ok: false,
      message: `Board ${board} is closed and cannot be ${pause ? 'paused' : 'resumed'}. Reopen it with \`board board update ${board} --status active\`.`
    })

    orca.panels.handle('fleet.togglePause', async ({ board, pause }, { signal }) => {
      await initPromise
      if (!board || !BOARD_SLUG_RE.test(board)) {
        return { ok: false, message: 'Invalid board slug' }
      }
      const knownBoard =
        snapshot.boards.find((b) => b.slug === board) ??
        (snapshot.feedbackBoard?.slug === board ? snapshot.feedbackBoard : undefined)
      if (knownBoard?.status === 'closed') {
        return closedBoardToggleError(board, pause)
      }
      try {
        const out = await client.runJson(settings.boardBin, [pause ? 'pause' : 'resume'], {
          isolateAgentEnv: true,
          positionalArgs: [board],
          signal
        })
        await refresh({ fresh: true })
        if (!togglePauseResultIncludesBoard(out, board)) {
          const refreshedBoard =
            snapshot.boards.find((b) => b.slug === board) ??
            (snapshot.feedbackBoard?.slug === board ? snapshot.feedbackBoard : undefined)
          if (refreshedBoard?.status === 'closed') {
            return closedBoardToggleError(board, pause)
          }
          return {
            ok: false,
            message: pause
              ? `Board ${board} was not paused — it may already be paused, closed, or non-pausable.`
              : `Board ${board} was not resumed — it may already be active or closed.`
          }
        }
        return { ok: true, message: `${pause ? 'Paused' : 'Resumed'} ${board}` }
      } catch (err) {
        return { ok: false, message: err instanceof Error ? err.message : String(err) }
      }
    })

    orca.panels.handle('fleet.setBoardOrder', async (input) => {
      await initPromise
      const validated = validateBoardOrderInput(input?.order)
      if (!validated) {
        return { ok: false, message: 'Invalid board order' }
      }
      const seq = ++boardOrderSeq

      const persistPromise = boardOrderWriteChain.then(async () => {
        if (seq !== boardOrderSeq) return false
        if (validated.length === 0) {
          await orca.storage.delete(BOARD_ORDER_STORAGE_KEY)
        } else {
          await orca.storage.set(BOARD_ORDER_STORAGE_KEY, validated)
        }
        boardOrder = validated
        return true
      })
      boardOrderWriteChain = persistPromise.then(
        () => undefined,
        () => undefined
      )

      try {
        const committed = await persistPromise
        if (committed && seq === boardOrderSeq && !disposed) {
          orca.panels.post('fleet.updated', buildState())
        }
        return {
          ok: true,
          message: validated.length === 0 ? 'Reset board order to default' : 'Saved board order'
        }
      } catch (err) {
        return { ok: false, message: err instanceof Error ? err.message : String(err) }
      }
    })

    orca.panels.handle('fleet.openWorkspace', async ({ board }) => {
      const targetBoard =
        snapshot.boards.find((b) => b.slug === board) ??
        (snapshot.feedbackBoard?.slug === board ? snapshot.feedbackBoard : undefined)
      if (!targetBoard) return { ok: false, message: `Board ${board} not found` }
      const { workspaces } = await orca.host.call('workspace.list')
      const repoNames = new Set(
        [
          targetBoard.slug.toLowerCase(),
          ...targetBoard.repos.map((r) => r.split('/').pop()?.toLowerCase() ?? '')
        ].filter(Boolean)
      )
      const localMatch = workspaces.find(
        (w) =>
          w.hostId === 'local' &&
          (repoNames.has((w.project ?? '').toLowerCase()) ||
            repoNames.has(w.name.toLowerCase()) ||
            (targetBoard.slug === 'dotfiles' && w.path.endsWith('/.config')))
      )
      const anyMatch =
        localMatch ??
        workspaces.find(
          (w) =>
            repoNames.has((w.project ?? '').toLowerCase()) || repoNames.has(w.name.toLowerCase())
        )
      if (!anyMatch) {
        return { ok: false, message: `No Orca workspace registered for ${board}` }
      }
      await orca.host.call('workspace.open', { workspaceId: anyMatch.id })
      return { ok: true, message: `Opened ${anyMatch.project ?? anyMatch.name}` }
    })

    orca.panels.handle('fleet.openDashboard', async (input) => openDashboardTab(input?.scope))
    orca.panels.handle('fleet.toggleDashboard', async () => toggleDashboard())

    orca.commands.register('agent-fleet.openDashboard', async () => {
      const res = await toggleDashboard()
      return res.message
    })

    orca.commands.register('agent-fleet.openQuota', async () => {
      const res = await openDashboardTab('fleet')
      return res.message
    })

    orca.commands.register('agent-fleet.refresh', async () => {
      await initPromise
      const state = await refresh({ fresh: true })
      return state.error ? `Refresh failed: ${state.error}` : 'Agent Fleet refreshed'
    })

    orca.events.on('workspace.changed', async () => {
      await initPromise
      if (disposed) return
      const applied = await syncFocusedWorkspace()
      if (disposed || !applied || updatedAt === 0) return
      const payload = buildState()
      orca.panels.post('fleet.updated', payload)
      if (settings.autoFollowWorkspace && focusedBoard) {
        orca.panels.post('fleet.focusScope', { scope: focusedBoard })
      }
    })

    orca.settings.onDidChange(() => {
      if (disposed) return
      const gen = ++authGeneration
      settingsReloading = true
      ensureSettingsReloadDeferred()
      stopTimer()
      detectedApproverHomes.clear()
      registeredAgentId = null
      secretsFallbackLoggedKey = null
      activePollController?.abort()
      activePollController = null
      client.close()
      void loadSettings().then(async () => {
        if (disposed || authGeneration !== gen) return
        settingsReloading = false
        restartTimer()
        const payload = await refresh({ fresh: true })
        if (disposed || authGeneration !== gen) return
        if (settingsReloadDeferred) {
          const deferred = settingsReloadDeferred
          settingsReloadDeferred = null
          deferred.resolve(payload)
        }
      })
    })

    activeStop = () => {
      disposed = true
      stopTimer()
      activePollController?.abort()
      activePollController = null
      client.close()
      if (settingsReloadDeferred) {
        const deferred = settingsReloadDeferred
        settingsReloadDeferred = null
        settingsReloading = false
        deferred.resolve(buildState())
      }
    }

    void initPromise.then(() => {
      if (disposed || settingsReloading || authGeneration > 0) return
      restartTimer()
      return refresh()
    })
  }
}

export default createWorker()

export function deactivate(): void {
  if (activeStop) {
    activeStop()
    activeStop = null
  }
}
