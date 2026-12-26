import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  BoardClient,
  computeStatusBar,
  detectBoardWebUrl,
  expandHome,
  hasBoardUserToken,
  matchBoardForWorkspace,
  type CliRunner
} from './board-cli'
import type { ActionResult, FleetSnapshot, FleetStatePayload } from './protocol'

const EMPTY_SNAPSHOT: FleetSnapshot = {
  runs: [],
  asks: [],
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
const BOARD_ORDER_STORAGE_KEY = 'boardOrder'
const MAX_BOARD_ORDER_ITEMS = 500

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

let activeStop: (() => void) | null = null

export function createWorker(
  opts: { runner?: CliRunner; home?: string; disableTimer?: boolean; now?: () => number } = {}
) {
  return function activateWorker(orca: OrcaWorkerApi): void {
    const home = opts.home ?? homedir()
    const now = opts.now ?? Date.now
    const client = new BoardClient(opts.runner, home)

    let settings: PluginSettings = { ...DEFAULT_SETTINGS }
    let snapshot: FleetSnapshot = EMPTY_SNAPSHOT
    let updatedAt = 0
    let lastError: string | null = null
    let focusedBoard: string | null = null
    let boardOrder: string[] = []
    let boardOrderWriteChain: Promise<void> = Promise.resolve()
    let boardOrderSeq = 0
    let lastNonFleetWorkspaceId: string | null = null
    let lastToggleAt = -TOGGLE_DEBOUNCE_MS
    let seenAskIds: Set<number> | null = null
    let pollTimer: ReturnType<typeof setInterval> | null = null
    let inFlight: Promise<FleetStatePayload> | null = null
    let disposed = false

    const resolveWebUrl = (): string | null => {
      const explicit = settings.boardWebUrl.trim().replace(/\/+$/, '')
      if (explicit && /^https?:\/\//i.test(explicit)) return explicit
      return detectBoardWebUrl(home)
    }

    const buildState = (): FleetStatePayload => ({
      snapshot,
      focusedBoard,
      webUrl: resolveWebUrl(),
      updatedAt,
      error: lastError,
      canAnswerAsks: hasBoardUserToken(settings.boardUserHome, home),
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
      try {
        const raw = await orca.settings.get()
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
      const isLocal = (hostId: string | null) => hostId === 'local' || hostId === null
      return (
        workspaces.find(
          (w) =>
            isLocal(w.hostId) &&
            (w.path.endsWith('/orca/projects/Home') ||
              w.name === 'Home' ||
              w.name === 'My Workspace' ||
              w.project === 'Home')
        ) ?? workspaces.find((w) => isLocal(w.hostId) && w.kind === 'folder')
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

    const syncFocusedWorkspace = async (): Promise<void> => {
      try {
        const ctx = await orca.host.call('workspace.readContext')
        if (!ctx) {
          focusedBoard = null
          return
        }
        const wsList = await orca.host
          .call('workspace.list')
          .catch(() => ({ workspaces: [], truncated: false }))
        const homeWs = findHomeWorkspace(wsList.workspaces)
        await rememberPreviousWorkspace(ctx.workspaceId, homeWs?.id)
        const matchedWs = ctx.workspaceId
          ? wsList.workspaces.find((w) => w.id === ctx.workspaceId)
          : undefined
        focusedBoard = matchBoardForWorkspace(
          matchedWs?.path,
          matchedWs?.project ?? ctx.displayName,
          snapshot.boards
        )
      } catch {
        // Ignore transient workspace read errors
      }
    }

    const updateStatusBar = async (): Promise<void> => {
      const bar = computeStatusBar(updatedAt > 0 ? snapshot : null, lastError)
      await Promise.all([
        orca.host.call('statusBar.update', { id: 'fleet', ...bar.fleet }).catch(() => undefined),
        orca.host.call('statusBar.update', { id: 'quota', ...bar.quota }).catch(() => undefined)
      ])
    }

    const refresh = async (signal?: AbortSignal): Promise<FleetStatePayload> => {
      if (inFlight) return inFlight
      inFlight = (async () => {
        try {
          const next = await client.fetchSnapshot(settings.boardBin, signal)
          const prevAsks = seenAskIds
          snapshot = next
          updatedAt = Date.now()
          lastError = null
          seenAskIds = new Set(next.asks.map((a) => a.id))

          if (settings.notifyOnNewAsk && prevAsks) {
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
        } catch (err) {
          lastError = err instanceof Error ? err.message : String(err)
          orca.log(`refresh failed: ${lastError}`)
        } finally {
          inFlight = null
        }
        await updateStatusBar()
        const payload = buildState()
        orca.panels.post('fleet.updated', payload)
        return payload
      })()
      return inFlight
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
          orca.panels.post('fleet.focusScope', { scope })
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

    const restartTimer = (): void => {
      if (pollTimer) {
        clearInterval(pollTimer)
        pollTimer = null
      }
      if (opts.disableTimer || disposed) return
      pollTimer = setInterval(() => {
        if (!disposed) void refresh()
      }, settings.pollIntervalSec * 1000)
    }

    const initPromise = Promise.all([loadSettings(), loadBoardOrder()]).then(() => undefined)

    orca.panels.handle('fleet.snapshot', async (input, { signal }) => {
      await initPromise
      if (input?.force || updatedAt === 0) {
        return refresh(signal)
      }
      return buildState()
    })

    orca.panels.handle('fleet.refresh', async (_input, { signal }) => {
      await initPromise
      return refresh(signal)
    })

    orca.panels.handle('fleet.boardDetail', async ({ board }, { signal }) => {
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
      if (!runId || !RUN_ID_RE.test(runId)) {
        return { runId: runId ?? '', events: [], error: 'Invalid run ID' }
      }
      try {
        const events = await client.fetchRunLogs(settings.boardBin, runId, limit ?? 120, signal)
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
      const trimmed = text?.trim() ?? ''
      if (!taskId || !/^[a-zA-Z0-9_-]+$/.test(taskId) || !trimmed) {
        return { ok: false, message: 'Task ID and note text are required' }
      }
      try {
        await client.runJson(settings.boardBin, ['note'], {
          positionalArgs: [taskId, trimmed],
          signal
        })
        return { ok: true, message: `Added note to ${taskId}` }
      } catch (err) {
        return { ok: false, message: err instanceof Error ? err.message : String(err) }
      }
    })

    orca.panels.handle('fleet.surface', async ({ taskId, askId, device }, { signal }) => {
      if (!taskId || !/^[a-zA-Z0-9_-]+$/.test(taskId)) {
        return { ok: false, message: 'Invalid task ID' }
      }
      const args = ['task', 'surface', taskId]
      if (typeof askId === 'number' && Number.isInteger(askId) && askId > 0) {
        args.push('--ask-id', String(askId))
      }
      if (device && /^[a-zA-Z0-9._-]+$/.test(device)) {
        args.push('--device', device)
      }
      try {
        const out = (await client.runJson(settings.boardBin, args, {
          timeoutMs: 30000,
          signal
        })) as Record<string, unknown> | null
        void refresh()
        return {
          ok: true,
          message: `Surfaced ${taskId} in ${typeof out?.host_kind === 'string' ? out.host_kind : 'Orca'}`,
          detail: out ?? undefined
        }
      } catch (err) {
        return { ok: false, message: err instanceof Error ? err.message : String(err) }
      }
    })

    orca.panels.handle('fleet.steer', async ({ runId, message }, { signal }) => {
      const trimmed = message?.trim() ?? ''
      if (!runId || !trimmed) return { ok: false, message: 'Run ID and message are required' }
      if (!RUN_ID_RE.test(runId)) return { ok: false, message: 'Invalid run ID' }
      try {
        const out = (await client.runJson(settings.boardBin, ['steer'], {
          positionalArgs: [runId, trimmed],
          signal
        })) as Record<string, unknown> | null
        void refresh()
        return { ok: true, message: `Sent steer to ${runId}`, detail: out ?? undefined }
      } catch (err) {
        return { ok: false, message: err instanceof Error ? err.message : String(err) }
      }
    })

    orca.panels.handle('fleet.cancel', async ({ runId, reason }, { signal }) => {
      if (!runId) return { ok: false, message: 'Run ID is required' }
      if (!RUN_ID_RE.test(runId)) return { ok: false, message: 'Invalid run ID' }
      const args = ['cancel']
      const trimmedReason = reason?.trim()
      if (trimmedReason) args.push(`--reason=${trimmedReason}`)
      try {
        const out = (await client.runJson(settings.boardBin, args, {
          positionalArgs: [runId],
          signal
        })) as Record<string, unknown> | null
        void refresh()
        return { ok: true, message: `Cancelled ${runId}`, detail: out ?? undefined }
      } catch (err) {
        return { ok: false, message: err instanceof Error ? err.message : String(err) }
      }
    })

    orca.panels.handle('fleet.answerAsk', async ({ askId, answer }, { signal }) => {
      const trimmed = answer?.trim() ?? ''
      if (!Number.isInteger(askId) || askId <= 0 || !trimmed) {
        return { ok: false, message: 'Ask ID and answer are required' }
      }
      const userHome = expandHome(settings.boardUserHome, home)
      const useUserHome = hasBoardUserToken(settings.boardUserHome, home) ? userHome : undefined
      try {
        const out = (await client.runJson(settings.boardBin, ['answer'], {
          boardHome: useUserHome,
          positionalArgs: [String(askId), trimmed],
          signal
        })) as Record<string, unknown> | null
        await refresh()
        return { ok: true, message: `Answered ask #${askId}`, detail: out ?? undefined }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        return { ok: false, message: msg }
      }
    })

    orca.panels.handle('fleet.togglePause', async ({ board, pause }, { signal }) => {
      if (!board || !BOARD_SLUG_RE.test(board)) {
        return { ok: false, message: 'Invalid board slug' }
      }
      try {
        await client.runJson(settings.boardBin, [pause ? 'pause' : 'resume', board], { signal })
        await refresh()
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
      const prevOrder = boardOrder
      const seq = ++boardOrderSeq
      boardOrder = validated

      const persistPromise = boardOrderWriteChain.then(async () => {
        if (seq !== boardOrderSeq) return
        if (validated.length === 0) {
          await orca.storage.delete(BOARD_ORDER_STORAGE_KEY)
        } else {
          await orca.storage.set(BOARD_ORDER_STORAGE_KEY, validated)
        }
      })
      boardOrderWriteChain = persistPromise.catch(() => undefined)

      try {
        await persistPromise
        if (seq === boardOrderSeq) {
          orca.panels.post('fleet.updated', buildState())
        }
        return {
          ok: true,
          message: validated.length === 0 ? 'Reset board order to default' : 'Saved board order'
        }
      } catch (err) {
        if (seq === boardOrderSeq) {
          boardOrder = prevOrder
        }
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
      const state = await refresh()
      return state.error ? `Refresh failed: ${state.error}` : 'Agent Fleet refreshed'
    })

    orca.events.on('workspace.changed', async () => {
      await syncFocusedWorkspace()
      const payload = buildState()
      orca.panels.post('fleet.updated', payload)
      if (settings.autoFollowWorkspace && focusedBoard) {
        orca.panels.post('fleet.focusScope', { scope: focusedBoard })
      }
    })

    orca.settings.onDidChange(() => {
      void loadSettings().then(() => {
        restartTimer()
        return refresh()
      })
    })

    activeStop = () => {
      disposed = true
      if (pollTimer) {
        clearInterval(pollTimer)
        pollTimer = null
      }
    }

    void initPromise.then(() => {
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
