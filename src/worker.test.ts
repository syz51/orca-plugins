import * as http from 'node:http'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import {
  ACTIVE_RUNS_LIMIT,
  BoardClient,
  BoardHttpError,
  DEFAULT_CLI_TIMEOUT_MS,
  DEFAULT_RUN_LOGS_LIMIT,
  SNAPSHOT_CLI_CONCURRENCY,
  SNAPSHOT_HTTP_CONCURRENCY,
  STATUS_BAR_OFFLINE_FAILURES,
  STATUS_BAR_STALE_FAILURES,
  computeStatusBar,
  defaultCliRunner,
  detectBoardDevice,
  detectBoardQuotaProvider,
  detectBoardUserAuthMode,
  detectBoardWebUrl,
  extractCliErrorMessage,
  formatCountdown,
  hasBoardUserToken,
  isSurfaceConflictError,
  matchBoardForWorkspace,
  mergeRuns,
  parseAsks,
  parseBoards,
  parseDevices,
  parseFeedbackBoard,
  parseLeases,
  parseRunLogs,
  parseRuns,
  parseSecrets,
  parseTaskDetail,
  parseTasks,
  parseUsage,
  resolveBoardHttpConfig,
  resolvePluginAgentId,
  truncateApprovalSaid,
  type CliRunner,
  type HttpJsonGetter
} from './board-cli'
import type {
  ActionResult,
  AsksListPayload,
  BoardDetailPayload,
  FleetStatePayload,
  RunLogsPayload,
  RunsListPayload,
  SearchResultPayload,
  TaskDetailPayload
} from './protocol'
import {
  cleanAskQuestion,
  cleanRunTitle,
  humanRunRole,
  moveBoardInGroup,
  orderBoards,
  partitionBoardTiers,
  partitionFleetWork,
  reorderBoardGroup,
  resolveBoardActiveTasks,
  taskTierBadge
} from './ui/present'
import { bootFleetApp } from './ui/app'
import { createWorker, deactivate, findWorkspaceForTask } from './worker'

function makeMockCli(overrides: Partial<Record<string, unknown>> = {}): {
  runner: CliRunner
  calls: {
    bin: string
    args: string[]
    boardHome?: string
    boardUserHome?: string
    timeoutMs: number
    env: NodeJS.ProcessEnv
  }[]
} {
  const calls: {
    bin: string
    args: string[]
    boardHome?: string
    boardUserHome?: string
    timeoutMs: number
    env: NodeJS.ProcessEnv
  }[] = []
  const defaults: Record<string, unknown> = {
    runs: [
      {
        id: 'run-abc123',
        board: 'agent-board',
        task_id: 'agent-board-1078',
        title: 'work agent-board-1078 Orca Fleet plugin',
        kind: 'worker',
        origin: 'managed',
        runner: 'acp',
        device: 'dev-workstation',
        state: 'running',
        started_at: '2026-12-26T12:00:00Z',
        conflict_locks: [{ key: 'repo:github.com/syz51/agent-board:path:src/worker.ts' }]
      }
    ],
    asks: [
      {
        id: 274,
        board: 'dotfiles',
        task: 'dotfiles-456',
        kind: 'action',
        status: 'open',
        question: 'Disk space alert on Air',
        options: ['Acknowledge'],
        agent: 'script:disk-alert',
        created_at: '2026-12-26T10:00:00Z'
      }
    ],
    secrets: [],
    boards: [
      {
        slug: 'agent-board',
        title: 'agent-board',
        status: 'active',
        autopilot: true,
        parallel_tasks: 3,
        open_asks: 0,
        repos: ['github.com/syz51/agent-board'],
        counts: { open: 10, doing: 1, review: 0, blocked: 0, done: 720, ready: 3, ready_auto: 1 }
      },
      {
        slug: 'dotfiles',
        title: 'dotfiles',
        status: 'active',
        autopilot: true,
        parallel_tasks: 2,
        open_asks: 1,
        repos: ['github.com/syz51/dotfiles'],
        counts: { open: 5, doing: 0, review: 1, blocked: 1, done: 500, ready: 2, ready_auto: 0 }
      },
      {
        slug: 'board-feedback',
        title: 'Board feedback',
        status: 'active',
        autopilot: true,
        parallel_tasks: 1,
        open_asks: 0,
        repos: [],
        counts: { open: 0, doing: 0, review: 0, blocked: 0, done: 10, ready: 0, ready_auto: 0 }
      }
    ],
    ls: [
      {
        id: 'agent-board-1078',
        board: 'agent-board',
        title: 'Orca plugin',
        status: 'doing',
        effective_priority: 'p3',
        size: 'm',
        auto: false,
        ready: false,
        blockers: [],
        updated_at: '2026-12-26T12:05:00Z'
      }
    ],
    usage: {
      device: 'dev-workstation',
      read_at: '2026-12-26T12:20:00Z',
      five_hour: { percent: 12.4, resets_at: '2026-12-26T14:20:00Z' },
      seven_day: { percent: 64.2, resets_at: '2026-12-27T00:10:00Z' }
    },
    devices: [
      {
        name: 'dev-workstation',
        role: 'runner',
        status: 'online',
        preference: 10,
        runners: ['acp', 'deterministic'],
        capabilities: ['orca'],
        free_units: 10,
        total_units: 12
      },
      {
        name: 'dev-workstation-approver',
        role: 'control',
        status: 'offline',
        preference: 0,
        runners: []
      }
    ],
    leases: [
      {
        id: 1,
        agent: 'orca:1234',
        task: 'agent-board-1078',
        repo: 'github.com/syz51/agent-board',
        glob: 'src/worker.ts',
        created_at: '2026-12-26T12:00:00Z',
        expires_at: '2026-12-26T13:00:00Z'
      }
    ],
    logs: [
      {
        seq: 1,
        run_id: 'run-abc123',
        kind: 'phase',
        at: '2026-12-26T12:00:01Z',
        summary: 'started work agent-board-1078',
        meta: { run_id: 'run-abc123' }
      }
    ],
    task: { task: 'agent-board-1078', host_kind: 'orca', session_id: 'orca_session_id:123' },
    steer: { wake_id: 'w-1', run_id: 'run-abc123', device: 'dev-workstation' },
    cancel: { run_id: 'run-abc123', state: 'cancelled' },
    answer: { id: 274, status: 'answered' },
    approved: { id: 274, status: 'answered', answered_via: 'cli' },
    pause: [{ slug: 'dotfiles', status: 'paused' }],
    resume: [{ slug: 'dotfiles', status: 'active' }],
    show: {
      task: {
        id: 'agent-board-1078',
        board: 'agent-board',
        title: 'Orca plugin',
        body: 'Full task description here.',
        acceptance: 'Passes validate, check, test.',
        summary: 'Shipped v0.1.0.',
        status: 'doing',
        effective_priority: 'p3',
        size: 'm',
        auto: false,
        ready: false,
        owner: 't3:full-id',
        owner_handle: 't3:1b67',
        parent: 'agent-board-1055',
        blockers: ['agent-board-1058'],
        created_at: '2026-12-26T04:00:00Z',
        updated_at: '2026-12-26T12:05:00Z'
      },
      blocks: ['agent-board-1099'],
      children: [],
      handles: { 't3:full-id': 't3:1b67' },
      evidence: [
        {
          kind: 'check',
          value: 'orca plugin test',
          exit_code: 0,
          at: '2026-12-26T12:57:00Z',
          agent: 't3:full-id'
        },
        {
          kind: 'pr',
          value: 'https://github.com/syz51/agent-board/pull/599',
          exit_code: null,
          at: '2026-12-26T12:58:00Z',
          agent: 't3:full-id'
        }
      ],
      notes: [
        {
          id: 1,
          kind: 'decision',
          agent: 't3:full-id',
          at: '2026-12-26T05:00:00Z',
          text: 'Ship full-window custom editor tab.'
        }
      ]
    },
    note: { id: 2, text: 'Checked live' }
  }

  const runner: CliRunner = async (bin, args, options) => {
    calls.push({
      bin,
      args,
      boardHome: options.env.BOARD_HOME,
      boardUserHome: options.env.BOARD_USER_HOME,
      timeoutMs: options.timeoutMs,
      env: options.env
    })
    const cmd = args[0]
    const payload = cmd in overrides ? overrides[cmd] : defaults[cmd]
    if (payload instanceof Error) throw payload
    return { stdout: JSON.stringify(payload ?? {}), stderr: '' }
  }
  return { runner, calls }
}

test('parsers filter feedback board/approver tokens and match workspaces', () => {
  const boards = parseBoards([
    { slug: 'board-feedback', status: 'active', repos: [] },
    { slug: 'dotfiles', status: 'active', repos: ['github.com/syz51/dotfiles'], open_asks: 1, counts: { doing: 0, review: 0 } },
    { slug: 'agent-board', status: 'active', repos: ['github.com/syz51/agent-board'], counts: { doing: 2, review: 0 } }
  ])
  assert.equal(boards.length, 2)
  assert.equal(boards[0].slug, 'agent-board')
  assert.equal(matchBoardForWorkspace('/Users/demo/.config', 'main', boards), 'dotfiles')
  assert.equal(matchBoardForWorkspace('/Users/demo/Developer/agent-board', 'main', boards), 'agent-board')

  const devices = parseDevices([
    { name: 'pro-approver', role: 'control', status: 'offline' },
    { name: 'mcp-http', role: 'control', status: 'offline' },
    {
      name: 'pro',
      role: 'runner',
      status: 'online',
      preference: 10,
      free_units: 8,
      capacity: { weight_units: 12 }
    }
  ])
  assert.equal(devices.length, 1)
  assert.equal(devices[0].name, 'pro')
  assert.equal(devices[0].freeUnits, 8)
  assert.equal(devices[0].totalUnits, 12)
})

test('computeStatusBar formats active runs, asks warning, and quota countdown', () => {
  const now = Date.parse('2026-12-26T12:00:00Z')
  assert.equal(formatCountdown('2026-12-26T14:30:00Z', now), '2h30m')

  const bar = computeStatusBar(
    {
      runs: parseRuns([{ id: 'r1', state: 'running', kind: 'worker', device: 'pro' }]),
      asks: parseAsks([{ id: 1, board: 'dotfiles', kind: 'action', question: 'Check', created_at: '2026-12-26T11:00:00Z' }]),
      secrets: [],
      boards: parseBoards([{ slug: 'dotfiles', status: 'active', counts: { doing: 1, review: 0 } }]),
      feedbackBoard: null,
      activeTasks: [],
      leases: [],
      usage: parseUsage({
        five_hour: { percent: 15, resets_at: '2026-12-26T14:00:00Z' },
        seven_day: { percent: 78, resets_at: '2026-12-27T00:00:00Z' }
      }),
      devices: []
    },
    null,
    now
  )
  assert.equal(bar.fleet.text, '1 active · 1 ask')
  assert.equal(bar.fleet.tone, 'warning')
  assert.equal(bar.quota.text, '78% wk · 12h')
  assert.equal(bar.quota.tone, 'warning')
})

test('detectBoardWebUrl reads server from local config.toml and honors BOARD_SERVER and BOARD_HOME', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'af-home-'))
  const emptyHome = join(tmp, 'empty-home')
  const customBoardHome = join(tmp, 'custom-board-home')
  const missingBoardHome = join(tmp, 'missing-board-home')
  const tildeBoardHome = join(tmp, 'tilde-board-home')
  const prevBoardServer = process.env.BOARD_SERVER
  const prevBoardHome = process.env.BOARD_HOME

  try {
    mkdirSync(join(tmp, '.local', 'share', 'agent-board'), { recursive: true })
    writeFileSync(
      join(tmp, '.local', 'share', 'agent-board', 'config.toml'),
      'server = "https://board.example.test/"\n',
      'utf8'
    )
    mkdirSync(customBoardHome, { recursive: true })
    writeFileSync(
      join(customBoardHome, 'config.toml'),
      'server = "https://custom-home.example.test///"\n',
      'utf8'
    )
    mkdirSync(tildeBoardHome, { recursive: true })
    writeFileSync(
      join(tildeBoardHome, 'config.toml'),
      'server = "http://127.0.0.1:4321/"\n',
      'utf8'
    )
    mkdirSync(emptyHome, { recursive: true })

    // Default config lookup
    assert.equal(detectBoardWebUrl(tmp), 'https://board.example.test')

    // BOARD_SERVER takes precedence over BOARD_HOME and default config, trimming whitespace and trailing slashes
    assert.equal(
      detectBoardWebUrl(tmp, {
        BOARD_SERVER: '  https://env-server.example.test///  ',
        BOARD_HOME: customBoardHome
      }),
      'https://env-server.example.test'
    )
    assert.equal(
      detectBoardWebUrl(emptyHome, { BOARD_SERVER: 'http://localhost:8080/' }),
      'http://localhost:8080'
    )

    // Invalid or non-http(s) BOARD_SERVER values are ignored (returning null without config, or falling back to config)
    for (const invalidUrl of [
      '',
      '   ',
      'ftp://board.example.test',
      'javascript:alert(1)',
      'file:///etc/passwd',
      'board.example.test',
      'https://',
      'http://[invalid',
      'https://board.example.test/with space'
    ]) {
      assert.equal(detectBoardWebUrl(emptyHome, { BOARD_SERVER: invalidUrl }), null)
      assert.equal(
        detectBoardWebUrl(tmp, { BOARD_SERVER: invalidUrl }),
        'https://board.example.test'
      )
      assert.equal(
        detectBoardWebUrl(tmp, { BOARD_SERVER: invalidUrl, BOARD_HOME: customBoardHome }),
        'https://custom-home.example.test'
      )
    }

    // BOARD_HOME reads <BOARD_HOME>/config.toml instead of default home config paths
    assert.equal(
      detectBoardWebUrl(tmp, { BOARD_HOME: customBoardHome }),
      'https://custom-home.example.test'
    )
    assert.equal(
      detectBoardWebUrl(tmp, { BOARD_HOME: '~/tilde-board-home' }),
      'http://127.0.0.1:4321'
    )
    // Missing config under explicit BOARD_HOME does not fall back to default home config
    assert.equal(detectBoardWebUrl(tmp, { BOARD_HOME: missingBoardHome }), null)

    // Custom home without explicit env stays isolated from process.env; default homedir() reads process.env
    process.env.BOARD_SERVER = 'https://ambient-env.example.test/'
    process.env.BOARD_HOME = customBoardHome
    assert.equal(detectBoardWebUrl(tmp), 'https://board.example.test')
    assert.equal(detectBoardWebUrl(), 'https://ambient-env.example.test')

    delete process.env.BOARD_SERVER
    assert.equal(detectBoardWebUrl(tmp), 'https://board.example.test')
    assert.equal(detectBoardWebUrl(), 'https://custom-home.example.test')
  } finally {
    if (prevBoardServer === undefined) delete process.env.BOARD_SERVER
    else process.env.BOARD_SERVER = prevBoardServer
    if (prevBoardHome === undefined) delete process.env.BOARD_HOME
    else process.env.BOARD_HOME = prevBoardHome
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('worker fetches snapshot, updates status bar, handles zoom and actions cleanly', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'af-worker-'))
  mkdirSync(join(tmp, '.local', 'share', 'agent-board-user'), { recursive: true })
  writeFileSync(join(tmp, '.local', 'share', 'agent-board-user', 'token'), 'demo-token\n', 'utf8')
  mkdirSync(join(tmp, 'orca', 'projects', 'Home'), { recursive: true })

  try {
    const { runner, calls } = makeMockCli()
    const openedWorkspaces: string[] = []
    const openedEditors: { workspaceId: string; path: string }[] = []
    const host = mockHost({
      settings: {
        boardBin: '/usr/local/bin/board',
        boardUserHome: '~/.local/share/agent-board-user',
        boardWebUrl: 'https://board.example.test',
        pollIntervalSec: 10,
        notifyOnNewAsk: false,
        autoFollowWorkspace: false
      },
      results: {
        'workspace.readContext': {
          workspaceId: 'ws-ab',
          branch: 'main',
          displayName: 'agent-board',
          terminals: []
        },
        'workspace.list': {
          workspaces: [
            {
              id: 'ws-home',
              kind: 'folder',
              name: 'Home',
              project: 'Home',
              path: join(tmp, 'orca', 'projects', 'Home'),
              branch: null,
              hostId: 'local'
            },
            {
              id: 'ws-ab',
              kind: 'worktree',
              name: 'main',
              project: 'agent-board',
              path: '/Users/demo/Developer/agent-board',
              branch: 'main',
              hostId: 'local'
            }
          ],
          truncated: false
        },
        'workspace.open': (params: { workspaceId: string }) => {
          openedWorkspaces.push(params.workspaceId)
          return { opened: true }
        },
        'editor.open': (params: { workspaceId: string; path: string }) => {
          openedEditors.push(params)
          return { opened: true }
        },
        'statusBar.update': { ok: true }
      }
    })

    const worker = await mountWorker(
      { default: createWorker({ runner, home: tmp, disableTimer: true }) },
      { host }
    )

    const snap = (await worker.request('fleet.snapshot', { force: true })) as FleetStatePayload
    assert.equal(snap.error, null)
    assert.equal(snap.focusedBoard, 'agent-board')
    assert.equal(snap.canAnswerAsks, true)
    assert.equal(snap.snapshot.runs.length, 1)
    assert.equal(snap.snapshot.asks.length, 1)
    assert.equal(snap.snapshot.boards.length, 2)

    const detail = (await worker.request('fleet.boardDetail', {
      board: 'agent-board'
    })) as BoardDetailPayload
    assert.equal(detail.error, null)
    assert.equal(detail.tasks.length, 1)

    const surf = (await worker.request('fleet.surface', {
      taskId: 'agent-board-1078',
      askId: 274
    })) as ActionResult
    assert.equal(surf.ok, true)
    assert.ok(calls.some((c) => c.args.join(' ') === 'task surface agent-board-1078 --ask-id 274 --json'))

    const steer = (await worker.request('fleet.steer', {
      runId: 'run-abc123',
      message: 'Check light theme too'
    })) as ActionResult
    assert.equal(steer.ok, true)

    const ans = (await worker.request('fleet.answerAsk', {
      askId: 274,
      answer: 'Acknowledge'
    })) as ActionResult
    assert.equal(ans.ok, true)
    const answerCall = calls.find((c) => c.args[0] === 'answer')
    assert.equal(answerCall?.boardHome, join(tmp, '.local', 'share', 'agent-board-user'))

    const dash = (await worker.request('fleet.openDashboard', { scope: 'asks' })) as ActionResult
    assert.equal(dash.ok, true)
    assert.deepEqual(openedWorkspaces, ['ws-home'])
    assert.deepEqual(openedEditors, [{ workspaceId: 'ws-home', path: 'Agent Fleet.fleet' }])
    assert.equal(
      readFileSync(join(tmp, 'orca', 'projects', 'Home', 'Agent Fleet.fleet'), 'utf8'),
      '{"scope":"all"}\n'
    )

    const td = (await worker.request('fleet.taskDetail', {
      taskId: 'agent-board-1078'
    })) as TaskDetailPayload
    assert.equal(td.error, null)
    assert.equal(td.detail?.id, 'agent-board-1078')
    assert.equal(td.detail?.body, 'Full task description here.')
    assert.equal(td.detail?.parent, 'agent-board-1055')
    assert.equal(td.detail?.prUrl, 'https://github.com/syz51/agent-board/pull/599')
    assert.equal(td.detail?.notes[0].agent, 't3:1b67')

    const noteRes = (await worker.request('fleet.addNote', {
      taskId: 'agent-board-1078',
      text: 'Checked live'
    })) as ActionResult
    assert.equal(noteRes.ok, true)

    assert.equal(parseTaskDetail({}), null)

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('openDashboard ignores remote workspaces and reports missing Home folder', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'af-fallback-'))
  mkdirSync(join(tmp, 'orca', 'projects', 'Home'), { recursive: true })

  try {
    const { runner } = makeMockCli()
    const opened: string[] = []
    let workspaces: {
      id: string
      kind: 'folder' | 'worktree'
      name: string
      project: string
      path: string
      branch: string | null
      hostId: string | null
    }[] = [
      {
        id: 'ws-remote-home',
        kind: 'folder',
        name: 'Home',
        project: 'Home',
        path: '/Users/remote/orca/projects/Home',
        branch: null,
        hostId: 'dev-laptop'
      },
      {
        id: 'ws-other',
        kind: 'folder',
        name: 'Scratch',
        project: 'Scratch',
        path: join(tmp, 'orca', 'projects', 'Scratch'),
        branch: null,
        hostId: 'local'
      },
      {
        id: 'ws-home',
        kind: 'folder',
        name: 'Home',
        project: 'Home',
        path: join(tmp, 'orca', 'projects', 'Home'),
        branch: null,
        hostId: null
      }
    ]
    const host = mockHost({
      results: {
        'workspace.list': () => ({ workspaces, truncated: false }),
        'workspace.open': (params: { workspaceId: string }) => {
          opened.push(params.workspaceId)
          return { opened: true }
        },
        'editor.open': { opened: true },
        'statusBar.update': { ok: true }
      }
    })

    const worker = await mountWorker(
      { default: createWorker({ runner, home: tmp, disableTimer: true }) },
      { host }
    )

    const fallbackRes = (await worker.request('fleet.openDashboard', {})) as ActionResult
    assert.equal(fallbackRes.ok, true)
    assert.deepEqual(opened, ['ws-home'])

    workspaces = []
    const missingRes = (await worker.request('fleet.openDashboard', { scope: 'fleet' })) as ActionResult
    assert.equal(missingRes.ok, false)
    assert.ok(missingRes.message.includes('No Home workspace found'))

    await worker.deactivate()
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('present helpers deduplicate live runs from waiting tasks and clean titles/asks', () => {
  const runs = parseRuns([
    {
      id: 'run-live-1',
      board: 'agent-board',
      task_id: 'agent-board-1086',
      title: 'work agent-board-1086 Reconcile all locally installed interactive hosts',
      kind: 'worker',
      device: 'dev-laptop',
      state: 'running',
      started_at: '2026-12-26T13:40:00Z'
    },
    {
      id: 'run-done-1',
      board: 'agent-desktop',
      task_id: 'agent-desktop-146',
      title: 'work agent-desktop-146 Proposal: Fix OmniVoice cold-start latency',
      kind: 'worker',
      device: 'dev-laptop',
      state: 'succeeded',
      started_at: '2026-12-26T13:20:00Z',
      updated_at: '2026-12-26T13:35:00Z'
    }
  ])
  const tasks = parseTasks([
    {
      id: 'agent-board-1086',
      board: 'agent-board',
      title: 'Reconcile all locally installed interactive hosts',
      status: 'doing',
      effective_priority: 'p2',
      size: 's',
      auto: true,
      ready: false,
      owner_handle: 'antigravity:ed41',
      blockers: [],
      blocked_reason: null,
      pr_url: null,
      updated_at: '2026-12-26T13:40:13Z'
    },
    {
      id: 'agent-desktop-146',
      board: 'agent-desktop',
      title: 'Proposal: Fix OmniVoice cold-start latency',
      status: 'review',
      effective_priority: 'p1',
      size: 'm',
      auto: true,
      ready: false,
      owner_handle: 'antigravity:0b47',
      blockers: [],
      blocked_reason: null,
      pr_url: 'https://github.com/syz51/agent-desktop/pull/122',
      updated_at: '2026-12-26T13:47:13Z'
    }
  ])

  const part = partitionFleetWork(runs, tasks)
  assert.equal(part.liveItems.length, 1)
  assert.equal(part.liveItems[0].roleLabel, 'Coding')
  assert.equal(part.liveItems[0].title, 'Reconcile all locally installed interactive hosts')
  assert.equal(part.waitingTasks.length, 1)
  assert.equal(part.waitingTasks[0].task.id, 'agent-desktop-146')
  assert.equal(part.waitingTasks[0].title, 'Fix OmniVoice cold-start latency')
  assert.equal(part.waitingTasks[0].reasonLabel, 'In review · PR ready')
  assert.equal(part.recentRuns.length, 1)
  assert.equal(cleanRunTitle(runs[1], null), 'Fix OmniVoice cold-start latency')
  assert.equal(humanRunRole('review').label, 'Reviewing')

  const q = cleanAskQuestion('What it is: Rotate EMAIL_DB_PASSWORD.\n\n  Indented line.\nMore context here.', false)
  assert.equal(q.headline, 'Rotate EMAIL_DB_PASSWORD.')
  assert.equal(q.truncated, false)
  const qExp = cleanAskQuestion('What it is: Rotate EMAIL_DB_PASSWORD.\n\n  Indented line.\n\nSecond paragraph.', true)
  assert.equal(qExp.detail, '  Indented line.\n\nSecond paragraph.')
})

test('partitionBoardTiers separates Up Next Top-20, Proposals, Backlog, Icebox, and Closed in dispatch order', () => {
  const readyTasks = Array.from({ length: 23 }, (_, idx) => ({
    id: `ab-${idx + 1}`,
    board: 'ab',
    title: `Ready task ${idx + 1}`,
    status: 'open',
    effective_priority: idx === 22 ? 'p1' : 'p2',
    expedited: idx === 21,
    size: 's',
    auto: true,
    ready: true,
    updated_at: '2026-12-26T12:00:00Z',
    created_at: '2026-12-26T10:00:00Z'
  }))

  const mixed = parseTasks([
    ...readyTasks,
    {
      id: 'ab-100',
      board: 'ab',
      title: 'Proposal: Add search',
      status: 'open',
      effective_priority: 'p2',
      auto: false,
      proposal: true,
      report_count: 4,
      created_at: '2026-12-25T10:00:00Z',
      updated_at: '2026-12-26T10:00:00Z'
    },
    {
      id: 'ab-101',
      board: 'ab',
      title: 'Manual design task',
      status: 'open',
      effective_priority: 'p1',
      auto: false,
      ready: true,
      created_at: '2026-12-26T10:00:00Z',
      updated_at: '2026-12-26T11:00:00Z'
    },
    {
      id: 'ab-102',
      board: 'ab',
      title: 'Revisit: deferred metric',
      status: 'open',
      effective_priority: 'p2',
      auto: true,
      ready: false,
      not_before: '2027-01-05T00:00:00Z',
      updated_at: '2026-12-26T10:00:00Z'
    },
    {
      id: 'ab-104',
      board: 'ab',
      title: 'Proposal: Already accepted autopilot work',
      status: 'open',
      effective_priority: 'p1',
      auto: true,
      ready: true,
      is_proposal: true,
      proposal: false,
      updated_at: '2026-12-26T12:00:00Z',
      created_at: '2026-12-26T10:00:00Z'
    },
    {
      id: 'ab-103',
      board: 'ab',
      title: 'Blocked item',
      status: 'blocked',
      effective_priority: 'p1',
      blocked_reason: 'Waiting on owner',
      updated_at: '2026-12-26T10:00:00Z'
    }
  ])

  const icebox = parseTasks([
    {
      id: 'ab-200',
      board: 'ab',
      title: 'Cooled task older',
      status: 'open',
      cooled_at: '2026-12-20T00:00:00Z',
      updated_at: '2026-12-20T00:00:00Z'
    },
    {
      id: 'ab-201',
      board: 'ab',
      title: 'Cooled task newer',
      status: 'open',
      cooled_at: '2026-12-25T00:00:00Z',
      updated_at: '2026-12-25T00:00:00Z'
    }
  ])

  const done = parseTasks([
    { id: 'ab-300', board: 'ab', title: 'Shipped', status: 'done', updated_at: '2026-12-26T12:00:00Z' }
  ])
  const dropped = parseTasks([
    { id: 'ab-301', board: 'ab', title: 'Dropped', status: 'dropped', updated_at: '2026-12-26T11:00:00Z' }
  ])

  const tiers = partitionBoardTiers(mixed, icebox, done, dropped)
  assert.equal(tiers.upNext.length, 20)
  assert.equal(tiers.backlogReady.length, 4)
  assert.equal(tiers.totalReadyAuto, 24)
  // Expedited task ab-22 beats non-expedited p1 ab-23 and accepted proposal ab-104 (proposal:false, is_proposal:true)
  assert.equal(tiers.upNext[0].id, 'ab-22')
  assert.equal(tiers.upNext[1].id, 'ab-23')
  assert.equal(tiers.upNext[2].id, 'ab-104')
  assert.equal(taskTierBadge(tiers.upNext[2]).label, 'Ready')
  // Proposals sorted by priority first (p1 ab-101 before p2 ab-100); accepted ab-104 is NOT in proposals
  assert.deepEqual(
    tiers.proposals.map((t) => t.id),
    ['ab-101', 'ab-100']
  )
  assert.deepEqual(
    tiers.waiting.map((t) => t.id),
    ['ab-102']
  )
  assert.deepEqual(
    tiers.blocked.map((t) => t.id),
    ['ab-103']
  )
  // Icebox sorted newest cooled first
  assert.deepEqual(
    tiers.icebox.map((t) => t.id),
    ['ab-201', 'ab-200']
  )
  assert.equal(tiers.done.length, 1)
  assert.equal(tiers.dropped.length, 1)

  assert.equal(taskTierBadge(tiers.icebox[0]).label, 'Icebox')
  assert.equal(taskTierBadge(tiers.proposals[0]).label, 'Manual')
  assert.equal(taskTierBadge(tiers.proposals[1]).label, 'Proposal')
  assert.equal(taskTierBadge(tiers.waiting[0]).label, 'Scheduled')
  assert.equal(taskTierBadge(tiers.dropped[0]).label, 'Dropped')
})

test('worker supports global search (merging icebox), ask history, runs, run logs, leases, and feedback board', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'af-v040-'))
  try {
    const calls: string[][] = []
    const runner: CliRunner = async (_bin, args) => {
      calls.push(args)
      const cmd = args[0]
      if (cmd === 'boards') {
        return {
          stdout: JSON.stringify([
            {
              slug: 'agent-board',
              title: 'agent-board',
              status: 'active',
              autopilot: true,
              parallel_tasks: 3,
              deploy_mode: 'manual',
              goal_review_every_secs: 21600,
              counts: { open: 10, doing: 0, review: 0, blocked: 0, done: 10, dropped: 2, ready: 3, ready_auto: 2 }
            },
            {
              slug: 'board-feedback',
              title: 'Board feedback',
              kind: 'inbox',
              status: 'active',
              counts: { open: 1, doing: 0, review: 0, blocked: 0, done: 50, dropped: 0, ready: 1, ready_auto: 1 }
            }
          ]),
          stderr: ''
        }
      }
      if (cmd === 'leases') {
        return {
          stdout: JSON.stringify([
            {
              id: 7,
              agent: 'orca:abc',
              task: 'agent-board-1098',
              repo: 'github.com/syz51/agent-board',
              glob: 'crates/board/src/lib.rs',
              created_at: '2026-12-26T12:00:00Z',
              expires_at: '2026-12-26T13:00:00Z'
            }
          ]),
          stderr: ''
        }
      }
      if (cmd === 'ls' && args.includes('--search')) {
        if (args.includes('--icebox')) {
          return {
            stdout: JSON.stringify([
              { id: 'agent-board-154', board: 'agent-board', title: 'Cooled match', status: 'open', cooled_at: '2026-12-20T00:00:00Z', updated_at: '2026-12-20T00:00:00Z' },
              { id: 'agent-board-1094', board: 'agent-board', title: 'Dup match', status: 'done', updated_at: '2026-12-26T12:00:00Z' }
            ]),
            stderr: ''
          }
        }
        return {
          stdout: JSON.stringify([
            { id: 'agent-board-1094', board: 'agent-board', title: 'Create board', status: 'done', snippet: 'Matched [orca-plugins] here', updated_at: '2026-12-26T12:00:00Z' }
          ]),
          stderr: ''
        }
      }
      if (cmd === 'asks') {
        return {
          stdout: JSON.stringify([
            {
              id: 300,
              board: 'agent-board',
              task: 'agent-board-1000',
              kind: 'decision',
              status: 'answered',
              question: 'Approve?',
              options: ['Yes', 'No'],
              agent: 'orca:1',
              created_at: '2026-12-25T10:00:00Z',
              answer: 'Yes',
              answered_at: '2026-12-25T11:00:00Z',
              answered_via: 'web'
            }
          ]),
          stderr: ''
        }
      }
      if (cmd === 'runs') {
        return {
          stdout: JSON.stringify([
            {
              id: 'run-xyz',
              board: 'agent-board',
              task_id: 'agent-board-1094',
              title: 'work agent-board-1094',
              kind: 'worker',
              device: 'dev-workstation',
              state: 'succeeded',
              started_at: '2026-12-26T12:00:00Z',
              updated_at: '2026-12-26T12:05:00Z'
            }
          ]),
          stderr: ''
        }
      }
      if (cmd === 'logs') {
        return {
          stdout: JSON.stringify([
            { seq: 2, run_id: 'run-xyz', kind: 'phase', at: '2026-12-26T12:05:00Z', summary: 'completed' },
            { seq: 1, run_id: 'run-xyz', kind: 'phase', at: '2026-12-26T12:00:00Z', summary: 'started' }
          ]),
          stderr: ''
        }
      }
      return { stdout: '[]', stderr: '' }
    }

    const host = mockHost({
      results: {
        'workspace.readContext': null,
        'workspace.list': { workspaces: [], truncated: false },
        'statusBar.update': { ok: true }
      }
    })

    const worker = await mountWorker(
      { default: createWorker({ runner, home: tmp, disableTimer: true }) },
      { host }
    )

    const snap = (await worker.request('fleet.snapshot', { force: true })) as FleetStatePayload
    assert.equal(snap.snapshot.boards.length, 1)
    assert.equal(snap.snapshot.feedbackBoard?.slug, 'board-feedback')
    assert.equal(snap.snapshot.leases.length, 1)
    assert.equal(snap.snapshot.leases[0].glob, 'crates/board/src/lib.rs')

    const search = (await worker.request('fleet.search', {
      query: 'orca-plugins',
      includeIcebox: true
    })) as SearchResultPayload
    assert.equal(search.error, null)
    assert.deepEqual(
      search.tasks.map((t) => t.id),
      ['agent-board-1094', 'agent-board-154']
    )
    assert.equal(search.tasks[0].snippet, 'Matched [orca-plugins] here')

    const asks = (await worker.request('fleet.asks', { status: 'answered' })) as AsksListPayload
    assert.equal(asks.error, null)
    assert.equal(asks.asks.length, 1)
    assert.equal(asks.asks[0].answer, 'Yes')
    assert.equal(asks.asks[0].answeredVia, 'web')

    const runs = (await worker.request('fleet.runs', { taskId: 'agent-board-1094' })) as RunsListPayload
    assert.equal(runs.error, null)
    assert.equal(runs.runs.length, 1)

    const logs = (await worker.request('fleet.runLogs', { runId: 'run-xyz' })) as RunLogsPayload
    assert.equal(logs.error, null)
    assert.deepEqual(
      logs.events.map((e) => e.seq),
      [1, 2]
    )

    const boardDet = (await worker.request('fleet.boardDetail', {
      board: 'agent-board'
    })) as BoardDetailPayload
    assert.equal(boardDet.error, null)
    assert.ok(calls.some((c) => c.includes('--status') && c.includes('done') && c.includes('--since') && c.includes('30d')))
    assert.ok(calls.some((c) => c.includes('--status') && c.includes('dropped') && c.includes('--since') && c.includes('30d')))

    assert.equal(parseFeedbackBoard([{ slug: 'board-feedback', status: 'active' }])?.slug, 'board-feedback')
    assert.equal(parseLeases([{ id: 1, glob: 'a.rs', repo: 'r', agent: 'a' }]).length, 1)
    assert.equal(parseRunLogs([{ seq: 1, run_id: 'r', kind: 'phase', summary: 'ok' }]).length, 1)
    assert.ok(calls.some((c) => c.includes('--icebox') && c.includes('--search')))

    await worker.deactivate()
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('dashboard CSS locks viewport shell, fixed left rail width, and stable scrollbar gutters across boards', () => {
  const cssPath = fileURLToPath(new URL('./ui/styles.css', import.meta.url))
  const css = readFileSync(cssPath, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')

  const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const findRule = (source: string, selector: string): { body: string; index: number } | null => {
    const re = new RegExp(`(?:^|[}\\s])${escapeRe(selector)}\\s*\\{([^{}]*)\\}`, 'm')
    const match = re.exec(source)
    return match ? { body: match[1], index: match.index } : null
  }
  const hasDecl = (body: string, prop: string, val: string): boolean => {
    const re = new RegExp(`(?:^|[;\\s])${escapeRe(prop)}\\s*:\\s*${escapeRe(val)}\\s*(?:;|$)`)
    return re.test(body)
  }

  const htmlBody = findRule(css, 'html, body')
  assert.ok(htmlBody, 'html, body rule should exist')
  assert.ok(hasDecl(htmlBody.body, 'height', '100%'))
  assert.ok(hasDecl(htmlBody.body, 'overflow', 'hidden'))

  const app = findRule(css, '#app')
  assert.ok(app, '#app rule should bind viewport height so .app-root height:100% resolves')
  assert.ok(hasDecl(app.body, 'width', '100%'))
  assert.ok(hasDecl(app.body, 'height', '100%'))
  assert.ok(hasDecl(app.body, 'overflow', 'hidden'))

  const layout = findRule(css, '.dashboard-layout')
  assert.ok(layout, '.dashboard-layout rule should exist')
  assert.ok(hasDecl(layout.body, 'grid-template-columns', '220px minmax(0, 1fr)'))
  assert.ok(hasDecl(layout.body, 'grid-template-rows', 'minmax(0, 1fr)'))
  assert.ok(hasDecl(layout.body, 'overflow', 'hidden'))

  const rail = findRule(css, '.rail')
  assert.ok(rail, '.rail rule should exist')
  assert.ok(hasDecl(rail.body, 'width', '220px'))
  assert.ok(hasDecl(rail.body, 'min-width', '220px'))
  assert.ok(hasDecl(rail.body, 'max-width', '220px'))
  assert.ok(hasDecl(rail.body, 'min-height', '0'))
  assert.ok(hasDecl(rail.body, 'overflow-y', 'auto'))
  assert.ok(hasDecl(rail.body, 'overflow-x', 'hidden'))
  assert.ok(hasDecl(rail.body, 'scrollbar-gutter', 'stable'))

  const railChildren = findRule(css, '.rail > *')
  assert.ok(railChildren, '.rail > * should prevent vertical flex shrinking when scrolling')
  assert.ok(hasDecl(railChildren.body, 'flex-shrink', '0'))

  const narrowMediaMatch = /@media\s*\(\s*max-width:\s*720px\s*\)\s*\{([\s\S]*?)\n\}/.exec(css)
  assert.ok(narrowMediaMatch, '@media (max-width: 720px) override should exist')
  assert.ok(
    narrowMediaMatch.index > rail.index,
    '@media (max-width: 720px) must appear after base .rail so narrow width override wins'
  )
  const narrowRail = findRule(narrowMediaMatch[1], '.rail')
  assert.ok(narrowRail, 'narrow .rail override should exist')
  assert.ok(hasDecl(narrowRail.body, 'width', '100%'))
  assert.ok(hasDecl(narrowRail.body, 'min-width', '0'))
  assert.ok(hasDecl(narrowRail.body, 'max-width', 'none'))

  for (const sel of ['.main-canvas', '.sidebar-canvas', '.detail-body']) {
    const rule = findRule(css, sel)
    assert.ok(rule, `${sel} rule should exist`)
    assert.ok(hasDecl(rule.body, 'min-height', '0'))
    assert.ok(hasDecl(rule.body, 'overflow-y', 'auto'))
    assert.ok(hasDecl(rule.body, 'overflow-x', 'hidden'))
    assert.ok(hasDecl(rule.body, 'scrollbar-gutter', 'stable'))
    const childrenRule = findRule(css, `${sel} > *`)
    assert.ok(childrenRule && hasDecl(childrenRule.body, 'flex-shrink', '0'))
  }

  const sbInput = findRule(css, '.sidebar-canvas > .text-input')
  assert.ok(sbInput && hasDecl(sbInput.body, 'flex', '0 0 auto'))

  const cols2 = findRule(css, '.cols-2')
  assert.ok(cols2, '.cols-2 rule should exist')
  assert.ok(hasDecl(cols2.body, 'grid-template-columns', 'minmax(0, 1.25fr) minmax(0, 0.95fr)'))
  assert.ok(hasDecl(cols2.body, 'min-width', '0'))
})

interface MockNode {
  textContent: string
}

class MockElement implements MockNode {
  tagName: string
  className = ''
  id = ''
  value = ''
  scrollTop = 0
  selectionStart: number | null = null
  selectionEnd: number | null = null
  children: MockNode[] = []
  attributes = new Map<string, string>()
  listeners = new Map<string, ((ev: unknown) => void)[]>()
  private readonly doc: MockDocument

  constructor(tag: string, doc: MockDocument) {
    this.tagName = tag.toUpperCase()
    this.doc = doc
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value)
    if (name === 'id') this.id = value
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null
  }

  addEventListener(type: string, fn: (ev: unknown) => void): void {
    const list = this.listeners.get(type) ?? []
    list.push(fn)
    this.listeners.set(type, list)
  }

  appendChild(child: MockNode): MockNode {
    this.children.push(child)
    return child
  }

  replaceChildren(...nodes: MockNode[]): void {
    this.children = [...nodes]
  }

  focus(): void {
    this.doc.activeElement = this
  }

  select(): void {}

  setSelectionRange(start: number, end: number): void {
    this.selectionStart = start
    this.selectionEnd = end
  }

  click(): void {
    this.dispatchEvent('click', {
      currentTarget: this,
      target: this,
      stopPropagation: () => {},
      preventDefault: () => {}
    })
  }

  dispatchEvent(type: string, ev: unknown = {}): void {
    for (const fn of this.listeners.get(type) ?? []) {
      fn(ev)
    }
  }

  get textContent(): string {
    return this.children.map((c) => c.textContent).join('')
  }

  set textContent(val: string) {
    this.children = [{ textContent: val }]
  }

  findAll(pred: (el: MockElement) => boolean): MockElement[] {
    const out: MockElement[] = []
    const walk = (node: MockNode): void => {
      if (node instanceof MockElement) {
        if (pred(node)) out.push(node)
        for (const child of node.children) walk(child)
      }
    }
    walk(this)
    return out
  }

  querySelector(selector: string): MockElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }

  querySelectorAll(selector: string): MockElement[] {
    if (selector.startsWith('.')) {
      const cls = selector.slice(1)
      return this.findAll((el) => el.className.split(/\s+/).includes(cls))
    }
    if (selector === '[data-live-iso]') {
      return this.findAll((el) => el.attributes.has('data-live-iso'))
    }
    const attrEq = selector.match(/^\[([a-zA-Z0-9_-]+)="([^"]+)"\]$/)
    if (attrEq) {
      const [, attr, val] = attrEq
      return this.findAll((el) => el.attributes.get(attr) === val)
    }
    return []
  }

  getBoundingClientRect(): { top: number; height: number } {
    return { top: 0, height: 30 }
  }

  contains(other: unknown): boolean {
    if (other === this) return true
    for (const child of this.children) {
      if (child === other) return true
      if (child instanceof MockElement && child.contains(other)) return true
    }
    return false
  }
}

class MockDocument {
  hidden = true
  activeElement: MockElement | null = null
  root: MockElement
  listeners = new Map<string, ((ev: unknown) => void)[]>()

  constructor() {
    this.root = new MockElement('div', this)
    this.root.id = 'app'
  }

  getElementById(id: string): MockElement | null {
    if (id === 'app') return this.root
    return this.root.findAll((el) => el.id === id)[0] ?? null
  }

  createElement(tag: string): MockElement {
    return new MockElement(tag, this)
  }

  createTextNode(text: string): MockNode {
    return { textContent: text }
  }

  addEventListener(type: string, fn: (ev: unknown) => void): void {
    const list = this.listeners.get(type) ?? []
    list.push(fn)
    this.listeners.set(type, list)
  }

  removeEventListener(type: string, fn: (ev: unknown) => void): void {
    const list = this.listeners.get(type)
    if (!list) return
    const next = list.filter((entry) => entry !== fn)
    if (next.length === 0) this.listeners.delete(type)
    else this.listeners.set(type, next)
  }

  dispatchEvent(type: string, ev: unknown = {}): void {
    for (const fn of [...(this.listeners.get(type) ?? [])]) {
      fn(ev)
    }
  }

  querySelectorAll(selector: string): MockElement[] {
    return this.root.querySelectorAll(selector)
  }
}

class MockWindow {
  listeners = new Map<string, ((ev: unknown) => void)[]>()

  addEventListener(type: string, fn: (ev: unknown) => void): void {
    const list = this.listeners.get(type) ?? []
    list.push(fn)
    this.listeners.set(type, list)
  }

  removeEventListener(type: string, fn: (ev: unknown) => void): void {
    const list = this.listeners.get(type)
    if (!list) return
    const next = list.filter((entry) => entry !== fn)
    if (next.length === 0) this.listeners.delete(type)
    else this.listeners.set(type, next)
  }

  dispatchEvent(type: string, ev: unknown = {}): void {
    for (const fn of [...(this.listeners.get(type) ?? [])]) {
      fn(ev)
    }
  }
}

function makeUiSnapshot(overrides: Partial<FleetStatePayload> = {}): FleetStatePayload {
  return {
    snapshot: {
      runs: [
        {
          id: 'run-1',
          board: 'agent-board',
          taskId: 'agent-board-1',
          title: 'work agent-board-1 Initial run',
          kind: 'worker',
          origin: 'managed',
          runner: 'acp',
          device: 'dev-workstation',
          state: 'running',
          startedAt: '2026-12-26T12:00:00Z',
          updatedAt: '2026-12-26T12:01:00Z',
          cwd: null,
          attachHint: null,
          locks: []
        }
      ],
      asks: [],
      secrets: [],
      boards: [
        {
          slug: 'agent-board',
          title: 'agent-board',
          goal: 'Keep fleet green',
          kind: 'project',
          status: 'active',
          autopilot: true,
          parallelTasks: 2,
          usageStopAt: 90,
          deployMode: 'manual',
          goalReviewEverySecs: null,
          homeDevices: [],
          openAsks: 0,
          repos: ['github.com/syz51/agent-board'],
          counts: { open: 2, doing: 1, review: 0, blocked: 0, done: 1, dropped: 0, ready: 2, readyAuto: 2 }
        }
      ],
      feedbackBoard: null,
      activeTasks: [],
      leases: [],
      usage: null,
      devices: []
    },
    focusedBoard: null,
    webUrl: null,
    updatedAt: 1000,
    error: null,
    canAnswerAsks: true,
    autoFollowWorkspace: false,
    boardOrder: [],
    ...overrides
  }
}

function makeUiTask(id: string, title: string, board = 'agent-board') {
  return {
    id,
    board,
    title,
    status: 'open',
    priority: 'p2',
    size: 's',
    auto: true,
    ready: true,
    isProposal: false,
    expedited: false,
    rank: 1,
    reportCount: 0,
    notBefore: null,
    cooledAt: null,
    parent: null,
    ownerHandle: null,
    blockers: [],
    blockedReason: null,
    prUrl: null,
    snippet: null,
    createdAt: '2026-12-26T10:00:00Z',
    updatedAt: '2026-12-26T12:00:00Z'
  }
}

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve()
  }
}

function mountUiHarness(
  surface: 'dashboard' | 'sidebar',
  onRequest: (
    method: string,
    input: Record<string, unknown>,
    options?: { timeoutMs?: number }
  ) => Promise<unknown> | unknown,
  options: {
    storage?: Record<string, unknown>
    storageGet?: (key: string) => Promise<unknown> | unknown
    documentGet?: () => Promise<{ content: { kind: 'text'; text: string } }>
  } = {}
) {
  const doc = new MockDocument()
  const win = new MockWindow()
  const pluginListeners = new Map<string, ((payload: unknown) => void)[]>()
  const orcaListeners = new Map<string, ((payload: unknown) => void)[]>()
  const disposedSubs: string[] = []
  const requests: {
    method: string
    input: Record<string, unknown>
    options?: { timeoutMs?: number }
  }[] = []
  const storage = options.storage ?? {}
  const storageReads: string[] = []
  const storageDeletes: string[] = []

  const g = globalThis as Record<string, unknown>
  const prevDoc = g.document
  const prevWin = g.window
  const prevOrca = g.orca

  g.document = doc
  g.window = win
  g.orca = {
    plugin: {
      request: async (
        method: string,
        input: Record<string, unknown> = {},
        options?: { timeoutMs?: number }
      ) => {
        requests.push({ method, input, options })
        return onRequest(method, input, options)
      },
      on: (event: string, fn: (payload: unknown) => void) => {
        const list = pluginListeners.get(event) ?? []
        list.push(fn)
        pluginListeners.set(event, list)
        return {
          dispose: () => {
            disposedSubs.push(event)
            const cur = pluginListeners.get(event)
            if (!cur) return
            const next = cur.filter((entry) => entry !== fn)
            if (next.length === 0) pluginListeners.delete(event)
            else pluginListeners.set(event, next)
          }
        }
      }
    },
    on: (event: string, fn: (payload: unknown) => void) => {
      const list = orcaListeners.get(event) ?? []
      list.push(fn)
      orcaListeners.set(event, list)
      return {
        dispose: () => {
          disposedSubs.push(event)
          const cur = orcaListeners.get(event)
          if (!cur) return
          const next = cur.filter((entry) => entry !== fn)
          if (next.length === 0) orcaListeners.delete(event)
          else orcaListeners.set(event, next)
        }
      }
    },
    storage: {
      get: async (key: string) => {
        storageReads.push(key)
        if (options.storageGet) return options.storageGet(key)
        return storage[key]
      },
      delete: async (key: string) => {
        storageDeletes.push(key)
        delete storage[key]
      }
    },
    document:
      surface === 'dashboard'
        ? {
            get: async () =>
              options.documentGet
                ? options.documentGet()
                : { content: { kind: 'text', text: '' } }
          }
        : undefined
  }

  const disposeApp = bootFleetApp(surface)

  return {
    doc,
    win,
    requests,
    storageReads,
    storageDeletes,
    pluginListeners,
    orcaListeners,
    disposedSubs,
    dispose: disposeApp,
    emit(event: string, payload: unknown): void {
      for (const fn of [...(pluginListeners.get(event) ?? [])]) {
        fn(payload)
      }
    },
    emitOrca(event: string, payload?: unknown): void {
      for (const fn of [...(orcaListeners.get(event) ?? [])]) {
        fn(payload)
      }
    },
    cleanup(): void {
      disposeApp()
      if (prevDoc === undefined) delete g.document
      else g.document = prevDoc
      if (prevWin === undefined) delete g.window
      else g.window = prevWin
      if (prevOrca === undefined) delete g.orca
      else g.orca = prevOrca
    }
  }
}

test('dashboard manual refresh reloads snapshot plus active boardDetail, runsList, and non-open asks', async () => {
  let detailVersion = 1
  let runsVersion = 1
  let asksVersion = 1
  let snapUpdatedAt = 1000
  let emitUpdatedOnRefresh = true

  const ui = mountUiHarness('dashboard', (method, input) => {
    if (method === 'fleet.snapshot') {
      return makeUiSnapshot({ updatedAt: snapUpdatedAt })
    }
    if (method === 'fleet.refresh') {
      snapUpdatedAt += 1000
      const payload = makeUiSnapshot({ updatedAt: snapUpdatedAt })
      if (emitUpdatedOnRefresh) {
        ui.emit('fleet.updated', payload)
      }
      return payload
    }
    if (method === 'fleet.boardDetail') {
      return {
        board: String(input.board),
        tasks: [makeUiTask(`agent-board-${detailVersion}`, `Board Task v${detailVersion}`)],
        iceboxTasks: [],
        recentDone: [],
        recentDropped: [],
        error: null
      } satisfies BoardDetailPayload
    }
    if (method === 'fleet.runs') {
      return {
        runs: [
          {
            id: `run-v${runsVersion}`,
            board: 'agent-board',
            taskId: 'agent-board-1',
            title: `work agent-board-1 Run v${runsVersion}`,
            kind: 'worker',
            origin: 'managed',
            runner: 'acp',
            device: 'dev-workstation',
            state: 'succeeded',
            startedAt: '2026-12-26T12:00:00Z',
            updatedAt: '2026-12-26T12:05:00Z',
            cwd: null,
            attachHint: null,
            locks: []
          }
        ],
        error: null
      } satisfies RunsListPayload
    }
    if (method === 'fleet.asks') {
      return {
        status: String(input.status),
        board: null,
        asks: [
          {
            id: 500 + asksVersion,
            board: 'agent-board',
            task: 'agent-board-1',
            kind: 'decision',
            status: 'answered',
            question: `Answered Ask v${asksVersion}`,
            options: ['Yes'],
            agent: 'orca:1',
            createdAt: '2026-12-26T11:00:00Z',
            answer: 'Yes',
            answeredAt: '2026-12-26T11:05:00Z',
            answeredVia: 'web'
          }
        ],
        error: null
      } satisfies AsksListPayload
    }
    return {}
  })

  try {
    await flushMicrotasks()

    const findButton = (label: string): MockElement => {
      const btn = ui.doc.root
        .findAll((el) => el.tagName === 'BUTTON')
        .find((el) => el.textContent.trim() === label || el.textContent.includes(label))
      assert.ok(btn, `Expected button containing "${label}"`)
      return btn
    }

    // 1. Zoom into agent-board, then click Refresh
    findButton('agent-board').click()
    await flushMicrotasks()
    assert.ok(ui.doc.root.textContent.includes('Board Task v1'))

    detailVersion = 2
    ui.requests.length = 0
    findButton('↻').click()
    await flushMicrotasks()
    assert.deepEqual(
      ui.requests.map((r) => r.method),
      ['fleet.boardDetail', 'fleet.refresh']
    )
    assert.ok(ui.doc.root.textContent.includes('Board Task v2'))

    // 2. Open Runs & Logs, then click Refresh
    findButton('Runs & Logs').click()
    await flushMicrotasks()
    assert.ok(ui.doc.root.textContent.includes('Run v1'))

    runsVersion = 2
    ui.requests.length = 0
    findButton('↻').click()
    await flushMicrotasks()
    assert.deepEqual(
      ui.requests.map((r) => r.method),
      ['fleet.runs', 'fleet.refresh']
    )
    assert.ok(ui.doc.root.textContent.includes('Run v2'))

    // 3. Open Needs You -> Answered, then click Refresh (also test without fleet.updated echo)
    emitUpdatedOnRefresh = false
    findButton('Needs You').click()
    await flushMicrotasks()
    findButton('Answered').click()
    await flushMicrotasks()
    assert.ok(ui.doc.root.textContent.includes('Answered Ask v1'))

    asksVersion = 2
    ui.requests.length = 0
    findButton('↻').click()
    await flushMicrotasks()
    assert.deepEqual(
      ui.requests.map((r) => r.method),
      ['fleet.asks', 'fleet.refresh']
    )
    assert.ok(ui.doc.root.textContent.includes('Answered Ask v2'))
  } finally {
    ui.cleanup()
  }
})

test('periodic fleet.updated refreshes zoomed board silently without flicker, overlap, or wiping cache on error', async () => {
  let pendingDetailResolve: ((payload: BoardDetailPayload) => void) | null = null
  const resolvePendingDetail = (payload: BoardDetailPayload): void => {
    const resolve = pendingDetailResolve
    assert.ok(resolve)
    pendingDetailResolve = null
    resolve(payload)
  }
  let failNextDetail = false
  let detailCalls = 0

  const ui = mountUiHarness('dashboard', (method, input) => {
    if (method === 'fleet.snapshot') {
      return makeUiSnapshot({ updatedAt: 1000 })
    }
    if (method === 'fleet.boardDetail') {
      detailCalls += 1
      if (detailCalls === 1) {
        return {
          board: String(input.board),
          tasks: [makeUiTask('agent-board-1', 'Initial Cached Task')],
          iceboxTasks: [],
          recentDone: [],
          recentDropped: [],
          error: null
        } satisfies BoardDetailPayload
      }
      if (failNextDetail) {
        failNextDetail = false
        return {
          board: String(input.board),
          tasks: [],
          iceboxTasks: [],
          recentDone: [],
          recentDropped: [],
          error: 'transient cli timeout'
        } satisfies BoardDetailPayload
      }
      return new Promise<BoardDetailPayload>((resolve) => {
        pendingDetailResolve = resolve
      })
    }
    return {}
  })

  try {
    await flushMicrotasks()
    const boardBtn = ui.doc.root
      .findAll((el) => el.tagName === 'BUTTON')
      .find((el) => el.textContent.includes('agent-board'))
    assert.ok(boardBtn)
    boardBtn.click()
    await flushMicrotasks()
    assert.equal(detailCalls, 1)
    assert.ok(ui.doc.root.textContent.includes('Initial Cached Task'))

    // First poll: triggers silent boardDetail without wiping cached UI
    ui.emit('fleet.updated', makeUiSnapshot({ updatedAt: 2000 }))
    await flushMicrotasks()
    assert.equal(detailCalls, 2)
    assert.ok(ui.doc.root.textContent.includes('Initial Cached Task'))
    assert.ok(!ui.doc.root.textContent.includes('Loading agent-board tasks'))

    // Second poll while first is still in flight: must NOT launch an overlapping request
    ui.emit('fleet.updated', makeUiSnapshot({ updatedAt: 3000 }))
    await flushMicrotasks()
    assert.equal(detailCalls, 2)

    // Complete in-flight silent refresh: new task appears
    resolvePendingDetail({
      board: 'agent-board',
      tasks: [makeUiTask('agent-board-2', 'Fresh Polled Task')],
      iceboxTasks: [],
      recentDone: [],
      recentDropped: [],
      error: null
    })
    await flushMicrotasks()
    assert.ok(ui.doc.root.textContent.includes('Fresh Polled Task'))

    // Transient poll failure must NOT wipe cached tasks
    failNextDetail = true
    ui.emit('fleet.updated', makeUiSnapshot({ updatedAt: 4000 }))
    await flushMicrotasks()
    assert.equal(detailCalls, 3)
    assert.ok(ui.doc.root.textContent.includes('Fresh Polled Task'))
    assert.ok(!ui.doc.root.textContent.includes('transient cli timeout'))

    // While typing in an input, poll must defer until focusout
    const filterInput = ui.doc.getElementById('af-queue-filter')
    assert.ok(filterInput)
    filterInput.focus()
    ui.emit('fleet.updated', makeUiSnapshot({ updatedAt: 5000 }))
    await flushMicrotasks()
    assert.equal(detailCalls, 3)

    ui.doc.activeElement = null
    ui.doc.dispatchEvent('focusout')
    await new Promise((r) => setTimeout(r, 70))
    await flushMicrotasks()
    assert.equal(detailCalls, 4)
    resolvePendingDetail({
      board: 'agent-board',
      tasks: [makeUiTask('agent-board-3', 'Post-Typing Task')],
      iceboxTasks: [],
      recentDone: [],
      recentDropped: [],
      error: null
    })
    await flushMicrotasks()
    assert.ok(ui.doc.root.textContent.includes('Post-Typing Task'))
  } finally {
    ui.cleanup()
  }
})

test('sidebar autoFollowWorkspace poll loads boardDetail and sidebar Refresh updates active board or ask history', async () => {
  let detailVersion = 1
  let asksVersion = 1
  let snapUpdatedAt = 1000
  let autoFollow = false

  const ui = mountUiHarness('sidebar', (method, input) => {
    if (method === 'fleet.snapshot') {
      return makeUiSnapshot({ updatedAt: snapUpdatedAt, autoFollowWorkspace: false, focusedBoard: null })
    }
    if (method === 'fleet.refresh') {
      snapUpdatedAt += 1000
      const payload = makeUiSnapshot({
        updatedAt: snapUpdatedAt,
        autoFollowWorkspace: autoFollow,
        focusedBoard: autoFollow ? 'agent-board' : null
      })
      ui.emit('fleet.updated', payload)
      return payload
    }
    if (method === 'fleet.boardDetail') {
      return {
        board: String(input.board),
        tasks: [makeUiTask(`agent-board-${detailVersion}`, `AutoFollowed Task v${detailVersion}`)],
        iceboxTasks: [],
        recentDone: [],
        recentDropped: [],
        error: null
      } satisfies BoardDetailPayload
    }
    if (method === 'fleet.asks') {
      return {
        status: String(input.status),
        board: null,
        asks: [
          {
            id: 700 + asksVersion,
            board: 'agent-board',
            task: 'agent-board-1',
            kind: 'decision',
            status: 'answered',
            question: `Sidebar Ask History v${asksVersion}`,
            options: ['Approve'],
            agent: 'orca:1',
            createdAt: '2026-12-26T11:00:00Z',
            answer: 'Approve',
            answeredAt: '2026-12-26T11:05:00Z',
            answeredVia: 'web'
          }
        ],
        error: null
      } satisfies AsksListPayload
    }
    return {}
  })

  try {
    await flushMicrotasks()
    assert.equal(
      ui.requests.filter((r) => r.method === 'fleet.boardDetail').length,
      0
    )

    // autoFollowWorkspace poll transitions sidebar scope from 'all' to 'agent-board' and loads tiers
    ui.emit(
      'fleet.updated',
      makeUiSnapshot({
        updatedAt: 2000,
        autoFollowWorkspace: true,
        focusedBoard: 'agent-board'
      })
    )
    await flushMicrotasks()
    assert.equal(
      ui.requests.filter((r) => r.method === 'fleet.boardDetail' && r.input.board === 'agent-board').length,
      1
    )
    assert.ok(ui.doc.root.textContent.includes('AutoFollowed Task v1'))

    const findButton = (label: string): MockElement => {
      const btn = ui.doc.root
        .findAll((el) => el.tagName === 'BUTTON')
        .find((el) => el.textContent.trim() === label || el.textContent.includes(label))
      assert.ok(btn, `Expected button containing "${label}"`)
      return btn
    }

    // Clicking Sidebar Refresh while zoomed reloads both snapshot and boardDetail (once, no echo dup)
    autoFollow = true
    detailVersion = 2
    ui.requests.length = 0
    findButton('↻').click()
    await flushMicrotasks()
    assert.deepEqual(
      ui.requests.map((r) => r.method),
      ['fleet.boardDetail', 'fleet.refresh']
    )
    assert.ok(ui.doc.root.textContent.includes('AutoFollowed Task v2'))

    // Return to All -> Asks tab -> All History, then click Sidebar Refresh
    autoFollow = false
    findButton('← All').click()
    await flushMicrotasks()
    findButton('Asks').click()
    await flushMicrotasks()
    findButton('All History').click()
    await flushMicrotasks()
    assert.ok(ui.doc.root.textContent.includes('Sidebar Ask History v1'))

    asksVersion = 2
    ui.requests.length = 0
    findButton('↻').click()
    await flushMicrotasks()
    assert.deepEqual(
      ui.requests.map((r) => r.method),
      ['fleet.asks', 'fleet.refresh']
    )
    assert.ok(ui.doc.root.textContent.includes('Sidebar Ask History v2'))
  } finally {
    ui.cleanup()
  }
})

test('BoardClient.runJson places --json and option flags before -- for positional args', async () => {
  const seen: string[][] = []
  const client = new BoardClient(async (_bin, args) => {
    seen.push(args)
    return { stdout: '{"ok":true}', stderr: '' }
  })

  await client.runJson('/usr/local/bin/board', ['boards'])
  await client.runJson('/usr/local/bin/board', ['note'], {
    positionalArgs: ['orca-plugins-3', '-hello']
  })
  await client.runJson('/usr/local/bin/board', ['cancel', '--reason=- test'], {
    positionalArgs: ['run-999']
  })
  await client.runJson('/usr/local/bin/board', ['answer', '--', '274', '- option B'])
  await client.runJson('/usr/local/bin/board', ['steer', '--json', '--', 'run-999', '- check logs'])

  assert.deepEqual(seen, [
    ['boards', '--json'],
    ['note', '--json', '--', 'orca-plugins-3', '-hello'],
    ['cancel', '--reason=- test', '--json', '--', 'run-999'],
    ['answer', '--json', '--', '274', '- option B'],
    ['steer', '--json', '--', 'run-999', '- check logs']
  ])
})

test('worker separates CLI flags from leading-hyphen user text and validates runId in steer and cancel', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'af-flags-'))
  mkdirSync(join(tmp, '.local', 'share', 'agent-board-user'), { recursive: true })
  writeFileSync(join(tmp, '.local', 'share', 'agent-board-user', 'token'), 'demo-token\n', 'utf8')

  try {
    const { runner, calls } = makeMockCli()
    const host = mockHost({
      settings: {
        boardBin: '/usr/local/bin/board',
        boardUserHome: '~/.local/share/agent-board-user'
      },
      results: {
        'workspace.readContext': null,
        'workspace.list': { workspaces: [], truncated: false },
        'statusBar.update': { ok: true }
      }
    })

    const worker = await mountWorker(
      { default: createWorker({ runner, home: tmp, disableTimer: true }) },
      { host }
    )

    const noteRes = (await worker.request('fleet.addNote', {
      taskId: 'agent-board-1078',
      text: '  -hello world  '
    })) as ActionResult
    assert.equal(noteRes.ok, true)

    const steerRes = (await worker.request('fleet.steer', {
      runId: 'run:abc_1.2-3',
      message: '- check logs'
    })) as ActionResult
    assert.equal(steerRes.ok, true)

    const cancelWithReason = (await worker.request('fleet.cancel', {
      runId: 'run:abc_1.2-3',
      reason: ' - stop now '
    })) as ActionResult
    assert.equal(cancelWithReason.ok, true)

    const cancelHelpReason = (await worker.request('fleet.cancel', {
      runId: 'run-abc123',
      reason: '--help'
    })) as ActionResult
    assert.equal(cancelHelpReason.ok, true)

    const cancelNoReason = (await worker.request('fleet.cancel', {
      runId: 'run-abc123',
      reason: '   '
    })) as ActionResult
    assert.equal(cancelNoReason.ok, true)

    const answerRes = (await worker.request('fleet.answerAsk', {
      askId: 274,
      answer: '- Use option B'
    })) as ActionResult
    assert.equal(answerRes.ok, true)

    const noteCall = calls.find((c) => c.args[0] === 'note')
    assert.deepEqual(noteCall?.args, [
      'note',
      '--agent',
      'script:orca-agent-fleet',
      '--register',
      '--json',
      '--',
      'agent-board-1078',
      '-hello world'
    ])

    const steerCall = calls.find((c) => c.args[0] === 'steer')
    assert.deepEqual(steerCall?.args, ['steer', '--json', '--', 'run:abc_1.2-3', '- check logs'])

    const cancelCalls = calls.filter((c) => c.args[0] === 'cancel')
    assert.deepEqual(
      cancelCalls.map((c) => c.args),
      [
        ['cancel', '--reason=- stop now', '--json', '--', 'run:abc_1.2-3'],
        ['cancel', '--reason=--help', '--json', '--', 'run-abc123'],
        ['cancel', '--json', '--', 'run-abc123']
      ]
    )

    const answerCall = calls.find((c) => c.args[0] === 'answer')
    assert.deepEqual(answerCall?.args, ['answer', '--json', '--', '274', '- Use option B'])
    assert.equal(answerCall?.boardHome, join(tmp, '.local', 'share', 'agent-board-user'))

    const callsBeforeInvalid = calls.length
    for (const badRunId of ['run bad', '../escape', 'run;rm', '   ', 'run\nid']) {
      const badSteer = (await worker.request('fleet.steer', {
        runId: badRunId,
        message: 'Check logs'
      })) as ActionResult
      assert.equal(badSteer.ok, false)
      assert.equal(badSteer.message, 'Invalid run ID')

      const badCancel = (await worker.request('fleet.cancel', {
        runId: badRunId,
        reason: 'Stop'
      })) as ActionResult
      assert.equal(badCancel.ok, false)
      assert.equal(badCancel.message, 'Invalid run ID')
    }

    const emptySteer = (await worker.request('fleet.steer', {
      runId: '',
      message: 'Check logs'
    })) as ActionResult
    assert.equal(emptySteer.ok, false)

    const emptyCancel = (await worker.request('fleet.cancel', {
      runId: ''
    })) as ActionResult
    assert.equal(emptyCancel.ok, false)

    assert.equal(
      calls.slice(callsBeforeInvalid).filter((c) => c.args[0] === 'steer' || c.args[0] === 'cancel')
        .length,
      0
    )

    await worker.deactivate()
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('orderBoards, reorderBoardGroup, and moveBoardInGroup handle custom order, new boards, paused groups, and no-ops', () => {
  const boards = parseBoards([
    { slug: 'alpha', status: 'active', counts: { doing: 2, review: 0 } },
    { slug: 'beta', status: 'active', counts: { doing: 1, review: 0 } },
    { slug: 'gamma', status: 'active', counts: { doing: 0, review: 0 } },
    { slug: 'delta', status: 'active', counts: { doing: 0, review: 0 } },
    { slug: 'paused-a', status: 'paused', counts: { doing: 0, review: 0 } },
    { slug: 'paused-b', status: 'paused', counts: { doing: 0, review: 0 } }
  ])

  const active = boards.filter((b) => b.status === 'active')
  assert.deepEqual(
    orderBoards(active, []).map((b) => b.slug),
    ['alpha', 'beta', 'delta', 'gamma']
  )

  // Custom order pins known slugs first and appends new boards in default order
  assert.deepEqual(
    orderBoards(active, ['gamma', 'alpha']).map((b) => b.slug),
    ['gamma', 'alpha', 'beta', 'delta']
  )

  // Drag gamma before beta in active group (default: alpha, beta, delta, gamma)
  const afterActiveDrag = reorderBoardGroup(boards, [], 'active', 'gamma', 'beta', 'before')
  assert.deepEqual(afterActiveDrag, ['alpha', 'gamma', 'beta', 'delta'])

  // No-op drag (gamma is already immediately after alpha) returns null
  assert.equal(
    reorderBoardGroup(boards, afterActiveDrag!, 'active', 'gamma', 'alpha', 'after'),
    null
  )
  // Self-drop returns null
  assert.equal(
    reorderBoardGroup(boards, afterActiveDrag!, 'active', 'beta', 'beta', 'before'),
    null
  )

  // Dragging paused-b before paused-a preserves active order
  const afterPausedDrag = reorderBoardGroup(
    boards,
    afterActiveDrag!,
    'paused',
    'paused-b',
    'paused-a',
    'before'
  )
  assert.deepEqual(afterPausedDrag, ['alpha', 'gamma', 'beta', 'delta', 'paused-b', 'paused-a'])

  // Subsequent active drag preserves paused order and transiently absent slugs
  const withStale = [...afterPausedDrag!, 'archived-later']
  const afterSecondActive = reorderBoardGroup(boards, withStale, 'active', 'alpha', 'delta', 'after')
  assert.deepEqual(afterSecondActive, [
    'gamma',
    'beta',
    'delta',
    'alpha',
    'paused-b',
    'paused-a',
    'archived-later'
  ])

  // Keyboard move helper
  assert.equal(moveBoardInGroup(boards, afterActiveDrag!, 'active', 'alpha', -1), null)
  assert.equal(moveBoardInGroup(boards, afterActiveDrag!, 'active', 'delta', 1), null)
  assert.deepEqual(moveBoardInGroup(boards, afterActiveDrag!, 'active', 'gamma', -1), [
    'gamma',
    'alpha',
    'beta',
    'delta'
  ])
  assert.deepEqual(moveBoardInGroup(boards, afterActiveDrag!, 'active', 'alpha', 1), [
    'gamma',
    'alpha',
    'beta',
    'delta'
  ])
})

test('worker loads, persists, broadcasts, validates, and resets boardOrder in local storage', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'af-order-'))
  try {
    const { runner } = makeMockCli()
    const host = mockHost({
      storage: {
        boardOrder: ['dotfiles', 'board-feedback', 'bad slug', 'agent-board', 'dotfiles']
      },
      results: {
        'workspace.readContext': null,
        'workspace.list': { workspaces: [], truncated: false },
        'statusBar.update': { ok: true }
      }
    })

    const worker = await mountWorker(
      { default: createWorker({ runner, home: tmp, disableTimer: true }) },
      { host }
    )

    // Initial snapshot sanitizes stored boardOrder
    const snap = (await worker.request('fleet.snapshot', { force: true })) as FleetStatePayload
    assert.deepEqual(snap.boardOrder, ['dotfiles', 'agent-board'])

    // Saving a new order persists to storage and broadcasts fleet.updated
    const postedBefore = worker.posts.length
    const saveRes = (await worker.request('fleet.setBoardOrder', {
      order: ['agent-board', 'dotfiles']
    })) as ActionResult
    assert.equal(saveRes.ok, true)
    assert.deepEqual(host.data().storage.boardOrder, ['agent-board', 'dotfiles'])
    const updatedAfterSave = worker.posts
      .slice(postedBefore)
      .filter((p) => p.event === 'fleet.updated')
      .pop()
    assert.ok(updatedAfterSave)
    assert.deepEqual((updatedAfterSave.payload as FleetStatePayload).boardOrder, [
      'agent-board',
      'dotfiles'
    ])

    // Invalid input is rejected without mutating saved order
    const invalidRes = (await worker.request('fleet.setBoardOrder', {
      order: ['agent-board', '../escape']
    })) as ActionResult
    assert.equal(invalidRes.ok, false)
    assert.deepEqual(host.data().storage.boardOrder, ['agent-board', 'dotfiles'])

    const feedbackRes = (await worker.request('fleet.setBoardOrder', {
      order: ['board-feedback']
    })) as ActionResult
    assert.equal(feedbackRes.ok, false)

    // Empty array resets board order and deletes the storage key
    const resetRes = (await worker.request('fleet.setBoardOrder', { order: [] })) as ActionResult
    assert.equal(resetRes.ok, true)
    assert.equal('boardOrder' in host.data().storage, false)
    const snapAfterReset = (await worker.request('fleet.snapshot', {})) as FleetStatePayload
    assert.deepEqual(snapAfterReset.boardOrder, [])

    await worker.deactivate()
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('dashboard left rail and sidebar support drag-and-drop board reordering, poll deferral, filter disable, and reset', async () => {
  const makeBoard = (slug: string, status: 'active' | 'paused' = 'active') => ({
    slug,
    title: slug,
    goal: '',
    kind: 'project',
    status,
    autopilot: true,
    parallelTasks: 1,
    usageStopAt: 90,
    deployMode: 'manual',
    goalReviewEverySecs: null,
    homeDevices: [],
    openAsks: 0,
    repos: [],
    counts: { open: 1, doing: 0, review: 0, blocked: 0, done: 0, dropped: 0, ready: 1, readyAuto: 1 }
  })

  const makePayload = (boardOrder: string[] = [], updatedAt = 1000): FleetStatePayload =>
    makeUiSnapshot({
      updatedAt,
      boardOrder,
      snapshot: {
        ...makeUiSnapshot().snapshot,
        boards: [
          makeBoard('alpha', 'active'),
          makeBoard('beta', 'active'),
          makeBoard('gamma', 'active'),
          makeBoard('paused-1', 'paused'),
          makeBoard('paused-2', 'paused')
        ]
      }
    })

  let failNextSave = false
  let persistedOrder: string[] = []

  const ui = mountUiHarness('dashboard', (method, input) => {
    if (method === 'fleet.snapshot') return makePayload(persistedOrder, 1000)
    if (method === 'fleet.setBoardOrder') {
      if (failNextSave) {
        failNextSave = false
        return { ok: false, message: 'storage write failed' } satisfies ActionResult
      }
      persistedOrder = [...(input.order as string[])]
      return { ok: true, message: 'Saved board order' } satisfies ActionResult
    }
    return {}
  })

  const activeBoardButtons = () =>
    ui.doc.root.findAll(
      (el) => el.tagName === 'BUTTON' && el.getAttribute('data-board-group') === 'active'
    )

  const makeDragEvent = (clientY = 5) => ({
    clientY,
    preventDefault: () => {},
    dataTransfer: { effectAllowed: '', dropEffect: '', setData: () => {} },
    relatedTarget: null
  })

  try {
    await flushMicrotasks()

    assert.deepEqual(
      activeBoardButtons().map((el) => el.getAttribute('data-board-slug')),
      ['alpha', 'beta', 'gamma']
    )
    assert.ok(activeBoardButtons().every((el) => el.getAttribute('draggable') === 'true'))

    // Drag gamma before alpha while a background fleet.updated arrives mid-drag
    const buttons = activeBoardButtons()
    buttons[2].dispatchEvent('dragstart', makeDragEvent())
    assert.ok(buttons[2].className.includes('is-dragging'))

    // Mid-drag poll must defer (must not wipe active drag classes)
    ui.emit('fleet.updated', makePayload([], 2000))
    assert.ok(buttons[2].className.includes('is-dragging'))

    // Cross-group dragover onto paused board does not mark drop target
    const pausedBtn = ui.doc.root.findAll(
      (el) => el.getAttribute('data-board-slug') === 'paused-1'
    )[0]
    assert.ok(pausedBtn)
    pausedBtn.dispatchEvent('dragover', makeDragEvent(5))
    assert.ok(!pausedBtn.className.includes('drop-before'))

    // Hover top half of alpha -> drop-before, then drop
    buttons[0].dispatchEvent('dragover', makeDragEvent(5))
    assert.ok(buttons[0].className.includes('drop-before'))
    buttons[0].dispatchEvent('drop', makeDragEvent(5))
    await flushMicrotasks()

    assert.deepEqual(
      activeBoardButtons().map((el) => el.getAttribute('data-board-slug')),
      ['gamma', 'alpha', 'beta']
    )
    assert.deepEqual(persistedOrder, ['gamma', 'alpha', 'beta'])

    // Filtering boards disables draggable attribute
    const filterInput = ui.doc.getElementById('af-board-filter')
    assert.ok(filterInput)
    filterInput.value = 'a'
    filterInput.dispatchEvent('input', { isComposing: false })
    assert.ok(activeBoardButtons().every((el) => el.getAttribute('draggable') === null))

    filterInput.value = ''
    filterInput.dispatchEvent('input', { isComposing: false })
    assert.ok(activeBoardButtons().every((el) => el.getAttribute('draggable') === 'true'))

    // Alt+ArrowDown moves gamma down one slot
    activeBoardButtons()[0].dispatchEvent('keydown', {
      altKey: true,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      key: 'ArrowDown',
      preventDefault: () => {}
    })
    await flushMicrotasks()
    assert.deepEqual(
      activeBoardButtons().map((el) => el.getAttribute('data-board-slug')),
      ['alpha', 'gamma', 'beta']
    )

    // Failed save reverts optimistic order and displays error banner
    failNextSave = true
    const btnsBeforeFail = activeBoardButtons()
    btnsBeforeFail[2].dispatchEvent('dragstart', makeDragEvent())
    btnsBeforeFail[0].dispatchEvent('dragover', makeDragEvent(5))
    btnsBeforeFail[0].dispatchEvent('drop', makeDragEvent(5))
    await flushMicrotasks()
    assert.deepEqual(
      activeBoardButtons().map((el) => el.getAttribute('data-board-slug')),
      ['alpha', 'gamma', 'beta']
    )
    assert.ok(ui.doc.root.textContent.includes('storage write failed'))

    // Clicking Reset restores default order
    const resetBtn = ui.doc.root
      .findAll((el) => el.tagName === 'BUTTON' && el.className.includes('rail-reset-btn'))[0]
    assert.ok(resetBtn)
    resetBtn.click()
    await flushMicrotasks()
    assert.deepEqual(persistedOrder, [])
    assert.deepEqual(
      activeBoardButtons().map((el) => el.getAttribute('data-board-slug')),
      ['alpha', 'beta', 'gamma']
    )
  } finally {
    ui.cleanup()
  }

  // Sidebar Boards tab renders persisted order and supports drag-reorder
  persistedOrder = ['gamma', 'alpha', 'beta']
  const sb = mountUiHarness('sidebar', (method, input) => {
    if (method === 'fleet.snapshot') return makePayload(persistedOrder, 1000)
    if (method === 'fleet.setBoardOrder') {
      persistedOrder = [...(input.order as string[])]
      return { ok: true, message: 'Saved board order' } satisfies ActionResult
    }
    return {}
  })

  try {
    await flushMicrotasks()
    const boardsTab = sb.doc.root
      .findAll((el) => el.tagName === 'BUTTON')
      .find((el) => el.textContent.trim() === 'Boards')
    assert.ok(boardsTab)
    boardsTab.click()

    const sbRows = () =>
      sb.doc.root.findAll(
        (el) => el.tagName === 'DIV' && el.getAttribute('data-board-group') === 'active'
      )
    assert.deepEqual(
      sbRows().map((el) => el.getAttribute('data-board-slug')),
      ['gamma', 'alpha', 'beta']
    )

    // Drag gamma after beta (bottom half -> clientY = 25 on height 30)
    const rows = sbRows()
    rows[0].dispatchEvent('dragstart', makeDragEvent())
    rows[2].dispatchEvent('dragover', makeDragEvent(25))
    assert.ok(rows[2].className.includes('drop-after'))
    rows[2].dispatchEvent('drop', makeDragEvent(25))
    await flushMicrotasks()

    assert.deepEqual(
      sbRows().map((el) => el.getAttribute('data-board-slug')),
      ['alpha', 'beta', 'gamma']
    )
    assert.deepEqual(persistedOrder, ['alpha', 'beta', 'gamma'])
  } finally {
    sb.cleanup()
  }
})

test('overlapping failed boardOrder saves revert to last confirmed order, ignore stale reset toast, keep paused after active in Search dropdown, and clear drag on forced render', async () => {
  const makeBoard = (slug: string, status: 'active' | 'paused' = 'active') => ({
    slug,
    title: slug,
    goal: '',
    kind: 'project',
    status,
    autopilot: true,
    parallelTasks: 1,
    usageStopAt: 90,
    deployMode: 'manual',
    goalReviewEverySecs: null,
    homeDevices: [],
    openAsks: 0,
    repos: [],
    counts: { open: 1, doing: 0, review: 0, blocked: 0, done: 0, dropped: 0, ready: 1, readyAuto: 1 }
  })

  const makePayload = (boardOrder: string[] = [], updatedAt = 1000): FleetStatePayload =>
    makeUiSnapshot({
      updatedAt,
      boardOrder,
      snapshot: {
        ...makeUiSnapshot().snapshot,
        boards: [
          makeBoard('alpha', 'active'),
          makeBoard('beta', 'active'),
          makeBoard('gamma', 'active'),
          makeBoard('paused-1', 'paused'),
          makeBoard('paused-2', 'paused')
        ]
      }
    })

  const pendingSaves: { order: string[]; resolve: (res: ActionResult) => void }[] = []

  const ui = mountUiHarness('dashboard', (method, input) => {
    if (method === 'fleet.snapshot') return makePayload(['alpha', 'beta', 'gamma'], 1000)
    if (method === 'fleet.setBoardOrder') {
      return new Promise<ActionResult>((resolve) => {
        pendingSaves.push({ order: [...(input.order as string[])], resolve })
      })
    }
    return {}
  })

  const activeBoardButtons = () =>
    ui.doc.root.findAll(
      (el) => el.tagName === 'BUTTON' && el.getAttribute('data-board-group') === 'active'
    )

  try {
    await flushMicrotasks()

    // Two rapid keyboard reorders while both saves are in flight and fail:
    // must roll back to confirmed ['alpha', 'beta', 'gamma'], not intermediate ['beta', 'alpha', 'gamma']
    activeBoardButtons()[0].dispatchEvent('keydown', {
      altKey: true,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      key: 'ArrowDown',
      preventDefault: () => {}
    })
    activeBoardButtons()[1].dispatchEvent('keydown', {
      altKey: true,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      key: 'ArrowDown',
      preventDefault: () => {}
    })
    assert.equal(pendingSaves.length, 2)
    pendingSaves[0].resolve({ ok: false, message: 'fail 1' })
    pendingSaves[1].resolve({ ok: false, message: 'fail 2' })
    await flushMicrotasks()
    assert.deepEqual(
      activeBoardButtons().map((el) => el.getAttribute('data-board-slug')),
      ['alpha', 'beta', 'gamma']
    )

    // Superseded Reset must NOT show "Reset board order to default" toast after a newer save supersedes it
    pendingSaves.length = 0
    const resetBtn = ui.doc.root
      .findAll((el) => el.tagName === 'BUTTON' && el.className.includes('rail-reset-btn'))[0]
    assert.ok(resetBtn)
    resetBtn.click()
    activeBoardButtons()[0].dispatchEvent('keydown', {
      altKey: true,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      key: 'ArrowDown',
      preventDefault: () => {}
    })
    assert.equal(pendingSaves.length, 2)
    pendingSaves[0].resolve({ ok: true, message: 'Reset board order to default' })
    pendingSaves[1].resolve({ ok: true, message: 'Saved board order' })
    await flushMicrotasks()
    assert.ok(!ui.doc.root.textContent.includes('Reset board order to default'))
    assert.deepEqual(
      activeBoardButtons().map((el) => el.getAttribute('data-board-slug')),
      ['beta', 'alpha', 'gamma']
    )

    // Reordering only paused boards keeps active boards ahead of paused boards in Search All dropdown
    ui.emit('fleet.updated', makePayload(['paused-2', 'paused-1'], 2000))
    const searchBtn = ui.doc.root
      .findAll((el) => el.tagName === 'BUTTON')
      .find((el) => el.textContent.includes('Search All'))
    assert.ok(searchBtn)
    searchBtn.click()
    const optionValues = ui.doc.root
      .findAll((el) => el.tagName === 'OPTION')
      .map((el) => el.getAttribute('value'))
    assert.deepEqual(optionValues, ['', 'alpha', 'beta', 'gamma', 'paused-2', 'paused-1'])

    // Forced re-render mid-drag (e.g. focusScope) clears activeDrag so future fleet.updated polls are never wedged
    activeBoardButtons()[0].dispatchEvent('dragstart', {
      clientY: 5,
      preventDefault: () => {},
      dataTransfer: { effectAllowed: '', dropEffect: '', setData: () => {} }
    })
    ui.emit('fleet.focusScope', { scope: 'all' })
    ui.emit('fleet.updated', makePayload(['gamma', 'alpha', 'beta'], 3000))
    assert.deepEqual(
      activeBoardButtons().map((el) => el.getAttribute('data-board-slug')),
      ['gamma', 'alpha', 'beta']
    )
  } finally {
    ui.cleanup()
  }
})


test('detectBoardDevice reads top-level device from primary config.toml and falls back to ~/.config/board/config.toml', () => {
  const tmpPrimary = mkdtempSync(join(tmpdir(), 'af-dev-primary-'))
  const tmpFallback = mkdtempSync(join(tmpdir(), 'af-dev-fallback-'))
  const tmpNestedOnly = mkdtempSync(join(tmpdir(), 'af-dev-nested-'))
  try {
    mkdirSync(join(tmpPrimary, '.local', 'share', 'agent-board'), { recursive: true })
    writeFileSync(
      join(tmpPrimary, '.local', 'share', 'agent-board', 'config.toml'),
      [
        '# top comment',
        'server = "https://board.example.test"',
        'device = "dev-workstation" # inline comment',
        '[interactive_host]',
        'device = "ignored-nested-device"'
      ].join('\n'),
      'utf8'
    )
    assert.equal(detectBoardDevice(tmpPrimary), 'dev-workstation')

    mkdirSync(join(tmpFallback, '.config', 'board'), { recursive: true })
    writeFileSync(
      join(tmpFallback, '.config', 'board', 'config.toml'),
      "device = 'dev-laptop'\n",
      'utf8'
    )
    assert.equal(detectBoardDevice(tmpFallback), 'dev-laptop')

    // Primary without top-level device falls back to ~/.config/board/config.toml
    mkdirSync(join(tmpNestedOnly, '.local', 'share', 'agent-board'), { recursive: true })
    writeFileSync(
      join(tmpNestedOnly, '.local', 'share', 'agent-board', 'config.toml'),
      '[section]\ndevice = "not-top-level"\n',
      'utf8'
    )
    assert.equal(detectBoardDevice(tmpNestedOnly), null)
    mkdirSync(join(tmpNestedOnly, '.config', 'board'), { recursive: true })
    writeFileSync(
      join(tmpNestedOnly, '.config', 'board', 'config.toml'),
      'device = "fallback-host"\n',
      'utf8'
    )
    assert.equal(detectBoardDevice(tmpNestedOnly), 'fallback-host')
  } finally {
    rmSync(tmpPrimary, { recursive: true, force: true })
    rmSync(tmpFallback, { recursive: true, force: true })
    rmSync(tmpNestedOnly, { recursive: true, force: true })
  }
})

test('extractCliErrorMessage and defaultCliRunner extract clean stderr, timeout, and conflict signals', async () => {
  const errWithStderr = Object.assign(
    new Error(
      'Command failed: /Users/demo/.cargo/bin/board task surface ab-99 --json\nboard: forbidden: approver tokens may only call approved-change endpoints\n'
    ),
    {
      stderr:
        'board: forbidden: approver tokens may only call approved-change endpoints\n'
    }
  )
  assert.equal(
    extractCliErrorMessage(errWithStderr, 85000),
    'forbidden: approver tokens may only call approved-change endpoints'
  )

  const errWithBuffer = Object.assign(new Error('Command failed: board'), {
    stderr: Buffer.from(
      'board: version_conflict: ab-10 is already actively surfaced in interactive session orca:1 (orca) on pro\nnext: open the existing session\n'
    )
  })
  const conflictText = extractCliErrorMessage(errWithBuffer, 85000)
  assert.equal(
    conflictText,
    'version_conflict: ab-10 is already actively surfaced in interactive session orca:1 (orca) on pro\nnext: open the existing session'
  )
  assert.equal(isSurfaceConflictError(new Error(conflictText)), true)
  assert.equal(isSurfaceConflictError(new Error('not_found: task ab-10 does not exist')), false)

  const errTimedOut = Object.assign(new Error('Command failed: board'), {
    killed: true,
    signal: 'SIGTERM',
    stderr: ''
  })
  assert.equal(extractCliErrorMessage(errTimedOut, 85000), 'Command timed out after 85s')

  const errAborted = Object.assign(new Error('The operation was aborted'), {
    name: 'AbortError'
  })
  assert.equal(extractCliErrorMessage(errAborted, 85000, true), 'Request cancelled')

  // Live defaultCliRunner test with /bin/sh writing to stderr
  let caught: Error | null = null
  try {
    await defaultCliRunner(
      '/bin/sh',
      ['-c', 'printf "board: not_found: task demo-1 does not exist\\n" >&2; exit 1'],
      { env: process.env, timeoutMs: 5000 }
    )
  } catch (err) {
    caught = err as Error
  }
  assert.ok(caught)
  assert.equal(caught.message, 'not_found: task demo-1 does not exist')
  assert.ok(!caught.message.includes('Command failed:'))
})

test('findWorkspaceForTask matches paths, branches, and tokens safely without prefix false positives', () => {
  const workspaces = [
    {
      id: 'ws-home',
      kind: 'folder',
      name: 'Home',
      project: 'Home',
      path: '/Users/demo/orca/projects/Home',
      branch: null,
      hostId: 'local'
    },
    {
      id: 'ws-main',
      kind: 'worktree',
      name: 'main',
      project: 'orca-plugins',
      path: '/Users/demo/Developer/orca-plugins',
      branch: 'main',
      hostId: 'local'
    },
    {
      id: 'ws-remote',
      kind: 'worktree',
      name: 'orca-plugins-11',
      project: 'orca-plugins',
      path: '/Users/remote/orca/worktrees/orca-plugins/task-orca-plugins-11',
      branch: 'task/orca-plugins-11',
      hostId: 'ssh:dev-laptop'
    },
    {
      id: 'ws-110',
      kind: 'worktree',
      name: 'orca-plugins-110',
      project: 'orca-plugins',
      path: '/Users/demo/orca/worktrees/orca-plugins/task-orca-plugins-110',
      branch: 'task/orca-plugins-110',
      hostId: 'local'
    },
    {
      id: 'ws-other-board',
      kind: 'worktree',
      name: 'my-orca-plugins-11',
      project: 'my-orca-plugins',
      path: '/Users/demo/orca/worktrees/my-orca-plugins/task-my-orca-plugins-11',
      branch: 'task/my-orca-plugins-11',
      hostId: 'local'
    },
    {
      id: 'ws-11-old',
      kind: 'worktree',
      name: 'task/orca-plugins-11',
      project: 'orca-plugins',
      path: '/Users/demo/orca/worktrees/orca-plugins/task-orca-plugins-11',
      branch: 'task/orca-plugins-11',
      hostId: 'local'
    },
    {
      id: 'ws-11-new',
      kind: 'worktree',
      name: 'orca-plugins-11 — Fix Open Chat',
      project: 'orca-plugins',
      path: '/private/var/tmp/orca/worktrees/orca-plugins/task-orca-plugins-11-20261226',
      branch: 'task/orca-plugins-11-20261226',
      hostId: 'local'
    }
  ]

  // Must not match ws-remote, ws-110, or ws-other-board; prefers newer timestamped branch
  assert.equal(findWorkspaceForTask(workspaces, 'orca-plugins-11')?.id, 'ws-11-new')
  // Exact worktreePath overrides with /var vs /private/var normalization
  assert.equal(
    findWorkspaceForTask(workspaces, 'orca-plugins-11', {
      worktreePath: '/var/tmp/orca/worktrees/orca-plugins/task-orca-plugins-11-20261226/'
    })?.id,
    'ws-11-new'
  )
  assert.equal(
    findWorkspaceForTask(workspaces, 'orca-plugins-11', {
      worktreePath: '/Users/demo/orca/worktrees/orca-plugins/task-orca-plugins-11'
    })?.id,
    'ws-11-old'
  )
  // Does not match non-existent task against ws-110 or ws-other-board
  assert.equal(findWorkspaceForTask(workspaces, 'orca-plugins-1'), undefined)
  // knownCwds ignores shared main worktree
  assert.equal(
    findWorkspaceForTask(workspaces, 'orca-plugins-99', {
      knownCwds: ['/Users/demo/Developer/orca-plugins']
    }),
    undefined
  )
})

test('fleet.surface passes default --device from config.toml, preserves overrides, uses 85s timeout, and focuses returned worktree', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'af-surface-'))
  mkdirSync(join(tmp, '.local', 'share', 'agent-board'), { recursive: true })
  writeFileSync(
    join(tmp, '.local', 'share', 'agent-board', 'config.toml'),
    'server = "https://board.example.test"\ndevice = "dev-workstation"\n',
    'utf8'
  )

  try {
    let listCallsAfterSurface = 0
    const workspaces: {
      id: string
      kind: 'worktree' | 'folder'
      name: string
      project: string
      path: string
      branch: string | null
      hostId: string | null
    }[] = [
      {
        id: 'ws-main',
        kind: 'worktree',
        name: 'main',
        project: 'orca-plugins',
        path: '/Users/demo/Developer/orca-plugins',
        branch: 'main',
        hostId: 'local'
      }
    ]
    const opened: string[] = []
    let surfaceRan = false

    const { runner, calls } = makeMockCli({
      task: {
        task: 'orca-plugins-11',
        device: 'dev-workstation',
        host_kind: 'orca',
        session_id: 'orca:sess-11',
        worktree: '/Users/demo/orca/worktrees/orca-plugins/task-orca-plugins-11',
        branch: 'task/orca-plugins-11'
      }
    })
    const wrappedRunner: CliRunner = async (bin, args, options) => {
      if (args[0] === 'task' && args[1] === 'surface') {
        surfaceRan = true
      }
      return runner(bin, args, options)
    }

    const host = mockHost({
      results: {
        'workspace.readContext': null,
        'workspace.list': () => {
          // Simulate Orca registering the new worktree on the retry poll after surface returns
          if (surfaceRan) {
            listCallsAfterSurface += 1
            if (listCallsAfterSurface >= 2 && !workspaces.some((w) => w.id === 'ws-surfaced-11')) {
              workspaces.push({
                id: 'ws-surfaced-11',
                kind: 'worktree',
                name: 'task/orca-plugins-11',
                project: 'orca-plugins',
                path: '/Users/demo/orca/worktrees/orca-plugins/task-orca-plugins-11',
                branch: 'task/orca-plugins-11',
                hostId: 'local'
              })
            }
          }
          return { workspaces: [...workspaces], truncated: false }
        },
        'workspace.open': (params: { workspaceId: string }) => {
          opened.push(params.workspaceId)
          return { opened: true }
        },
        'statusBar.update': { ok: true }
      }
    })

    const worker = await mountWorker(
      {
        default: createWorker({
          runner: wrappedRunner,
          home: tmp,
          disableTimer: true,
          focusRetryDelaysMs: [1, 1]
        })
      },
      { host }
    )

    // 1. Default --device from config.toml, 85s timeout, focuses new worktree via workspace.open
    const res = (await worker.request('fleet.surface', {
      taskId: 'orca-plugins-11'
    })) as ActionResult
    assert.equal(res.ok, true)
    assert.deepEqual(opened, ['ws-surfaced-11'])
    assert.equal(res.detail?.workspaceId, 'ws-surfaced-11')
    assert.equal(res.detail?.focused, true)

    const surfCall = calls.find((c) => c.args[0] === 'task' && c.args[1] === 'surface')
    assert.ok(surfCall)
    assert.deepEqual(surfCall.args, [
      'task',
      'surface',
      'orca-plugins-11',
      '--device',
      'dev-workstation',
      '--json'
    ])
    assert.equal(surfCall.timeoutMs, 85000)

    // 2. Calling Open Chat again when ws-surfaced-11 already exists focuses it WITHOUT re-calling CLI
    const callsBeforeReuse = calls.length
    const reuseRes = (await worker.request('fleet.surface', {
      taskId: 'orca-plugins-11'
    })) as ActionResult
    assert.equal(reuseRes.ok, true)
    assert.equal(reuseRes.detail?.reused, true)
    assert.equal(reuseRes.detail?.workspaceId, 'ws-surfaced-11')
    assert.deepEqual(opened, ['ws-surfaced-11', 'ws-surfaced-11'])
    assert.equal(
      calls.slice(callsBeforeReuse).filter((c) => c.args[0] === 'task').length,
      0
    )

    // 3. Explicit remote device override bypasses local workspace reuse and passes --device dev-laptop
    const remoteRes = (await worker.request('fleet.surface', {
      taskId: 'orca-plugins-11',
      device: 'dev-laptop'
    })) as ActionResult
    assert.equal(remoteRes.ok, true)
    const remoteCall = calls
      .filter((c) => c.args[0] === 'task' && c.args[1] === 'surface')
      .pop()
    assert.deepEqual(remoteCall?.args, [
      'task',
      'surface',
      'orca-plugins-11',
      '--device',
      'dev-laptop',
      '--json'
    ])
    // Did not open local ws-surfaced-11 for a remote device request
    assert.deepEqual(opened, ['ws-surfaced-11', 'ws-surfaced-11'])

    // 4. Invalid device override is rejected without calling CLI
    const invalidDevRes = (await worker.request('fleet.surface', {
      taskId: 'orca-plugins-11',
      device: 'bad device!'
    })) as ActionResult
    assert.equal(invalidDevRes.ok, false)
    assert.equal(invalidDevRes.message, 'Invalid device name')

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('fleet.surface recovers from 409 already-surfaced conflict locally and reports remote conflict cleanly', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'af-surface-409-'))
  mkdirSync(join(tmp, '.local', 'share', 'agent-board'), { recursive: true })
  writeFileSync(
    join(tmp, '.local', 'share', 'agent-board', 'config.toml'),
    'device = "dev-workstation"\n',
    'utf8'
  )

  try {
    let conflictMode: 'local' | 'remote' = 'local'
    const opened: string[] = []
    let workspaces: {
      id: string
      kind: 'worktree' | 'folder'
      name: string
      project: string
      path: string
      branch: string | null
      hostId: string | null
    }[] = [
      {
        id: 'ws-custom',
        kind: 'worktree',
        name: 'custom-worktree',
        project: 'orca-plugins',
        path: '/Users/demo/orca/worktrees/orca-plugins/custom-chat',
        branch: 'feat/custom-branch',
        hostId: 'local'
      }
    ]

    const runner: CliRunner = async (_bin, args) => {
      if (args[0] === 'task' && args[1] === 'surface') {
        if (conflictMode === 'local') {
          throw new Error(
            'version_conflict: orca-plugins-22 is already actively surfaced in interactive session orca:99 (orca) on dev-workstation\nnext: open the existing session'
          )
        }
        throw new Error(
          'version_conflict: orca-plugins-22 is already actively surfaced in interactive session orca:88 (orca) on dev-laptop\nnext: open the existing session'
        )
      }
      if (args[0] === 'runs' && args.includes('--task')) {
        return {
          stdout: JSON.stringify([
            {
              id: 'run-int-22',
              board: 'orca-plugins',
              task_id: 'orca-plugins-22',
              title: 'orca-plugins-22',
              kind: 'worker',
              origin: 'interactive',
              runner: 'orca',
              device: 'dev-workstation',
              state: 'running',
              cwd: '/Users/demo/orca/worktrees/orca-plugins/custom-chat'
            }
          ]),
          stderr: ''
        }
      }
      return { stdout: '[]', stderr: '' }
    }

    const host = mockHost({
      results: {
        'workspace.readContext': null,
        'workspace.list': () => ({ workspaces, truncated: false }),
        'workspace.open': (params: { workspaceId: string }) => {
          opened.push(params.workspaceId)
          return { opened: true }
        },
        'statusBar.update': { ok: true }
      }
    })

    const worker = await mountWorker(
      {
        default: createWorker({
          runner,
          home: tmp,
          disableTimer: true,
          focusRetryDelaysMs: []
        })
      },
      { host }
    )

    // 1. Local 409 conflict: pre-check misses custom-named workspace, 409 recovery fetches task runs cwd and focuses ws-custom
    const recovered = (await worker.request('fleet.surface', {
      taskId: 'orca-plugins-22'
    })) as ActionResult
    assert.equal(recovered.ok, true)
    assert.equal(recovered.detail?.reused, true)
    assert.equal(recovered.detail?.conflictRecovered, true)
    assert.equal(recovered.detail?.workspaceId, 'ws-custom')
    assert.deepEqual(opened, ['ws-custom'])

    // 2. Remote 409 conflict (on dev-laptop): does NOT falsely focus local ws-custom; returns clean error
    conflictMode = 'remote'
    const remoteConflict = (await worker.request('fleet.surface', {
      taskId: 'orca-plugins-22'
    })) as ActionResult
    assert.equal(remoteConflict.ok, false)
    assert.ok(remoteConflict.message.includes('on dev-laptop'))
    assert.deepEqual(opened, ['ws-custom'])

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('UI passes 90s timeoutMs on fleet.surface callers and renders readable dismissible error toasts (>3.5s)', async () => {
  const snapshotWithAllCallers = makeUiSnapshot({
    snapshot: {
      ...makeUiSnapshot().snapshot,
      activeTasks: [
        {
          id: 'agent-board-2',
          board: 'agent-board',
          title: 'Waiting task',
          status: 'review',
          priority: 'p1',
          size: 's',
          auto: true,
          ready: false,
          isProposal: false,
          expedited: false,
          rank: null,
          reportCount: 0,
          notBefore: null,
          cooledAt: null,
          parent: null,
          ownerHandle: null,
          blockers: [],
          blockedReason: null,
          prUrl: null,
          snippet: null,
          createdAt: '2026-12-26T10:00:00Z',
          updatedAt: '2026-12-26T12:00:00Z'
        }
      ],
      asks: [
        {
          id: 404,
          board: 'agent-board',
          task: 'agent-board-3',
          kind: 'decision',
          status: 'open',
          question: 'Pick a path',
          options: ['A'],
          agent: 'antigravity:1',
          createdAt: '2026-12-26T11:00:00Z',
          answer: null,
          answeredAt: null,
          answeredVia: null
        }
      ]
    }
  })

  const scheduledDelays: number[] = []
  const origSetTimeout = globalThis.setTimeout
  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    if (typeof ms === 'number') scheduledDelays.push(ms)
    return origSetTimeout(fn, ms, ...args)
  }) as typeof setTimeout

  let nextSurfaceResult: ActionResult = {
    ok: false,
    message: 'forbidden: approver tokens may only call approved-change endpoints'
  }

  const ui = mountUiHarness('dashboard', (method, input) => {
    if (method === 'fleet.snapshot') return snapshotWithAllCallers
    if (method === 'fleet.surface') return nextSurfaceResult
    if (method === 'fleet.taskDetail') {
      return {
        taskId: String(input.taskId),
        detail: {
          id: String(input.taskId),
          board: 'agent-board',
          title: 'Detail task',
          body: null,
          acceptance: null,
          summary: null,
          status: 'doing',
          priority: 'p1',
          size: 'm',
          auto: true,
          ready: false,
          isProposal: false,
          expedited: false,
          rank: null,
          reportCount: 0,
          notBefore: null,
          cooledAt: null,
          origin: null,
          ownerHandle: null,
          parent: null,
          blockers: [],
          blocks: [],
          children: [],
          blockedReason: null,
          prUrl: null,
          createdAt: '2026-12-26T10:00:00Z',
          updatedAt: '2026-12-26T12:00:00Z',
          notes: [],
          evidence: []
        },
        error: null
      } satisfies TaskDetailPayload
    }
    if (method === 'fleet.runs') return { runs: [], error: null } satisfies RunsListPayload
    return {}
  })

  try {
    await flushMicrotasks()

    // Click all 3 main-view "Open Chat" buttons (live run card, waiting card, ask card)
    const openChatBtns = ui.doc.root
      .findAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Open Chat')
    assert.equal(openChatBtns.length, 3)

    // 1. Live run card -> error toast stays > 3.5s (12000ms) and has a dismiss button
    scheduledDelays.length = 0
    openChatBtns[0].click()
    await flushMicrotasks()

    assert.ok(
      ui.doc.root.textContent.includes(
        'forbidden: approver tokens may only call approved-change endpoints'
      )
    )
    assert.ok(scheduledDelays.includes(12000), `Expected 12000ms error toast, got ${scheduledDelays}`)

    const dismissBtn = ui.doc.root.findAll(
      (el) => el.tagName === 'BUTTON' && el.className.includes('banner-dismiss')
    )[0]
    assert.ok(dismissBtn, 'Expected dismiss button on error toast')
    dismissBtn.click()
    assert.ok(
      !ui.doc.root.textContent.includes(
        'forbidden: approver tokens may only call approved-change endpoints'
      )
    )

    // 2. Waiting card & Ask card -> succeed with 3500ms ok toast
    nextSurfaceResult = { ok: true, message: 'Opened chat' }
    scheduledDelays.length = 0
    ui.doc.root
      .findAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Open Chat')[1]
      .click()
    await flushMicrotasks()
    assert.ok(scheduledDelays.includes(3500), `Expected 3500ms ok toast, got ${scheduledDelays}`)

    ui.doc.root
      .findAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Open Chat')[2]
      .click()
    await flushMicrotasks()

    // 3. Task detail drawer -> "Open Chat in Orca" passes timeoutMs: 90000 and shows error toast inside drawer
    const taskDetailBtn = ui.doc.root
      .findAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Task Details')[0]
    assert.ok(taskDetailBtn)
    taskDetailBtn.click()
    await flushMicrotasks()

    nextSurfaceResult = { ok: false, message: 'surface error inside drawer' }
    const drawerSurfaceBtn = ui.doc.root
      .findAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Open Chat in Orca')[0]
    assert.ok(drawerSurfaceBtn)
    drawerSurfaceBtn.click()
    await flushMicrotasks()

    const drawer = ui.doc.root.querySelector('.detail-drawer')
    assert.ok(drawer)
    assert.ok(drawer.textContent.includes('surface error inside drawer'))

    const surfaceReqs = ui.requests.filter((r) => r.method === 'fleet.surface')
    assert.equal(surfaceReqs.length, 4)
    for (const req of surfaceReqs) {
      assert.equal(req.options?.timeoutMs, 90000)
    }
  } finally {
    globalThis.setTimeout = origSetTimeout
    ui.cleanup()
  }
})

test('detectBoardUserAuthMode, hasBoardUserToken, resolvePluginAgentId, and truncateApprovalSaid handle approver vs user homes', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'af-auth-mode-'))
  try {
    const emptyUserHome = join(tmp, 'empty-user')
    assert.equal(detectBoardUserAuthMode(emptyUserHome, tmp), 'none')
    assert.equal(hasBoardUserToken(emptyUserHome, tmp), false)
    assert.equal(detectBoardUserAuthMode('', tmp), 'none')

    // Blank token file counts as none
    const blankHome = join(tmp, 'blank-user')
    mkdirSync(blankHome, { recursive: true })
    writeFileSync(join(blankHome, 'token'), '   \n', 'utf8')
    assert.equal(detectBoardUserAuthMode(blankHome, tmp), 'none')
    assert.equal(hasBoardUserToken(blankHome, tmp), false)

    // Scoped --approver home (per agent-board docs/DEPLOY.md)
    const approverHome = join(tmp, '.local', 'share', 'agent-board-user')
    mkdirSync(approverHome, { recursive: true })
    writeFileSync(join(approverHome, 'token'), 'approver-token\n', 'utf8')
    writeFileSync(
      join(approverHome, 'config.toml'),
      'server = "https://board.example.test"\ndevice = "dev-laptop-approver"\n\n[other]\ndevice = "ignored"\n',
      'utf8'
    )
    assert.equal(detectBoardUserAuthMode('~/.local/share/agent-board-user', tmp), 'approver')
    assert.equal(hasBoardUserToken('~/.local/share/agent-board-user', tmp), false)

    // Exact device = "approver" is also approver
    const exactApprover = join(tmp, 'exact-approver')
    mkdirSync(exactApprover, { recursive: true })
    writeFileSync(join(exactApprover, 'token'), 'tok\n', 'utf8')
    writeFileSync(join(exactApprover, 'config.toml'), 'device = "approver"\n', 'utf8')
    assert.equal(detectBoardUserAuthMode(exactApprover, tmp), 'approver')
    assert.equal(hasBoardUserToken(exactApprover, tmp), false)

    // Full --user home (non-approver device name)
    const fullUserHome = join(tmp, 'full-user')
    mkdirSync(fullUserHome, { recursive: true })
    writeFileSync(join(fullUserHome, 'token'), 'user-token\n', 'utf8')
    writeFileSync(join(fullUserHome, 'config.toml'), 'device = "dev-laptop-user"\n', 'utf8')
    assert.equal(detectBoardUserAuthMode(fullUserHome, tmp), 'user')
    assert.equal(hasBoardUserToken(fullUserHome, tmp), true)

    // Default board device + plugin agent ID resolution
    assert.equal(detectBoardDevice(tmp), null)
    assert.equal(resolvePluginAgentId(tmp), 'script:orca-agent-fleet')

    mkdirSync(join(tmp, '.local', 'share', 'agent-board'), { recursive: true })
    writeFileSync(
      join(tmp, '.local', 'share', 'agent-board', 'config.toml'),
      'server = "https://board.example.test"\ndevice = "dev-laptop"\n\n[section]\ndevice = "wrong"\n',
      'utf8'
    )
    assert.equal(detectBoardDevice(tmp), 'dev-laptop')
    assert.equal(resolvePluginAgentId(tmp), 'script:orca-agent-fleet-dev-laptop')

    // Truncation respects Unicode scalar count (<= 500 chars, never splits surrogate pairs)
    assert.equal(truncateApprovalSaid('  short reply  '), 'short reply')
    const longEmoji = '🚀'.repeat(505)
    const truncated = truncateApprovalSaid(longEmoji)
    assert.equal(Array.from(truncated).length, 500)
    assert.ok(truncated.endsWith('…'))
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('worker authenticates fleet.addNote and fleet.answerAsk cleanly with scoped --approver home', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'af-approver-'))
  mkdirSync(join(tmp, '.local', 'share', 'agent-board'), { recursive: true })
  writeFileSync(
    join(tmp, '.local', 'share', 'agent-board', 'config.toml'),
    'server = "https://board.example.test"\ndevice = "dev-laptop"\n',
    'utf8'
  )
  mkdirSync(join(tmp, '.local', 'share', 'agent-board-user'), { recursive: true })
  writeFileSync(join(tmp, '.local', 'share', 'agent-board-user', 'token'), 'approver-tok\n', 'utf8')
  writeFileSync(
    join(tmp, '.local', 'share', 'agent-board-user', 'config.toml'),
    'server = "https://board.example.test"\ndevice = "dev-laptop-approver"\n',
    'utf8'
  )

  const prevBoardAgent = process.env.BOARD_AGENT
  const prevT3Thread = process.env.T3CODE_THREAD_ID
  const prevOrcaSession = process.env.ORCA_AGENT_SESSION_ID
  const prevBoardToken = process.env.BOARD_TOKEN
  process.env.BOARD_AGENT = 'antigravity:leaked-parent'
  process.env.T3CODE_THREAD_ID = 'leaked-t3-thread'
  process.env.ORCA_AGENT_SESSION_ID = 'leaked-orca-session'
  process.env.BOARD_TOKEN = 'leaked-token'

  try {
    const { runner, calls } = makeMockCli()
    const host = mockHost({
      settings: {
        boardBin: '/usr/local/bin/board',
        boardUserHome: '~/.local/share/agent-board-user',
        boardWebUrl: 'https://board.example.test'
      },
      results: {
        'workspace.readContext': null,
        'workspace.list': { workspaces: [], truncated: false },
        'statusBar.update': { ok: true }
      }
    })

    const worker = await mountWorker(
      { default: createWorker({ runner, home: tmp, disableTimer: true }) },
      { host }
    )

    const snap = (await worker.request('fleet.snapshot', { force: true })) as FleetStatePayload
    assert.equal(snap.canAnswerAsks, true)

    // 1. First answerAsk registers script:orca-agent-fleet-dev-laptop via regular login, then calls board approved answer
    const ans1 = (await worker.request('fleet.answerAsk', {
      askId: 274,
      answer: '- Use option B'
    })) as ActionResult
    assert.equal(ans1.ok, true)

    const regCalls = calls.filter((c) => c.args[0] === 'leases' && c.args.includes('--register'))
    assert.equal(regCalls.length, 1)
    assert.deepEqual(regCalls[0].args, [
      'leases',
      '--mine',
      '--agent',
      'script:orca-agent-fleet-dev-laptop',
      '--register',
      '--json'
    ])
    assert.equal(regCalls[0].boardUserHome, undefined)
    assert.equal(regCalls[0].env.BOARD_AGENT, undefined)
    assert.equal(regCalls[0].env.T3CODE_THREAD_ID, undefined)
    assert.equal(regCalls[0].env.ORCA_AGENT_SESSION_ID, undefined)

    const approvedCalls = calls.filter((c) => c.args[0] === 'approved')
    assert.equal(approvedCalls.length, 1)
    assert.deepEqual(approvedCalls[0].args, [
      'approved',
      'answer',
      '--agent',
      'script:orca-agent-fleet-dev-laptop',
      '--said=- Use option B',
      '--json',
      '--',
      '274',
      '- Use option B'
    ])
    assert.equal(approvedCalls[0].boardUserHome, join(tmp, '.local', 'share', 'agent-board-user'))
    assert.notEqual(approvedCalls[0].boardHome, join(tmp, '.local', 'share', 'agent-board-user'))
    assert.equal(approvedCalls[0].env.BOARD_AGENT, undefined)
    assert.equal(approvedCalls[0].env.T3CODE_THREAD_ID, undefined)

    // 2. Second answerAsk skips redundant registration and truncates >500-char --said while preserving full answer
    const longAnswer = 'A'.repeat(620)
    const ans2 = (await worker.request('fleet.answerAsk', {
      askId: 275,
      answer: longAnswer
    })) as ActionResult
    assert.equal(ans2.ok, true)
    assert.equal(calls.filter((c) => c.args[0] === 'leases' && c.args.includes('--register')).length, 1)
    const approved2 = calls.filter((c) => c.args[0] === 'approved')[1]
    assert.equal(approved2.args[4], `--said=${'A'.repeat(499)}…`)
    assert.equal(approved2.args[approved2.args.length - 1], longAnswer)

    // 3. fleet.addNote passes per-device script agent + --register and strips leaked session env
    const noteRes = (await worker.request('fleet.addNote', {
      taskId: 'orca-plugins-12',
      text: 'Verified approver flow'
    })) as ActionResult
    assert.equal(noteRes.ok, true)
    const noteCall = calls.find((c) => c.args[0] === 'note')
    assert.deepEqual(noteCall?.args, [
      'note',
      '--agent',
      'script:orca-agent-fleet-dev-laptop',
      '--register',
      '--json',
      '--',
      'orca-plugins-12',
      'Verified approver flow'
    ])
    assert.equal(noteCall?.env.BOARD_AGENT, undefined)
    assert.equal(noteCall?.env.T3CODE_THREAD_ID, undefined)
    assert.equal(noteCall?.env.ORCA_AGENT_SESSION_ID, undefined)

    await worker.deactivate()
  } finally {
    if (prevBoardAgent === undefined) delete process.env.BOARD_AGENT
    else process.env.BOARD_AGENT = prevBoardAgent
    if (prevT3Thread === undefined) delete process.env.T3CODE_THREAD_ID
    else process.env.T3CODE_THREAD_ID = prevT3Thread
    if (prevOrcaSession === undefined) delete process.env.ORCA_AGENT_SESSION_ID
    else process.env.ORCA_AGENT_SESSION_ID = prevOrcaSession
    if (prevBoardToken === undefined) delete process.env.BOARD_TOKEN
    else process.env.BOARD_TOKEN = prevBoardToken
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('worker falls back from board answer to board approved answer on 403 approver error, retries unregistered agent, and reports missing token cleanly', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'af-approver-fallback-'))
  mkdirSync(join(tmp, '.local', 'share', 'agent-board'), { recursive: true })
  writeFileSync(
    join(tmp, '.local', 'share', 'agent-board', 'config.toml'),
    'device = "dev-workstation"\n',
    'utf8'
  )
  // Custom device name without -approver suffix whose server token is still scoped --approver
  const customApproverHome = join(tmp, 'custom-user-home')
  mkdirSync(customApproverHome, { recursive: true })
  writeFileSync(join(customApproverHome, 'token'), 'scoped-tok\n', 'utf8')
  writeFileSync(join(customApproverHome, 'config.toml'), 'device = "pro-custom-key"\n', 'utf8')

  try {
    const calls: { args: string[]; boardHome?: string; boardUserHome?: string; boardToken?: string }[] = []
    let approvedAttempts = 0
    const runner: CliRunner = async (_bin, args, options) => {
      calls.push({
        args,
        boardHome: options.env.BOARD_HOME,
        boardUserHome: options.env.BOARD_USER_HOME,
        boardToken: options.env.BOARD_TOKEN
      })
      const cmd = args[0]
      if (cmd === 'answer') {
        const err = new Error('Command failed') as Error & { stderr?: string }
        err.stderr = 'board: forbidden: approver tokens may only call approved-change endpoints\n'
        throw err
      }
      if (cmd === 'approved') {
        approvedAttempts += 1
        if (approvedAttempts === 1) {
          throw new Error('board: not found: agent script:orca-agent-fleet-dev-workstation is not registered')
        }
        return { stdout: JSON.stringify({ id: 274, status: 'answered' }), stderr: '' }
      }
      if (cmd === 'leases' || cmd === 'runs' || cmd === 'asks' || cmd === 'boards' || cmd === 'ls' || cmd === 'devices') {
        return { stdout: '[]', stderr: '' }
      }
      return { stdout: 'null', stderr: '' }
    }

    const prevToken = process.env.BOARD_TOKEN
    process.env.BOARD_TOKEN = 'ambient-token'
    try {
      const host = mockHost({
        settings: {
          boardBin: '/usr/local/bin/board',
          boardUserHome: customApproverHome,
          boardWebUrl: 'https://board.example.test'
        },
        results: {
          'workspace.readContext': null,
          'workspace.list': { workspaces: [], truncated: false },
          'statusBar.update': { ok: true }
        }
      })

      const worker = await mountWorker(
        { default: createWorker({ runner, home: tmp, disableTimer: true }) },
        { host }
      )

      const res1 = (await worker.request('fleet.answerAsk', {
        askId: 274,
        answer: 'Proceed'
      })) as ActionResult
      assert.equal(res1.ok, true)
      assert.equal(calls.filter((c) => c.args[0] === 'answer').length, 1)
      assert.equal(calls.find((c) => c.args[0] === 'answer')?.boardToken, undefined)
      assert.equal(calls.filter((c) => c.args[0] === 'leases' && c.args.includes('--register')).length, 2)
      assert.equal(calls.filter((c) => c.args[0] === 'approved').length, 2)

      const res2 = (await worker.request('fleet.answerAsk', {
        askId: 275,
        answer: 'Ship it'
      })) as ActionResult
      assert.equal(res2.ok, true)
      assert.equal(calls.filter((c) => c.args[0] === 'answer').length, 1)
      assert.equal(calls.filter((c) => c.args[0] === 'approved').length, 3)

      await worker.deactivate()
    } finally {
      if (prevToken === undefined) delete process.env.BOARD_TOKEN
      else process.env.BOARD_TOKEN = prevToken
    }

    const noTokenRunner: CliRunner = async (_bin, args) => {
      if (args[0] === 'answer') {
        throw new Error('board: forbidden: only the user may do this')
      }
      if (args[0] === 'usage') return { stdout: 'null', stderr: '' }
      return { stdout: '[]', stderr: '' }
    }
    const noTokenHost = mockHost({
      settings: {
        boardBin: '/usr/local/bin/board',
        boardUserHome: join(tmp, 'missing-user-home'),
        boardWebUrl: 'https://board.example.test'
      },
      results: {
        'workspace.readContext': null,
        'workspace.list': { workspaces: [], truncated: false },
        'statusBar.update': { ok: true }
      }
    })
    const workerNoToken = await mountWorker(
      { default: createWorker({ runner: noTokenRunner, home: tmp, disableTimer: true }) },
      { host: noTokenHost }
    )
    const snapNoToken = (await workerNoToken.request('fleet.snapshot', { force: true })) as FleetStatePayload
    assert.equal(snapNoToken.canAnswerAsks, false)
    const errRes = (await workerNoToken.request('fleet.answerAsk', {
      askId: 274,
      answer: 'Ack'
    })) as ActionResult
    assert.equal(errRes.ok, false)
    assert.ok(errRes.message.includes('https://board.example.test/asks/274'))
    assert.ok(errRes.message.includes('--approver'))
    await workerNoToken.deactivate()
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('dashboard ask card shows Web UI handoff when canAnswerAsks is false', async () => {
  const openedExternal: string[] = []
  const snapshot = makeUiSnapshot({
    canAnswerAsks: false,
    webUrl: 'https://board.example.test',
    snapshot: {
      ...makeUiSnapshot().snapshot,
      asks: [
        {
          id: 912,
          board: 'orca-plugins',
          task: 'orca-plugins-12',
          kind: 'decision',
          status: 'open',
          question: 'Pick auth path',
          options: ['Approver home', 'Web UI'],
          agent: 'antigravity:1234',
          createdAt: '2026-12-26T10:00:00Z',
          answer: null,
          answeredAt: null,
          answeredVia: null
        }
      ]
    }
  })

  const ui = mountUiHarness('dashboard', (method) => {
    if (method === 'fleet.snapshot') return snapshot
    if (method === 'fleet.asks') {
      return { status: 'open', board: null, asks: snapshot.snapshot.asks, error: null }
    }
    return {}
  })
  ;(globalThis as { orca: { shell?: { openExternal: (u: string) => Promise<void> } } }).orca.shell = {
    openExternal: async (url: string) => {
      openedExternal.push(url)
    }
  }

  try {
    await flushMicrotasks()
    const needsYouBtn = ui.doc.root
      .findAll((el) => el.tagName === 'BUTTON')
      .find((el) => el.textContent.includes('Needs You'))
    assert.ok(needsYouBtn)
    needsYouBtn.click()
    await flushMicrotasks()

    assert.ok(ui.doc.root.textContent.includes('Configure a --approver or --user token'))
    const webHandoffBtn = ui.doc.root
      .findAll((el) => el.tagName === 'BUTTON')
      .find((el) => el.textContent.includes('Answer in Web UI'))
    assert.ok(webHandoffBtn)
    webHandoffBtn.click()
    await flushMicrotasks()
    assert.deepEqual(openedExternal, ['https://board.example.test/asks/912'])
  } finally {
    ui.cleanup()
  }
})

test('fleet.steer and fleet.cancel await initPromise, strip inherited agent env vars on local runs, and route cross-device runs via --user home', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'af-run-control-user-'))
  mkdirSync(join(tmp, '.local', 'share', 'agent-board'), { recursive: true })
  writeFileSync(
    join(tmp, '.local', 'share', 'agent-board', 'config.toml'),
    'server = "https://board.example.test"\ndevice = "dev-laptop"\n',
    'utf8'
  )
  const userHome = join(tmp, 'custom-user-home')
  mkdirSync(userHome, { recursive: true })
  writeFileSync(join(userHome, 'token'), 'full-user-token\n', 'utf8')
  writeFileSync(
    join(userHome, 'config.toml'),
    'server = "https://board.example.test"\ndevice = "dev-laptop-user"\n',
    'utf8'
  )

  const envBackup = {
    BOARD_AGENT: process.env.BOARD_AGENT,
    ORCA_AGENT_SESSION_ID: process.env.ORCA_AGENT_SESSION_ID,
    T3CODE_THREAD_ID: process.env.T3CODE_THREAD_ID,
    ANTIGRAVITY_CONVERSATION_ID: process.env.ANTIGRAVITY_CONVERSATION_ID,
    BOARD_TOKEN: process.env.BOARD_TOKEN
  }
  process.env.BOARD_AGENT = 'antigravity:leaked-agent'
  process.env.ORCA_AGENT_SESSION_ID = 'leaked-orca-session'
  process.env.T3CODE_THREAD_ID = 'leaked-t3-thread'
  process.env.ANTIGRAVITY_CONVERSATION_ID = 'leaked-agy-conv'
  process.env.BOARD_TOKEN = 'ambient-token'

  try {
    const calls: {
      bin: string
      args: string[]
      boardHome?: string
      env: NodeJS.ProcessEnv
    }[] = []
    const runner: CliRunner = async (bin, args, options) => {
      calls.push({ bin, args, boardHome: options.env.BOARD_HOME, env: options.env })
      const cmd = args[0]
      if (cmd === 'runs') {
        return {
          stdout: JSON.stringify([
            {
              id: 'run-local-1',
              board: 'orca-plugins',
              task_id: 'orca-plugins-13',
              title: 'Local run',
              kind: 'worker',
              origin: 'managed',
              runner: 'acp',
              device: 'dev-laptop',
              state: 'running'
            },
            {
              id: 'run-remote-1',
              board: 'orca-plugins',
              task_id: 'orca-plugins-14',
              title: 'Remote run on Pro',
              kind: 'worker',
              origin: 'managed',
              runner: 'acp',
              device: 'dev-workstation',
              state: 'running'
            }
          ]),
          stderr: ''
        }
      }
      if (cmd === 'steer' || cmd === 'cancel') {
        const targetRun = args[args.indexOf('--') + 1]
        if (targetRun === 'run-unlisted-remote' && options.env.BOARD_HOME !== userHome) {
          throw new Error(
            'board: forbidden: run run-unlisted-remote belongs to device dev-workstation'
          )
        }
        return { stdout: JSON.stringify({ run_id: targetRun, ok: true }), stderr: '' }
      }
      if (cmd === 'usage') return { stdout: 'null', stderr: '' }
      return { stdout: '[]', stderr: '' }
    }

    // 1. Verify fleet.steer and fleet.cancel await initPromise before reading settings.boardBin
    let resolveSettings!: (v: Record<string, unknown>) => void
    const settingsReady = new Promise<Record<string, unknown>>((resolve) => {
      resolveSettings = resolve
    })
    const handlers = new Map<
      string,
      (input: unknown, ctx: { signal?: AbortSignal }) => Promise<unknown>
    >()
    const fakeOrca = {
      settings: {
        get: () => settingsReady,
        onDidChange: () => () => undefined
      },
      storage: {
        get: async () => null,
        set: async () => undefined,
        delete: async () => undefined
      },
      host: {
        call: async () => ({ workspaces: [], truncated: false })
      },
      panels: {
        handle: (
          name: string,
          fn: (input: unknown, ctx: { signal?: AbortSignal }) => Promise<unknown>
        ) => {
          handlers.set(name, fn)
        },
        post: () => undefined
      },
      commands: { register: () => undefined },
      events: { on: () => undefined },
      log: () => undefined
    }
    createWorker({ runner, home: tmp, disableTimer: true })(fakeOrca as never)

    const earlySteerPromise = handlers.get('fleet.steer')!(
      { runId: 'run-local-1', message: 'check status' },
      {}
    ) as Promise<ActionResult>
    const earlyCancelPromise = handlers.get('fleet.cancel')!(
      { runId: 'run-local-1', reason: 'stop early' },
      {}
    ) as Promise<ActionResult>

    // Neither call should have invoked the CLI before settings resolve
    await Promise.resolve()
    assert.equal(calls.filter((c) => c.args[0] === 'steer' || c.args[0] === 'cancel').length, 0)

    resolveSettings({
      boardBin: '/custom/bin/board',
      boardUserHome: userHome,
      boardWebUrl: 'https://board.example.test'
    })

    const [earlySteer, earlyCancel] = await Promise.all([earlySteerPromise, earlyCancelPromise])
    assert.equal(earlySteer.ok, true)
    assert.equal(earlyCancel.ok, true)
    const earlySteerCall = calls.find((c) => c.args[0] === 'steer')
    const earlyCancelCall = calls.find((c) => c.args[0] === 'cancel')
    assert.equal(earlySteerCall?.bin, '/custom/bin/board')
    assert.equal(earlyCancelCall?.bin, '/custom/bin/board')

    // 2. Mount full worker and verify local isolation + proactive & reactive remote --user routing
    calls.length = 0
    const host = mockHost({
      settings: {
        boardBin: '/usr/local/bin/board',
        boardUserHome: userHome,
        boardWebUrl: 'https://board.example.test'
      },
      results: {
        'workspace.readContext': null,
        'workspace.list': { workspaces: [], truncated: false },
        'statusBar.update': { ok: true }
      }
    })
    const worker = await mountWorker(
      { default: createWorker({ runner, home: tmp, disableTimer: true }) },
      { host }
    )
    await worker.request('fleet.snapshot', { force: true })
    calls.length = 0

    // Local steer & cancel: default token (no boardHome), agent env stripped
    const localSteer = (await worker.request('fleet.steer', {
      runId: 'run-local-1',
      message: 'Keep going'
    })) as ActionResult
    assert.equal(localSteer.ok, true)
    const localSteerCall = calls.find((c) => c.args[0] === 'steer')
    assert.equal(localSteerCall?.boardHome, process.env.BOARD_HOME)
    assert.notEqual(localSteerCall?.boardHome, userHome)
    assert.equal(localSteerCall?.env.BOARD_AGENT, undefined)
    assert.equal(localSteerCall?.env.ORCA_AGENT_SESSION_ID, undefined)
    assert.equal(localSteerCall?.env.T3CODE_THREAD_ID, undefined)
    assert.equal(localSteerCall?.env.ANTIGRAVITY_CONVERSATION_ID, undefined)

    const localCancel = (await worker.request('fleet.cancel', {
      runId: 'run-local-1',
      reason: 'Done'
    })) as ActionResult
    assert.equal(localCancel.ok, true)
    const localCancelCall = calls.find((c) => c.args[0] === 'cancel')
    assert.equal(localCancelCall?.boardHome, process.env.BOARD_HOME)
    assert.notEqual(localCancelCall?.boardHome, userHome)
    assert.equal(localCancelCall?.env.BOARD_AGENT, undefined)
    assert.equal(localCancelCall?.env.ORCA_AGENT_SESSION_ID, undefined)
    assert.equal(localCancelCall?.env.T3CODE_THREAD_ID, undefined)
    assert.equal(localCancelCall?.env.ANTIGRAVITY_CONVERSATION_ID, undefined)

    // Known remote steer & cancel: routed proactively through boardHome: userHome with BOARD_TOKEN & agent env stripped
    calls.length = 0
    const remoteSteer = (await worker.request('fleet.steer', {
      runId: 'run-remote-1',
      message: 'Check Pro logs'
    })) as ActionResult
    assert.equal(remoteSteer.ok, true)
    const remoteSteerCalls = calls.filter((c) => c.args[0] === 'steer')
    assert.equal(remoteSteerCalls.length, 1)
    assert.equal(remoteSteerCalls[0].boardHome, userHome)
    assert.equal(remoteSteerCalls[0].env.BOARD_TOKEN, undefined)
    assert.equal(remoteSteerCalls[0].env.BOARD_AGENT, undefined)
    assert.equal(remoteSteerCalls[0].env.ANTIGRAVITY_CONVERSATION_ID, undefined)

    calls.length = 0
    const remoteCancel = (await worker.request('fleet.cancel', {
      runId: 'run-remote-1',
      reason: 'Stop Pro run'
    })) as ActionResult
    assert.equal(remoteCancel.ok, true)
    const remoteCancelCalls = calls.filter((c) => c.args[0] === 'cancel')
    assert.equal(remoteCancelCalls.length, 1)
    assert.equal(remoteCancelCalls[0].boardHome, userHome)
    assert.equal(remoteCancelCalls[0].env.BOARD_TOKEN, undefined)
    assert.equal(remoteCancelCalls[0].env.BOARD_AGENT, undefined)

    // Unlisted remote run (not in snapshot.runs): retries via --user home after cross-device 403
    calls.length = 0
    const unlistedSteer = (await worker.request('fleet.steer', {
      runId: 'run-unlisted-remote',
      message: 'Retry with user token'
    })) as ActionResult
    assert.equal(unlistedSteer.ok, true)
    const unlistedSteerCalls = calls.filter((c) => c.args[0] === 'steer')
    assert.equal(unlistedSteerCalls.length, 2)
    assert.equal(unlistedSteerCalls[0].boardHome, process.env.BOARD_HOME)
    assert.notEqual(unlistedSteerCalls[0].boardHome, userHome)
    assert.equal(unlistedSteerCalls[1].boardHome, userHome)
    assert.equal(unlistedSteerCalls[1].env.BOARD_TOKEN, undefined)
    assert.equal(unlistedSteerCalls[1].env.BOARD_AGENT, undefined)

    calls.length = 0
    const unlistedCancel = (await worker.request('fleet.cancel', {
      runId: 'run-unlisted-remote'
    })) as ActionResult
    assert.equal(unlistedCancel.ok, true)
    const unlistedCancelCalls = calls.filter((c) => c.args[0] === 'cancel')
    assert.equal(unlistedCancelCalls.length, 2)
    assert.equal(unlistedCancelCalls[0].boardHome, process.env.BOARD_HOME)
    assert.notEqual(unlistedCancelCalls[0].boardHome, userHome)
    assert.equal(unlistedCancelCalls[1].boardHome, userHome)

    await worker.deactivate()
  } finally {
    for (const [k, v] of Object.entries(envBackup)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('fleet.steer and fleet.cancel fall back from approver-only boardUserHome, record detectedApproverHomes, and format actionable cross-device errors', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'af-run-control-fallback-'))
  mkdirSync(join(tmp, '.local', 'share', 'agent-board'), { recursive: true })
  writeFileSync(
    join(tmp, '.local', 'share', 'agent-board', 'config.toml'),
    'device = "dev-laptop"\n',
    'utf8'
  )

  // Custom-named userHome whose server token is actually scoped --approver (no -approver suffix)
  const disguisedApproverHome = join(tmp, 'disguised-approver')
  mkdirSync(disguisedApproverHome, { recursive: true })
  writeFileSync(join(disguisedApproverHome, 'token'), 'scoped-approver-tok\n', 'utf8')
  writeFileSync(
    join(disguisedApproverHome, 'config.toml'),
    'device = "air-custom-key"\n',
    'utf8'
  )

  try {
    // 1. Disguised approver home on known remote run: falls back to default token and caches detectedApproverHomes
    const calls1: { args: string[]; boardHome?: string }[] = []
    let defaultSucceedsOnKnownRemote = false
    const runner1: CliRunner = async (_bin, args, options) => {
      calls1.push({ args, boardHome: options.env.BOARD_HOME })
      const cmd = args[0]
      if (cmd === 'runs') {
        return {
          stdout: JSON.stringify([
            {
              id: 'run-pro-1',
              board: 'orca-plugins',
              task_id: 'orca-plugins-13',
              title: 'Pro run',
              kind: 'worker',
              origin: 'managed',
              runner: 'acp',
              device: 'dev-workstation',
              state: 'running'
            }
          ]),
          stderr: ''
        }
      }
      if (cmd === 'steer' || cmd === 'cancel') {
        if (options.env.BOARD_HOME === disguisedApproverHome) {
          const err = new Error('Command failed') as Error & { stderr?: string }
          err.stderr = 'board: forbidden: approver tokens may only call approved-change endpoints\n'
          throw err
        }
        const targetRun = args[args.indexOf('--') + 1]
        if (targetRun === 'run-pro-1' && defaultSucceedsOnKnownRemote) {
          return { stdout: JSON.stringify({ run_id: targetRun, ok: true }), stderr: '' }
        }
        throw new Error(
          `board: forbidden: run ${targetRun} belongs to device dev-workstation\nnext: only the user or device dev-workstation may ${cmd} run ${targetRun}`
        )
      }
      if (cmd === 'usage') return { stdout: 'null', stderr: '' }
      return { stdout: '[]', stderr: '' }
    }

    const host1 = mockHost({
      settings: {
        boardBin: '/usr/local/bin/board',
        boardUserHome: disguisedApproverHome,
        boardWebUrl: 'https://board.example.test'
      },
      results: {
        'workspace.readContext': null,
        'workspace.list': { workspaces: [], truncated: false },
        'statusBar.update': { ok: true }
      }
    })
    const worker1 = await mountWorker(
      { default: createWorker({ runner: runner1, home: tmp, disableTimer: true }) },
      { host: host1 }
    )
    await worker1.request('fleet.snapshot', { force: true })
    calls1.length = 0

    // 1a. First steer tries disguisedApproverHome -> 403 approver -> records detectedApproverHomes -> falls back to default -> succeeds when allowed
    defaultSucceedsOnKnownRemote = true
    const fallbackOk = (await worker1.request('fleet.steer', {
      runId: 'run-pro-1',
      message: 'Fallback check'
    })) as ActionResult
    assert.equal(fallbackOk.ok, true)
    const steerCalls1a = calls1.filter((c) => c.args[0] === 'steer')
    assert.equal(steerCalls1a.length, 2)
    assert.equal(steerCalls1a[0].boardHome, disguisedApproverHome)
    assert.equal(steerCalls1a[1].boardHome, process.env.BOARD_HOME)
    assert.notEqual(steerCalls1a[1].boardHome, disguisedApproverHome)

    // 1b. Subsequent cancel skips disguisedApproverHome (cached in detectedApproverHomes) and formats actionable error with Web UI link
    defaultSucceedsOnKnownRemote = false
    calls1.length = 0
    const cancelAfterDetect = (await worker1.request('fleet.cancel', {
      runId: 'run-pro-1',
      reason: 'Stop'
    })) as ActionResult
    assert.equal(cancelAfterDetect.ok, false)
    assert.ok(cancelAfterDetect.message.includes('--approver'))
    assert.ok(cancelAfterDetect.message.includes('--user'))
    assert.ok(cancelAfterDetect.message.includes('dev-workstation'))
    assert.ok(cancelAfterDetect.message.includes('https://board.example.test/runs/run-pro-1'))
    const cancelCalls1b = calls1.filter((c) => c.args[0] === 'cancel')
    assert.equal(cancelCalls1b.length, 1)
    assert.equal(cancelCalls1b[0].boardHome, process.env.BOARD_HOME)
    assert.notEqual(cancelCalls1b[0].boardHome, disguisedApproverHome)

    await worker1.deactivate()

    // 2. Unlisted remote run with disguised approver home: default 403 -> retry approver home -> caches approver -> returns actionable error without 2nd default call
    const calls2: { args: string[]; boardHome?: string }[] = []
    const runner2: CliRunner = async (_bin, args, options) => {
      calls2.push({ args, boardHome: options.env.BOARD_HOME })
      const cmd = args[0]
      if (cmd === 'steer') {
        if (options.env.BOARD_HOME === disguisedApproverHome) {
          throw new Error('board: forbidden: approver tokens may only call approved-change endpoints')
        }
        throw new Error('board: forbidden: run run-unlisted-2 belongs to device dev-workstation')
      }
      if (cmd === 'usage') return { stdout: 'null', stderr: '' }
      return { stdout: '[]', stderr: '' }
    }
    const worker2 = await mountWorker(
      { default: createWorker({ runner: runner2, home: tmp, disableTimer: true }) },
      { host: host1 }
    )
    calls2.length = 0
    const unlistedApproverErr = (await worker2.request('fleet.steer', {
      runId: 'run-unlisted-2',
      message: 'Ping'
    })) as ActionResult
    assert.equal(unlistedApproverErr.ok, false)
    assert.ok(unlistedApproverErr.message.includes('--approver'))
    assert.ok(unlistedApproverErr.message.includes('https://board.example.test/runs/run-unlisted-2'))
    assert.ok(unlistedApproverErr.message.includes('dev-workstation'))
    const steerCalls2 = calls2.filter((c) => c.args[0] === 'steer')
    assert.equal(steerCalls2.length, 2)
    assert.equal(steerCalls2[0].boardHome, process.env.BOARD_HOME)
    assert.notEqual(steerCalls2[0].boardHome, disguisedApproverHome)
    assert.equal(steerCalls2[1].boardHome, disguisedApproverHome)

    // Repeat call skips disguisedApproverHome
    calls2.length = 0
    const repeatErr = (await worker2.request('fleet.steer', {
      runId: 'run-unlisted-2',
      message: 'Ping again'
    })) as ActionResult
    assert.equal(repeatErr.ok, false)
    assert.equal(calls2.filter((c) => c.args[0] === 'steer').length, 1)
    assert.equal(calls2.filter((c) => c.args[0] === 'steer')[0].boardHome, process.env.BOARD_HOME)
    assert.notEqual(
      calls2.filter((c) => c.args[0] === 'steer')[0].boardHome,
      disguisedApproverHome
    )
    await worker2.deactivate()

    // 3. No --user token AND no boardWebUrl configured: actionable error points to owning device and Board Web UI without broken URL, while non-cross-device errors pass through verbatim
    const noTokenRunner: CliRunner = async (_bin, args) => {
      if (args[0] === 'steer') {
        throw new Error('board: forbidden: run run-pro-9 belongs to device dev-workstation')
      }
      if (args[0] === 'cancel') {
        throw new Error('board: conflict: run run-local-done is already finished')
      }
      if (args[0] === 'usage') return { stdout: 'null', stderr: '' }
      return { stdout: '[]', stderr: '' }
    }
    const hostNoTokenNoWeb = mockHost({
      settings: {
        boardBin: '/usr/local/bin/board',
        boardUserHome: join(tmp, 'missing-user-home'),
        boardWebUrl: ''
      },
      results: {
        'workspace.readContext': null,
        'workspace.list': { workspaces: [], truncated: false },
        'statusBar.update': { ok: true }
      }
    })
    const worker3 = await mountWorker(
      { default: createWorker({ runner: noTokenRunner, home: tmp, disableTimer: true }) },
      { host: hostNoTokenNoWeb }
    )
    const noWebErr = (await worker3.request('fleet.steer', {
      runId: 'run-pro-9',
      message: 'Check'
    })) as ActionResult
    assert.equal(noWebErr.ok, false)
    assert.ok(noWebErr.message.includes('--user'))
    assert.ok(noWebErr.message.includes('dev-workstation'))
    assert.ok(noWebErr.message.includes('Board Web UI'))
    assert.ok(!noWebErr.message.includes('undefined'))

    const nonCrossErr = (await worker3.request('fleet.cancel', {
      runId: 'run-local-done'
    })) as ActionResult
    assert.equal(nonCrossErr.ok, false)
    assert.equal(nonCrossErr.message, 'board: conflict: run run-local-done is already finished')

    await worker3.deactivate()
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('agent-fleet.openQuota and fleet.openDashboard target fleet.focusScope to dashboard while autoFollowWorkspace stays broadcast', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'af-focus-scope-'))
  mkdirSync(join(tmp, 'orca', 'projects', 'Home'), { recursive: true })

  try {
    const { runner } = makeMockCli()
    const host = mockHost({
      settings: {
        boardBin: '/usr/local/bin/board',
        autoFollowWorkspace: true
      },
      results: {
        'workspace.readContext': {
          workspaceId: 'ws-ab',
          branch: 'main',
          displayName: 'agent-board',
          terminals: []
        },
        'workspace.list': {
          workspaces: [
            {
              id: 'ws-home',
              kind: 'folder',
              name: 'Home',
              project: 'Home',
              path: join(tmp, 'orca', 'projects', 'Home'),
              branch: null,
              hostId: 'local'
            },
            {
              id: 'ws-ab',
              kind: 'worktree',
              name: 'main',
              project: 'agent-board',
              path: '/Users/demo/Developer/agent-board',
              branch: 'main',
              hostId: 'local'
            }
          ],
          truncated: false
        },
        'workspace.open': { opened: true },
        'editor.open': { opened: true },
        'statusBar.update': { ok: true }
      }
    })

    const worker = await mountWorker(
      { default: createWorker({ runner, home: tmp, disableTimer: true }) },
      { host }
    )

    // Clicking Quota status-bar pill writes requestedScope='fleet' and targets fleet.focusScope to dashboard
    const beforeQuota = worker.posts.length
    const quotaMsg = await worker.command('agent-fleet.openQuota')
    assert.equal(quotaMsg, 'Opened Agent Fleet Dashboard')
    assert.equal(host.data().storage.requestedScope, 'fleet')
    const quotaFocus = worker.posts
      .slice(beforeQuota)
      .filter((p) => p.event === 'fleet.focusScope')
    assert.deepEqual(
      quotaFocus.map((p) => p.payload),
      [{ scope: 'fleet', surface: 'dashboard' }]
    )

    // fleet.openDashboard with a scope also targets dashboard only
    const beforeDash = worker.posts.length
    const dashRes = (await worker.request('fleet.openDashboard', { scope: 'asks' })) as ActionResult
    assert.equal(dashRes.ok, true)
    assert.equal(host.data().storage.requestedScope, 'asks')
    const dashFocus = worker.posts
      .slice(beforeDash)
      .filter((p) => p.event === 'fleet.focusScope')
    assert.deepEqual(
      dashFocus.map((p) => p.payload),
      [{ scope: 'asks', surface: 'dashboard' }]
    )

    // fleet.openDashboard without scope clears requestedScope and posts no focusScope
    const beforeUnscoped = worker.posts.length
    const unscopedRes = (await worker.request('fleet.openDashboard', {})) as ActionResult
    assert.equal(unscopedRes.ok, true)
    assert.equal('requestedScope' in host.data().storage, false)
    assert.deepEqual(
      worker.posts.slice(beforeUnscoped).filter((p) => p.event === 'fleet.focusScope'),
      []
    )

    // autoFollowWorkspace workspace.changed leaves surface unset so both dashboard and sidebar can follow
    const beforeFollow = worker.posts.length
    await worker.emit('workspace.changed', {
      context: {
        workspaceId: 'ws-ab',
        branch: 'main',
        displayName: 'agent-board',
        terminals: []
      }
    })
    const followFocus = worker.posts
      .slice(beforeFollow)
      .filter((p) => p.event === 'fleet.focusScope')
    assert.deepEqual(
      followFocus.map((p) => p.payload),
      [{ scope: 'agent-board' }]
    )

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('sidebar boot leaves requestedScope for dashboard and dashboard-targeted fleet.focusScope preserves sidebar tab and drawers', async () => {
  const sharedStorage: Record<string, unknown> = { requestedScope: 'fleet' }
  const snapshot = makeUiSnapshot({
    snapshot: {
      ...makeUiSnapshot().snapshot,
      devices: [
        {
          name: 'dev-workstation',
          role: 'runner',
          status: 'online',
          preference: 10,
          runners: ['acp'],
          capabilities: ['orca'],
          repos: [],
          freeUnits: 8,
          totalUnits: 12,
          telemetryAt: null,
          taints: []
        }
      ]
    }
  })

  const sidebar = mountUiHarness(
    'sidebar',
    (method, input) => {
      if (method === 'fleet.snapshot') return snapshot
      if (method === 'fleet.taskDetail') {
        return {
          taskId: String(input.taskId),
          detail: {
            id: String(input.taskId),
            board: 'agent-board',
            title: 'Pinned Sidebar Task',
            body: 'Sidebar drawer body',
            acceptance: null,
            summary: null,
            status: 'doing',
            priority: 'p2',
            size: 's',
            auto: true,
            ready: false,
            isProposal: false,
            expedited: false,
            rank: 1,
            reportCount: 0,
            notBefore: null,
            cooledAt: null,
            origin: null,
            ownerHandle: null,
            parent: null,
            blockers: [],
            blocks: [],
            children: [],
            blockedReason: null,
            prUrl: null,
            createdAt: '2026-12-26T10:00:00Z',
            updatedAt: '2026-12-26T12:00:00Z',
            notes: [],
            evidence: []
          },
          error: null
        } satisfies TaskDetailPayload
      }
      if (method === 'fleet.runs') {
        return { runs: [], error: null } satisfies RunsListPayload
      }
      if (method === 'fleet.runLogs') {
        return {
          runId: String(input.runId),
          events: [
            {
              seq: 1,
              runId: String(input.runId),
              kind: 'phase',
              at: '2026-12-26T12:00:01Z',
              summary: 'Sidebar log event',
              meta: {}
            }
          ],
          error: null
        } satisfies RunLogsPayload
      }
      if (method === 'fleet.boardDetail') {
        return {
          board: String(input.board),
          tasks: [makeUiTask('agent-board-9', 'Broadcast Followed Task')],
          iceboxTasks: [],
          recentDone: [],
          recentDropped: [],
          error: null
        } satisfies BoardDetailPayload
      }
      return {}
    },
    { storage: sharedStorage }
  )

  try {
    await flushMicrotasks()
    // Sidebar must never read or delete requestedScope during boot
    assert.deepEqual(sidebar.storageReads, [])
    assert.deepEqual(sidebar.storageDeletes, [])
    assert.equal(sharedStorage.requestedScope, 'fleet')
    assert.ok(sidebar.doc.root.textContent.includes('Running Now'))
    assert.ok(!sidebar.doc.root.textContent.includes('Fleet Devices'))

    // Dashboard-targeted focusScope (from Quota pill / openHomeDashboard) does not hijack sidebar tab
    sidebar.emit('fleet.focusScope', { scope: 'fleet', surface: 'dashboard' })
    await flushMicrotasks()
    assert.ok(sidebar.doc.root.textContent.includes('Running Now'))
    assert.ok(!sidebar.doc.root.textContent.includes('Fleet Devices'))
    assert.equal(sharedStorage.requestedScope, 'fleet')

    // Open the run-log drawer in sidebar, then emit dashboard-targeted focusScope — drawer stays open
    const logsBtn = sidebar.doc.root
      .findAll((el) => el.tagName === 'BUTTON')
      .find((el) => el.textContent.trim() === 'Logs')
    assert.ok(logsBtn)
    logsBtn.click()
    await flushMicrotasks()
    assert.ok(sidebar.doc.root.textContent.includes('Sidebar log event'))

    sidebar.emit('fleet.focusScope', { scope: 'fleet', surface: 'dashboard' })
    await flushMicrotasks()
    assert.ok(sidebar.doc.root.textContent.includes('Sidebar log event'))
    assert.equal(sharedStorage.requestedScope, 'fleet')

    // Close run logs, open task detail drawer, emit dashboard-targeted focusScope — task drawer stays open
    const backFromLogs = sidebar.doc.root
      .findAll((el) => el.tagName === 'BUTTON')
      .find((el) => el.textContent.includes('Back'))
    assert.ok(backFromLogs)
    backFromLogs.click()
    await flushMicrotasks()

    const liveCard = sidebar.doc.root.querySelector('.card-clickable')
    assert.ok(liveCard)
    liveCard.click()
    await flushMicrotasks()
    assert.ok(sidebar.doc.root.textContent.includes('Sidebar drawer body'))

    sidebar.emit('fleet.focusScope', { scope: 'fleet', surface: 'dashboard' })
    await flushMicrotasks()
    assert.ok(sidebar.doc.root.textContent.includes('Sidebar drawer body'))

    // Broadcast focusScope (autoFollowWorkspace, no surface) still navigates sidebar
    sidebar.emit('fleet.focusScope', { scope: 'agent-board' })
    await flushMicrotasks()
    assert.ok(sidebar.doc.root.textContent.includes('Broadcast Followed Task'))
  } finally {
    sidebar.cleanup()
  }

  // Dashboard booting after sidebar still finds and consumes requestedScope='fleet'
  const dashboard = mountUiHarness(
    'dashboard',
    (method) => {
      if (method === 'fleet.snapshot') return snapshot
      return {}
    },
    { storage: sharedStorage }
  )

  try {
    await flushMicrotasks()
    assert.deepEqual(dashboard.storageReads, ['requestedScope'])
    assert.deepEqual(dashboard.storageDeletes, ['requestedScope'])
    assert.equal('requestedScope' in sharedStorage, false)
    assert.ok(dashboard.doc.root.textContent.includes('Fleet Devices'))

    // Sidebar-targeted focusScope does not mutate dashboard
    dashboard.emit('fleet.focusScope', { scope: 'asks', surface: 'sidebar' })
    await flushMicrotasks()
    assert.ok(dashboard.doc.root.textContent.includes('Fleet Devices'))

    // Dashboard-targeted focusScope updates dashboard and clears any pending requestedScope
    sharedStorage.requestedScope = 'asks'
    dashboard.emit('fleet.focusScope', { scope: 'asks', surface: 'dashboard' })
    await flushMicrotasks()
    assert.equal('requestedScope' in sharedStorage, false)
    assert.ok(!dashboard.doc.root.textContent.includes('Fleet Devices'))
  } finally {
    dashboard.cleanup()
  }
})

test('sidebar Full button passes active tab, zoomed board, or all from Now/Boards/Search', async () => {
  const openCalls: Record<string, unknown>[] = []
  const snapshot = makeUiSnapshot({
    focusedBoard: 'agent-board',
    snapshot: {
      ...makeUiSnapshot().snapshot,
      asks: [
        {
          id: 501,
          board: 'agent-board',
          task: 'agent-board-1',
          kind: 'decision',
          status: 'open',
          question: 'Approve rollout?',
          options: ['Yes'],
          agent: 'orca:1',
          createdAt: '2026-12-26T10:00:00Z',
          answer: null,
          answeredAt: null,
          answeredVia: null
        }
      ]
    }
  })

  const ui = mountUiHarness('sidebar', (method, input) => {
    if (method === 'fleet.snapshot') return snapshot
    if (method === 'fleet.openDashboard') {
      openCalls.push(input)
      return { ok: true, message: 'Opened Agent Fleet Dashboard' } satisfies ActionResult
    }
    if (method === 'fleet.boardDetail') {
      return {
        board: String(input.board),
        tasks: [makeUiTask('agent-board-2', 'Zoomed Task')],
        iceboxTasks: [],
        recentDone: [],
        recentDropped: [],
        error: null
      } satisfies BoardDetailPayload
    }
    if (method === 'fleet.search') {
      return {
        query: String(input.query),
        board: null,
        tasks: [makeUiTask('agent-board-3', 'Search Match')],
        error: null
      } satisfies SearchResultPayload
    }
    return {}
  })

  const findButton = (label: string): MockElement => {
    const btn = ui.doc.root
      .findAll((el) => el.tagName === 'BUTTON')
      .find((el) => el.textContent.trim() === label || el.textContent.includes(label))
    assert.ok(btn, `Expected button "${label}"`)
    return btn
  }

  try {
    await flushMicrotasks()

    // 1. Now tab -> 'all'
    findButton('⤢ Full').click()
    await flushMicrotasks()
    assert.deepEqual(openCalls.at(-1), { scope: 'all' })

    // 2. Asks tab -> 'asks'
    findButton('Asks').click()
    await flushMicrotasks()
    findButton('⤢ Full').click()
    await flushMicrotasks()
    assert.deepEqual(openCalls.at(-1), { scope: 'asks' })

    // 3. Fleet tab -> 'fleet'
    findButton('Fleet').click()
    await flushMicrotasks()
    findButton('⤢ Full').click()
    await flushMicrotasks()
    assert.deepEqual(openCalls.at(-1), { scope: 'fleet' })

    // 4. Boards tab -> 'all'
    findButton('Boards').click()
    await flushMicrotasks()
    findButton('⤢ Full').click()
    await flushMicrotasks()
    assert.deepEqual(openCalls.at(-1), { scope: 'all' })

    // 5. Search view -> 'all'
    const searchInput = ui.doc.getElementById('af-global-search')
    assert.ok(searchInput)
    searchInput.value = 'Match'
    searchInput.dispatchEvent('input')
    searchInput.dispatchEvent('keydown', { key: 'Enter' })
    await flushMicrotasks()
    assert.ok(ui.doc.root.textContent.includes('Search Match'))
    findButton('⤢ Full').click()
    await flushMicrotasks()
    assert.deepEqual(openCalls.at(-1), { scope: 'all' })

    // 6. Zoomed board -> zoomed board slug
    findButton('← Back').click()
    await flushMicrotasks()
    findButton('This repo').click()
    await flushMicrotasks()
    assert.ok(ui.doc.root.textContent.includes('Zoomed Task'))
    findButton('⤢ Full').click()
    await flushMicrotasks()
    assert.deepEqual(openCalls.at(-1), { scope: 'agent-board' })

    assert.deepEqual(openCalls, [
      { scope: 'all' },
      { scope: 'asks' },
      { scope: 'fleet' },
      { scope: 'all' },
      { scope: 'all' },
      { scope: 'agent-board' }
    ])
  } finally {
    ui.cleanup()
  }
})

test('computeStatusBar preserves last good snapshot on single transient failure and escalates on consecutive failures', () => {
  const now = Date.parse('2026-12-26T12:00:00Z')
  const snap = {
    runs: parseRuns([{ id: 'r1', state: 'running', kind: 'worker', device: 'pro' }]),
    asks: [],
    secrets: [],
    boards: parseBoards([{ slug: 'dotfiles', status: 'active', counts: { doing: 1, review: 0 } }]),
    feedbackBoard: null,
    activeTasks: [],
    leases: [],
    usage: parseUsage({
      five_hour: { percent: 15, resets_at: '2026-12-26T14:00:00Z' },
      seven_day: { percent: 62, resets_at: '2026-12-27T00:00:00Z' }
    }),
    devices: []
  }

  // No snapshot yet + error -> immediate offline
  const initialOffline = computeStatusBar(null, 'Command timed out after 30s', now, {
    consecutiveFailures: 1
  })
  assert.equal(initialOffline.fleet.text, 'Fleet offline')
  assert.equal(initialOffline.fleet.tone, 'danger')
  assert.equal(initialOffline.quota.text, 'Quota --')

  // 1 transient failure with valid snapshot -> preserve live text/tone & quota
  const singleFail = computeStatusBar(snap, 'Command timed out after 30s', now, {
    consecutiveFailures: 1
  })
  assert.equal(singleFail.fleet.text, '1 active')
  assert.equal(singleFail.fleet.tone, 'accent')
  assert.ok(singleFail.fleet.tooltip.includes('last poll failed: Command timed out after 30s'))
  assert.equal(singleFail.quota.text, '62% wk · 12h')
  assert.equal(singleFail.quota.tone, 'neutral')

  // Default opts with error + valid snapshot treats as 1 transient failure
  const defaultSingleFail = computeStatusBar(snap, 'Transient timeout', now)
  assert.equal(defaultSingleFail.fleet.text, '1 active')
  assert.equal(defaultSingleFail.fleet.tone, 'accent')

  // Consecutive failures reaching stale threshold -> warning + stale suffix, quota preserved
  const staleBar = computeStatusBar(snap, 'Command timed out after 30s', now, {
    consecutiveFailures: STATUS_BAR_STALE_FAILURES
  })
  assert.equal(staleBar.fleet.text, '1 active · stale')
  assert.equal(staleBar.fleet.tone, 'warning')
  assert.ok(staleBar.fleet.tooltip.includes(`stale (${STATUS_BAR_STALE_FAILURES} failed polls)`))
  assert.equal(staleBar.quota.text, '62% wk · 12h')
  assert.ok(staleBar.quota.tooltip.includes('stale'))

  // Consecutive failures reaching offline threshold -> danger Fleet offline + Quota --
  const offlineBar = computeStatusBar(snap, 'Command timed out after 30s', now, {
    consecutiveFailures: STATUS_BAR_OFFLINE_FAILURES
  })
  assert.equal(offlineBar.fleet.text, 'Fleet offline')
  assert.equal(offlineBar.fleet.tone, 'danger')
  assert.ok(offlineBar.fleet.tooltip.includes(`${STATUS_BAR_OFFLINE_FAILURES} failed polls`))
  assert.equal(offlineBar.quota.text, 'Quota --')

  // Recovery clears stale/offline immediately
  const recovered = computeStatusBar(snap, null, now, { consecutiveFailures: 0 })
  assert.equal(recovered.fleet.text, '1 active')
  assert.equal(recovered.fleet.tone, 'accent')
  assert.ok(!recovered.fleet.tooltip.includes('failed'))
  assert.equal(recovered.quota.text, '62% wk · 12h')
  assert.ok(!recovered.quota.tooltip.includes('stale'))
})

test('worker preserves last good FleetSnapshot in status bar across transient single-poll failures, escalates, and clears on recovery', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'af-stale-'))
  try {
    let shouldFail = false
    const { runner: baseRunner } = makeMockCli()
    const runner: CliRunner = async (bin, args, options) => {
      if (shouldFail) {
        throw new Error('Command timed out after 30s')
      }
      return baseRunner(bin, args, options)
    }

    const statusUpdates: Record<string, { text: string; tone: string; tooltip: string }[]> = {
      fleet: [],
      quota: []
    }
    const host = mockHost({
      results: {
        'workspace.readContext': null,
        'workspace.list': { workspaces: [], truncated: false },
        'statusBar.update': (params: { id: string; text: string; tone: string; tooltip: string }) => {
          statusUpdates[params.id]?.push({
            text: params.text,
            tone: params.tone,
            tooltip: params.tooltip
          })
          return { ok: true }
        }
      }
    })

    const worker = await mountWorker(
      { default: createWorker({ runner, home: tmp, disableTimer: true }) },
      { host }
    )

    // Poll 1: healthy snapshot
    const initial = (await worker.request('fleet.snapshot', { force: true })) as FleetStatePayload
    assert.equal(initial.error, null)
    assert.equal(initial.snapshot.runs.length, 1)
    assert.equal(statusUpdates.fleet.at(-1)?.text, '1 active · 1 ask')
    assert.equal(statusUpdates.fleet.at(-1)?.tone, 'warning')
    assert.ok(statusUpdates.quota.at(-1)?.text.startsWith('64% wk'))

    // Poll 2: single transient failure -> preserves last good snapshot & status bar (not stale, not offline)
    shouldFail = true
    const fail1 = (await worker.request('fleet.refresh', {})) as FleetStatePayload
    assert.equal(fail1.error, 'Command timed out after 30s')
    assert.equal(fail1.snapshot.runs.length, 1)
    assert.equal(statusUpdates.fleet.at(-1)?.text, '1 active · 1 ask')
    assert.equal(statusUpdates.fleet.at(-1)?.tone, 'warning')
    assert.ok(statusUpdates.fleet.at(-1)?.tooltip.includes('last poll failed'))
    assert.ok(statusUpdates.quota.at(-1)?.text.startsWith('64% wk'))

    // Poll 3: 2nd consecutive failure -> escalates to stale warning while preserving quota
    const fail2 = (await worker.request('fleet.refresh', {})) as FleetStatePayload
    assert.equal(fail2.snapshot.runs.length, 1)
    assert.equal(statusUpdates.fleet.at(-1)?.text, '1 active · 1 ask · stale')
    assert.equal(statusUpdates.fleet.at(-1)?.tone, 'warning')
    assert.ok(statusUpdates.quota.at(-1)?.text.startsWith('64% wk'))
    assert.ok(statusUpdates.quota.at(-1)?.tooltip.includes('stale'))

    // Poll 4: 3rd consecutive failure -> escalates to danger Fleet offline & Quota --
    await worker.request('fleet.refresh', {})
    assert.equal(statusUpdates.fleet.at(-1)?.text, 'Fleet offline')
    assert.equal(statusUpdates.fleet.at(-1)?.tone, 'danger')
    assert.equal(statusUpdates.quota.at(-1)?.text, 'Quota --')

    // Poll 5: recovery -> clears offline/stale and resets consecutive failure count
    shouldFail = false
    const recovered = (await worker.request('fleet.refresh', {})) as FleetStatePayload
    assert.equal(recovered.error, null)
    assert.equal(statusUpdates.fleet.at(-1)?.text, '1 active · 1 ask')
    assert.ok(!statusUpdates.fleet.at(-1)?.tooltip.includes('failed'))
    assert.ok(statusUpdates.quota.at(-1)?.text.startsWith('64% wk'))
    assert.ok(!statusUpdates.quota.at(-1)?.tooltip.includes('stale'))

    // Poll 6: a new single transient failure after recovery stays non-stale (counter was reset)
    shouldFail = true
    await worker.request('fleet.refresh', {})
    assert.equal(statusUpdates.fleet.at(-1)?.text, '1 active · 1 ask')
    assert.ok(!statusUpdates.fleet.at(-1)?.text.includes('stale'))
    assert.ok(statusUpdates.quota.at(-1)?.text.startsWith('64% wk'))

    await worker.deactivate()
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('BoardClient raises default runJson timeoutMs to >=30s and bounds CLI fetchSnapshot concurrency', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'af-cli-bound-'))
  try {
    const { runner: baseRunner } = makeMockCli()
    let inFlight = 0
    let maxInFlight = 0
    const seenTimeouts: number[] = []
    const startedCmds: string[] = []

    const boundedRunner: CliRunner = async (bin, args, options) => {
      inFlight += 1
      if (inFlight > maxInFlight) maxInFlight = inFlight
      seenTimeouts.push(options.timeoutMs)
      startedCmds.push(args[0])
      try {
        await new Promise((r) => setTimeout(r, 8))
        return await baseRunner(bin, args, options)
      } finally {
        inFlight -= 1
      }
    }

    const client = new BoardClient(boundedRunner, tmp)
    const snap = await client.fetchSnapshot('/usr/local/bin/board')
    assert.equal(snap.runs.length, 1)
    assert.equal(snap.asks.length, 1)
    assert.equal(snap.boards.length, 2)
    assert.equal(snap.activeTasks.length, 1)
    assert.equal(snap.leases.length, 1)
    assert.equal(snap.devices.length, 1)
    assert.ok(snap.usage?.sevenDay)
    assert.equal(startedCmds.length, 8)
    assert.ok(DEFAULT_CLI_TIMEOUT_MS >= 30000)
    assert.ok(seenTimeouts.every((ms) => ms >= 30000))
    assert.ok(
      maxInFlight <= SNAPSHOT_CLI_CONCURRENCY,
      `expected bounded CLI concurrency <= ${SNAPSHOT_CLI_CONCURRENCY}, got ${maxInFlight}`
    )

    // Fatal required failure cancels sibling in-flight CLI work and avoids launching remaining queued commands
    const abortedCmds: string[] = []
    const startedOnFail: string[] = []
    const failingRunner: CliRunner = async (_bin, args, options) => {
      startedOnFail.push(args[0])
      if (args[0] === 'runs') {
        throw new Error('Command timed out after 30s')
      }
      return new Promise((_resolve, reject) => {
        const onAbort = () => {
          abortedCmds.push(args[0])
          reject(new Error('Request cancelled'))
        }
        if (options.signal?.aborted) {
          onAbort()
          return
        }
        options.signal?.addEventListener('abort', onAbort, { once: true })
      })
    }

    const failingClient = new BoardClient(failingRunner, tmp)
    await assert.rejects(
      () => failingClient.fetchSnapshot('/usr/local/bin/board'),
      /Command timed out after 30s/
    )
    assert.ok(startedOnFail.length <= SNAPSHOT_CLI_CONCURRENCY)
    assert.deepEqual(abortedCmds, ['asks'])
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('BoardClient uses keep-alive HTTP transport with socket reuse, quota bucket matching, and clean CLI fallback', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'af-http-'))
  let server: http.Server | null = null
  let client: BoardClient | null = null

  try {
    let connectionCount = 0
    let inFlight = 0
    let maxInFlight = 0
    const seenAuth: string[] = []
    const seenPaths: string[] = []

    server = http.createServer((req, res) => {
      inFlight += 1
      if (inFlight > maxInFlight) maxInFlight = inFlight
      seenAuth.push(req.headers.authorization ?? '')
      seenPaths.push(req.url ?? '')

      const finish = (status: number, body: unknown) => {
        setTimeout(() => {
          inFlight -= 1
          res.writeHead(status, { 'content-type': 'application/json' })
          res.end(JSON.stringify(body))
        }, 4)
      }

      const url = req.url ?? ''
      if (url === '/v1/runs?limit=40' || url === '/v1/runs?active=true&limit=100') {
        finish(200, [
          {
            id: 'run-http-1',
            board: 'orca-plugins',
            task_id: 'orca-plugins-17',
            title: 'work orca-plugins-17 resilient polling',
            kind: 'worker',
            origin: 'managed',
            runner: 'acp',
            device: 'dev-workstation',
            state: 'running',
            started_at: '2026-12-28T00:00:00Z'
          }
        ])
      } else if (url === '/v1/asks?status=open&limit=40') {
        finish(200, [])
      } else if (url === '/v1/boards') {
        finish(200, [
          {
            slug: 'orca-plugins',
            title: 'orca-plugins',
            status: 'active',
            autopilot: true,
            parallel_tasks: 2,
            open_asks: 0,
            repos: ['github.com/syz51/orca-plugins'],
            counts: { open: 1, doing: 1, review: 0, blocked: 0, done: 16, ready: 0, ready_auto: 0 }
          }
        ])
      } else if (url === '/v1/tasks?status=doing,review&limit=40') {
        finish(200, [
          {
            id: 'orca-plugins-17',
            board: 'orca-plugins',
            title: 'Resilient polling',
            status: 'doing',
            effective_priority: 'p2',
            updated_at: '2026-12-28T00:00:00Z'
          }
        ])
      } else if (url === '/v1/leases') {
        finish(200, [])
      } else if (url === '/v1/usage/buckets') {
        finish(200, [
          {
            provider: 'antigravity',
            account: 'default',
            device: 'dev-workstation',
            read_at: '2026-12-28T00:05:00Z',
            five_hour: { percent: 18, resets_at: '2026-12-28T04:00:00Z' },
            seven_day: { percent: 44, resets_at: '2026-12-30T00:00:00Z' }
          }
        ])
      } else if (url === '/v1/devices') {
        finish(200, [
          {
            name: 'dev-workstation',
            role: 'runner',
            status: 'online',
            preference: 10,
            runners: ['acp'],
            free_units: 10,
            total_units: 12
          }
        ])
      } else {
        finish(404, { error: 'not found' })
      }
    })
    server.on('connection', () => {
      connectionCount += 1
    })

    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()))
    const addr = server.address()
    assert.ok(addr && typeof addr === 'object')
    const baseUrl = `http://127.0.0.1:${addr.port}`

    mkdirSync(join(tmp, '.local', 'share', 'agent-board'), { recursive: true })
    writeFileSync(
      join(tmp, '.local', 'share', 'agent-board', 'config.toml'),
      `server = "${baseUrl}"\n\n[acp_runner]\nbin = "agy"\n`,
      'utf8'
    )
    writeFileSync(join(tmp, '.local', 'share', 'agent-board', 'token'), 'test-device-token\n', 'utf8')

    // Config helpers match quota provider, proxy bypass, and missing-token fallback
    const cfg = resolveBoardHttpConfig(tmp, {})
    assert.deepEqual(cfg, { baseUrl, token: 'test-device-token', quotaProvider: 'antigravity' })
    const noConfigCfg = resolveBoardHttpConfig(join(tmp, 'empty-home'), {
      BOARD_SERVER: baseUrl,
      BOARD_TOKEN: 'env-token'
    })
    assert.deepEqual(noConfigCfg, { baseUrl, token: 'env-token', quotaProvider: 'antigravity' })
    assert.equal(resolveBoardHttpConfig(tmp, { HTTP_PROXY: 'http://proxy.local:8080' }), null)
    assert.ok(
      resolveBoardHttpConfig(tmp, { HTTP_PROXY: 'http://proxy.local:8080', NO_PROXY: '127.0.0.1' })
    )
    assert.equal(detectBoardQuotaProvider(''), 'antigravity')
    assert.equal(detectBoardQuotaProvider('[thread_model]\nprovider = "antigravity"\n'), 'antigravity')
    assert.equal(detectBoardQuotaProvider('[thread_model]\nprovider = "unknown-provider"\n'), 'antigravity')
    assert.equal(detectBoardQuotaProvider('[thread_model]\nprovider = "codex"\n'), 'openai')
    assert.equal(detectBoardQuotaProvider('[acp_runner]\nmodel = "gpt-5"\n'), 'openai')
    assert.equal(detectBoardQuotaProvider('[acp_runner]\nmodel = "gemini-3"\n'), 'antigravity')
    assert.equal(detectBoardQuotaProvider('[acp_runner]\nmodel = "other-model"\n'), 'antigravity')

    // Empty matched bucket in /v1/usage/buckets returns null without falling back to legacy /v1/usage
    const emptyBucketUrls: string[] = []
    const emptyBucketClient = new BoardClient(defaultCliRunner, tmp, {
      httpConfig: { baseUrl, token: 'test-device-token', quotaProvider: 'antigravity' },
      httpGet: async (url) => {
        emptyBucketUrls.push(url)
        if (url.endsWith('/v1/usage/buckets')) {
          return [{ provider: 'antigravity', account: 'default', device: 'dev-workstation' }]
        }
        return []
      }
    })
    const emptyBucketSnap = await emptyBucketClient.fetchSnapshot('/nonexistent/board-should-not-run')
    assert.equal(emptyBucketSnap.usage, null)
    assert.ok(emptyBucketUrls.some((u) => u.endsWith('/v1/usage/buckets')))
    assert.ok(!emptyBucketUrls.some((u) => u.endsWith('/v1/usage')))

    // Run two full snapshots over default keep-alive HTTP transport (16 HTTP requests total)
    client = new BoardClient(defaultCliRunner, tmp, { env: {} })
    const snap1 = await client.fetchSnapshot('/nonexistent/board-should-not-run')
    const snap2 = await client.fetchSnapshot('/nonexistent/board-should-not-run')

    assert.equal(snap1.runs.length, 1)
    assert.equal(snap1.runs[0]?.id, 'run-http-1')
    assert.equal(snap1.boards[0]?.slug, 'orca-plugins')
    assert.equal(snap1.activeTasks[0]?.id, 'orca-plugins-17')
    assert.equal(snap1.usage?.sevenDay?.percent, 44)
    assert.equal(snap2.runs[0]?.id, 'run-http-1')
    assert.equal(seenPaths.length, 16)
    assert.ok(seenAuth.every((h) => h === 'Bearer test-device-token'))
    assert.ok(maxInFlight <= 2, `expected bounded HTTP concurrency <= 2, got ${maxInFlight}`)
    assert.ok(
      connectionCount <= 2,
      `expected keep-alive socket reuse (<= 2 TCP connections for 16 requests), got ${connectionCount}`
    )

    // 401 from HTTP cleanly falls back to CLI runner
    const { runner: cliFallbackRunner, calls: fallbackCalls } = makeMockCli()
    const authFailHttp: HttpJsonGetter = async () => {
      throw new BoardHttpError('unauthorized', 'http', 401)
    }
    const fallbackClient = new BoardClient(cliFallbackRunner, tmp, {
      httpGet: authFailHttp,
      env: {}
    })
    const fallbackSnap = await fallbackClient.fetchSnapshot('/usr/local/bin/board')
    assert.equal(fallbackSnap.runs[0]?.id, 'run-abc123')
    assert.equal(fallbackCalls.length, 8)

    // TLS cert verification error also cleanly falls back to CLI runner
    const { runner: tlsCliRunner, calls: tlsCliCalls } = makeMockCli()
    const tlsFailHttp: HttpJsonGetter = async () => {
      throw new BoardHttpError('self-signed certificate', 'tls')
    }
    const tlsFallbackClient = new BoardClient(tlsCliRunner, tmp, {
      httpGet: tlsFailHttp,
      env: {}
    })
    const tlsSnap = await tlsFallbackClient.fetchSnapshot('/usr/local/bin/board')
    assert.equal(tlsSnap.runs[0]?.id, 'run-abc123')
    assert.equal(tlsCliCalls.length, 8)

    // Timeout error from HTTP does NOT double-wait via CLI fallback
    const { runner: noFallbackRunner, calls: noFallbackCalls } = makeMockCli()
    const timeoutHttp: HttpJsonGetter = async () => {
      throw new BoardHttpError('Request timed out after 30s', 'timeout')
    }
    const timeoutClient = new BoardClient(noFallbackRunner, tmp, {
      httpGet: timeoutHttp,
      env: {}
    })
    await assert.rejects(
      () => timeoutClient.fetchSnapshot('/usr/local/bin/board'),
      /Request timed out after 30s/
    )
    assert.equal(noFallbackCalls.length, 0)

    // Missing token file in primary home returns null (no fallthrough to legacy ~/.config/board)
    rmSync(join(tmp, '.local', 'share', 'agent-board', 'token'))
    mkdirSync(join(tmp, '.config', 'board'), { recursive: true })
    writeFileSync(join(tmp, '.config', 'board', 'config.toml'), `server = "${baseUrl}"\n`, 'utf8')
    writeFileSync(join(tmp, '.config', 'board', 'token'), 'stale-legacy-token\n', 'utf8')
    assert.equal(resolveBoardHttpConfig(tmp, {}), null)
  } finally {
    client?.close()
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()))
    }
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('parseSecrets keeps metadata only, rejects unsafe URLs and non-pending prompts, and computeStatusBar badges pending secrets', () => {
  const secrets = parseSecrets([
    {
      request_id: 'sec-old',
      device: 'dev-laptop',
      agent: 'antigravity:a111',
      label: 'SSH password for root@198.51.100.10',
      reason: 'Verify Tailscale VPS',
      fields: [
        { name: 'password', label: 'SSH Password', optional: false },
        { name: 'otp', label: '2FA Code', optional: true }
      ],
      url: 'https://console.example.test/login',
      sudo_scope: 'root@vps',
      ttl_secs: 900,
      status: 'pending',
      created_at: '2026-12-27T10:00:00Z',
      expires_at: '2026-12-27T10:15:00Z',
      web_url: 'https://board.example.ts.net/secrets/sec-old',
      secret_value: 'must-never-be-kept'
    },
    {
      request_id: 'sec-new',
      device: 'dev-workstation',
      label: 'API token',
      reason: 'Deploy check',
      status: 'pending',
      created_at: '2026-12-27T10:05:00Z',
      expires_at: '2026-12-27T10:20:00Z',
      web_url: 'javascript:alert(1)',
      url: 'file:///etc/passwd'
    },
    {
      request_id: 'sec-saved',
      device: 'dev-laptop',
      label: 'Already saved',
      reason: 'Done',
      status: 'saved',
      created_at: '2026-12-27T10:06:00Z',
      expires_at: '2026-12-27T10:21:00Z',
      web_url: 'https://board.example.ts.net/secrets/sec-saved'
    }
  ])

  assert.equal(secrets.length, 2)
  assert.equal(secrets[0].requestId, 'sec-new')
  assert.equal(secrets[0].webUrl, null)
  assert.equal(secrets[0].url, null)
  assert.equal(secrets[1].requestId, 'sec-old')
  assert.equal(secrets[1].webUrl, 'https://board.example.ts.net/secrets/sec-old')
  assert.equal(secrets[1].fields.length, 2)
  assert.equal(secrets[1].fields[1].optional, true)
  assert.equal(secrets[1].sudoScope, 'root@vps')
  assert.equal('secret_value' in (secrets[1] as unknown as Record<string, unknown>), false)
  assert.equal(JSON.stringify(secrets).includes('must-never-be-kept'), false)

  const now = Date.parse('2026-12-27T10:06:00Z')
  const bar = computeStatusBar(
    {
      runs: parseRuns([{ id: 'r1', state: 'running', kind: 'worker', device: 'pro' }]),
      asks: parseAsks([
        { id: 1, board: 'dotfiles', kind: 'action', question: 'Check', created_at: '2026-12-27T10:00:00Z' }
      ]),
      secrets: [secrets[1]],
      boards: parseBoards([{ slug: 'dotfiles', status: 'active', counts: { doing: 1, review: 0 } }]),
      feedbackBoard: null,
      activeTasks: [],
      leases: [],
      usage: null,
      devices: []
    },
    null,
    now
  )
  assert.equal(bar.fleet.text, '1 secret · 1 active · 1 ask')
  assert.equal(bar.fleet.tone, 'danger')
  assert.ok(bar.fleet.tooltip.includes('1 pending secret'))

  const idleSecretsBar = computeStatusBar(
    {
      runs: [],
      asks: [],
      secrets,
      boards: [],
      feedbackBoard: null,
      activeTasks: [],
      leases: [],
      usage: null,
      devices: []
    },
    null,
    now
  )
  assert.equal(idleSecretsBar.fleet.text, '2 secrets')
  assert.equal(idleSecretsBar.fleet.tone, 'danger')
  assert.ok(idleSecretsBar.fleet.tooltip.includes('2 pending secrets'))
})

test('worker polls board secrets --json with boardUserHome and isolateAgentEnv, deduplicates notifications, and badges status bar', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'af-secrets-poll-'))
  const userHome = join(tmp, '.local', 'share', 'agent-board-user')
  mkdirSync(userHome, { recursive: true })
  writeFileSync(join(userHome, 'token'), 'user-token-abc\n', 'utf8')
  writeFileSync(join(userHome, 'config.toml'), 'device = "operator"\n', 'utf8')

  const envBackup = {
    BOARD_TOKEN: process.env.BOARD_TOKEN,
    BOARD_AGENT: process.env.BOARD_AGENT,
    ORCA_AGENT_SESSION_ID: process.env.ORCA_AGENT_SESSION_ID,
    T3CODE_THREAD_ID: process.env.T3CODE_THREAD_ID,
    ANTIGRAVITY_CONVERSATION_ID: process.env.ANTIGRAVITY_CONVERSATION_ID
  }
  process.env.BOARD_TOKEN = 'inherited-device-token'
  process.env.BOARD_AGENT = 'antigravity:inherited'
  process.env.ORCA_AGENT_SESSION_ID = 'orca:inherited'
  process.env.T3CODE_THREAD_ID = 't3:inherited'
  process.env.ANTIGRAVITY_CONVERSATION_ID = 'conv:inherited'

  try {
    let currentSecrets: unknown = [
      {
        request_id: 'sec-remote-1',
        device: 'dev-laptop',
        agent: 'antigravity:b435',
        label: 'SSH password for root@198.51.100.10',
        reason: 'Verify remote VPS connectivity',
        fields: [{ name: 'password', label: 'Password', optional: false }],
        ttl_secs: 900,
        status: 'pending',
        created_at: '2026-12-27T12:00:00Z',
        expires_at: '2026-12-27T12:15:00Z',
        web_url: 'https://board.example.ts.net/secrets/sec-remote-1'
      }
    ]
    const secretCalls: { args: string[]; env: NodeJS.ProcessEnv }[] = []
    const runner: CliRunner = async (_bin, args, options) => {
      const cmd = args[0]
      if (cmd === 'secrets') {
        secretCalls.push({ args, env: options.env })
        if (currentSecrets instanceof Error) throw currentSecrets
        return { stdout: JSON.stringify(currentSecrets), stderr: '' }
      }
      if (cmd === 'usage') return { stdout: 'null', stderr: '' }
      return { stdout: '[]', stderr: '' }
    }

    const notifications: { title: string; body?: string }[] = []
    const statusUpdates: { id: string; text?: string; tone?: string; tooltip?: string }[] = []
    const host = mockHost({
      settings: {
        boardBin: '/usr/local/bin/board',
        boardUserHome: '~/.local/share/agent-board-user',
        boardWebUrl: 'https://board.example.ts.net',
        notifyOnNewAsk: false
      },
      results: {
        'workspace.readContext': null,
        'workspace.list': { workspaces: [], truncated: false },
        'notifications.show': (params: { title: string; body?: string }) => {
          notifications.push(params)
          return { delivered: true }
        },
        'statusBar.update': (params: { id: string; text?: string; tone?: string; tooltip?: string }) => {
          statusUpdates.push(params)
          return { ok: true }
        }
      }
    })

    const worker = await mountWorker(
      { default: createWorker({ runner, home: tmp, disableTimer: true }) },
      { host }
    )

    // 1. First snapshot polls board secrets --json with isolated env and fires 1 immediate notification
    const s1 = (await worker.request('fleet.snapshot', { force: true })) as FleetStatePayload
    assert.equal(s1.error, null)
    assert.equal(s1.snapshot.secrets.length, 1)
    assert.equal(s1.snapshot.secrets[0].requestId, 'sec-remote-1')
    assert.equal(s1.snapshot.secrets[0].webUrl, 'https://board.example.ts.net/secrets/sec-remote-1')

    assert.ok(secretCalls.length >= 1)
    const call = secretCalls[0]
    assert.deepEqual(call.args, ['secrets', '--json'])
    assert.equal(call.env.BOARD_HOME, userHome)
    assert.equal(call.env.BOARD_TOKEN, undefined)
    assert.equal(call.env.BOARD_AGENT, undefined)
    assert.equal(call.env.ORCA_AGENT_SESSION_ID, undefined)
    assert.equal(call.env.T3CODE_THREAD_ID, undefined)
    assert.equal(call.env.ANTIGRAVITY_CONVERSATION_ID, undefined)

    assert.equal(notifications.length, 1)
    assert.ok(notifications[0].title.includes('dev-laptop'))
    assert.ok((notifications[0].body ?? '').includes('SSH password for root@198.51.100.10'))

    const fleetBar1 = statusUpdates.filter((u) => u.id === 'fleet').at(-1)
    assert.equal(fleetBar1?.text, '1 secret')
    assert.equal(fleetBar1?.tone, 'danger')

    // 2. Repeat refresh with same pending secret deduplicates notifications.show
    const s2 = (await worker.request('fleet.refresh', {})) as FleetStatePayload
    assert.equal(s2.snapshot.secrets.length, 1)
    assert.equal(notifications.length, 1)

    // 3. Transient error followed by reappearance of sec-remote-1 does NOT re-notify
    currentSecrets = new Error('temporary network hiccup')
    const s3 = (await worker.request('fleet.refresh', {})) as FleetStatePayload
    assert.equal(s3.error, null)
    assert.equal(s3.snapshot.secrets.length, 0)
    assert.equal(notifications.length, 1)

    currentSecrets = [
      {
        request_id: 'sec-remote-1',
        device: 'dev-laptop',
        label: 'SSH password for root@198.51.100.10',
        reason: 'Verify remote VPS connectivity',
        status: 'pending',
        created_at: '2026-12-27T12:00:00Z',
        expires_at: '2026-12-27T12:15:00Z',
        web_url: 'https://board.example.ts.net/secrets/sec-remote-1'
      }
    ]
    await worker.request('fleet.refresh', {})
    assert.equal(notifications.length, 1)

    // 4. A second new pending secret fires exactly one new notification
    currentSecrets = [
      ...(currentSecrets as unknown[]),
      {
        request_id: 'sec-remote-2',
        device: 'dev-workstation',
        label: 'Sudo password',
        reason: 'Install brew cask',
        status: 'pending',
        created_at: '2026-12-27T12:02:00Z',
        expires_at: '2026-12-27T12:17:00Z',
        web_url: 'https://board.example.ts.net/secrets/sec-remote-2'
      }
    ]
    const s4 = (await worker.request('fleet.refresh', {})) as FleetStatePayload
    assert.equal(s4.snapshot.secrets.length, 2)
    assert.equal(notifications.length, 2)
    assert.ok(notifications[1].title.includes('dev-workstation'))
    assert.ok((notifications[1].body ?? '').includes('Sudo password'))

    const fleetBar2 = statusUpdates.filter((u) => u.id === 'fleet').at(-1)
    assert.equal(fleetBar2?.text, '2 secrets')
    assert.equal(fleetBar2?.tone, 'danger')

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    for (const [k, v] of Object.entries(envBackup)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('worker gracefully falls back to empty secrets when board secrets subcommand is absent, unconfigured, or approver/non-user unauthorized', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'af-secrets-fallback-'))
  const userHome = join(tmp, 'user-home')
  mkdirSync(userHome, { recursive: true })
  writeFileSync(join(userHome, 'token'), 'user-tok\n', 'utf8')
  writeFileSync(join(userHome, 'config.toml'), 'device = "operator"\n', 'utf8')

  const approverHome = join(tmp, 'approver-home')
  mkdirSync(approverHome, { recursive: true })
  writeFileSync(join(approverHome, 'token'), 'approver-tok\n', 'utf8')
  writeFileSync(join(approverHome, 'config.toml'), 'device = "air-approver"\n', 'utf8')

  const disguisedApproverHome = join(tmp, 'disguised-approver-home')
  mkdirSync(disguisedApproverHome, { recursive: true })
  writeFileSync(join(disguisedApproverHome, 'token'), 'scoped-tok\n', 'utf8')
  writeFileSync(join(disguisedApproverHome, 'config.toml'), 'device = "air-scoped"\n', 'utf8')

  try {
    // Case 1: Older board binary missing `secrets` subcommand
    const calls1: string[][] = []
    const runnerOlder: CliRunner = async (_bin, args) => {
      calls1.push(args)
      if (args[0] === 'secrets') {
        throw new Error("error: unrecognized subcommand 'secrets'\nUsage: board [OPTIONS] <COMMAND>")
      }
      if (args[0] === 'usage') return { stdout: 'null', stderr: '' }
      return { stdout: '[]', stderr: '' }
    }
    const host1 = mockHost({
      settings: { boardBin: '/usr/local/bin/board', boardUserHome: userHome },
      results: {
        'workspace.readContext': null,
        'workspace.list': { workspaces: [], truncated: false },
        'statusBar.update': { ok: true }
      }
    })
    const w1 = await mountWorker(
      { default: createWorker({ runner: runnerOlder, home: tmp, disableTimer: true }) },
      { host: host1 }
    )
    const snap1 = (await w1.request('fleet.snapshot', { force: true })) as FleetStatePayload
    assert.equal(snap1.error, null)
    assert.deepEqual(snap1.snapshot.secrets, [])
    assert.ok(calls1.some((a) => a[0] === 'secrets'))
    assert.deepEqual(w1.refusals, [])
    await w1.deactivate()

    // Case 2: Explicit --approver home skips polling board secrets entirely
    const calls2: string[][] = []
    const runnerTrack: CliRunner = async (_bin, args) => {
      calls2.push(args)
      if (args[0] === 'usage') return { stdout: 'null', stderr: '' }
      return { stdout: '[]', stderr: '' }
    }
    const host2 = mockHost({
      settings: { boardBin: '/usr/local/bin/board', boardUserHome: approverHome },
      results: {
        'workspace.readContext': null,
        'workspace.list': { workspaces: [], truncated: false },
        'statusBar.update': { ok: true }
      }
    })
    const w2 = await mountWorker(
      { default: createWorker({ runner: runnerTrack, home: tmp, disableTimer: true }) },
      { host: host2 }
    )
    const snap2 = (await w2.request('fleet.snapshot', { force: true })) as FleetStatePayload
    assert.equal(snap2.error, null)
    assert.deepEqual(snap2.snapshot.secrets, [])
    assert.equal(calls2.filter((a) => a[0] === 'secrets').length, 0)
    await w2.deactivate()

    // Case 3: Missing boardUserHome (authMode === 'none') skips polling board secrets entirely
    const calls3: string[][] = []
    const host3 = mockHost({
      settings: { boardBin: '/usr/local/bin/board', boardUserHome: join(tmp, 'missing') },
      results: {
        'workspace.readContext': null,
        'workspace.list': { workspaces: [], truncated: false },
        'statusBar.update': { ok: true }
      }
    })
    const w3 = await mountWorker(
      {
        default: createWorker({
          runner: async (_bin, args) => {
            calls3.push(args)
            if (args[0] === 'usage') return { stdout: 'null', stderr: '' }
            return { stdout: '[]', stderr: '' }
          },
          home: tmp,
          disableTimer: true
        })
      },
      { host: host3 }
    )
    const snap3 = (await w3.request('fleet.snapshot', { force: true })) as FleetStatePayload
    assert.equal(snap3.error, null)
    assert.deepEqual(snap3.snapshot.secrets, [])
    assert.equal(calls3.filter((a) => a[0] === 'secrets').length, 0)
    await w3.deactivate()

    // Case 4: Disguised --approver home returns 403 -> falls back to [] and caches detectedApproverHomes so repeat refreshes skip secrets
    let secretsCalls4 = 0
    const runnerDisguised: CliRunner = async (_bin, args) => {
      if (args[0] === 'secrets') {
        secretsCalls4 += 1
        throw new Error('board: forbidden: approver tokens may only call approved-change endpoints')
      }
      if (args[0] === 'usage') return { stdout: 'null', stderr: '' }
      return { stdout: '[]', stderr: '' }
    }
    const host4 = mockHost({
      settings: { boardBin: '/usr/local/bin/board', boardUserHome: disguisedApproverHome },
      results: {
        'workspace.readContext': null,
        'workspace.list': { workspaces: [], truncated: false },
        'statusBar.update': { ok: true }
      }
    })
    const w4 = await mountWorker(
      { default: createWorker({ runner: runnerDisguised, home: tmp, disableTimer: true }) },
      { host: host4 }
    )
    const snap4a = (await w4.request('fleet.snapshot', { force: true })) as FleetStatePayload
    assert.equal(snap4a.error, null)
    assert.deepEqual(snap4a.snapshot.secrets, [])
    const callsAfterFirst = secretsCalls4
    assert.equal(callsAfterFirst, 1)

    const snap4b = (await w4.request('fleet.refresh', {})) as FleetStatePayload
    assert.equal(snap4b.error, null)
    assert.deepEqual(snap4b.snapshot.secrets, [])
    assert.equal(secretsCalls4, callsAfterFirst)
    await w4.deactivate()

    // Case 5: Non-user token returning 403 ("only the user may do this") falls back to []
    const runnerForbidden: CliRunner = async (_bin, args) => {
      if (args[0] === 'secrets') {
        throw new Error('board: forbidden: only the user may do this')
      }
      if (args[0] === 'usage') return { stdout: 'null', stderr: '' }
      return { stdout: '[]', stderr: '' }
    }
    const w5 = await mountWorker(
      { default: createWorker({ runner: runnerForbidden, home: tmp, disableTimer: true }) },
      { host: host1 }
    )
    const snap5 = (await w5.request('fleet.snapshot', { force: true })) as FleetStatePayload
    assert.equal(snap5.error, null)
    assert.deepEqual(snap5.snapshot.secrets, [])
    await w5.deactivate()
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('sidebar and Needs You dashboard render prominent Secret Requested card with one-click Open Secure Form button', async () => {
  const secretPrompt = {
    requestId: 'sec-ui-1',
    device: 'dev-laptop',
    agent: 'antigravity:b435',
    label: 'SSH password for root@198.51.100.10',
    reason: 'Verify remote VPS connectivity',
    fields: [{ name: 'password', label: 'SSH Password', optional: false }],
    url: null,
    sudoScope: null,
    ttlSecs: 900,
    status: 'pending',
    createdAt: '2026-12-27T12:00:00Z',
    expiresAt: '2026-12-27T12:15:00Z',
    webUrl: 'https://board.example.ts.net/secrets/sec-ui-1'
  }
  const secretFallbackUrl = {
    ...secretPrompt,
    requestId: 'sec-ui-2',
    label: 'Registry token',
    webUrl: null
  }
  const snap = makeUiSnapshot({
    webUrl: 'https://board.example.ts.net',
    snapshot: {
      ...makeUiSnapshot().snapshot,
      secrets: [secretPrompt]
    }
  })

  // 1. Sidebar renders Secret Requested at top of sidebar-canvas across tabs without duplicating on Asks tab
  const sidebar = mountUiHarness('sidebar', (method) => {
    if (method === 'fleet.snapshot') return snap
    return {}
  })
  const openedExternal: string[] = []
  ;(globalThis as { orca: { shell?: { openExternal: (u: string) => Promise<void> } } }).orca.shell = {
    openExternal: async (url: string) => {
      openedExternal.push(url)
    }
  }

  try {
    await flushMicrotasks()
    const body = sidebar.doc.root.querySelector('.sidebar-canvas')
    assert.ok(body)
    const firstSection = body.children[0]
    assert.ok(firstSection instanceof MockElement && firstSection.className.includes('secret-section'))
    assert.ok(body.textContent.includes('Secret Requested'))
    assert.ok(body.textContent.includes('SSH password for root@198.51.100.10'))
    assert.ok(body.textContent.includes('Verify remote VPS connectivity'))
    // Never renders plaintext secret input controls
    assert.equal(
      sidebar.doc.root
        .findAll((el) => el.tagName === 'INPUT')
        .filter((el) => el.getAttribute('type') === 'password').length,
      0
    )

    const openFormBtn = sidebar.doc.root
      .findAll((el) => el.tagName === 'BUTTON')
      .find((el) => el.textContent.includes('Open Secure Form'))
    assert.ok(openFormBtn)
    openFormBtn.click()
    await flushMicrotasks()
    assert.deepEqual(openedExternal, ['https://board.example.ts.net/secrets/sec-ui-1'])

    // Switching to Asks tab keeps single Secret Requested card at top (no duplicate) and does not say "All caught up"
    const asksTab = sidebar.doc.root
      .findAll((el) => el.tagName === 'BUTTON')
      .find((el) => el.textContent.includes('Asks'))
    assert.ok(asksTab)
    asksTab.click()
    await flushMicrotasks()
    assert.equal(sidebar.doc.root.findAll((el) => el.className.includes('secret-card')).length, 1)
    assert.ok(!sidebar.doc.root.textContent.includes('All caught up'))
  } finally {
    sidebar.cleanup()
  }

  // 2. Dashboard All Fleet (Needs Your Input) and Needs You view render Secret Requested + fallback webUrl
  const dashSnap = makeUiSnapshot({
    webUrl: 'https://board.example.ts.net',
    snapshot: {
      ...makeUiSnapshot().snapshot,
      secrets: [secretPrompt, secretFallbackUrl]
    }
  })
  const dashboard = mountUiHarness('dashboard', (method) => {
    if (method === 'fleet.snapshot') return dashSnap
    return {}
  })
  const dashOpened: string[] = []
  ;(globalThis as { orca: { shell?: { openExternal: (u: string) => Promise<void> } } }).orca.shell = {
    openExternal: async (url: string) => {
      dashOpened.push(url)
    }
  }

  try {
    await flushMicrotasks()
    assert.ok(dashboard.doc.root.textContent.includes('2 secrets'))
    assert.equal(dashboard.doc.root.findAll((el) => el.className.includes('secret-card')).length, 2)
    assert.ok(!dashboard.doc.root.textContent.includes('All clear — nothing waiting on you.'))

    // Navigate to Needs You scope
    const needsYouNav = dashboard.doc.root
      .findAll((el) => el.tagName === 'BUTTON')
      .find((el) => el.textContent.includes('Needs You'))
    assert.ok(needsYouNav)
    needsYouNav.click()
    await flushMicrotasks()

    const formButtons = dashboard.doc.root
      .findAll((el) => el.tagName === 'BUTTON')
      .filter((el) => el.textContent.includes('Open Secure Form'))
    assert.equal(formButtons.length, 2)
    formButtons[0].click()
    formButtons[1].click()
    await flushMicrotasks()
    assert.deepEqual(dashOpened, [
      'https://board.example.ts.net/secrets/sec-ui-1',
      'https://board.example.ts.net/secrets/sec-ui-2'
    ])
  } finally {
    dashboard.cleanup()
  }
})

test('fleet.surface awaits initPromise, isolates agent env on local calls, and routes cross-device surfacing via --user home', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'af-surface-auth-user-'))
  mkdirSync(join(tmp, '.local', 'share', 'agent-board'), { recursive: true })
  writeFileSync(
    join(tmp, '.local', 'share', 'agent-board', 'config.toml'),
    'server = "https://board.example.test"\ndevice = "dev-laptop"\n',
    'utf8'
  )
  const userHome = join(tmp, 'custom-user-home')
  mkdirSync(userHome, { recursive: true })
  writeFileSync(join(userHome, 'token'), 'full-user-token\n', 'utf8')
  writeFileSync(
    join(userHome, 'config.toml'),
    'server = "https://board.example.test"\ndevice = "dev-laptop-user"\n',
    'utf8'
  )

  const envBackup = {
    BOARD_AGENT: process.env.BOARD_AGENT,
    ORCA_AGENT_SESSION_ID: process.env.ORCA_AGENT_SESSION_ID,
    T3CODE_THREAD_ID: process.env.T3CODE_THREAD_ID,
    ANTIGRAVITY_CONVERSATION_ID: process.env.ANTIGRAVITY_CONVERSATION_ID,
    BOARD_TOKEN: process.env.BOARD_TOKEN
  }
  process.env.BOARD_AGENT = 'antigravity:leaked-surface-agent'
  process.env.ORCA_AGENT_SESSION_ID = 'leaked-orca-session'
  process.env.T3CODE_THREAD_ID = 'leaked-t3-thread'
  process.env.ANTIGRAVITY_CONVERSATION_ID = 'leaked-agy-conv'
  process.env.BOARD_TOKEN = 'ambient-token'

  try {
    const calls: {
      bin: string
      args: string[]
      boardHome?: string
      timeoutMs: number
      env: NodeJS.ProcessEnv
    }[] = []
    const workspaces: {
      id: string
      kind: 'worktree' | 'folder'
      name: string
      project: string
      path: string
      branch: string | null
      hostId: string | null
    }[] = []
    const opened: string[] = []

    const runner: CliRunner = async (bin, args, options) => {
      calls.push({
        bin,
        args,
        boardHome: options.env.BOARD_HOME,
        timeoutMs: options.timeoutMs,
        env: options.env
      })
      const cmd = args[0]
      if (cmd === 'runs') {
        return {
          stdout: JSON.stringify([
            {
              id: 'run-remote-running',
              board: 'orca-plugins',
              task_id: 'orca-plugins-remote-run',
              title: 'Managed run on Pro',
              kind: 'worker',
              origin: 'managed',
              runner: 'acp',
              device: 'dev-workstation',
              state: 'running'
            },
            {
              id: 'run-remote-waiting',
              board: 'orca-plugins',
              task_id: 'orca-plugins-waiting',
              title: 'Waiting run on Server',
              kind: 'worker',
              origin: 'managed',
              runner: 'acp',
              device: 'dev-server',
              state: 'waiting_external'
            },
            {
              id: 'run-remote-done',
              board: 'orca-plugins',
              task_id: 'orca-plugins-done-run',
              title: 'Finished run on Pro',
              kind: 'worker',
              origin: 'managed',
              runner: 'acp',
              device: 'dev-workstation',
              state: 'succeeded'
            }
          ]),
          stderr: ''
        }
      }
      if (cmd === 'task' && args[1] === 'surface') {
        const taskId = args[2]
        const devIdx = args.indexOf('--device')
        const reqDevice = devIdx !== -1 ? args[devIdx + 1] : 'dev-laptop'
        if (taskId === 'orca-plugins-doing-remote' && options.env.BOARD_HOME !== userHome) {
          throw new Error(
            "board: forbidden: cannot take over doing task orca-plugins-doing-remote owned by antigravity:99 on device dev-workstation with device dev-laptop's token"
          )
        }
        if (taskId === 'orca-plugins-user-only' && options.env.BOARD_HOME !== userHome) {
          throw new Error('board: forbidden: only the user may do this')
        }
        if (reqDevice === 'dev-laptop' && !workspaces.some((w) => w.id === `ws-${taskId}`)) {
          workspaces.push({
            id: `ws-${taskId}`,
            kind: 'worktree',
            name: `task/${taskId}`,
            project: 'orca-plugins',
            path: `/Users/demo/orca/worktrees/orca-plugins/${taskId}`,
            branch: `task/${taskId}`,
            hostId: 'local'
          })
        }
        return {
          stdout: JSON.stringify({
            task: taskId,
            device: reqDevice,
            host_kind: 'orca',
            session_id: `orca:${taskId}`,
            worktree: `/Users/demo/orca/worktrees/orca-plugins/${taskId}`,
            branch: `task/${taskId}`
          }),
          stderr: ''
        }
      }
      if (cmd === 'usage') return { stdout: 'null', stderr: '' }
      return { stdout: '[]', stderr: '' }
    }

    // 1. Verify fleet.surface awaits initPromise before reading settings.boardBin
    let resolveSettings!: (v: Record<string, unknown>) => void
    const settingsReady = new Promise<Record<string, unknown>>((resolve) => {
      resolveSettings = resolve
    })
    const handlers = new Map<
      string,
      (input: unknown, ctx: { signal?: AbortSignal }) => Promise<unknown>
    >()
    const fakeOrca = {
      settings: {
        get: () => settingsReady,
        onDidChange: () => () => undefined
      },
      storage: {
        get: async () => null,
        set: async () => undefined,
        delete: async () => undefined
      },
      host: {
        call: async () => ({ workspaces: [], truncated: false })
      },
      panels: {
        handle: (
          name: string,
          fn: (input: unknown, ctx: { signal?: AbortSignal }) => Promise<unknown>
        ) => {
          handlers.set(name, fn)
        },
        post: () => undefined
      },
      commands: { register: () => undefined },
      events: { on: () => undefined },
      log: () => undefined
    }
    createWorker({ runner, home: tmp, disableTimer: true, focusRetryDelaysMs: [] })(
      fakeOrca as never
    )

    const earlySurfacePromise = handlers.get('fleet.surface')!(
      { taskId: 'orca-plugins-early' },
      {}
    ) as Promise<ActionResult>

    await Promise.resolve()
    assert.equal(calls.filter((c) => c.args[0] === 'task').length, 0)

    resolveSettings({
      boardBin: '/custom/bin/board',
      boardUserHome: userHome,
      boardWebUrl: 'https://board.example.test'
    })

    const earlySurface = await earlySurfacePromise
    assert.equal(earlySurface.ok, true)
    const earlyCall = calls.find((c) => c.args[0] === 'task' && c.args[1] === 'surface')
    assert.equal(earlyCall?.bin, '/custom/bin/board')
    assert.equal(earlyCall?.env.BOARD_AGENT, undefined)
    assert.equal(earlyCall?.env.ORCA_AGENT_SESSION_ID, undefined)
    assert.equal(earlyCall?.env.T3CODE_THREAD_ID, undefined)
    assert.equal(earlyCall?.env.ANTIGRAVITY_CONVERSATION_ID, undefined)

    // 2. Mount full worker and test local, proactive remote explicit, proactive remote managed run, and reactive 403 retry
    calls.length = 0
    workspaces.length = 0
    opened.length = 0
    const host = mockHost({
      settings: {
        boardBin: '/usr/local/bin/board',
        boardUserHome: userHome,
        boardWebUrl: 'https://board.example.test'
      },
      results: {
        'workspace.readContext': null,
        'workspace.list': () => ({ workspaces: [...workspaces], truncated: false }),
        'workspace.open': (params: { workspaceId: string }) => {
          opened.push(params.workspaceId)
          return { opened: true }
        },
        'statusBar.update': { ok: true }
      }
    })
    const worker = await mountWorker(
      { default: createWorker({ runner, home: tmp, disableTimer: true, focusRetryDelaysMs: [] }) },
      { host }
    )
    await worker.request('fleet.snapshot', { force: true })
    calls.length = 0

    // 2a. Local same-device surface: default device token, agent env stripped, focuses local workspace
    const localRes = (await worker.request('fleet.surface', {
      taskId: 'orca-plugins-local'
    })) as ActionResult
    assert.equal(localRes.ok, true)
    assert.equal(localRes.detail?.focused, true)
    assert.deepEqual(opened, ['ws-orca-plugins-local'])
    const localCalls = calls.filter((c) => c.args[0] === 'task')
    assert.equal(localCalls.length, 1)
    assert.equal(localCalls[0].boardHome, process.env.BOARD_HOME)
    assert.notEqual(localCalls[0].boardHome, userHome)
    assert.equal(localCalls[0].timeoutMs, 85000)
    assert.equal(localCalls[0].env.BOARD_AGENT, undefined)
    assert.equal(localCalls[0].env.ORCA_AGENT_SESSION_ID, undefined)
    assert.equal(localCalls[0].env.T3CODE_THREAD_ID, undefined)
    assert.equal(localCalls[0].env.ANTIGRAVITY_CONVERSATION_ID, undefined)

    // 2b. Completed remote managed run does NOT proactively switch to userHome
    calls.length = 0
    const doneRunRes = (await worker.request('fleet.surface', {
      taskId: 'orca-plugins-done-run'
    })) as ActionResult
    assert.equal(doneRunRes.ok, true)
    const doneRunCalls = calls.filter((c) => c.args[0] === 'task')
    assert.equal(doneRunCalls.length, 1)
    assert.notEqual(doneRunCalls[0].boardHome, userHome)

    // 2c. Explicit remote device routes proactively via boardUserHome with BOARD_TOKEN & agent env stripped
    calls.length = 0
    const openedBeforeRemote = opened.length
    const remoteExplicitRes = (await worker.request('fleet.surface', {
      taskId: 'orca-plugins-local',
      device: 'dev-workstation'
    })) as ActionResult
    assert.equal(remoteExplicitRes.ok, true)
    assert.ok(remoteExplicitRes.message.includes('on dev-workstation'))
    assert.equal(opened.length, openedBeforeRemote)
    const remoteExplicitCalls = calls.filter((c) => c.args[0] === 'task')
    assert.equal(remoteExplicitCalls.length, 1)
    assert.equal(remoteExplicitCalls[0].boardHome, userHome)
    assert.equal(remoteExplicitCalls[0].env.BOARD_TOKEN, undefined)
    assert.equal(remoteExplicitCalls[0].env.BOARD_AGENT, undefined)
    assert.equal(remoteExplicitCalls[0].env.ANTIGRAVITY_CONVERSATION_ID, undefined)
    assert.deepEqual(remoteExplicitCalls[0].args, [
      'task',
      'surface',
      'orca-plugins-local',
      '--device',
      'dev-workstation',
      '--json'
    ])

    // 2d. Active managed run on another device (running) routes proactively via userHome while still targeting & focusing local device
    calls.length = 0
    const remoteRunRes = (await worker.request('fleet.surface', {
      taskId: 'orca-plugins-remote-run'
    })) as ActionResult
    assert.equal(remoteRunRes.ok, true)
    assert.equal(remoteRunRes.detail?.focused, true)
    assert.equal(remoteRunRes.detail?.workspaceId, 'ws-orca-plugins-remote-run')
    const remoteRunCalls = calls.filter((c) => c.args[0] === 'task')
    assert.equal(remoteRunCalls.length, 1)
    assert.equal(remoteRunCalls[0].boardHome, userHome)
    assert.equal(remoteRunCalls[0].env.BOARD_TOKEN, undefined)
    assert.equal(remoteRunCalls[0].env.BOARD_AGENT, undefined)
    assert.deepEqual(remoteRunCalls[0].args, [
      'task',
      'surface',
      'orca-plugins-remote-run',
      '--device',
      'dev-laptop',
      '--json'
    ])

    // 2e. Active managed run in waiting_external state on another device also routes proactively via userHome
    calls.length = 0
    const waitingRunRes = (await worker.request('fleet.surface', {
      taskId: 'orca-plugins-waiting'
    })) as ActionResult
    assert.equal(waitingRunRes.ok, true)
    const waitingRunCalls = calls.filter((c) => c.args[0] === 'task')
    assert.equal(waitingRunCalls.length, 1)
    assert.equal(waitingRunCalls[0].boardHome, userHome)
    assert.equal(waitingRunCalls[0].env.BOARD_TOKEN, undefined)

    // 2f. Unlisted remote doing task (not in snapshot.runs): retries via --user home after 403
    calls.length = 0
    const doingRetryRes = (await worker.request('fleet.surface', {
      taskId: 'orca-plugins-doing-remote'
    })) as ActionResult
    assert.equal(doingRetryRes.ok, true)
    assert.equal(doingRetryRes.detail?.focused, true)
    const doingRetryCalls = calls.filter((c) => c.args[0] === 'task')
    assert.equal(doingRetryCalls.length, 2)
    assert.notEqual(doingRetryCalls[0].boardHome, userHome)
    assert.equal(doingRetryCalls[0].env.BOARD_AGENT, undefined)
    assert.equal(doingRetryCalls[1].boardHome, userHome)
    assert.equal(doingRetryCalls[1].env.BOARD_TOKEN, undefined)
    assert.equal(doingRetryCalls[1].env.BOARD_AGENT, undefined)

    // 2g. Generic user-only 403 ("only the user may do this"): retries via --user home
    calls.length = 0
    const userOnlyRetryRes = (await worker.request('fleet.surface', {
      taskId: 'orca-plugins-user-only'
    })) as ActionResult
    assert.equal(userOnlyRetryRes.ok, true)
    const userOnlyRetryCalls = calls.filter((c) => c.args[0] === 'task')
    assert.equal(userOnlyRetryCalls.length, 2)
    assert.notEqual(userOnlyRetryCalls[0].boardHome, userHome)
    assert.equal(userOnlyRetryCalls[1].boardHome, userHome)
    assert.equal(userOnlyRetryCalls[1].env.BOARD_TOKEN, undefined)

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    for (const [k, v] of Object.entries(envBackup)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('fleet.surface handles disguised --approver boardUserHome, respects authGeneration, and formats actionable missing-user-token errors', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'af-surface-auth-fallback-'))
  mkdirSync(join(tmp, '.local', 'share', 'agent-board'), { recursive: true })
  writeFileSync(
    join(tmp, '.local', 'share', 'agent-board', 'config.toml'),
    'device = "dev-laptop"\n',
    'utf8'
  )

  const disguisedApproverHome = join(tmp, 'disguised-approver')
  mkdirSync(disguisedApproverHome, { recursive: true })
  writeFileSync(join(disguisedApproverHome, 'token'), 'scoped-approver-tok\n', 'utf8')
  writeFileSync(
    join(disguisedApproverHome, 'config.toml'),
    'device = "air-custom-key"\n',
    'utf8'
  )

  try {
    // 1. Disguised approver home on proactive cross-device surface: falls back to default, caches detectedApproverHomes
    const calls1: { args: string[]; boardHome?: string }[] = []
    let defaultSucceeds = false
    const runner1: CliRunner = async (_bin, args, options) => {
      calls1.push({ args, boardHome: options.env.BOARD_HOME })
      const cmd = args[0]
      if (cmd === 'runs') {
        return {
          stdout: JSON.stringify([
            {
              id: 'run-pro-21',
              board: 'orca-plugins',
              task_id: 'orca-plugins-21',
              title: 'Pro run',
              kind: 'worker',
              origin: 'managed',
              runner: 'acp',
              device: 'dev-workstation',
              state: 'running'
            }
          ]),
          stderr: ''
        }
      }
      if (cmd === 'task' && args[1] === 'surface') {
        const taskId = args[2]
        if (options.env.BOARD_HOME === disguisedApproverHome) {
          const err = new Error('Command failed') as Error & { stderr?: string }
          err.stderr = 'board: forbidden: approver tokens may only call approved-change endpoints\n'
          throw err
        }
        if (defaultSucceeds) {
          return {
            stdout: JSON.stringify({
              task: taskId,
              device: 'dev-laptop',
              host_kind: 'orca'
            }),
            stderr: ''
          }
        }
        throw new Error(
          `board: forbidden: cannot surface ${taskId} with device dev-laptop's token while active managed run run-pro-21 belongs to device dev-workstation`
        )
      }
      if (cmd === 'usage') return { stdout: 'null', stderr: '' }
      return { stdout: '[]', stderr: '' }
    }

    const host1 = mockHost({
      settings: {
        boardBin: '/usr/local/bin/board',
        boardUserHome: disguisedApproverHome,
        boardWebUrl: 'https://board.example.test'
      },
      results: {
        'workspace.readContext': null,
        'workspace.list': { workspaces: [], truncated: false },
        'statusBar.update': { ok: true }
      }
    })
    const worker1 = await mountWorker(
      { default: createWorker({ runner: runner1, home: tmp, disableTimer: true, focusRetryDelaysMs: [] }) },
      { host: host1 }
    )
    await worker1.request('fleet.snapshot', { force: true })
    calls1.length = 0

    // 1a. Proactive try hits disguisedApproverHome -> 403 approver -> caches -> falls back to default -> succeeds
    defaultSucceeds = true
    const fallbackOk = (await worker1.request('fleet.surface', {
      taskId: 'orca-plugins-21'
    })) as ActionResult
    assert.equal(fallbackOk.ok, true)
    const surfCalls1a = calls1.filter((c) => c.args[0] === 'task')
    assert.equal(surfCalls1a.length, 2)
    assert.equal(surfCalls1a[0].boardHome, disguisedApproverHome)
    assert.notEqual(surfCalls1a[1].boardHome, disguisedApproverHome)

    // 1b. Subsequent cross-device surface skips disguisedApproverHome (cached) and formats actionable --approver error with Web UI task link
    defaultSucceeds = false
    calls1.length = 0
    const afterCacheErr = (await worker1.request('fleet.surface', {
      taskId: 'orca-plugins-21'
    })) as ActionResult
    assert.equal(afterCacheErr.ok, false)
    assert.ok(afterCacheErr.message.includes('--approver'))
    assert.ok(afterCacheErr.message.includes('--user'))
    assert.ok(afterCacheErr.message.includes('boardUserHome'))
    assert.ok(afterCacheErr.message.includes('dev-workstation'))
    assert.ok(afterCacheErr.message.includes('https://board.example.test/tasks/orca-plugins-21'))
    const surfCalls1b = calls1.filter((c) => c.args[0] === 'task')
    assert.equal(surfCalls1b.length, 1)
    assert.notEqual(surfCalls1b[0].boardHome, disguisedApproverHome)

    await worker1.deactivate()

    // 2. Reactive 403 retry with disguised approver home: returns actionable error without 2nd default call and caches approver home
    const calls2: { args: string[]; boardHome?: string }[] = []
    const runner2: CliRunner = async (_bin, args, options) => {
      calls2.push({ args, boardHome: options.env.BOARD_HOME })
      if (args[0] === 'task' && args[1] === 'surface') {
        if (options.env.BOARD_HOME === disguisedApproverHome) {
          throw new Error('board: forbidden: approver tokens may only call approved-change endpoints')
        }
        throw new Error(
          "board: forbidden: cannot take over doing task orca-plugins-99 owned by antigravity:42 on device dev-workstation with device dev-laptop's token"
        )
      }
      if (args[0] === 'usage') return { stdout: 'null', stderr: '' }
      return { stdout: '[]', stderr: '' }
    }
    const worker2 = await mountWorker(
      { default: createWorker({ runner: runner2, home: tmp, disableTimer: true, focusRetryDelaysMs: [] }) },
      { host: host1 }
    )
    calls2.length = 0
    const reactiveApproverErr = (await worker2.request('fleet.surface', {
      taskId: 'orca-plugins-99'
    })) as ActionResult
    assert.equal(reactiveApproverErr.ok, false)
    assert.ok(reactiveApproverErr.message.includes('--approver'))
    assert.ok(reactiveApproverErr.message.includes('--user'))
    assert.ok(reactiveApproverErr.message.includes('boardUserHome'))
    assert.ok(reactiveApproverErr.message.includes('dev-workstation'))
    assert.ok(reactiveApproverErr.message.includes('https://board.example.test/tasks/orca-plugins-99'))
    const surfCalls2 = calls2.filter((c) => c.args[0] === 'task')
    assert.equal(surfCalls2.length, 2)
    assert.notEqual(surfCalls2[0].boardHome, disguisedApproverHome)
    assert.equal(surfCalls2[1].boardHome, disguisedApproverHome)

    // Repeat call skips cached disguisedApproverHome
    calls2.length = 0
    const repeatErr = (await worker2.request('fleet.surface', {
      taskId: 'orca-plugins-99'
    })) as ActionResult
    assert.equal(repeatErr.ok, false)
    assert.equal(calls2.filter((c) => c.args[0] === 'task').length, 1)
    assert.notEqual(calls2.filter((c) => c.args[0] === 'task')[0].boardHome, disguisedApproverHome)
    await worker2.deactivate()

    // 3. authGeneration guard: settings.onDidChange while execUser is in-flight prevents stale detectedApproverHomes caching
    const calls3: { args: string[]; boardHome?: string }[] = []
    let releaseFirstApprover: () => void = () => {
      throw new Error('releaseFirstApprover was not initialized')
    }
    let firstApproverStarted!: () => void
    const firstApproverStartedPromise = new Promise<void>((resolve) => {
      firstApproverStarted = resolve
    })
    let firstApproverCall = true
    const runner3: CliRunner = async (_bin, args, options) => {
      calls3.push({ args, boardHome: options.env.BOARD_HOME })
      if (args[0] === 'task' && args[1] === 'surface') {
        if (options.env.BOARD_HOME === disguisedApproverHome) {
          if (firstApproverCall) {
            firstApproverCall = false
            firstApproverStarted()
            await new Promise<void>((resolve) => {
              releaseFirstApprover = resolve
            })
            throw new Error(
              'board: forbidden: approver tokens may only call approved-change endpoints'
            )
          }
          return {
            stdout: JSON.stringify({
              task: args[2],
              device: 'dev-workstation',
              host_kind: 'orca'
            }),
            stderr: ''
          }
        }
        throw new Error('board: forbidden: only the user may do this')
      }
      if (args[0] === 'usage') return { stdout: 'null', stderr: '' }
      return { stdout: '[]', stderr: '' }
    }
    let onSettingsChange: (() => void) | null = null
    const triggerSettingsChange = (): void => {
      assert.ok(onSettingsChange, 'expected worker to register settings.onDidChange')
      onSettingsChange()
    }
    const handlers3 = new Map<
      string,
      (input: unknown, ctx: { signal?: AbortSignal }) => Promise<unknown>
    >()
    const fakeOrca3 = {
      settings: {
        get: async () => ({
          boardBin: '/usr/local/bin/board',
          boardUserHome: disguisedApproverHome,
          boardWebUrl: 'https://board.example.test'
        }),
        onDidChange: (cb: () => void) => {
          onSettingsChange = cb
          return () => undefined
        }
      },
      storage: {
        get: async () => null,
        set: async () => undefined,
        delete: async () => undefined
      },
      host: {
        call: async () => ({ workspaces: [], truncated: false })
      },
      panels: {
        handle: (
          name: string,
          fn: (input: unknown, ctx: { signal?: AbortSignal }) => Promise<unknown>
        ) => {
          handlers3.set(name, fn)
        },
        post: () => undefined
      },
      commands: { register: () => undefined },
      events: { on: () => undefined },
      log: () => undefined
    }
    createWorker({ runner: runner3, home: tmp, disableTimer: true, focusRetryDelaysMs: [] })(
      fakeOrca3 as never
    )

    const inFlightPromise = handlers3.get('fleet.surface')!(
      { taskId: 'orca-plugins-gen', device: 'dev-workstation' },
      {}
    ) as Promise<ActionResult>
    await firstApproverStartedPromise
    // Simulate user updating settings (e.g. rotating token in boardUserHome) while first call is in-flight
    triggerSettingsChange()
    releaseFirstApprover()
    const staleResult = await inFlightPromise
    assert.equal(staleResult.ok, false)

    // Next call must NOT treat disguisedApproverHome as cached approver because authGeneration incremented
    calls3.length = 0
    const nextGenResult = (await handlers3.get('fleet.surface')!(
      { taskId: 'orca-plugins-gen', device: 'dev-workstation' },
      {}
    )) as ActionResult
    assert.equal(nextGenResult.ok, true)
    const surfCalls3 = calls3.filter((c) => c.args[0] === 'task')
    assert.equal(surfCalls3.length, 1)
    assert.equal(surfCalls3[0].boardHome, disguisedApproverHome)

    // 4. Missing --user token (with webUrl, without webUrl, and non-cross-device error passthrough)
    const missingTokenRunner: CliRunner = async (_bin, args) => {
      if (args[0] === 'task' && args[1] === 'surface') {
        const taskId = args[2]
        if (taskId === 'orca-plugins-closed') {
          throw new Error('board: bad_transition: orca-plugins-closed is done')
        }
        if (taskId === 'orca-plugins-active') {
          throw new Error(
            "board: forbidden: cannot surface orca-plugins-active with device dev-laptop's token while active managed run run-x belongs to device dev-workstation"
          )
        }
        throw new Error('board: forbidden: only the user may do this')
      }
      if (args[0] === 'usage') return { stdout: 'null', stderr: '' }
      return { stdout: '[]', stderr: '' }
    }

    const hostMissingWithWeb = mockHost({
      settings: {
        boardBin: '/usr/local/bin/board',
        boardUserHome: join(tmp, 'missing-user-home'),
        boardWebUrl: 'https://board.example.test'
      },
      results: {
        'workspace.readContext': null,
        'workspace.list': { workspaces: [], truncated: false },
        'statusBar.update': { ok: true }
      }
    })
    const workerWithWeb = await mountWorker(
      {
        default: createWorker({
          runner: missingTokenRunner,
          home: tmp,
          disableTimer: true,
          focusRetryDelaysMs: []
        })
      },
      { host: hostMissingWithWeb }
    )
    const explicitMissingErr = (await workerWithWeb.request('fleet.surface', {
      taskId: 'orca-plugins-missing',
      device: 'dev-workstation'
    })) as ActionResult
    assert.equal(explicitMissingErr.ok, false)
    assert.ok(explicitMissingErr.message.includes('--user'))
    assert.ok(explicitMissingErr.message.includes('boardUserHome'))
    assert.ok(explicitMissingErr.message.includes('dev-workstation'))
    assert.ok(
      explicitMissingErr.message.includes('https://board.example.test/tasks/orca-plugins-missing')
    )

    const activeMissingErr = (await workerWithWeb.request('fleet.surface', {
      taskId: 'orca-plugins-active'
    })) as ActionResult
    assert.equal(activeMissingErr.ok, false)
    assert.ok(activeMissingErr.message.includes('--user'))
    assert.ok(activeMissingErr.message.includes('boardUserHome'))
    assert.ok(activeMissingErr.message.includes('dev-workstation'))
    assert.ok(
      activeMissingErr.message.includes('https://board.example.test/tasks/orca-plugins-active')
    )
    await workerWithWeb.deactivate()

    const hostMissingNoWeb = mockHost({
      settings: {
        boardBin: '/usr/local/bin/board',
        boardUserHome: join(tmp, 'missing-user-home'),
        boardWebUrl: ''
      },
      results: {
        'workspace.readContext': null,
        'workspace.list': { workspaces: [], truncated: false },
        'statusBar.update': { ok: true }
      }
    })
    const workerNoWeb = await mountWorker(
      {
        default: createWorker({
          runner: missingTokenRunner,
          home: tmp,
          disableTimer: true,
          focusRetryDelaysMs: []
        })
      },
      { host: hostMissingNoWeb }
    )
    const noWebErr = (await workerNoWeb.request('fleet.surface', {
      taskId: 'orca-plugins-missing',
      device: 'dev-workstation'
    })) as ActionResult
    assert.equal(noWebErr.ok, false)
    assert.ok(noWebErr.message.includes('--user'))
    assert.ok(noWebErr.message.includes('boardUserHome'))
    assert.ok(noWebErr.message.includes('dev-workstation'))
    assert.ok(noWebErr.message.includes('Board Web UI'))
    assert.ok(!noWebErr.message.includes('undefined'))

    const nonCrossErr = (await workerNoWeb.request('fleet.surface', {
      taskId: 'orca-plugins-closed'
    })) as ActionResult
    assert.equal(nonCrossErr.ok, false)
    assert.equal(nonCrossErr.message, 'board: bad_transition: orca-plugins-closed is done')

    await workerNoWeb.deactivate()
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('BoardClient routes fetchBoardDetail, searchTasks, fetchAsks, fetchRuns, fetchRunLogs, and fetchTaskDetail through keep-alive HTTP with matching query params and bounded concurrency', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'af-detail-http-'))
  let server: http.Server | null = null
  let client: BoardClient | null = null

  const fixedNowMs = Date.parse('2026-12-28T12:00:00.000Z')
  const expectedSinceIso = new Date(fixedNowMs - 30 * 24 * 60 * 60 * 1000).toISOString()

  const rawOpenTasks = [
    {
      id: 'orca-plugins-20',
      board: 'orca-plugins',
      title: 'Route detail reads through keep-alive HTTP',
      status: 'doing',
      effective_priority: 'p3',
      ready: false,
      owner_handle: 'antigravity:6739',
      created_at: '2026-12-28T10:00:00Z',
      updated_at: '2026-12-28T11:00:00Z'
    }
  ]
  const rawIceboxTasks = [
    {
      id: 'orca-plugins-11',
      board: 'orca-plugins',
      title: 'Icebox follow-up',
      status: 'open',
      priority: 'p3',
      cooled_at: '2026-12-10T00:00:00Z',
      created_at: '2026-12-01T00:00:00Z',
      updated_at: '2026-12-10T00:00:00Z'
    }
  ]
  const rawDoneTasks = [
    {
      id: 'orca-plugins-17',
      board: 'orca-plugins',
      title: 'Keep-alive snapshot HTTP',
      status: 'done',
      priority: 'p2',
      created_at: '2026-12-27T00:00:00Z',
      updated_at: '2026-12-28T03:20:00Z'
    }
  ]
  const rawDroppedTasks = [
    {
      id: 'orca-plugins-9',
      board: 'orca-plugins',
      title: 'Superseded idea',
      status: 'dropped',
      priority: 'p3',
      created_at: '2026-12-20T00:00:00Z',
      updated_at: '2026-12-21T00:00:00Z'
    }
  ]
  const rawSearchMain = [
    {
      id: 'orca-plugins-20',
      board: 'orca-plugins',
      title: 'Keep-alive HTTP read path',
      status: 'doing',
      priority: 'p3',
      snippet: '...keep-alive...',
      created_at: '2026-12-28T10:00:00Z',
      updated_at: '2026-12-28T11:00:00Z'
    }
  ]
  const rawSearchIcebox = [
    rawSearchMain[0],
    {
      id: 'orca-plugins-11',
      board: 'orca-plugins',
      title: 'Keep-alive icebox task',
      status: 'open',
      priority: 'p3',
      cooled_at: '2026-12-10T00:00:00Z',
      created_at: '2026-12-01T00:00:00Z',
      updated_at: '2026-12-10T00:00:00Z'
    }
  ]
  const rawAsks = [
    {
      id: 41,
      board: 'orca-plugins',
      task: 'orca-plugins-20',
      kind: 'decision',
      status: 'answered',
      question: 'Use keep-alive HTTP?',
      options: ['Yes', 'No'],
      agent: 'antigravity:6739',
      created_at: '2026-12-28T09:00:00Z',
      answer: 'Yes',
      answered_at: '2026-12-28T09:05:00Z',
      answered_via: 'cli'
    }
  ]
  const rawRuns = [
    {
      id: 'run-20-alpha',
      board: 'orca-plugins',
      task_id: 'orca-plugins-20',
      title: 'work orca-plugins-20',
      kind: 'worker',
      origin: 'managed',
      runner: 'acp',
      device: 'dev-laptop',
      state: 'running',
      started_at: '2026-12-28T11:00:00Z'
    }
  ]
  const rawRunLogs = [
    {
      seq: 2,
      run_id: 'run-20-alpha',
      kind: 'tool',
      at: '2026-12-28T11:01:00Z',
      summary: 'edit src/board-cli.ts',
      meta: { file: 'src/board-cli.ts' }
    },
    {
      seq: 1,
      run_id: 'run-20-alpha',
      kind: 'start',
      at: '2026-12-28T11:00:05Z',
      summary: 'claimed task',
      meta: {}
    }
  ]
  const rawTaskDetail = {
    task: {
      id: 'orca-plugins-20',
      board: 'orca-plugins',
      title: 'Route detail reads through keep-alive HTTP',
      body: 'Body text',
      acceptance: 'Tests pass',
      status: 'doing',
      effective_priority: 'p3',
      owner: 'agent-raw-1',
      created_at: '2026-12-28T10:00:00Z',
      updated_at: '2026-12-28T11:00:00Z'
    },
    handles: { 'agent-raw-1': 'antigravity:6739' },
    notes: [
      {
        id: 1,
        kind: 'decision',
        agent: 'agent-raw-1',
        at: '2026-12-28T10:30:00Z',
        text: 'verdict: accept'
      }
    ],
    evidence: [
      {
        kind: 'pr',
        value: 'https://github.com/syz51/orca-plugins/pull/20',
        exit_code: null,
        at: '2026-12-28T11:30:00Z',
        agent: 'agent-raw-1'
      }
    ],
    blocks: ['orca-plugins-21'],
    children: []
  }

  try {
    let connectionCount = 0
    let inFlight = 0
    let maxInFlight = 0
    const seenAuth: string[] = []
    const seenAccept: string[] = []
    const seenUrls: URL[] = []

    server = http.createServer((req, res) => {
      inFlight += 1
      if (inFlight > maxInFlight) maxInFlight = inFlight
      seenAuth.push(req.headers.authorization ?? '')
      seenAccept.push(req.headers.accept ?? '')
      const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
      seenUrls.push(parsedUrl)

      const finish = (status: number, body: unknown) => {
        setTimeout(() => {
          inFlight -= 1
          res.writeHead(status, { 'content-type': 'application/json' })
          res.end(JSON.stringify(body))
        }, 4)
      }

      if (parsedUrl.pathname === '/v1/tasks') {
        const q = parsedUrl.searchParams.get('q')
        if (q) {
          finish(200, parsedUrl.searchParams.get('icebox') === 'true' ? rawSearchIcebox : rawSearchMain)
        } else if (parsedUrl.searchParams.get('closed') === 'false') {
          finish(200, rawOpenTasks)
        } else if (parsedUrl.searchParams.get('icebox') === 'true') {
          finish(200, rawIceboxTasks)
        } else if (parsedUrl.searchParams.get('status') === 'done') {
          finish(200, rawDoneTasks)
        } else if (parsedUrl.searchParams.get('status') === 'dropped') {
          finish(200, rawDroppedTasks)
        } else {
          finish(400, { error: `unexpected tasks query: ${parsedUrl.search}` })
        }
      } else if (parsedUrl.pathname === '/v1/tasks/orca-plugins-20') {
        finish(200, rawTaskDetail)
      } else if (parsedUrl.pathname === '/v1/asks') {
        finish(200, rawAsks)
      } else if (parsedUrl.pathname === '/v1/runs') {
        finish(200, rawRuns)
      } else if (parsedUrl.pathname === '/v1/runs/run-20-alpha/events') {
        finish(200, rawRunLogs)
      } else {
        finish(404, { error: 'not found' })
      }
    })
    server.on('connection', () => {
      connectionCount += 1
    })

    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()))
    const addr = server.address()
    assert.ok(addr && typeof addr === 'object')
    const baseUrl = `http://127.0.0.1:${addr.port}`

    mkdirSync(join(tmp, '.local', 'share', 'agent-board'), { recursive: true })
    writeFileSync(
      join(tmp, '.local', 'share', 'agent-board', 'config.toml'),
      `server = "${baseUrl}"\n`,
      'utf8'
    )
    writeFileSync(join(tmp, '.local', 'share', 'agent-board', 'token'), 'detail-token\n', 'utf8')

    client = new BoardClient(defaultCliRunner, tmp, { env: {}, now: () => fixedNowMs })

    // 1. fetchBoardDetail: 4 requests bounded to httpConcurrency (2), matching query params & RFC3339 since
    const detailHttp = await client.fetchBoardDetail('/nonexistent/board', 'orca-plugins')
    assert.equal(detailHttp.tasks[0]?.id, 'orca-plugins-20')
    assert.equal(detailHttp.iceboxTasks[0]?.id, 'orca-plugins-11')
    assert.equal(detailHttp.recentDone[0]?.id, 'orca-plugins-17')
    assert.equal(detailHttp.recentDropped[0]?.id, 'orca-plugins-9')
    assert.ok(
      maxInFlight <= SNAPSHOT_HTTP_CONCURRENCY,
      `expected HTTP concurrency <= ${SNAPSHOT_HTTP_CONCURRENCY}, got ${maxInFlight}`
    )

    const detailUrls = seenUrls.slice(0, 4)
    assert.equal(detailUrls[0].searchParams.get('board'), 'orca-plugins')
    assert.equal(detailUrls[0].searchParams.get('closed'), 'false')
    assert.equal(detailUrls[0].searchParams.get('limit'), '500')
    assert.equal(detailUrls[1].searchParams.get('board'), 'orca-plugins')
    assert.equal(detailUrls[1].searchParams.get('icebox'), 'true')
    assert.equal(detailUrls[1].searchParams.get('limit'), '500')
    assert.equal(detailUrls[2].searchParams.get('board'), 'orca-plugins')
    assert.equal(detailUrls[2].searchParams.get('status'), 'done')
    assert.equal(detailUrls[2].searchParams.get('since'), expectedSinceIso)
    assert.equal(detailUrls[2].searchParams.get('limit'), '200')
    assert.equal(detailUrls[3].searchParams.get('board'), 'orca-plugins')
    assert.equal(detailUrls[3].searchParams.get('status'), 'dropped')
    assert.equal(detailUrls[3].searchParams.get('since'), expectedSinceIso)
    assert.equal(detailUrls[3].searchParams.get('limit'), '100')

    // 2. searchTasks: merges + deduplicates main and icebox, skips icebox when includeIcebox=false, ignores empty query
    const searchMerged = await client.searchTasks('/nonexistent/board', {
      query: 'keep alive',
      board: 'orca-plugins',
      limit: 40
    })
    assert.deepEqual(
      searchMerged.map((t) => t.id),
      ['orca-plugins-20', 'orca-plugins-11']
    )
    const searchUrls = seenUrls.slice(4, 6)
    assert.equal(searchUrls[0].searchParams.get('q'), 'keep alive')
    assert.equal(searchUrls[0].searchParams.get('board'), 'orca-plugins')
    assert.equal(searchUrls[0].searchParams.get('limit'), '40')
    assert.equal(searchUrls[0].searchParams.get('icebox'), null)
    assert.equal(searchUrls[1].searchParams.get('q'), 'keep alive')
    assert.equal(searchUrls[1].searchParams.get('board'), 'orca-plugins')
    assert.equal(searchUrls[1].searchParams.get('limit'), '40')
    assert.equal(searchUrls[1].searchParams.get('icebox'), 'true')

    const searchNoIcebox = await client.searchTasks('/nonexistent/board', {
      query: 'keep alive',
      includeIcebox: false
    })
    assert.deepEqual(
      searchNoIcebox.map((t) => t.id),
      ['orca-plugins-20']
    )
    assert.equal(seenUrls.length, 7)
    assert.equal(seenUrls[6].searchParams.get('limit'), '60')
    assert.equal(seenUrls[6].searchParams.get('board'), null)
    assert.equal(seenUrls[6].searchParams.get('icebox'), null)

    assert.deepEqual(await client.searchTasks('/nonexistent/board', { query: '   ' }), [])
    assert.equal(seenUrls.length, 7)

    // 3. fetchAsks: answered + board + limit, and status='all' omits status query param
    const asksAnswered = await client.fetchAsks('/nonexistent/board', {
      status: 'answered',
      board: 'orca-plugins',
      limit: 25
    })
    assert.equal(asksAnswered.length, 1)
    assert.equal(asksAnswered[0]?.id, 41)
    assert.equal(seenUrls[7].pathname, '/v1/asks')
    assert.equal(seenUrls[7].searchParams.get('status'), 'answered')
    assert.equal(seenUrls[7].searchParams.get('board'), 'orca-plugins')
    assert.equal(seenUrls[7].searchParams.get('limit'), '25')

    await client.fetchAsks('/nonexistent/board', { status: 'all' })
    assert.equal(seenUrls[8].pathname, '/v1/asks')
    assert.equal(seenUrls[8].searchParams.get('status'), null)
    assert.equal(seenUrls[8].searchParams.get('limit'), '60')

    // 4. fetchRuns: maps taskId -> task query param and merges active runs
    const runsHttp = await client.fetchRuns('/nonexistent/board', {
      board: 'orca-plugins',
      taskId: 'orca-plugins-20',
      limit: 50
    })
    assert.equal(runsHttp.length, 1)
    assert.equal(runsHttp[0]?.id, 'run-20-alpha')
    assert.equal(seenUrls[9].pathname, '/v1/runs')
    assert.equal(seenUrls[9].searchParams.get('board'), 'orca-plugins')
    assert.equal(seenUrls[9].searchParams.get('task'), 'orca-plugins-20')
    assert.equal(seenUrls[9].searchParams.get('limit'), '50')
    assert.equal(seenUrls[9].searchParams.get('active'), null)
    assert.equal(seenUrls[10].pathname, '/v1/runs')
    assert.equal(seenUrls[10].searchParams.get('board'), 'orca-plugins')
    assert.equal(seenUrls[10].searchParams.get('task'), 'orca-plugins-20')
    assert.equal(seenUrls[10].searchParams.get('active'), 'true')
    assert.equal(seenUrls[10].searchParams.get('limit'), String(ACTIVE_RUNS_LIMIT))

    // 5. fetchRunLogs: hits /v1/runs/{id}/events?limit=... and sorts by seq
    const logsHttp = await client.fetchRunLogs('/nonexistent/board', 'run-20-alpha', 80)
    assert.deepEqual(
      logsHttp.map((e) => e.seq),
      [1, 2]
    )
    assert.equal(seenUrls[11].pathname, '/v1/runs/run-20-alpha/events')
    assert.equal(seenUrls[11].searchParams.get('limit'), '80')

    // 6. fetchTaskDetail: hits /v1/tasks/{id} and resolves handles/notes/evidence
    const taskDetailHttp = await client.fetchTaskDetail('/nonexistent/board', 'orca-plugins-20')
    assert.equal(taskDetailHttp?.id, 'orca-plugins-20')
    assert.equal(taskDetailHttp?.ownerHandle, 'antigravity:6739')
    assert.equal(taskDetailHttp?.prUrl, 'https://github.com/syz51/orca-plugins/pull/20')
    assert.deepEqual(taskDetailHttp?.blocks, ['orca-plugins-21'])
    assert.equal(seenUrls[12].pathname, '/v1/tasks/orca-plugins-20')

    // Keep-alive socket reuse and headers across all 13 HTTP requests
    assert.equal(seenUrls.length, 13)
    assert.ok(seenAuth.every((h) => h === 'Bearer detail-token'))
    assert.ok(seenAccept.every((h) => h === 'application/json'))
    assert.ok(
      connectionCount <= 2,
      `expected keep-alive socket reuse (<= 2 TCP connections for 13 requests), got ${connectionCount}`
    )

    // Verify searchTasks respects httpConcurrency=1
    let searchInFlight = 0
    let searchMaxInFlight = 0
    const boundedSearchHttp: HttpJsonGetter = async (url) => {
      searchInFlight += 1
      if (searchInFlight > searchMaxInFlight) searchMaxInFlight = searchInFlight
      await new Promise((r) => setTimeout(r, 10))
      searchInFlight -= 1
      return url.includes('icebox=true') ? rawSearchIcebox : rawSearchMain
    }
    const serialSearchClient = new BoardClient(defaultCliRunner, tmp, {
      httpGet: boundedSearchHttp,
      httpConcurrency: 1,
      env: {}
    })
    const serialResults = await serialSearchClient.searchTasks('/nonexistent/board', {
      query: 'keep alive'
    })
    assert.equal(serialResults.length, 2)
    assert.equal(searchMaxInFlight, 1)

    // Verify parsed output from HTTP matches CLI output identically for all 6 methods
    const matchingCliRunner: CliRunner = async (_bin, args) => {
      if (args[0] === 'ls' && args.includes('--search')) {
        return {
          stdout: JSON.stringify(args.includes('--icebox') ? rawSearchIcebox : rawSearchMain),
          stderr: ''
        }
      }
      if (args[0] === 'ls' && args.includes('--open')) {
        return { stdout: JSON.stringify(rawOpenTasks), stderr: '' }
      }
      if (args[0] === 'ls' && args.includes('--icebox')) {
        return { stdout: JSON.stringify(rawIceboxTasks), stderr: '' }
      }
      if (args[0] === 'ls' && args.includes('done')) {
        return { stdout: JSON.stringify(rawDoneTasks), stderr: '' }
      }
      if (args[0] === 'ls' && args.includes('dropped')) {
        return { stdout: JSON.stringify(rawDroppedTasks), stderr: '' }
      }
      if (args[0] === 'asks') return { stdout: JSON.stringify(rawAsks), stderr: '' }
      if (args[0] === 'runs') return { stdout: JSON.stringify(rawRuns), stderr: '' }
      if (args[0] === 'logs') return { stdout: JSON.stringify(rawRunLogs), stderr: '' }
      if (args[0] === 'show') return { stdout: JSON.stringify(rawTaskDetail), stderr: '' }
      return { stdout: '[]', stderr: '' }
    }
    const cliOnlyClient = new BoardClient(matchingCliRunner, tmp, { httpConfig: null })
    assert.deepEqual(await cliOnlyClient.fetchBoardDetail('/usr/local/bin/board', 'orca-plugins'), detailHttp)
    assert.deepEqual(
      await cliOnlyClient.searchTasks('/usr/local/bin/board', {
        query: 'keep alive',
        board: 'orca-plugins',
        limit: 40
      }),
      searchMerged
    )
    assert.deepEqual(
      await cliOnlyClient.fetchAsks('/usr/local/bin/board', {
        status: 'answered',
        board: 'orca-plugins',
        limit: 25
      }),
      asksAnswered
    )
    assert.deepEqual(
      await cliOnlyClient.fetchRuns('/usr/local/bin/board', {
        board: 'orca-plugins',
        taskId: 'orca-plugins-20',
        limit: 50
      }),
      runsHttp
    )
    assert.deepEqual(await cliOnlyClient.fetchRunLogs('/usr/local/bin/board', 'run-20-alpha', 80), logsHttp)
    assert.deepEqual(
      await cliOnlyClient.fetchTaskDetail('/usr/local/bin/board', 'orca-plugins-20'),
      taskDetailHttp
    )
  } finally {
    client?.close()
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()))
    }
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('BoardClient detail/list reads fall back cleanly to bounded CLI on missing config, proxy, TLS error, and HTTP 401/403/404/405/501 without falling back on timeout', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'af-detail-fallback-'))
  try {
    mkdirSync(join(tmp, '.local', 'share', 'agent-board'), { recursive: true })
    writeFileSync(
      join(tmp, '.local', 'share', 'agent-board', 'config.toml'),
      'server = "http://127.0.0.1:4321"\n',
      'utf8'
    )
    writeFileSync(join(tmp, '.local', 'share', 'agent-board', 'token'), 'tok-123\n', 'utf8')

    const makeBoundedCli = () => {
      const calls: string[][] = []
      let inFlight = 0
      let maxInFlight = 0
      const runner: CliRunner = async (_bin, args) => {
        calls.push(args)
        inFlight += 1
        if (inFlight > maxInFlight) maxInFlight = inFlight
        await new Promise((r) => setTimeout(r, 10))
        inFlight -= 1
        if (args[0] === 'show') {
          return {
            stdout: JSON.stringify({
              task: { id: 'orca-plugins-20', board: 'orca-plugins', title: 'CLI detail', status: 'open' },
              notes: [],
              evidence: [],
              blocks: [],
              children: []
            }),
            stderr: ''
          }
        }
        if (args[0] === 'logs') {
          return {
            stdout: JSON.stringify([
              { seq: 1, run_id: 'run-1', kind: 'start', at: '2026-12-28T00:00:00Z', summary: 'cli log' }
            ]),
            stderr: ''
          }
        }
        if (args[0] === 'runs') {
          return {
            stdout: JSON.stringify([
              { id: 'run-cli-1', board: 'orca-plugins', state: 'running', device: 'air' }
            ]),
            stderr: ''
          }
        }
        if (args[0] === 'asks') {
          return {
            stdout: JSON.stringify([
              { id: 7, board: 'orca-plugins', question: 'CLI ask', status: 'open', created_at: '2026-12-28T00:00:00Z' }
            ]),
            stderr: ''
          }
        }
        return {
          stdout: JSON.stringify([
            {
              id: args.includes('--icebox') ? 'cli-icebox-1' : 'cli-task-1',
              board: 'orca-plugins',
              title: 'CLI task',
              status: 'open'
            }
          ]),
          stderr: ''
        }
      }
      return {
        runner,
        calls,
        getMaxInFlight: () => maxInFlight
      }
    }

    // 1. Proxy env disables HTTP config and bounds fetchBoardDetail CLI fallback to cliConcurrency (2, not 4)
    const proxyCli = makeBoundedCli()
    let proxyHttpCalls = 0
    const proxyClient = new BoardClient(proxyCli.runner, tmp, {
      httpGet: async () => {
        proxyHttpCalls += 1
        return []
      },
      env: { HTTP_PROXY: 'http://proxy.internal:8080' }
    })
    const proxyDetail = await proxyClient.fetchBoardDetail('/usr/local/bin/board', 'orca-plugins')
    assert.equal(proxyHttpCalls, 0)
    assert.equal(proxyDetail.tasks[0]?.id, 'cli-task-1')
    assert.equal(proxyDetail.iceboxTasks[0]?.id, 'cli-icebox-1')
    assert.equal(proxyCli.calls.length, 4)
    assert.ok(
      proxyCli.getMaxInFlight() <= SNAPSHOT_CLI_CONCURRENCY,
      `expected bounded CLI concurrency <= ${SNAPSHOT_CLI_CONCURRENCY}, got ${proxyCli.getMaxInFlight()}`
    )

    // 2. Missing HTTP config falls back to CLI and bounds searchTasks CLI concurrency to cliConcurrency=1
    const missingCfgCli = makeBoundedCli()
    const missingCfgClient = new BoardClient(missingCfgCli.runner, tmp, {
      httpConfig: null,
      cliConcurrency: 1
    })
    const missingSearch = await missingCfgClient.searchTasks('/usr/local/bin/board', { query: 'test' })
    assert.deepEqual(
      missingSearch.map((t) => t.id),
      ['cli-task-1', 'cli-icebox-1']
    )
    assert.equal(missingCfgCli.calls.length, 2)
    assert.equal(missingCfgCli.getMaxInFlight(), 1)

    // 3. TLS error + HTTP 401/403/404/405/501 all fall back cleanly to CLI across the 6 read methods
    const fallbackCases: {
      name: string
      err: BoardHttpError
      run: (c: BoardClient) => Promise<void>
      expectedCliCalls: number
    }[] = [
      {
        name: 'tls -> fetchBoardDetail',
        err: new BoardHttpError('self-signed cert', 'tls'),
        run: async (c) => {
          const d = await c.fetchBoardDetail('/usr/local/bin/board', 'orca-plugins')
          assert.equal(d.tasks[0]?.id, 'cli-task-1')
        },
        expectedCliCalls: 4
      },
      {
        name: '401 -> searchTasks',
        err: new BoardHttpError('unauthorized', 'http', 401),
        run: async (c) => {
          const r = await c.searchTasks('/usr/local/bin/board', { query: 'auth' })
          assert.equal(r.length, 2)
        },
        expectedCliCalls: 2
      },
      {
        name: '403 -> fetchAsks',
        err: new BoardHttpError('forbidden', 'http', 403),
        run: async (c) => {
          const r = await c.fetchAsks('/usr/local/bin/board', { status: 'open' })
          assert.equal(r[0]?.id, 7)
        },
        expectedCliCalls: 1
      },
      {
        name: '404 -> fetchTaskDetail',
        err: new BoardHttpError('not found', 'http', 404),
        run: async (c) => {
          const r = await c.fetchTaskDetail('/usr/local/bin/board', 'orca-plugins-20')
          assert.equal(r?.id, 'orca-plugins-20')
        },
        expectedCliCalls: 1
      },
      {
        name: '405 -> fetchRuns',
        err: new BoardHttpError('method not allowed', 'http', 405),
        run: async (c) => {
          const r = await c.fetchRuns('/usr/local/bin/board', { board: 'orca-plugins' })
          assert.equal(r[0]?.id, 'run-cli-1')
        },
        expectedCliCalls: 2
      },
      {
        name: '501 -> fetchRunLogs',
        err: new BoardHttpError('not implemented', 'http', 501),
        run: async (c) => {
          const r = await c.fetchRunLogs('/usr/local/bin/board', 'run-1')
          assert.equal(r[0]?.summary, 'cli log')
        },
        expectedCliCalls: 1
      }
    ]

    for (const tc of fallbackCases) {
      const cli = makeBoundedCli()
      const c = new BoardClient(cli.runner, tmp, {
        httpGet: async () => {
          throw tc.err
        },
        env: {}
      })
      await tc.run(c)
      assert.equal(cli.calls.length, tc.expectedCliCalls, `${tc.name}: CLI fallback call count`)
      assert.ok(
        cli.getMaxInFlight() <= SNAPSHOT_CLI_CONCURRENCY,
        `${tc.name}: expected CLI concurrency <= ${SNAPSHOT_CLI_CONCURRENCY}, got ${cli.getMaxInFlight()}`
      )
    }

    // 4. Timeout and HTTP 500 do NOT double-wait via CLI fallback
    const noFallbackCli = makeBoundedCli()
    const timeoutClient = new BoardClient(noFallbackCli.runner, tmp, {
      httpGet: async () => {
        throw new BoardHttpError('Request timed out after 30s', 'timeout')
      },
      env: {}
    })
    await assert.rejects(
      () => timeoutClient.fetchBoardDetail('/usr/local/bin/board', 'orca-plugins'),
      /Request timed out after 30s/
    )
    await assert.rejects(
      () => timeoutClient.fetchTaskDetail('/usr/local/bin/board', 'orca-plugins-20'),
      /Request timed out after 30s/
    )
    assert.equal(noFallbackCli.calls.length, 0)

    const serverErrClient = new BoardClient(noFallbackCli.runner, tmp, {
      httpGet: async () => {
        throw new BoardHttpError('internal error', 'http', 500)
      },
      env: {}
    })
    await assert.rejects(
      () => serverErrClient.fetchRuns('/usr/local/bin/board'),
      /internal error/
    )
    assert.equal(noFallbackCli.calls.length, 0)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('worker read RPC handlers await initPromise before reading settings.boardBin', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'af-init-order-'))
  try {
    let resolveSettings!: (v: Record<string, unknown>) => void
    const settingsReady = new Promise<Record<string, unknown>>((resolve) => {
      resolveSettings = resolve
    })

    const customBin = '/opt/custom/bin/board'
    const seenBins: { cmd: string; bin: string }[] = []
    const runner: CliRunner = async (bin, args) => {
      seenBins.push({ cmd: args[0], bin })
      if (args[0] === 'show') {
        return {
          stdout: JSON.stringify({
            task: { id: 'orca-plugins-20', board: 'orca-plugins', title: 'Init order', status: 'doing' },
            notes: [],
            evidence: [],
            blocks: [],
            children: []
          }),
          stderr: ''
        }
      }
      if (args[0] === 'logs') {
        return {
          stdout: JSON.stringify([
            { seq: 1, run_id: 'run-init-1', kind: 'start', at: '2026-12-28T00:00:00Z', summary: 'boot' }
          ]),
          stderr: ''
        }
      }
      if (args[0] === 'usage') return { stdout: 'null', stderr: '' }
      return { stdout: '[]', stderr: '' }
    }

    const handlers = new Map<
      string,
      (input: unknown, ctx: { signal?: AbortSignal }) => Promise<unknown>
    >()
    const fakeOrca = {
      settings: {
        get: () => settingsReady,
        onDidChange: () => () => undefined
      },
      storage: {
        get: async () => null,
        set: async () => undefined,
        delete: async () => undefined
      },
      host: {
        call: async () => ({ workspaces: [], truncated: false })
      },
      panels: {
        handle: (
          name: string,
          fn: (input: unknown, ctx: { signal?: AbortSignal }) => Promise<unknown>
        ) => {
          handlers.set(name, fn)
        },
        post: () => undefined
      },
      commands: { register: () => undefined },
      events: { on: () => undefined },
      log: () => undefined
    }
    createWorker({ runner, home: tmp, disableTimer: true })(fakeOrca as never)

    try {
      // Fire all six read RPC handlers immediately while initPromise is still pending
      const pending = Promise.all([
        handlers.get('fleet.boardDetail')!({ board: 'orca-plugins' }, {}) as Promise<BoardDetailPayload>,
        handlers.get('fleet.search')!({ query: 'init' }, {}) as Promise<SearchResultPayload>,
        handlers.get('fleet.asks')!({ status: 'open' }, {}) as Promise<AsksListPayload>,
        handlers.get('fleet.runs')!({ board: 'orca-plugins' }, {}) as Promise<RunsListPayload>,
        handlers.get('fleet.runLogs')!({ runId: 'run-init-1' }, {}) as Promise<RunLogsPayload>,
        handlers.get('fleet.taskDetail')!({ taskId: 'orca-plugins-20' }, {}) as Promise<TaskDetailPayload>
      ])

      await new Promise((r) => setTimeout(r, 15))
      assert.equal(seenBins.length, 0, 'no read RPC should invoke BoardClient before initPromise resolves')

      resolveSettings({
        boardBin: customBin,
        pollIntervalSec: 15,
        autoFollowWorkspace: false,
        notifyOnNewAsk: false,
        boardWebUrl: '',
        boardUserHome: join(tmp, 'missing-user-home')
      })

      const [boardDetail, search, asks, runs, runLogs, taskDetail] = await pending

      assert.equal(boardDetail.error, null)
      assert.equal(search.error, null)
      assert.equal(asks.error, null)
      assert.equal(runs.error, null)
      assert.equal(runLogs.error, null)
      assert.equal(taskDetail.error, null)
      assert.equal(taskDetail.detail?.id, 'orca-plugins-20')

      assert.ok(seenBins.length >= 10)
      assert.ok(
        seenBins.every((entry) => entry.bin === customBin),
        `expected every read RPC to use custom boardBin ${customBin}, saw: ${JSON.stringify(seenBins)}`
      )
    } finally {
      deactivate()
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('fleet.togglePause awaits initPromise, strips AGENT_SESSION_ENV_VARS, and passes board after --', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'af-toggle-pause-'))
  const sessionEnvKeys = [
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
  const envBackup: Record<string, string | undefined> = {}
  for (const key of sessionEnvKeys) {
    envBackup[key] = process.env[key]
    process.env[key] = `leaked-${key.toLowerCase()}`
  }

  try {
    let resolveSettings!: (v: Record<string, unknown>) => void
    const settingsReady = new Promise<Record<string, unknown>>((resolve) => {
      resolveSettings = resolve
    })

    const customBin = '/opt/custom/bin/board'
    const calls: { bin: string; args: string[]; env: NodeJS.ProcessEnv }[] = []
    const runner: CliRunner = async (bin, args, options) => {
      calls.push({ bin, args, env: options.env })
      if (args[0] === 'pause') {
        return { stdout: JSON.stringify([{ slug: args[args.length - 1], status: 'paused' }]), stderr: '' }
      }
      if (args[0] === 'resume') {
        return { stdout: JSON.stringify([{ slug: args[args.length - 1], status: 'active' }]), stderr: '' }
      }
      if (args[0] === 'usage') return { stdout: 'null', stderr: '' }
      return { stdout: '[]', stderr: '' }
    }

    const handlers = new Map<
      string,
      (input: unknown, ctx: { signal?: AbortSignal }) => Promise<unknown>
    >()
    const fakeOrca = {
      settings: {
        get: () => settingsReady,
        onDidChange: () => () => undefined
      },
      storage: {
        get: async () => null,
        set: async () => undefined,
        delete: async () => undefined
      },
      host: {
        call: async () => ({ workspaces: [], truncated: false })
      },
      panels: {
        handle: (
          name: string,
          fn: (input: unknown, ctx: { signal?: AbortSignal }) => Promise<unknown>
        ) => {
          handlers.set(name, fn)
        },
        post: () => undefined
      },
      commands: { register: () => undefined },
      events: { on: () => undefined },
      log: () => undefined
    }
    createWorker({ runner, home: tmp, disableTimer: true })(fakeOrca as never)

    try {
      const pendingPause = handlers.get('fleet.togglePause')!(
        { board: '-dash-board', pause: true },
        {}
      ) as Promise<ActionResult>

      await new Promise((r) => setTimeout(r, 15))
      assert.equal(calls.length, 0, 'fleet.togglePause must wait for initPromise before invoking CLI')

      resolveSettings({
        boardBin: customBin,
        pollIntervalSec: 15,
        autoFollowWorkspace: false,
        notifyOnNewAsk: false,
        boardWebUrl: '',
        boardUserHome: join(tmp, 'missing-user-home')
      })

      const pauseRes = await pendingPause
      assert.equal(pauseRes.ok, true)
      assert.equal(pauseRes.message, 'Paused -dash-board')

      const pauseCall = calls.find((c) => c.args[0] === 'pause')
      assert.ok(pauseCall, 'expected pause CLI call')
      assert.equal(pauseCall.bin, customBin)
      assert.deepEqual(pauseCall.args, ['pause', '--json', '--', '-dash-board'])
      for (const key of sessionEnvKeys) {
        assert.equal(pauseCall.env[key], undefined, `expected ${key} to be stripped from pause env`)
      }

      calls.length = 0
      const resumeRes = (await handlers.get('fleet.togglePause')!(
        { board: 'orca-plugins', pause: false },
        {}
      )) as ActionResult
      assert.equal(resumeRes.ok, true)
      assert.equal(resumeRes.message, 'Resumed orca-plugins')

      const resumeCall = calls.find((c) => c.args[0] === 'resume')
      assert.ok(resumeCall, 'expected resume CLI call')
      assert.equal(resumeCall.bin, customBin)
      assert.deepEqual(resumeCall.args, ['resume', '--json', '--', 'orca-plugins'])
      for (const key of sessionEnvKeys) {
        assert.equal(resumeCall.env[key], undefined, `expected ${key} to be stripped from resume env`)
      }
    } finally {
      deactivate()
    }
  } finally {
    for (const key of sessionEnvKeys) {
      if (envBackup[key] === undefined) delete process.env[key]
      else process.env[key] = envBackup[key]
    }
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('fleet.answerAsk respects authGeneration and skips detectedApproverHomes when settings change mid-flight', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'af-answer-authgen-'))
  try {
    const disguisedApproverHome = join(tmp, '.config', 'board-user')
    mkdirSync(disguisedApproverHome, { recursive: true })
    writeFileSync(
      join(disguisedApproverHome, 'config.toml'),
      'server = "https://board.example.test"\n',
      'utf8'
    )
    writeFileSync(join(disguisedApproverHome, 'token'), 'disguised-token\n', 'utf8')

    const calls: { args: string[]; boardHome?: string; boardUserHome?: string }[] = []
    let releaseFirstAnswer: () => void = () => {
      throw new Error('releaseFirstAnswer was not initialized')
    }
    let firstAnswerStarted!: () => void
    const firstAnswerStartedPromise = new Promise<void>((resolve) => {
      firstAnswerStarted = resolve
    })
    let userAnswerAttempt = 0

    const runner: CliRunner = async (_bin, args, options) => {
      calls.push({
        args,
        boardHome: options.env.BOARD_HOME,
        boardUserHome: options.env.BOARD_USER_HOME
      })
      if (args[0] === 'answer' && options.env.BOARD_HOME === disguisedApproverHome) {
        userAnswerAttempt += 1
        if (userAnswerAttempt === 1) {
          firstAnswerStarted()
          await new Promise<void>((resolve) => {
            releaseFirstAnswer = resolve
          })
          throw new Error(
            'board: forbidden: approver tokens may only call approved-change endpoints'
          )
        }
        if (userAnswerAttempt === 2) {
          return { stdout: JSON.stringify({ id: 274, status: 'answered' }), stderr: '' }
        }
        throw new Error('board: forbidden: approver tokens may only call approved-change endpoints')
      }
      if (args[0] === 'approved') {
        return {
          stdout: JSON.stringify({ id: 274, status: 'answered', answered_via: 'cli' }),
          stderr: ''
        }
      }
      if (args[0] === 'usage') return { stdout: 'null', stderr: '' }
      return { stdout: '[]', stderr: '' }
    }

    let onSettingsChange: (() => void) | null = null
    const triggerSettingsChange = (): void => {
      assert.ok(onSettingsChange, 'expected worker to register settings.onDidChange')
      onSettingsChange()
    }
    const handlers = new Map<
      string,
      (input: unknown, ctx: { signal?: AbortSignal }) => Promise<unknown>
    >()
    const fakeOrca = {
      settings: {
        get: async () => ({
          boardBin: '/usr/local/bin/board',
          boardUserHome: disguisedApproverHome,
          boardWebUrl: 'https://board.example.test'
        }),
        onDidChange: (cb: () => void) => {
          onSettingsChange = cb
          return () => undefined
        }
      },
      storage: {
        get: async () => null,
        set: async () => undefined,
        delete: async () => undefined
      },
      host: {
        call: async () => ({ workspaces: [], truncated: false })
      },
      panels: {
        handle: (
          name: string,
          fn: (input: unknown, ctx: { signal?: AbortSignal }) => Promise<unknown>
        ) => {
          handlers.set(name, fn)
        },
        post: () => undefined
      },
      commands: { register: () => undefined },
      events: { on: () => undefined },
      log: () => undefined
    }
    createWorker({ runner, home: tmp, disableTimer: true })(fakeOrca as never)

    try {
      // 1. Mid-flight settings change increments authGeneration; stale approver-only error must NOT poison cache
      const inFlight = handlers.get('fleet.answerAsk')!(
        { askId: 274, answer: 'Acknowledge' },
        {}
      ) as Promise<ActionResult>
      await firstAnswerStartedPromise
      triggerSettingsChange()
      releaseFirstAnswer()
      const staleRes = await inFlight
      assert.equal(staleRes.ok, true)

      // 2. Next call in the new generation must still attempt --user answer with BOARD_HOME first
      calls.length = 0
      const nextGenRes = (await handlers.get('fleet.answerAsk')!(
        { askId: 274, answer: 'Second answer' },
        {}
      )) as ActionResult
      assert.equal(nextGenRes.ok, true)
      const answerCalls = calls.filter((c) => c.args[0] === 'answer')
      const approvedCalls = calls.filter((c) => c.args[0] === 'approved')
      assert.equal(answerCalls.length, 1)
      assert.equal(answerCalls[0].boardHome, disguisedApproverHome)
      assert.equal(approvedCalls.length, 0)

      // 3. Positive control: without settings change, an approver-only error DOES cache detectedApproverHomes
      calls.length = 0
      const sameGenRes = (await handlers.get('fleet.answerAsk')!(
        { askId: 274, answer: 'Third answer' },
        {}
      )) as ActionResult
      assert.equal(sameGenRes.ok, true)
      assert.equal(calls.filter((c) => c.args[0] === 'answer').length, 1)
      assert.equal(calls.filter((c) => c.args[0] === 'approved').length, 1)

      calls.length = 0
      const cachedApproverRes = (await handlers.get('fleet.answerAsk')!(
        { askId: 274, answer: 'Fourth answer' },
        {}
      )) as ActionResult
      assert.equal(cachedApproverRes.ok, true)
      assert.equal(calls.filter((c) => c.args[0] === 'answer').length, 0)
      assert.equal(calls.filter((c) => c.args[0] === 'approved').length, 1)
    } finally {
      deactivate()
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('agent-fleet.refresh command and workspace.changed event await initPromise before using settings', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'af-startup-init-'))
  try {
    let resolveSettings!: (v: Record<string, unknown>) => void
    const settingsReady = new Promise<Record<string, unknown>>((resolve) => {
      resolveSettings = resolve
    })

    const customBin = '/opt/custom/bin/board'
    const seenBins: { cmd: string; bin: string }[] = []
    const hostCalls: string[] = []
    const posted: { event: string; payload: unknown }[] = []

    const runner: CliRunner = async (bin, args) => {
      seenBins.push({ cmd: args[0], bin })
      if (args[0] === 'boards') {
        return {
          stdout: JSON.stringify([
            {
              slug: 'dotfiles',
              title: 'dotfiles',
              status: 'active',
              autopilot: true,
              parallel_tasks: 1,
              open_asks: 0,
              repos: ['github.com/syz51/dotfiles'],
              counts: { open: 0, doing: 0, review: 0, blocked: 0, done: 1, ready: 0, ready_auto: 0 }
            }
          ]),
          stderr: ''
        }
      }
      if (args[0] === 'usage') return { stdout: 'null', stderr: '' }
      return { stdout: '[]', stderr: '' }
    }

    const commands = new Map<string, () => Promise<unknown>>()
    const events = new Map<string, () => Promise<unknown>>()
    const fakeOrca = {
      settings: {
        get: () => settingsReady,
        onDidChange: () => () => undefined
      },
      storage: {
        get: async (key: string) => (key === 'boardOrder' ? ['dotfiles', 'agent-board'] : null),
        set: async () => undefined,
        delete: async () => undefined
      },
      host: {
        call: async (method: string) => {
          hostCalls.push(method)
          if (method === 'workspace.readContext') {
            return { workspaceId: 'ws-dotfiles', displayName: 'dotfiles' }
          }
          if (method === 'workspace.list') {
            return {
              workspaces: [
                {
                  id: 'ws-dotfiles',
                  kind: 'folder',
                  name: 'dotfiles',
                  project: 'dotfiles',
                  path: '/tmp/dotfiles',
                  branch: 'main',
                  hostId: 'local'
                }
              ],
              truncated: false
            }
          }
          return {}
        }
      },
      panels: {
        handle: () => undefined,
        post: (event: string, payload: unknown) => {
          posted.push({ event, payload })
        }
      },
      commands: {
        register: (name: string, fn: () => Promise<unknown>) => {
          commands.set(name, fn)
        }
      },
      events: {
        on: (name: string, fn: () => Promise<unknown>) => {
          events.set(name, fn)
        }
      },
      log: () => undefined
    }
    createWorker({ runner, home: tmp, disableTimer: true })(fakeOrca as never)

    try {
      const refreshCmd = commands.get('agent-fleet.refresh')
      const wsChanged = events.get('workspace.changed')
      assert.ok(refreshCmd, 'expected agent-fleet.refresh command to be registered')
      assert.ok(wsChanged, 'expected workspace.changed event listener to be registered')

      // Trigger both while initPromise is still pending
      const pendingRefresh = refreshCmd()
      const pendingWsChanged = wsChanged()

      await new Promise((r) => setTimeout(r, 15))
      assert.equal(seenBins.length, 0, 'agent-fleet.refresh must wait for initPromise before calling CLI')
      assert.equal(hostCalls.length, 0, 'workspace.changed must wait for initPromise before syncing workspace')
      assert.equal(posted.length, 0, 'workspace.changed must wait for initPromise before posting panel state')

      resolveSettings({
        boardBin: customBin,
        pollIntervalSec: 15,
        autoFollowWorkspace: true,
        notifyOnNewAsk: false,
        boardWebUrl: '',
        boardUserHome: join(tmp, 'missing-user-home')
      })

      const [refreshMessage] = await Promise.all([pendingRefresh, pendingWsChanged])
      assert.equal(refreshMessage, 'Agent Fleet refreshed')
      assert.ok(seenBins.length > 0)
      assert.ok(
        seenBins.every((entry) => entry.bin === customBin),
        `expected agent-fleet.refresh to use custom boardBin ${customBin}, saw: ${JSON.stringify(seenBins)}`
      )
      assert.ok(hostCalls.includes('workspace.readContext'))
      assert.ok(hostCalls.includes('workspace.list'))

      const updatedEvents = posted.filter((p) => p.event === 'fleet.updated')
      assert.ok(updatedEvents.length >= 1, 'expected fleet.updated event after initPromise resolves')
      for (const evt of updatedEvents) {
        const payload = evt.payload as FleetStatePayload
        assert.equal(
          payload.autoFollowWorkspace,
          true,
          'workspace.changed must read loaded autoFollowWorkspace=true, not DEFAULT_SETTINGS'
        )
        assert.deepEqual(payload.boardOrder, ['dotfiles', 'agent-board'])
      }
    } finally {
      deactivate()
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('aborting fleet.snapshot or fleet.refresh caller signal does not abort shared worker poll or degrade status bar', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'af-abort-iso-'))
  const userHome = join(tmp, '.local', 'share', 'agent-board-user')
  mkdirSync(userHome, { recursive: true })
  writeFileSync(join(userHome, 'token'), 'user-token\n', 'utf8')

  try {
    let pollPhase = 1
    let runCount = 1
    let failRuns = false
    const seenSignals = new Map<number, { cmd: string; signal?: AbortSignal }[]>()
    const gateStartedResolvers = new Map<number, () => void>()
    const gatePromises = new Map<number, Promise<void>>()
    const setupGate = (phase: number): { started: Promise<void>; release: () => void } => {
      let release!: () => void
      let startedResolve!: () => void
      const started = new Promise<void>((resolve) => {
        startedResolve = resolve
      })
      gateStartedResolvers.set(phase, startedResolve)
      const gatePromise = new Promise<void>((resolve) => {
        release = resolve
      })
      gatePromises.set(phase, gatePromise)
      return { started, release: () => release() }
    }

    const gate1 = setupGate(1)
    const gate2 = setupGate(2)

    const runner: CliRunner = async (_bin, args, options) => {
      const cmd = args[0]
      const phase = pollPhase
      if (!seenSignals.has(phase)) seenSignals.set(phase, [])
      seenSignals.get(phase)!.push({ cmd, signal: options.signal })

      if (cmd === 'runs' && failRuns) {
        throw new Error('transient network failure')
      }

      if (cmd === 'runs' && gatePromises.has(phase)) {
        gateStartedResolvers.get(phase)?.()
        await new Promise<void>((resolve, reject) => {
          const onAbort = () => reject(new Error('Request cancelled'))
          if (options.signal?.aborted) {
            onAbort()
            return
          }
          options.signal?.addEventListener('abort', onAbort, { once: true })
          void gatePromises.get(phase)!.then(() => {
            options.signal?.removeEventListener('abort', onAbort)
            resolve()
          })
        })
      }

      if (cmd === 'runs') {
        const runs = Array.from({ length: runCount }, (_, idx) => ({
          id: `run-${idx + 1}`,
          board: 'orca-plugins',
          task_id: `orca-plugins-${idx + 1}`,
          title: `Task ${idx + 1}`,
          kind: 'worker',
          origin: 'managed',
          runner: 'acp',
          device: 'dev-workstation',
          state: 'running',
          started_at: '2026-12-29T00:00:00Z'
        }))
        return { stdout: JSON.stringify(runs), stderr: '' }
      }
      if (cmd === 'asks') {
        return {
          stdout: JSON.stringify([
            {
              id: 42,
              board: 'orca-plugins',
              task: 'orca-plugins-26',
              kind: 'decision',
              status: 'open',
              question: 'Confirm?',
              options: ['Yes'],
              agent: 'antigravity:1',
              created_at: '2026-12-29T00:00:00Z'
            }
          ]),
          stderr: ''
        }
      }
      if (cmd === 'boards') {
        return {
          stdout: JSON.stringify([
            {
              slug: 'orca-plugins',
              title: 'orca-plugins',
              status: 'active',
              autopilot: true,
              parallel_tasks: 2,
              open_asks: 1,
              repos: ['github.com/syz51/orca-plugins'],
              counts: { open: 1, doing: 1, review: 0, blocked: 0, done: 5, ready: 1, ready_auto: 1 }
            }
          ]),
          stderr: ''
        }
      }
      if (cmd === 'usage') return { stdout: 'null', stderr: '' }
      return { stdout: '[]', stderr: '' }
    }

    const statusBarUpdates: { id: string; text?: string; tone?: string; tooltip?: string }[] = []
    const posted: { event: string; payload: unknown }[] = []
    const logs: string[] = []
    const handlers = new Map<
      string,
      (input: unknown, ctx: { signal?: AbortSignal }) => Promise<unknown>
    >()
    const fakeOrca = {
      settings: {
        get: async () => ({
          boardBin: '/usr/local/bin/board',
          boardUserHome: userHome,
          boardWebUrl: 'https://board.example.test',
          pollIntervalSec: 15,
          notifyOnNewAsk: false,
          autoFollowWorkspace: false
        }),
        onDidChange: () => () => undefined
      },
      storage: {
        get: async () => null,
        set: async () => undefined,
        delete: async () => undefined
      },
      host: {
        call: async (method: string, params?: Record<string, unknown>) => {
          if (method === 'statusBar.update' && params) {
            statusBarUpdates.push(params as { id: string; text?: string; tone?: string; tooltip?: string })
            return { ok: true }
          }
          if (method === 'workspace.readContext') return null
          return { workspaces: [], truncated: false }
        }
      },
      panels: {
        handle: (
          name: string,
          fn: (input: unknown, ctx: { signal?: AbortSignal }) => Promise<unknown>
        ) => {
          handlers.set(name, fn)
        },
        post: (event: string, payload: unknown) => {
          posted.push({ event, payload })
        }
      },
      commands: { register: () => undefined },
      events: { on: () => undefined },
      log: (msg: string) => {
        logs.push(msg)
      }
    }

    createWorker({ runner, home: tmp, disableTimer: true })(fakeOrca as never)

    try {
      // (1) Startup poll (phase 1) is in flight; two panel fleet.snapshot callers join it and caller1 aborts
      await gate1.started
      const ac1 = new AbortController()
      const ac2 = new AbortController()
      const snap1 = handlers.get('fleet.snapshot')!({}, { signal: ac1.signal }) as Promise<FleetStatePayload>
      const snap2 = handlers.get('fleet.snapshot')!({}, { signal: ac2.signal }) as Promise<FleetStatePayload>

      ac1.abort()
      await assert.rejects(() => snap1, (err: unknown) => {
        assert.ok(err instanceof Error)
        assert.equal(err.name, 'AbortError')
        assert.match(err.message, /Request cancelled/)
        return true
      })

      // Shared worker poll signals (runs + secrets) must remain unaborted
      const phase1Signals = seenSignals.get(1) ?? []
      assert.ok(phase1Signals.some((entry) => entry.cmd === 'runs'))
      assert.ok(phase1Signals.some((entry) => entry.cmd === 'secrets'))
      assert.ok(
        phase1Signals.every((entry) => entry.signal && !entry.signal.aborted),
        'aborting caller1 must not abort worker poll signals'
      )

      gate1.release()
      const state2 = await snap2
      assert.equal(state2.error, null)
      assert.equal(state2.snapshot.runs.length, 1)
      assert.equal(state2.snapshot.asks.length, 1)
      assert.equal(logs.filter((l) => l.includes('refresh failed')).length, 0)

      // (2) Panel fleet.refresh starts phase 2 and aborts mid-poll; worker poll must finish cleanly
      pollPhase = 2
      runCount = 2
      const acRefresh = new AbortController()
      const postedBeforeRefresh = posted.length
      const refreshCall = handlers.get('fleet.refresh')!(
        {},
        { signal: acRefresh.signal }
      ) as Promise<FleetStatePayload>

      await gate2.started
      acRefresh.abort()
      await assert.rejects(() => refreshCall, /Request cancelled/)

      const phase2Signals = seenSignals.get(2) ?? []
      assert.ok(phase2Signals.some((entry) => entry.cmd === 'runs'))
      assert.ok(phase2Signals.some((entry) => entry.cmd === 'secrets'))
      assert.ok(
        phase2Signals.every((entry) => entry.signal && !entry.signal.aborted),
        'aborting fleet.refresh caller must not abort shared worker poll'
      )

      gate2.release()
      // Wait for background poll 2 to finish broadcasting fleet.updated
      for (let i = 0; i < 40 && posted.length === postedBeforeRefresh; i += 1) {
        await new Promise((r) => setTimeout(r, 5))
      }
      assert.ok(posted.length > postedBeforeRefresh, 'shared poll should still publish fleet.updated')
      const latestAfterAbort = posted[posted.length - 1].payload as FleetStatePayload
      assert.equal(latestAfterAbort.error, null)
      assert.equal(latestAfterAbort.snapshot.runs.length, 2)
      assert.equal(logs.filter((l) => l.includes('refresh failed')).length, 0)

      // (3) Already-aborted caller rejects immediately without starting a poll
      const callsBeforePreAborted = seenSignals.get(2)?.length ?? 0
      const preAborted = new AbortController()
      preAborted.abort()
      await assert.rejects(
        () => handlers.get('fleet.refresh')!({}, { signal: preAborted.signal }),
        /Request cancelled/
      )
      assert.equal(seenSignals.get(2)?.length ?? 0, callsBeforePreAborted)

      // (4) Prove consecutiveFailures remained 0: one real failure stays at failure 1 (no "stale" escalation)
      pollPhase = 3
      failRuns = true
      const failedState = (await handlers.get('fleet.refresh')!({}, {})) as FleetStatePayload
      assert.equal(failedState.error, 'transient network failure')
      const lastFleetBar = [...statusBarUpdates].reverse().find((u) => u.id === 'fleet')
      assert.ok(lastFleetBar, 'expected fleet status bar update')
      assert.ok(
        !lastFleetBar.text?.includes('stale') && lastFleetBar.text !== 'Fleet offline',
        `expected consecutiveFailures=1 (not stale/offline), got status bar: ${JSON.stringify(lastFleetBar)}`
      )
    } finally {
      deactivate()
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('post-mutation handlers and settings.onDidChange during an in-flight poll trigger a fresh follow-up refresh', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'af-fresh-followup-'))
  const userHome = join(tmp, '.local', 'share', 'agent-board-user')
  mkdirSync(userHome, { recursive: true })
  writeFileSync(join(userHome, 'token'), 'user-token\n', 'utf8')

  try {
    let currentSettings = {
      boardBin: '/opt/board-v1',
      boardUserHome: userHome,
      boardWebUrl: 'https://v1.example.test',
      pollIntervalSec: 15,
      notifyOnNewAsk: false,
      autoFollowWorkspace: false
    }

    let openAsks: Record<string, unknown>[] = [
      {
        id: 274,
        board: 'dotfiles',
        task: 'dotfiles-456',
        kind: 'action',
        status: 'open',
        question: 'Approve change?',
        options: ['Acknowledge'],
        agent: 'script:test',
        created_at: '2026-12-29T00:00:00Z'
      }
    ]
    let dotfilesStatus = 'active'
    let pollCounter = 0
    const pollHistory: { pollNum: number; bin: string; aborted: boolean }[] = []

    interface PollGate {
      started: Promise<void>
      release: () => void
      ignoreAbort?: boolean
    }
    const gates = new Map<number, { promise: Promise<void>; startResolve: () => void; ignoreAbort: boolean }>()
    const armGate = (targetPollNum: number, ignoreAbort = false): PollGate => {
      let release!: () => void
      let startResolve!: () => void
      const started = new Promise<void>((resolve) => {
        startResolve = resolve
      })
      const promise = new Promise<void>((resolve) => {
        release = resolve
      })
      gates.set(targetPollNum, { promise, startResolve, ignoreAbort })
      return { started, release: () => release(), ignoreAbort }
    }

    const runner: CliRunner = async (bin, args, options) => {
      const cmd = args[0]
      if (cmd === 'runs' && !args.includes('--active')) {
        const pollNum = ++pollCounter
        const record = { pollNum, bin, aborted: false }
        pollHistory.push(record)
        const gate = gates.get(pollNum)
        if (gate) {
          gate.startResolve()
          await new Promise<void>((resolve, reject) => {
            const onAbort = () => {
              record.aborted = true
              if (!gate.ignoreAbort) {
                reject(new Error('Request cancelled'))
              }
            }
            if (options.signal?.aborted) {
              onAbort()
              if (!gate.ignoreAbort) return
            }
            options.signal?.addEventListener('abort', onAbort, { once: true })
            void gate.promise.then(() => {
              options.signal?.removeEventListener('abort', onAbort)
              if (options.signal?.aborted) record.aborted = true
              resolve()
            })
          })
        }
        return { stdout: '[]', stderr: '' }
      }
      if (cmd === 'asks') {
        // Snapshot openAsks at the moment asks runs (after runs unblocks, or capture pre-mutation state)
        return { stdout: JSON.stringify(openAsks), stderr: '' }
      }
      if (cmd === 'boards') {
        return {
          stdout: JSON.stringify([
            {
              slug: 'dotfiles',
              title: 'dotfiles',
              status: dotfilesStatus,
              autopilot: true,
              parallel_tasks: 2,
              open_asks: openAsks.length,
              repos: ['github.com/syz51/dotfiles'],
              counts: { open: 1, doing: 0, review: 0, blocked: 0, done: 2, ready: 1, ready_auto: 1 }
            }
          ]),
          stderr: ''
        }
      }
      if (cmd === 'answer') {
        openAsks = []
        return { stdout: JSON.stringify({ id: 274, status: 'answered' }), stderr: '' }
      }
      if (cmd === 'pause') {
        dotfilesStatus = 'paused'
        return { stdout: JSON.stringify([{ slug: 'dotfiles', status: 'paused' }]), stderr: '' }
      }
      if (cmd === 'resume') {
        dotfilesStatus = 'active'
        return { stdout: JSON.stringify([{ slug: 'dotfiles', status: 'active' }]), stderr: '' }
      }
      if (cmd === 'steer') {
        return { stdout: JSON.stringify({ wake_id: 'w-1', run_id: 'run-1' }), stderr: '' }
      }
      if (cmd === 'usage') return { stdout: 'null', stderr: '' }
      return { stdout: '[]', stderr: '' }
    }

    // Also capture pre-mutation asks/boards for gated polls so Poll N truly returns stale pre-mutation state
    const staleSnapshots = new Map<number, { asks: Record<string, unknown>[]; dotfilesStatus: string }>()
    const wrappedRunner: CliRunner = async (bin, args, options) => {
      if (args[0] === 'runs' && !args.includes('--active')) {
        const nextNum = pollCounter + 1
        staleSnapshots.set(nextNum, {
          asks: [...openAsks],
          dotfilesStatus
        })
      }
      const res = await runner(bin, args, options)
      if (args[0] === 'asks' && gates.has(pollCounter)) {
        const stale = staleSnapshots.get(pollCounter)
        if (stale) return { stdout: JSON.stringify(stale.asks), stderr: '' }
      }
      if (args[0] === 'boards' && gates.has(pollCounter)) {
        const stale = staleSnapshots.get(pollCounter)
        if (stale) {
          return {
            stdout: JSON.stringify([
              {
                slug: 'dotfiles',
                title: 'dotfiles',
                status: stale.dotfilesStatus,
                autopilot: true,
                parallel_tasks: 2,
                open_asks: stale.asks.length,
                repos: ['github.com/syz51/dotfiles'],
                counts: { open: 1, doing: 0, review: 0, blocked: 0, done: 2, ready: 1, ready_auto: 1 }
              }
            ]),
            stderr: ''
          }
        }
      }
      return res
    }

    let onSettingsChange: (() => void) | null = null
    const triggerSettingsChange = (): void => {
      assert.ok(onSettingsChange, 'expected settings.onDidChange callback')
      onSettingsChange()
    }
    const posted: { event: string; payload: unknown }[] = []
    const logs: string[] = []
    const handlers = new Map<
      string,
      (input: unknown, ctx: { signal?: AbortSignal }) => Promise<unknown>
    >()
    const fakeOrca = {
      settings: {
        get: async () => ({ ...currentSettings }),
        onDidChange: (cb: () => void) => {
          onSettingsChange = cb
          return () => undefined
        }
      },
      storage: {
        get: async () => null,
        set: async () => undefined,
        delete: async () => undefined
      },
      host: {
        call: async () => ({ workspaces: [], truncated: false })
      },
      panels: {
        handle: (
          name: string,
          fn: (input: unknown, ctx: { signal?: AbortSignal }) => Promise<unknown>
        ) => {
          handlers.set(name, fn)
        },
        post: (event: string, payload: unknown) => {
          posted.push({ event, payload })
        }
      },
      commands: { register: () => undefined },
      events: { on: () => undefined },
      log: (msg: string) => {
        logs.push(msg)
      }
    }

    createWorker({ runner: wrappedRunner, home: tmp, disableTimer: true })(fakeOrca as never)

    try {
      // Wait for initial poll #1 to finish
      const initial = (await handlers.get('fleet.snapshot')!({}, {})) as FleetStatePayload
      assert.equal(initial.snapshot.asks.length, 1)
      assert.equal(initial.snapshot.boards[0]?.status, 'active')
      assert.equal(pollCounter, 1)

      // (1) fleet.answerAsk while poll #2 is already in flight triggers follow-up poll #3
      const gate2 = armGate(2)
      const bgPoll2 = handlers.get('fleet.refresh')!({}, {}) as Promise<FleetStatePayload>
      await gate2.started

      let answerSettled = false
      const answerPromise = (
        handlers.get('fleet.answerAsk')!({ askId: 274, answer: 'Acknowledge' }, {}) as Promise<ActionResult>
      ).then((r) => {
        answerSettled = true
        return r
      })

      await new Promise((r) => setTimeout(r, 15))
      assert.equal(answerSettled, false, 'fleet.answerAsk must await follow-up poll after in-flight poll #2')

      gate2.release()
      const [stalePoll2State, answerRes] = await Promise.all([bgPoll2, answerPromise])
      assert.equal(stalePoll2State.snapshot.asks.length, 1, 'in-flight poll #2 returned pre-mutation snapshot')
      assert.equal(answerRes.ok, true)
      assert.equal(pollCounter, 3, 'fleet.answerAsk must have triggered follow-up poll #3')

      const postAnswerState = (await handlers.get('fleet.snapshot')!({}, {})) as FleetStatePayload
      assert.equal(postAnswerState.snapshot.asks.length, 0, 'cached state must reflect post-answer snapshot')
      const lastBroadcastAfterAnswer = posted[posted.length - 1].payload as FleetStatePayload
      assert.equal(lastBroadcastAfterAnswer.snapshot.asks.length, 0)

      // (2) fleet.togglePause while poll #4 is already in flight triggers follow-up poll #5
      const gate4 = armGate(4)
      const bgPoll4 = handlers.get('fleet.refresh')!({}, {}) as Promise<FleetStatePayload>
      await gate4.started

      let pauseSettled = false
      const pausePromise = (
        handlers.get('fleet.togglePause')!({ board: 'dotfiles', pause: true }, {}) as Promise<ActionResult>
      ).then((r) => {
        pauseSettled = true
        return r
      })

      await new Promise((r) => setTimeout(r, 15))
      assert.equal(pauseSettled, false, 'fleet.togglePause must await follow-up poll after in-flight poll #4')

      gate4.release()
      const [, pauseRes] = await Promise.all([bgPoll4, pausePromise])
      assert.equal(pauseRes.ok, true)
      assert.equal(pollCounter, 5, 'fleet.togglePause must have triggered follow-up poll #5')

      const postPauseState = (await handlers.get('fleet.snapshot')!({}, {})) as FleetStatePayload
      assert.equal(postPauseState.snapshot.boards[0]?.status, 'paused')

      // (3) Multiple concurrent post-mutation fresh requests during poll #6 coalesce into a single follow-up poll #7
      const gate6 = armGate(6)
      const bgPoll6 = handlers.get('fleet.refresh')!({}, {}) as Promise<FleetStatePayload>
      await gate6.started

      const steerPromise = handlers.get('fleet.steer')!(
        { runId: 'run-1', message: 'continue' },
        {}
      ) as Promise<ActionResult>
      const resumePromise = handlers.get('fleet.togglePause')!(
        { board: 'dotfiles', pause: false },
        {}
      ) as Promise<ActionResult>
      await steerPromise
      await new Promise((r) => setTimeout(r, 15))

      gate6.release()
      const [, resumeRes] = await Promise.all([bgPoll6, resumePromise])
      assert.equal(resumeRes.ok, true)
      assert.equal(pollCounter, 7, 'multiple fresh refreshes queued behind poll #6 must coalesce to one poll #7')
      const postResumeState = (await handlers.get('fleet.snapshot')!({}, {})) as FleetStatePayload
      assert.equal(postResumeState.snapshot.boards[0]?.status, 'active')

      // (4) settings.onDidChange while poll #8 is in flight aborts stale poll cleanly and runs poll #9 with new settings
      const gate8 = armGate(8)
      const bgPoll8 = handlers.get('fleet.refresh')!({}, {}) as Promise<FleetStatePayload>
      await gate8.started

      currentSettings = {
        ...currentSettings,
        boardBin: '/opt/board-v2',
        boardWebUrl: 'https://v2.example.test'
      }
      const postedBeforeSettings = posted.length
      triggerSettingsChange()

      await bgPoll8
      for (let i = 0; i < 40 && pollCounter < 9; i += 1) {
        await new Promise((r) => setTimeout(r, 5))
      }
      for (let i = 0; i < 40 && posted.length === postedBeforeSettings; i += 1) {
        await new Promise((r) => setTimeout(r, 5))
      }

      assert.equal(pollHistory[7]?.aborted, true, 'settings.onDidChange should abort superseded poll #8')
      assert.equal(pollCounter, 9, 'settings.onDidChange must trigger follow-up poll #9')
      assert.equal(pollHistory[8]?.bin, '/opt/board-v2', 'follow-up poll #9 must use new boardBin')
      const postSettingsState = (await handlers.get('fleet.snapshot')!({}, {})) as FleetStatePayload
      assert.equal(postSettingsState.webUrl, 'https://v2.example.test')
      assert.equal(postSettingsState.error, null)
      assert.equal(logs.filter((l) => l.includes('refresh failed')).length, 0)

      // (5) Even when an in-flight poll ignores AbortSignal and resolves late, settings.onDidChange discards stale output and runs follow-up poll #11
      const gate10 = armGate(10, true)
      const bgPoll10 = handlers.get('fleet.refresh')!({}, {}) as Promise<FleetStatePayload>
      await gate10.started

      currentSettings = {
        ...currentSettings,
        boardBin: '/opt/board-v3',
        boardWebUrl: 'https://v3.example.test'
      }
      const postedBeforeV3 = posted.length
      triggerSettingsChange()
      await new Promise((r) => setTimeout(r, 15))
      gate10.release()
      await bgPoll10
      for (let i = 0; i < 40 && (pollCounter < 11 || posted.length === postedBeforeV3); i += 1) {
        await new Promise((r) => setTimeout(r, 5))
      }
      assert.equal(pollCounter, 11, 'follow-up poll #11 must run after late-resolving poll #10')
      assert.equal(pollHistory[10]?.bin, '/opt/board-v3')
      assert.equal(posted.length, postedBeforeV3 + 1, 'superseded poll #10 must not post stale fleet.updated')
      const broadcastV3 = posted[posted.length - 1].payload as FleetStatePayload
      assert.equal(broadcastV3.webUrl, 'https://v3.example.test')
      assert.equal(broadcastV3.error, null)
      const latestV3 = (await handlers.get('fleet.snapshot')!({}, {})) as FleetStatePayload
      assert.equal(latestV3.webUrl, 'https://v3.example.test')
      assert.equal(latestV3.error, null)
    } finally {
      deactivate()
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('deactivate() during an in-flight refresh aborts the poll and suppresses post-dispose statusBar and fleet.updated writes', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'af-dispose-'))
  const userHome = join(tmp, '.local', 'share', 'agent-board-user')
  mkdirSync(userHome, { recursive: true })
  writeFileSync(join(userHome, 'token'), 'user-token\n', 'utf8')

  try {
    // Subtest A: runner honors AbortSignal; deactivate() aborts active fetchSnapshot + pollPendingSecrets,
    // suppresses statusBar/fleet.updated/log writes, and prevents any queued fresh follow-up from starting.
    {
      let pollCount = 0
      let gateStartedResolve!: () => void
      const gateStarted = new Promise<void>((resolve) => {
        gateStartedResolve = resolve
      })
      const activeSignals: { cmd: string; signal?: AbortSignal }[] = []

      const runner: CliRunner = async (_bin, args, options) => {
        const cmd = args[0]
        const isPrimaryRuns = cmd === 'runs' && !args.includes('--active')
        if (isPrimaryRuns) pollCount += 1
        if (pollCount === 2 && (isPrimaryRuns || cmd === 'secrets')) {
          activeSignals.push({ cmd, signal: options.signal })
          if (activeSignals.length >= 2) gateStartedResolve()
          return new Promise((_resolve, reject) => {
            const onAbort = () => reject(new Error('Request cancelled'))
            if (options.signal?.aborted) {
              onAbort()
              return
            }
            options.signal?.addEventListener('abort', onAbort, { once: true })
          })
        }
        if (cmd === 'usage') return { stdout: 'null', stderr: '' }
        return { stdout: '[]', stderr: '' }
      }

      const statusBarUpdates: unknown[] = []
      const posted: { event: string; payload: unknown }[] = []
      const notifications: unknown[] = []
      const logs: string[] = []
      const handlers = new Map<
        string,
        (input: unknown, ctx: { signal?: AbortSignal }) => Promise<unknown>
      >()
      const commands = new Map<string, () => Promise<unknown>>()
      const fakeOrca = {
        settings: {
          get: async () => ({
            boardBin: '/usr/local/bin/board',
            boardUserHome: userHome,
            boardWebUrl: 'https://board.example.test',
            pollIntervalSec: 15,
            notifyOnNewAsk: true,
            autoFollowWorkspace: false
          }),
          onDidChange: () => () => undefined
        },
        storage: {
          get: async () => null,
          set: async () => undefined,
          delete: async () => undefined
        },
        host: {
          call: async (method: string, params?: unknown) => {
            if (method === 'statusBar.update') statusBarUpdates.push(params)
            if (method === 'notifications.show') notifications.push(params)
            if (method === 'workspace.readContext') return null
            return { workspaces: [], truncated: false }
          }
        },
        panels: {
          handle: (
            name: string,
            fn: (input: unknown, ctx: { signal?: AbortSignal }) => Promise<unknown>
          ) => {
            handlers.set(name, fn)
          },
          post: (event: string, payload: unknown) => {
            posted.push({ event, payload })
          }
        },
        commands: {
          register: (name: string, fn: () => Promise<unknown>) => {
            commands.set(name, fn)
          }
        },
        events: { on: () => undefined },
        log: (msg: string) => {
          logs.push(msg)
        }
      }

      createWorker({ runner, home: tmp, disableTimer: true })(fakeOrca as never)
      await handlers.get('fleet.snapshot')!({}, {})
      assert.equal(pollCount, 1)

      const inFlightRefresh = handlers.get('fleet.refresh')!({}, {})
      await gateStarted
      assert.equal(pollCount, 2)

      // Queue a follow-up fresh refresh behind poll #2 to verify it is NOT executed after deactivate()
      const queuedFollowUp = commands.get('agent-fleet.refresh')!()

      const statusBarCountBefore = statusBarUpdates.length
      const postedCountBefore = posted.length
      const notifCountBefore = notifications.length
      const logCountBefore = logs.length

      deactivate()

      assert.ok(activeSignals.length >= 2, 'expected both runs and secrets to be in flight')
      assert.ok(
        activeSignals.every((s) => s.signal?.aborted === true),
        'deactivate() must immediately abort active poll signals'
      )

      await Promise.all([inFlightRefresh, queuedFollowUp])
      await new Promise((r) => setTimeout(r, 20))

      assert.equal(pollCount, 2, 'queued follow-up refresh must not start after deactivate()')
      assert.equal(statusBarUpdates.length, statusBarCountBefore, 'must not update statusBar after deactivate()')
      assert.equal(posted.length, postedCountBefore, 'must not post fleet.updated after deactivate()')
      assert.equal(notifications.length, notifCountBefore, 'must not show notifications after deactivate()')
      assert.equal(logs.length, logCountBefore, 'must not log abort errors after deactivate()')
    }

    // Subtest B: runner ignores AbortSignal and resolves AFTER deactivate() with new asks/secrets
    {
      let pollCount = 0
      let releasePoll2!: () => void
      const poll2Gate = new Promise<void>((resolve) => {
        releasePoll2 = resolve
      })
      let poll2StartedResolve!: () => void
      const poll2Started = new Promise<void>((resolve) => {
        poll2StartedResolve = resolve
      })

      const runner: CliRunner = async (_bin, args) => {
        const cmd = args[0]
        if (cmd === 'runs' && !args.includes('--active')) {
          pollCount += 1
          if (pollCount === 2) {
            poll2StartedResolve()
            await poll2Gate
          }
          return { stdout: '[]', stderr: '' }
        }
        if (cmd === 'asks' && pollCount >= 2) {
          return {
            stdout: JSON.stringify([
              {
                id: 999,
                board: 'orca-plugins',
                kind: 'decision',
                status: 'open',
                question: 'Late post-dispose ask',
                options: ['Ok'],
                agent: 'a:1',
                created_at: '2026-12-29T00:00:00Z'
              }
            ]),
            stderr: ''
          }
        }
        if (cmd === 'secrets' && pollCount >= 2) {
          return {
            stdout: JSON.stringify([
              {
                request_id: 'sec-late',
                device: 'pro',
                label: 'Late secret',
                reason: 'test',
                fields: [],
                status: 'pending',
                created_at: '2026-12-29T00:00:00Z',
                expires_at: '2026-12-29T01:00:00Z'
              }
            ]),
            stderr: ''
          }
        }
        if (cmd === 'usage') return { stdout: 'null', stderr: '' }
        return { stdout: '[]', stderr: '' }
      }

      const statusBarUpdates: unknown[] = []
      const posted: unknown[] = []
      const notifications: unknown[] = []
      const handlers = new Map<
        string,
        (input: unknown, ctx: { signal?: AbortSignal }) => Promise<unknown>
      >()
      const fakeOrca = {
        settings: {
          get: async () => ({
            boardBin: '/usr/local/bin/board',
            boardUserHome: userHome,
            boardWebUrl: 'https://board.example.test',
            pollIntervalSec: 15,
            notifyOnNewAsk: true,
            autoFollowWorkspace: false
          }),
          onDidChange: () => () => undefined
        },
        storage: {
          get: async () => null,
          set: async () => undefined,
          delete: async () => undefined
        },
        host: {
          call: async (method: string, params?: unknown) => {
            if (method === 'statusBar.update') statusBarUpdates.push(params)
            if (method === 'notifications.show') notifications.push(params)
            if (method === 'workspace.readContext') return null
            return { workspaces: [], truncated: false }
          }
        },
        panels: {
          handle: (
            name: string,
            fn: (input: unknown, ctx: { signal?: AbortSignal }) => Promise<unknown>
          ) => {
            handlers.set(name, fn)
          },
          post: (event: string, payload: unknown) => {
            posted.push({ event, payload })
          }
        },
        commands: { register: () => undefined },
        events: { on: () => undefined },
        log: () => undefined
      }

      createWorker({ runner, home: tmp, disableTimer: true })(fakeOrca as never)
      await handlers.get('fleet.snapshot')!({}, {})

      const inFlightRefresh = handlers.get('fleet.refresh')!({}, {})
      await poll2Started

      const statusBarBefore = statusBarUpdates.length
      const postedBefore = posted.length
      const notifsBefore = notifications.length

      deactivate()
      releasePoll2()
      await inFlightRefresh
      await new Promise((r) => setTimeout(r, 20))

      assert.equal(statusBarUpdates.length, statusBarBefore, 'late poll resolution must not update statusBar after deactivate()')
      assert.equal(posted.length, postedBefore, 'late poll resolution must not post fleet.updated after deactivate()')
      assert.equal(notifications.length, notifsBefore, 'late poll resolution must not fire notifications after deactivate()')
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

function makeUiTaskDetail(
  id: string,
  title: string,
  notes: { id: number; text: string; kind?: string }[] = []
): TaskDetailPayload {
  return {
    taskId: id,
    detail: {
      id,
      board: 'agent-board',
      title,
      body: null,
      acceptance: null,
      summary: null,
      status: 'doing',
      priority: 'p1',
      size: 's',
      auto: true,
      ready: false,
      isProposal: false,
      expedited: false,
      rank: null,
      reportCount: 0,
      notBefore: null,
      cooledAt: null,
      origin: null,
      ownerHandle: null,
      parent: null,
      blockers: [],
      blocks: [],
      children: [],
      blockedReason: null,
      prUrl: null,
      createdAt: '2026-12-26T10:00:00Z',
      updatedAt: '2026-12-26T12:00:00Z',
      notes: notes.map((n) => ({
        id: n.id,
        kind: n.kind ?? 'note',
        agent: 'worker:1',
        at: '2026-12-26T12:00:00Z',
        text: n.text
      })),
      evidence: []
    },
    error: null
  }
}

test('fetchTaskDetail and fetchRunLogs ignore stale out-of-order responses and preserve cached data on silent refresh errors', async () => {
  const detailDeferred: {
    resolve: (v: TaskDetailPayload) => void
    reject: (err: Error) => void
  }[] = []
  const logsDeferred: {
    resolve: (v: RunLogsPayload) => void
    reject: (err: Error) => void
  }[] = []

  const ui = mountUiHarness('dashboard', (method) => {
    if (method === 'fleet.snapshot') return makeUiSnapshot({ updatedAt: 1000 })
    if (method === 'fleet.taskDetail') {
      return new Promise<TaskDetailPayload>((resolve, reject) => {
        detailDeferred.push({ resolve, reject })
      })
    }
    if (method === 'fleet.runs') {
      return { runs: [], error: null } satisfies RunsListPayload
    }
    if (method === 'fleet.runLogs') {
      return new Promise<RunLogsPayload>((resolve, reject) => {
        logsDeferred.push({ resolve, reject })
      })
    }
    return {}
  })

  try {
    await flushMicrotasks()

    const openCard = (): void => {
      const card = ui.doc.root
        .querySelectorAll('.card')
        .find((el) => el.textContent.includes('agent-board-1'))
      assert.ok(card, 'expected live run card for agent-board-1')
      card.click()
    }

    const overlayButton = (label: string): MockElement => {
      const overlay = ui.doc.root.querySelector('.detail-overlay')
      assert.ok(overlay, 'expected .detail-overlay to be mounted')
      const btn = overlay
        .findAll((el) => el.tagName === 'BUTTON')
        .find((el) => el.textContent.trim() === label)
      assert.ok(btn, `expected overlay button "${label}"`)
      return btn
    }

    // 1. Task Detail: overlapping requests — stale #1 resolves BEFORE #2 (must keep loading), then #2 resolves,
    //    and a 3rd overlapping pair where stale #3 resolves AFTER newer #4 (must NOT overwrite newer detail).
    openCard()
    await flushMicrotasks()
    assert.equal(detailDeferred.length, 1)
    assert.ok(ui.doc.root.textContent.includes('Loading agent-board-1'))

    overlayButton('↻').click()
    await flushMicrotasks()
    assert.equal(detailDeferred.length, 2)

    // Older #1 resolves while #2 is still in flight -> ignored, loading stays active
    detailDeferred[0].resolve(makeUiTaskDetail('agent-board-1', 'Stale Detail v1', [{ id: 1, text: 'stale note 1' }]))
    await flushMicrotasks()
    assert.ok(ui.doc.root.textContent.includes('Loading agent-board-1'))
    assert.ok(!ui.doc.root.textContent.includes('Stale Detail v1'))

    // Newer #2 resolves -> rendered
    detailDeferred[1].resolve(makeUiTaskDetail('agent-board-1', 'Fresh Detail v2', [{ id: 2, text: 'fresh note 2' }]))
    await flushMicrotasks()
    assert.ok(ui.doc.root.textContent.includes('Fresh Detail v2'))
    assert.ok(ui.doc.root.textContent.includes('fresh note 2'))

    // Launch #3 and #4; resolve #4 first, then stale #3 after -> #4 must stay
    overlayButton('↻').click()
    overlayButton('↻').click()
    await flushMicrotasks()
    assert.equal(detailDeferred.length, 4)

    detailDeferred[3].resolve(makeUiTaskDetail('agent-board-1', 'Newest Detail v4', [{ id: 4, text: 'newest note 4' }]))
    await flushMicrotasks()
    assert.ok(ui.doc.root.textContent.includes('Newest Detail v4'))

    detailDeferred[2].resolve(makeUiTaskDetail('agent-board-1', 'Outdated Detail v3', [{ id: 3, text: 'outdated note 3' }]))
    await flushMicrotasks()
    assert.ok(ui.doc.root.textContent.includes('Newest Detail v4'))
    assert.ok(!ui.doc.root.textContent.includes('Outdated Detail v3'))

    // Close and reopen cached task -> silent refresh error must preserve valid cached detail
    overlayButton('✕').click()
    await flushMicrotasks()
    openCard()
    await flushMicrotasks()
    assert.equal(detailDeferred.length, 5)
    assert.ok(ui.doc.root.textContent.includes('Newest Detail v4'))

    detailDeferred[4].resolve({ taskId: 'agent-board-1', detail: null, error: 'transient DERP error' })
    await flushMicrotasks()
    assert.ok(ui.doc.root.textContent.includes('Newest Detail v4'))
    assert.ok(!ui.doc.root.textContent.includes('transient DERP error'))

    // Reopen again and reject the silent refresh promise -> still preserves cached detail
    overlayButton('✕').click()
    await flushMicrotasks()
    openCard()
    await flushMicrotasks()
    assert.equal(detailDeferred.length, 6)
    detailDeferred[5].reject(new Error('network reset'))
    await flushMicrotasks()
    assert.ok(ui.doc.root.textContent.includes('Newest Detail v4'))
    assert.ok(!ui.doc.root.textContent.includes('network reset'))

    // Close Task Detail drawer
    overlayButton('✕').click()
    await flushMicrotasks()

    // 2. Run Logs: overlapping requests — newer resolves before older; stale response must not overwrite cache
    const openLogs = (): void => {
      const btn = ui.doc.root
        .findAll((el) => el.tagName === 'BUTTON')
        .find((el) => el.textContent.trim() === 'Logs')
      assert.ok(btn, 'expected Logs button on live run card')
      btn.click()
    }

    openLogs()
    await flushMicrotasks()
    assert.equal(logsDeferred.length, 1)
    assert.ok(ui.doc.root.textContent.includes('Loading structured run events'))

    overlayButton('↻').click()
    await flushMicrotasks()
    assert.equal(logsDeferred.length, 2)

    // Newer #2 resolves first
    logsDeferred[1].resolve({
      runId: 'run-1',
      events: [{ seq: 2, runId: 'run-1', kind: 'phase', at: '2026-12-26T12:02:00Z', summary: 'Fresh log v2', meta: {} }],
      error: null
    })
    await flushMicrotasks()
    assert.ok(ui.doc.root.textContent.includes('Fresh log v2'))

    // Older #1 resolves after #2 -> ignored
    logsDeferred[0].resolve({
      runId: 'run-1',
      events: [{ seq: 1, runId: 'run-1', kind: 'phase', at: '2026-12-26T12:01:00Z', summary: 'Stale log v1', meta: {} }],
      error: null
    })
    await flushMicrotasks()
    assert.ok(ui.doc.root.textContent.includes('Fresh log v2'))
    assert.ok(!ui.doc.root.textContent.includes('Stale log v1'))

    // Close and reopen cached run logs -> silent refresh error must preserve valid cached events
    overlayButton('✕').click()
    await flushMicrotasks()
    openLogs()
    await flushMicrotasks()
    assert.equal(logsDeferred.length, 3)
    assert.ok(ui.doc.root.textContent.includes('Fresh log v2'))

    logsDeferred[2].resolve({ runId: 'run-1', events: [], error: 'transient log timeout' })
    await flushMicrotasks()
    assert.ok(ui.doc.root.textContent.includes('Fresh log v2'))
    assert.ok(!ui.doc.root.textContent.includes('transient log timeout'))
  } finally {
    ui.cleanup()
  }
})

test('silent fetchTaskDetail refresh defers render while typing in note input until focusout', async () => {
  let detailCalls = 0
  let resolveSilentRefresh: ((v: TaskDetailPayload) => void) | null = null
  const completeSilentRefresh = (payload: TaskDetailPayload): void => {
    const resolve = resolveSilentRefresh
    assert.ok(resolve, 'expected silent refresh request to be in flight')
    resolveSilentRefresh = null
    resolve(payload)
  }

  const ui = mountUiHarness('dashboard', (method) => {
    if (method === 'fleet.snapshot') return makeUiSnapshot({ updatedAt: 1000 })
    if (method === 'fleet.runs') return { runs: [], error: null } satisfies RunsListPayload
    if (method === 'fleet.taskDetail') {
      detailCalls += 1
      if (detailCalls === 1) {
        return makeUiTaskDetail('agent-board-1', 'Cached Task v1', [{ id: 1, text: 'Initial cached note' }])
      }
      return new Promise<TaskDetailPayload>((resolve) => {
        resolveSilentRefresh = resolve
      })
    }
    return {}
  })

  try {
    await flushMicrotasks()

    const openCard = (): void => {
      const card = ui.doc.root
        .querySelectorAll('.card')
        .find((el) => el.textContent.includes('agent-board-1'))
      assert.ok(card)
      card.click()
    }

    // 1. Open once to populate cache, then close
    openCard()
    await flushMicrotasks()
    assert.equal(detailCalls, 1)
    assert.ok(ui.doc.root.textContent.includes('Cached Task v1'))

    const closeBtn = ui.doc.root
      .querySelector('.detail-overlay')!
      .findAll((el) => el.tagName === 'BUTTON')
      .find((el) => el.textContent.trim() === '✕')
    assert.ok(closeBtn)
    closeBtn.click()
    await flushMicrotasks()

    // 2. Reopen cached task -> immediately renders cached detail and starts silent background refresh
    openCard()
    await flushMicrotasks()
    assert.equal(detailCalls, 2)
    assert.ok(resolveSilentRefresh, 'expected silent refresh request to be in flight')

    const noteInput = ui.doc.root
      .querySelector('.detail-overlay')!
      .findAll((el) => el.tagName === 'INPUT')
      .find((el) => (el.getAttribute('placeholder') ?? '').includes('Add a note to agent-board-1'))
    assert.ok(noteInput, 'expected task detail note input')

    // 3. Focus note input and type while silent refresh resolves
    noteInput.focus()
    noteInput.value = 'In-progress note draft'
    noteInput.dispatchEvent('input')
    assert.equal(ui.doc.activeElement, noteInput)

    completeSilentRefresh(
      makeUiTaskDetail('agent-board-1', 'Updated Task v2', [
        { id: 1, text: 'Initial cached note' },
        { id: 2, text: 'Fresh server note v2' }
      ])
    )
    await flushMicrotasks()

    // Render must be deferred: same input remains mounted & focused, new content waits for blur
    assert.equal(ui.doc.activeElement, noteInput)
    assert.equal(ui.doc.root.contains(noteInput), true)
    assert.ok(ui.doc.root.textContent.includes('Cached Task v1'))
    assert.ok(!ui.doc.root.textContent.includes('Updated Task v2'))

    // 4. Blur note input -> deferred render flushes, showing refreshed task detail and preserving draft
    ui.doc.activeElement = null
    ui.doc.dispatchEvent('focusout')
    await new Promise((r) => setTimeout(r, 70))
    await flushMicrotasks()

    assert.ok(ui.doc.root.textContent.includes('Updated Task v2'))
    assert.ok(ui.doc.root.textContent.includes('Fresh server note v2'))
    const refreshedNoteInput = ui.doc.root
      .querySelector('.detail-overlay')!
      .findAll((el) => el.tagName === 'INPUT')
      .find((el) => (el.getAttribute('placeholder') ?? '').includes('Add a note to agent-board-1'))
    assert.ok(refreshedNoteInput)
    assert.equal(refreshedNoteInput.value, 'In-progress note draft')
  } finally {
    ui.cleanup()
  }
})

test('Run Log Drawer renders Copy ID toast banner in Sidebar and Dashboard overlays without duplicating main-canvas toast', async () => {
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const copied: string[] = []
  let failClipboard = false

  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      clipboard: {
        writeText: async (value: string) => {
          if (failClipboard) throw new Error('clipboard denied')
          copied.push(value)
        }
      }
    }
  })

  try {
    const makeHandler = () => (method: string, input: Record<string, unknown>) => {
      if (method === 'fleet.snapshot') return makeUiSnapshot({ updatedAt: 1000 })
      if (method === 'fleet.runLogs') {
        return {
          runId: String(input.runId),
          events: [{ seq: 1, runId: String(input.runId), kind: 'phase', at: '2026-12-26T12:01:00Z', summary: 'Run started', meta: {} }],
          error: null
        } satisfies RunLogsPayload
      }
      if (method === 'fleet.taskDetail') {
        return makeUiTaskDetail(String(input.taskId), 'Task With Live Run')
      }
      if (method === 'fleet.runs') return { runs: [], error: null } satisfies RunsListPayload
      return {}
    }

    // 1. Sidebar Run Log Drawer
    const sidebar = mountUiHarness('sidebar', makeHandler())
    try {
      await flushMicrotasks()
      const logsBtn = sidebar.doc.root
        .findAll((el) => el.tagName === 'BUTTON')
        .find((el) => el.textContent.trim() === 'Logs')
      assert.ok(logsBtn, 'expected Logs button in sidebar')
      logsBtn.click()
      await flushMicrotasks()

      const copyBtn = sidebar.doc.root
        .findAll((el) => el.tagName === 'BUTTON')
        .find((el) => el.textContent.trim() === 'Copy ID')
      assert.ok(copyBtn, 'expected Copy ID button in sidebar Run Log Drawer')
      copyBtn.click()
      await flushMicrotasks()

      assert.deepEqual(copied, ['run-1'])
      const okBanners = sidebar.doc.root.querySelectorAll('.banner-ok')
      assert.equal(okBanners.length, 1)
      assert.ok(okBanners[0].textContent.includes('Copied run ID'))

      // Error toast is also visible inside Sidebar Run Log Drawer
      failClipboard = true
      const copyBtnAfter = sidebar.doc.root
        .findAll((el) => el.tagName === 'BUTTON')
        .find((el) => el.textContent.trim() === 'Copy ID')
      assert.ok(copyBtnAfter)
      copyBtnAfter.click()
      await flushMicrotasks()

      const errBanners = sidebar.doc.root.querySelectorAll('.banner-err')
      assert.equal(errBanners.length, 1)
      assert.ok(errBanners[0].textContent.includes('Could not copy run ID'))
    } finally {
      sidebar.cleanup()
    }

    // 2. Dashboard Run Log Drawer (standalone overlay, no activeTaskId)
    failClipboard = false
    copied.length = 0
    const dash = mountUiHarness('dashboard', makeHandler())
    try {
      await flushMicrotasks()
      const logsBtn = dash.doc.root
        .findAll((el) => el.tagName === 'BUTTON')
        .find((el) => el.textContent.trim() === 'Logs')
      assert.ok(logsBtn, 'expected Logs button on dashboard')
      logsBtn.click()
      await flushMicrotasks()

      const overlayCopyBtn = dash.doc.root
        .querySelector('.detail-overlay')!
        .findAll((el) => el.tagName === 'BUTTON')
        .find((el) => el.textContent.trim() === 'Copy ID')
      assert.ok(overlayCopyBtn, 'expected Copy ID button in dashboard Run Log Drawer')
      overlayCopyBtn.click()
      await flushMicrotasks()

      assert.deepEqual(copied, ['run-1'])
      const overlayBanners = dash.doc.root.querySelector('.detail-overlay')!.querySelectorAll('.banner-ok')
      const canvasBanners = dash.doc.root.querySelector('.main-canvas')!.querySelectorAll('.banner')
      assert.equal(overlayBanners.length, 1)
      assert.ok(overlayBanners[0].textContent.includes('Copied run ID'))
      assert.equal(canvasBanners.length, 0, 'main canvas must not duplicate toast when Run Log Drawer is open')
      assert.equal(dash.doc.root.querySelectorAll('.banner').length, 1)

      // 3. Dashboard Run Log Drawer opened over Task Detail (both activeTaskId and activeRunLogId set)
      const closeLogsBtn = dash.doc.root
        .querySelector('.detail-overlay')!
        .findAll((el) => el.tagName === 'BUTTON')
        .find((el) => el.textContent.trim() === '✕')
      assert.ok(closeLogsBtn)
      closeLogsBtn.click()
      await flushMicrotasks()

      const card = dash.doc.root
        .querySelectorAll('.card')
        .find((el) => el.textContent.includes('agent-board-1'))
      assert.ok(card)
      card.click()
      await flushMicrotasks()

      const viewLogsBtn = dash.doc.root
        .querySelector('.detail-overlay')!
        .findAll((el) => el.tagName === 'BUTTON')
        .find((el) => el.textContent.trim() === 'View Logs')
      assert.ok(viewLogsBtn, 'expected View Logs button in Task Detail drawer')
      viewLogsBtn.click()
      await flushMicrotasks()

      copied.length = 0
      const nestedCopyBtn = dash.doc.root
        .querySelector('.detail-overlay')!
        .findAll((el) => el.tagName === 'BUTTON')
        .find((el) => el.textContent.trim() === 'Copy ID')
      assert.ok(nestedCopyBtn)
      nestedCopyBtn.click()
      await flushMicrotasks()

      assert.deepEqual(copied, ['run-1'])
      const nestedOverlayBanners = dash.doc.root.querySelector('.detail-overlay')!.querySelectorAll('.banner-ok')
      const nestedCanvasBanners = dash.doc.root.querySelector('.main-canvas')!.querySelectorAll('.banner')
      assert.equal(nestedOverlayBanners.length, 1)
      assert.ok(nestedOverlayBanners[0].textContent.includes('Copied run ID'))
      assert.equal(nestedCanvasBanners.length, 0)
      assert.equal(dash.doc.root.querySelectorAll('.banner').length, 1)
    } finally {
      dash.cleanup()
    }
  } finally {
    if (prevNavDesc) {
      Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    } else {
      delete (globalThis as Record<string, unknown>).navigator
    }
  }
})

test('toastTimer, cancelConfirmTimer, and theme events defer re-renders while typing in Ask/Steer/Note inputs and flush on focusout', async () => {
  let nextTimerId = 1
  const pendingTimers = new Map<number, { fn: () => void; ms: number }>()
  const origSetTimeout = globalThis.setTimeout
  const origClearTimeout = globalThis.clearTimeout

  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms = 0, ...args: unknown[]) => {
    const id = nextTimerId++
    pendingTimers.set(id, { fn: () => fn(...args), ms })
    return id as unknown as ReturnType<typeof setTimeout>
  }) as typeof setTimeout

  globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout> | undefined) => {
    if (typeof id === 'number') pendingTimers.delete(id)
  }) as typeof clearTimeout

  const fireTimer = (ms: number): void => {
    const entry = [...pendingTimers.entries()].find(([, t]) => t.ms === ms)
    assert.ok(entry, `expected a pending ${ms}ms timer`)
    pendingTimers.delete(entry[0])
    entry[1].fn()
  }

  const baseSnap = makeUiSnapshot({ updatedAt: 1000 })
  const snapshotWithAsk: FleetStatePayload = {
    ...baseSnap,
    snapshot: {
      ...baseSnap.snapshot,
      asks: [
        {
          id: 501,
          board: 'agent-board',
          task: 'agent-board-1',
          kind: 'decision',
          status: 'open',
          question: 'Ship focus fix now?',
          options: ['Yes', 'Later'],
          agent: 'worker:1',
          createdAt: '2026-12-26T12:00:00Z',
          answer: null,
          answeredAt: null,
          answeredVia: null
        }
      ]
    }
  }

  const ui = mountUiHarness('dashboard', (method, input) => {
    if (method === 'fleet.snapshot') return snapshotWithAsk
    if (method === 'fleet.surface') {
      return { ok: true, message: 'Opened chat' } satisfies ActionResult
    }
    if (method === 'fleet.taskDetail') {
      return makeUiTaskDetail(String(input.taskId), 'Focus Preservation Task')
    }
    if (method === 'fleet.runs') return { runs: [], error: null } satisfies RunsListPayload
    return {}
  })

  try {
    await flushMicrotasks()

    // 1. Toast auto-dismiss defers while typing in Ask reply input and flushes on focusout
    const openChatBtn = ui.doc.root
      .findAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Open Chat')[0]
    assert.ok(openChatBtn, 'expected Open Chat button')
    openChatBtn.click()
    await flushMicrotasks()

    assert.equal(ui.doc.root.querySelectorAll('.banner-ok').length, 1)
    assert.ok(ui.doc.root.textContent.includes('Opened chat'))

    const askInput = ui.doc.root
      .findAll((el) => el.tagName === 'INPUT')
      .find((el) => (el.getAttribute('placeholder') ?? '').includes('Write a reply'))
    assert.ok(askInput, 'expected Ask reply input')
    askInput.focus()
    askInput.value = 'Draft ask reply'
    askInput.dispatchEvent('input')

    fireTimer(3500)
    assert.equal(ui.doc.activeElement, askInput, 'toast expiry must not steal focus while typing in Ask input')
    assert.equal(ui.doc.root.contains(askInput), true)
    assert.equal(ui.doc.root.querySelectorAll('.banner-ok').length, 1, 'toast banner dismissal must stay deferred until blur')

    ui.doc.activeElement = null
    ui.doc.dispatchEvent('focusout')
    fireTimer(50)
    assert.equal(ui.doc.root.querySelectorAll('.banner-ok').length, 0, 'deferred toast dismissal must flush on focusout')
    const askInputAfterToast = ui.doc.root
      .findAll((el) => el.tagName === 'INPUT')
      .find((el) => (el.getAttribute('placeholder') ?? '').includes('Write a reply'))
    assert.ok(askInputAfterToast)
    assert.equal(askInputAfterToast.value, 'Draft ask reply')

    // 2. Cancel-confirm expiry defers while typing in Steer input and flushes on focusout
    const steerBtn = ui.doc.root
      .findAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Steer')[0]
    assert.ok(steerBtn, 'expected Steer button')
    steerBtn.click()

    const stopBtn = ui.doc.root
      .findAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Stop')[0]
    assert.ok(stopBtn, 'expected Stop button')
    stopBtn.click()
    assert.ok(
      ui.doc.root.findAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Confirm stop?').length === 1,
      'expected Confirm stop? button after clicking Stop'
    )

    const steerInput = ui.doc.root
      .findAll((el) => el.tagName === 'INPUT')
      .find((el) => (el.getAttribute('placeholder') ?? '').includes('Send instruction'))
    assert.ok(steerInput, 'expected Steer input')
    steerInput.focus()
    steerInput.value = 'Check test output before pushing'
    steerInput.dispatchEvent('input')

    fireTimer(4000)
    assert.equal(ui.doc.activeElement, steerInput, 'cancelConfirmTimer must not steal focus while typing in Steer input')
    assert.equal(ui.doc.root.contains(steerInput), true)
    assert.equal(
      ui.doc.root.findAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Confirm stop?').length,
      1,
      'Confirm stop? reset must stay deferred until blur'
    )

    ui.doc.activeElement = null
    ui.doc.dispatchEvent('focusout')
    fireTimer(50)
    assert.equal(
      ui.doc.root.findAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Confirm stop?').length,
      0,
      'deferred cancel-confirm reset must flush on focusout'
    )
    assert.equal(
      ui.doc.root.findAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Stop').length,
      1
    )
    const steerInputAfterCancel = ui.doc.root
      .findAll((el) => el.tagName === 'INPUT')
      .find((el) => (el.getAttribute('placeholder') ?? '').includes('Send instruction'))
    assert.ok(steerInputAfterCancel)
    assert.equal(steerInputAfterCancel.value, 'Check test output before pushing')

    // 3. Theme change defers while typing in Task Detail note input and flushes on focusout
    const liveCard = ui.doc.root
      .querySelectorAll('.card')
      .find((el) => el.textContent.includes('agent-board-1'))
    assert.ok(liveCard, 'expected live run card')
    liveCard.click()
    await flushMicrotasks()

    const noteInput = ui.doc.root
      .querySelector('.detail-overlay')!
      .findAll((el) => el.tagName === 'INPUT')
      .find((el) => (el.getAttribute('placeholder') ?? '').includes('Add a note to agent-board-1'))
    assert.ok(noteInput, 'expected Task Detail note input')
    noteInput.focus()
    noteInput.value = 'In-progress detail note'
    noteInput.dispatchEvent('input')

    const appRootBeforeTheme = ui.doc.root.children[0]
    ui.emitOrca('theme', { theme: 'light' })
    assert.equal(ui.doc.activeElement, noteInput, 'theme event must not steal focus while typing in Task Detail note input')
    assert.equal(ui.doc.root.contains(noteInput), true)
    assert.equal(ui.doc.root.children[0], appRootBeforeTheme, 'theme re-render must stay deferred until blur')

    ui.doc.activeElement = null
    ui.doc.dispatchEvent('focusout')
    fireTimer(50)
    assert.notEqual(ui.doc.root.children[0], appRootBeforeTheme, 'deferred theme re-render must flush on focusout')
    const noteInputAfterTheme = ui.doc.root
      .querySelector('.detail-overlay')!
      .findAll((el) => el.tagName === 'INPUT')
      .find((el) => (el.getAttribute('placeholder') ?? '').includes('Add a note to agent-board-1'))
    assert.ok(noteInputAfterTheme)
    assert.equal(noteInputAfterTheme.value, 'In-progress detail note')

    // When not typing, theme event re-renders immediately
    const appRootAfterFlush = ui.doc.root.children[0]
    ui.emitOrca('theme', { theme: 'dark' })
    assert.notEqual(ui.doc.root.children[0], appRootAfterFlush, 'theme event should re-render immediately when not typing')
  } finally {
    ui.cleanup()
    globalThis.setTimeout = origSetTimeout
    globalThis.clearTimeout = origClearTimeout
  }
})

test('bootFleetApp dispose() removes document listeners, disposes Orca subscriptions, and silences post-dispose callbacks', async () => {
  const ui = mountUiHarness('dashboard', (method) => {
    if (method === 'fleet.snapshot') return makeUiSnapshot({ updatedAt: 1000 })
    if (method === 'fleet.toggleDashboard') return { ok: true, message: 'toggled' } satisfies ActionResult
    if (method === 'fleet.boardDetail') {
      return {
        board: 'agent-board',
        tasks: [],
        iceboxTasks: [],
        recentDone: [],
        recentDropped: [],
        error: null
      } satisfies BoardDetailPayload
    }
    return {}
  })

  try {
    await flushMicrotasks()

    const docTypes = [
      'visibilitychange',
      'keydown',
      'focusout',
      'pointerdown',
      'mousedown',
      'pointerup',
      'mouseup',
      'pointercancel',
      'dragend'
    ] as const
    const savedDocHandlers = new Map<string, (ev: unknown) => void>()
    for (const type of docTypes) {
      const list = ui.doc.listeners.get(type) ?? []
      assert.equal(list.length, 1, `expected 1 document ${type} listener before dispose`)
      savedDocHandlers.set(type, list[0])
    }
    const savedWindowBlur = (ui.win.listeners.get('blur') ?? [])[0]
    assert.equal(ui.win.listeners.get('blur')?.length ?? 0, 1, 'expected 1 window blur listener before dispose')
    assert.ok(savedWindowBlur, 'expected window blur listener before dispose')

    const savedUpdated = (ui.pluginListeners.get('fleet.updated') ?? [])[0]
    const savedFocusScope = (ui.pluginListeners.get('fleet.focusScope') ?? [])[0]
    const savedTheme = (ui.orcaListeners.get('theme') ?? [])[0]
    assert.ok(savedUpdated, 'expected fleet.updated listener before dispose')
    assert.ok(savedFocusScope, 'expected fleet.focusScope listener before dispose')
    assert.ok(savedTheme, 'expected theme listener before dispose')

    let renderCount = 0
    const origReplaceChildren = ui.doc.root.replaceChildren.bind(ui.doc.root)
    ui.doc.root.replaceChildren = (...nodes: MockNode[]) => {
      renderCount += 1
      origReplaceChildren(...nodes)
    }

    // Sanity check: theme event triggers a render before dispose
    ui.emitOrca('theme', { colorScheme: 'light' })
    assert.equal(renderCount, 1)

    // Dispose (twice to verify idempotency)
    ui.dispose()
    ui.dispose()

    for (const type of docTypes) {
      assert.equal(
        ui.doc.listeners.get(type)?.length ?? 0,
        0,
        `expected document ${type} listener to be removed on dispose`
      )
    }
    assert.equal(
      ui.win.listeners.get('blur')?.length ?? 0,
      0,
      'expected window blur listener to be removed on dispose'
    )
    assert.deepEqual(ui.disposedSubs, ['fleet.updated', 'fleet.focusScope', 'theme'])
    assert.equal(ui.pluginListeners.get('fleet.updated')?.length ?? 0, 0)
    assert.equal(ui.pluginListeners.get('fleet.focusScope')?.length ?? 0, 0)
    assert.equal(ui.orcaListeners.get('theme')?.length ?? 0, 0)

    const rendersAfterDispose = renderCount
    const requestsAfterDispose = ui.requests.length
    const storageDeletesAfterDispose = ui.storageDeletes.length
    const snapshotTextAfterDispose = ui.doc.root.textContent

    // Dispatch on document after dispose -> no-op
    let prevented = false
    const ctrlSpaceEv = {
      isComposing: false,
      repeat: false,
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      code: 'Space',
      key: ' ',
      preventDefault: () => {
        prevented = true
      }
    }
    ui.doc.dispatchEvent('keydown', ctrlSpaceEv)
    assert.equal(prevented, false)

    // Directly invoke every previously registered handler to verify disposed guards even if emitter leaks
    savedDocHandlers.get('keydown')!(ctrlSpaceEv)
    assert.equal(prevented, false, 'post-dispose keydown handler must not preventDefault or request toggleDashboard')

    ui.doc.hidden = false
    savedDocHandlers.get('visibilitychange')!({})
    savedDocHandlers.get('focusout')!({})
    savedDocHandlers.get('pointerdown')!({ button: 0 })
    savedDocHandlers.get('mousedown')!({ button: 0 })
    savedDocHandlers.get('pointerup')!({})
    savedDocHandlers.get('mouseup')!({})
    savedDocHandlers.get('pointercancel')!({})
    savedDocHandlers.get('dragend')!({})
    savedWindowBlur({})

    savedUpdated(
      makeUiSnapshot({
        updatedAt: 2000,
        snapshot: {
          ...makeUiSnapshot().snapshot,
          runs: [
            {
              ...makeUiSnapshot().snapshot.runs[0],
              title: 'work agent-board-999 Should never render after dispose'
            }
          ]
        }
      })
    )
    savedFocusScope({ scope: 'agent-board', surface: 'dashboard' })
    savedTheme({ colorScheme: 'dark' })

    await new Promise((r) => setTimeout(r, 70))
    await flushMicrotasks()

    assert.equal(renderCount, rendersAfterDispose, 'must not render after dispose')
    assert.equal(ui.requests.length, requestsAfterDispose, 'must not issue plugin requests after dispose')
    assert.equal(
      ui.storageDeletes.length,
      storageDeletesAfterDispose,
      'must not delete requestedScope after dispose'
    )
    assert.equal(ui.doc.root.textContent, snapshotTextAfterDispose)
    assert.ok(!ui.doc.root.textContent.includes('Should never render after dispose'))
  } finally {
    ui.cleanup()
  }
})

test('bootFleetApp dispose() cancels pending focusout deferred-render timer', async () => {
  const ui = mountUiHarness('dashboard', (method) => {
    if (method === 'fleet.snapshot') return makeUiSnapshot({ updatedAt: 1000 })
    return {}
  })

  try {
    await flushMicrotasks()

    const searchInput = ui.doc.getElementById('af-global-search')
    assert.ok(searchInput, 'expected global search input')
    searchInput.focus()
    assert.equal(ui.doc.activeElement, searchInput)

    // Incoming update while typing is deferred into state.pendingData
    ui.emit(
      'fleet.updated',
      makeUiSnapshot({
        updatedAt: 2000,
        snapshot: {
          ...makeUiSnapshot().snapshot,
          runs: [
            {
              ...makeUiSnapshot().snapshot.runs[0],
              title: 'work agent-board-2 Deferred update cancelled by dispose'
            }
          ]
        }
      })
    )
    assert.ok(!ui.doc.root.textContent.includes('Deferred update cancelled by dispose'))

    let rendersAfterFocusOut = 0
    const origReplaceChildren = ui.doc.root.replaceChildren.bind(ui.doc.root)
    ui.doc.root.replaceChildren = (...nodes: MockNode[]) => {
      rendersAfterFocusOut += 1
      origReplaceChildren(...nodes)
    }

    // Blur and trigger focusout to arm the 50ms flush timer, then dispose immediately
    ui.doc.activeElement = null
    ui.doc.dispatchEvent('focusout')
    ui.dispose()

    await new Promise((r) => setTimeout(r, 80))
    await flushMicrotasks()

    assert.equal(rendersAfterFocusOut, 0, 'cancelled focusout timer must not flush a post-dispose render')
    assert.ok(!ui.doc.root.textContent.includes('Deferred update cancelled by dispose'))
  } finally {
    ui.cleanup()
  }
})

test('deferred focusout re-renders stay paused during >50ms pointer press so Ask, Steer, and Note clicks are not dropped', async () => {
  let nextTimerId = 1
  const pendingTimers = new Map<number, { fn: () => void; ms: number }>()
  const origSetTimeout = globalThis.setTimeout
  const origClearTimeout = globalThis.clearTimeout

  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms = 0, ...args: unknown[]) => {
    const id = nextTimerId++
    pendingTimers.set(id, { fn: () => fn(...args), ms })
    return id as unknown as ReturnType<typeof setTimeout>
  }) as typeof setTimeout

  globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout> | undefined) => {
    if (typeof id === 'number') pendingTimers.delete(id)
  }) as typeof clearTimeout

  const fireTimer = (ms: number): void => {
    const entry = [...pendingTimers.entries()].find(([, t]) => t.ms === ms)
    assert.ok(entry, `expected a pending ${ms}ms timer`)
    pendingTimers.delete(entry[0])
    entry[1].fn()
  }

  const baseSnap = makeUiSnapshot({ updatedAt: 1000 })
  const makeSnapWithAskAndRunTitle = (updatedAt: number, runTitle: string): FleetStatePayload => ({
    ...baseSnap,
    updatedAt,
    snapshot: {
      ...baseSnap.snapshot,
      runs: [{ ...baseSnap.snapshot.runs[0], title: runTitle }],
      asks: [
        {
          id: 601,
          board: 'agent-board',
          task: 'agent-board-1',
          kind: 'decision',
          status: 'open',
          question: 'Ship pointer press fix?',
          options: ['Yes', 'Later'],
          agent: 'worker:1',
          createdAt: '2026-12-26T12:00:00Z',
          answer: null,
          answeredAt: null,
          answeredVia: null
        }
      ]
    }
  })

  const ui = mountUiHarness('dashboard', (method, input) => {
    if (method === 'fleet.snapshot') return makeSnapWithAskAndRunTitle(1000, 'work agent-board-1 Initial run')
    if (method === 'fleet.answerAsk') return { ok: true, message: 'Answered ask' } satisfies ActionResult
    if (method === 'fleet.steer') return { ok: true, message: 'Sent steer' } satisfies ActionResult
    if (method === 'fleet.addNote') return { ok: true, message: 'Added note' } satisfies ActionResult
    if (method === 'fleet.taskDetail') return makeUiTaskDetail(String(input.taskId), 'Pointer Press Task')
    if (method === 'fleet.runs') return { runs: [], error: null } satisfies RunsListPayload
    return {}
  })

  try {
    await flushMicrotasks()

    // 1. Ask reply submit: buffered fleet.updated while typing survives >50ms hold, click submits, then 0ms timer flushes
    const askInput = ui.doc.root
      .findAll((el) => el.tagName === 'INPUT')
      .find((el) => (el.getAttribute('placeholder') ?? '').includes('Write a reply'))
    assert.ok(askInput, 'expected Ask reply input')
    const answerBtn = ui.doc.root
      .findAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Answer')[0]
    assert.ok(answerBtn, 'expected Answer button')

    askInput.focus()
    askInput.value = 'Approve now'
    askInput.dispatchEvent('input')

    const rootBeforeAskClick = ui.doc.root.children[0]
    ui.emit('fleet.updated', makeSnapWithAskAndRunTitle(2000, 'work agent-board-1 Deferred Ask Poll'))
    assert.equal(ui.doc.root.children[0], rootBeforeAskClick)
    assert.ok(!ui.doc.root.textContent.includes('Deferred Ask Poll'))

    // Simulate >50ms click dwell: pointerdown -> mousedown -> focusout -> 50ms timer fires while held
    ui.doc.dispatchEvent('pointerdown', { button: 0 })
    ui.doc.dispatchEvent('mousedown', { button: 0 })
    ui.doc.activeElement = null
    ui.doc.dispatchEvent('focusout')
    fireTimer(50)

    assert.equal(
      ui.doc.root.children[0],
      rootBeforeAskClick,
      'focusout timer must not replace DOM while pointer is held'
    )
    assert.equal(
      ui.doc.root.contains(answerBtn),
      true,
      'Answer button must stay attached until pointer release so browser click fires'
    )
    assert.ok(!ui.doc.root.textContent.includes('Deferred Ask Poll'))

    // Release pointer: pointerup -> mouseup -> synchronous click -> 0ms timer flushes deferred update
    ui.doc.dispatchEvent('pointerup', { button: 0 })
    ui.doc.dispatchEvent('mouseup', { button: 0 })
    assert.equal(
      ui.doc.root.contains(answerBtn),
      true,
      'Answer button must still be attached when synchronous click dispatches after mouseup'
    )
    answerBtn.click()
    assert.ok(
      ui.requests.some(
        (r) => r.method === 'fleet.answerAsk' && r.input.askId === 601 && r.input.answer === 'Approve now'
      ),
      'Answer click must fire before deferred render flushes'
    )

    fireTimer(0)
    await flushMicrotasks()
    assert.ok(
      ui.doc.root.textContent.includes('Deferred Ask Poll'),
      'buffered fleet.updated must flush cleanly right after pointer release'
    )

    // 2. Steer drawer submit + buffered theme pendingRender across >50ms hold
    const steerBtn = ui.doc.root
      .findAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Steer')[0]
    assert.ok(steerBtn, 'expected Steer button')
    steerBtn.click()

    const steerInput = ui.doc.root
      .findAll((el) => el.tagName === 'INPUT')
      .find((el) => (el.getAttribute('placeholder') ?? '').includes('Send instruction'))
    assert.ok(steerInput, 'expected Steer input')
    const sendBtn = ui.doc.root
      .findAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Send')[0]
    assert.ok(sendBtn, 'expected Send button')

    steerInput.focus()
    steerInput.value = 'Run full verify'
    steerInput.dispatchEvent('input')

    const rootBeforeSteerClick = ui.doc.root.children[0]
    ui.emitOrca('theme', { theme: 'light' })
    assert.equal(ui.doc.root.children[0], rootBeforeSteerClick, 'theme update should defer while typing')

    ui.doc.dispatchEvent('mousedown', { button: 0 })
    ui.doc.activeElement = null
    ui.doc.dispatchEvent('focusout')
    fireTimer(50)

    assert.equal(ui.doc.root.children[0], rootBeforeSteerClick, 'deferred theme render must wait for mouseup')
    assert.equal(ui.doc.root.contains(sendBtn), true, 'Send button must remain attached during >50ms hold')

    ui.doc.dispatchEvent('mouseup', { button: 0 })
    sendBtn.click()
    assert.ok(
      ui.requests.some(
        (r) => r.method === 'fleet.steer' && r.input.runId === 'run-1' && r.input.message === 'Run full verify'
      ),
      'Send click must fire before deferred render flushes'
    )
    fireTimer(0)
    await flushMicrotasks()

    // 3. Task Detail note submit + buffered toast auto-dismiss across >50ms hold
    // (Toast from Sent steer is currently visible with a 3500ms timer)
    assert.equal(ui.doc.root.querySelectorAll('.banner-ok').length, 1)
    const liveCard = ui.doc.root
      .querySelectorAll('.card')
      .find((el) => el.textContent.includes('agent-board-1'))
    assert.ok(liveCard, 'expected live run card')
    liveCard.click()
    await flushMicrotasks()

    const noteInput = ui.doc.root
      .querySelector('.detail-overlay')!
      .findAll((el) => el.tagName === 'INPUT')
      .find((el) => (el.getAttribute('placeholder') ?? '').includes('Add a note to agent-board-1'))
    assert.ok(noteInput, 'expected Task Detail note input')
    const addNoteBtn = ui.doc.root
      .querySelector('.detail-overlay')!
      .findAll((el) => el.tagName === 'BUTTON' && el.textContent.trim() === 'Add Note')[0]
    assert.ok(addNoteBtn, 'expected Add Note button')

    noteInput.focus()
    noteInput.value = 'Verified pointer press deferral'
    noteInput.dispatchEvent('input')

    // Toast expiry arrives while typing -> deferred into pendingRender
    fireTimer(3500)
    assert.equal(ui.doc.root.querySelectorAll('.banner-ok').length, 1, 'toast dismissal must stay deferred')

    const rootBeforeNoteClick = ui.doc.root.children[0]
    ui.doc.dispatchEvent('pointerdown', { button: 0 })
    ui.doc.dispatchEvent('mousedown', { button: 0 })
    ui.doc.activeElement = null
    ui.doc.dispatchEvent('focusout')
    fireTimer(50)

    assert.equal(ui.doc.root.children[0], rootBeforeNoteClick, 'deferred toast dismissal must wait for pointer release')
    assert.equal(ui.doc.root.contains(addNoteBtn), true, 'Add Note button must remain attached during >50ms hold')

    ui.doc.dispatchEvent('pointerup', { button: 0 })
    ui.doc.dispatchEvent('mouseup', { button: 0 })
    addNoteBtn.click()
    assert.ok(
      ui.requests.some(
        (r) =>
          r.method === 'fleet.addNote' &&
          r.input.taskId === 'agent-board-1' &&
          r.input.text === 'Verified pointer press deferral'
      ),
      'Add Note click must fire before deferred render flushes'
    )
    fireTimer(0)
    await flushMicrotasks()
  } finally {
    ui.cleanup()
    globalThis.setTimeout = origSetTimeout
    globalThis.clearTimeout = origClearTimeout
  }
})

test('deferred updates flush on pointercancel, window blur, and cancel pending pointer release timer on dispose', async () => {
  let nextTimerId = 1
  const pendingTimers = new Map<number, { fn: () => void; ms: number }>()
  const origSetTimeout = globalThis.setTimeout
  const origClearTimeout = globalThis.clearTimeout

  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms = 0, ...args: unknown[]) => {
    const id = nextTimerId++
    pendingTimers.set(id, { fn: () => fn(...args), ms })
    return id as unknown as ReturnType<typeof setTimeout>
  }) as typeof setTimeout

  globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout> | undefined) => {
    if (typeof id === 'number') pendingTimers.delete(id)
  }) as typeof clearTimeout

  const fireTimer = (ms: number): void => {
    const entry = [...pendingTimers.entries()].find(([, t]) => t.ms === ms)
    assert.ok(entry, `expected a pending ${ms}ms timer`)
    pendingTimers.delete(entry[0])
    entry[1].fn()
  }

  const baseSnap = makeUiSnapshot({ updatedAt: 1000 })
  const makeSnap = (updatedAt: number, title: string): FleetStatePayload => ({
    ...baseSnap,
    updatedAt,
    snapshot: {
      ...baseSnap.snapshot,
      runs: [{ ...baseSnap.snapshot.runs[0], title }]
    }
  })

  const ui = mountUiHarness('dashboard', (method) => {
    if (method === 'fleet.snapshot') return makeSnap(1000, 'work agent-board-1 Initial')
    return {}
  })

  try {
    await flushMicrotasks()

    const searchInput = () => ui.doc.getElementById('af-global-search')!

    // 1. pointercancel flushes buffered pendingData immediately
    searchInput().focus()
    ui.emit('fleet.updated', makeSnap(2000, 'work agent-board-1 Flushed on pointercancel'))
    ui.doc.dispatchEvent('pointerdown', { button: 0 })
    ui.doc.activeElement = null
    ui.doc.dispatchEvent('focusout')
    fireTimer(50)
    assert.ok(!ui.doc.root.textContent.includes('Flushed on pointercancel'))

    ui.doc.dispatchEvent('pointercancel', {})
    assert.ok(
      ui.doc.root.textContent.includes('Flushed on pointercancel'),
      'pointercancel must clear active pointer flag and flush deferred update'
    )

    // 2. window blur flushes buffered pendingRender (theme change) immediately
    searchInput().focus()
    const rootBeforeBlur = ui.doc.root.children[0]
    ui.emitOrca('theme', { theme: 'light' })
    ui.doc.dispatchEvent('mousedown', { button: 0 })
    ui.doc.activeElement = null
    ui.doc.dispatchEvent('focusout')
    fireTimer(50)
    assert.equal(ui.doc.root.children[0], rootBeforeBlur)

    ui.win.dispatchEvent('blur', {})
    assert.notEqual(
      ui.doc.root.children[0],
      rootBeforeBlur,
      'window blur must clear active pointer flag and flush deferred render'
    )

    // 2b. pointerup/mouseup 0ms timer flushes buffered pendingRender (theme) without requiring a button click
    searchInput().focus()
    const rootBeforePointerUp = ui.doc.root.children[0]
    ui.emitOrca('theme', { theme: 'dark' })
    ui.doc.dispatchEvent('pointerdown', { button: 0 })
    ui.doc.activeElement = null
    ui.doc.dispatchEvent('focusout')
    fireTimer(50)
    assert.equal(ui.doc.root.children[0], rootBeforePointerUp)

    ui.doc.dispatchEvent('pointerup', { button: 0 })
    assert.equal(
      ui.doc.root.children[0],
      rootBeforePointerUp,
      'pointerup must wait for 0ms timer so synchronous click finishes first'
    )
    fireTimer(0)
    assert.notEqual(
      ui.doc.root.children[0],
      rootBeforePointerUp,
      '0ms pointer release timer must flush deferred pendingRender'
    )

    // 2c. dragend clears pointerActive and flushes deferred update if a native drag suppressed mouseup
    searchInput().focus()
    ui.emit('fleet.updated', makeSnap(2500, 'work agent-board-1 Flushed on dragend'))
    ui.doc.dispatchEvent('mousedown', { button: 0 })
    ui.doc.activeElement = null
    ui.doc.dispatchEvent('focusout')
    fireTimer(50)
    assert.ok(!ui.doc.root.textContent.includes('Flushed on dragend'))
    ui.doc.dispatchEvent('dragend', {})
    assert.ok(
      ui.doc.root.textContent.includes('Flushed on dragend'),
      'dragend must clear active pointer flag and flush deferred update'
    )

    // 3. Non-primary button (right-click) does not activate pointer deferral
    searchInput().focus()
    ui.emit('fleet.updated', makeSnap(3000, 'work agent-board-1 Not blocked by right-click'))
    ui.doc.dispatchEvent('pointerdown', { button: 2 })
    ui.doc.dispatchEvent('mousedown', { button: 2 })
    ui.doc.activeElement = null
    ui.doc.dispatchEvent('focusout')
    fireTimer(50)
    assert.ok(
      ui.doc.root.textContent.includes('Not blocked by right-click'),
      'right-click must not block deferred focusout flush'
    )

    // 4. dispose() cancels an armed 0ms pointer-release timer and prevents post-dispose renders
    searchInput().focus()
    ui.emit('fleet.updated', makeSnap(4000, 'work agent-board-1 Cancelled by dispose'))
    ui.doc.dispatchEvent('pointerdown', { button: 0 })
    ui.doc.activeElement = null
    ui.doc.dispatchEvent('focusout')
    fireTimer(50)
    assert.ok(!ui.doc.root.textContent.includes('Cancelled by dispose'))

    let rendersAfterDispose = 0
    const origReplaceChildren = ui.doc.root.replaceChildren.bind(ui.doc.root)
    ui.doc.root.replaceChildren = (...nodes: MockNode[]) => {
      rendersAfterDispose += 1
      origReplaceChildren(...nodes)
    }

    ui.doc.dispatchEvent('pointerup', { button: 0 })
    assert.ok(
      [...pendingTimers.values()].some((t) => t.ms === 0),
      'expected 0ms pointer release timer after pointerup'
    )

    ui.dispose()
    assert.equal(
      [...pendingTimers.values()].some((t) => t.ms === 0),
      false,
      'dispose() must cancel pending 0ms pointer release timer'
    )
    assert.equal(rendersAfterDispose, 0)
    assert.ok(!ui.doc.root.textContent.includes('Cancelled by dispose'))
  } finally {
    ui.cleanup()
    globalThis.setTimeout = origSetTimeout
    globalThis.clearTimeout = origClearTimeout
  }
})

test('bootFleetApp async boot continuations no-op when disposed before document, storage, or snapshot resolves', async () => {
  // 1. Disposed while orca.document.get() is in flight
  {
    let resolveDoc!: (v: { content: { kind: 'text'; text: string } }) => void
    const ui = mountUiHarness(
      'dashboard',
      (method) => {
        if (method === 'fleet.snapshot') return makeUiSnapshot({ updatedAt: 1000 })
        return {}
      },
      {
        documentGet: () =>
          new Promise((resolve) => {
            resolveDoc = resolve
          })
      }
    )
    try {
      ui.dispose()
      resolveDoc({ content: { kind: 'text', text: '{"scope":"runs"}' } })
      await flushMicrotasks()

      assert.deepEqual(ui.storageReads, [], 'must not read storage after dispose during document.get()')
      assert.deepEqual(ui.requests, [], 'must not request snapshot after dispose during document.get()')
      assert.equal(ui.doc.root.children.length, 0, 'must not render after dispose during document.get()')
    } finally {
      ui.cleanup()
    }
  }

  // 2. Disposed while orca.storage.get('requestedScope') is in flight
  {
    let resolveStorage!: (v: unknown) => void
    const ui = mountUiHarness(
      'dashboard',
      (method) => {
        if (method === 'fleet.snapshot') return makeUiSnapshot({ updatedAt: 1000 })
        return {}
      },
      {
        storageGet: () =>
          new Promise((resolve) => {
            resolveStorage = resolve
          })
      }
    )
    try {
      await flushMicrotasks()
      assert.deepEqual(ui.storageReads, ['requestedScope'])

      ui.dispose()
      resolveStorage('agent-board')
      await flushMicrotasks()

      assert.deepEqual(
        ui.storageDeletes,
        [],
        'must not delete requestedScope after dispose during storage.get()'
      )
      assert.deepEqual(ui.requests, [], 'must not request snapshot after dispose during storage.get()')
      assert.equal(ui.doc.root.children.length, 0, 'must not render after dispose during storage.get()')
    } finally {
      ui.cleanup()
    }
  }

  // 3. Disposed while fleet.snapshot is in flight (resolves late)
  {
    let resolveSnapshot!: (v: FleetStatePayload) => void
    const ui = mountUiHarness(
      'dashboard',
      (method) => {
        if (method === 'fleet.snapshot') {
          return new Promise<FleetStatePayload>((resolve) => {
            resolveSnapshot = resolve
          })
        }
        return {}
      },
      { storage: { requestedScope: 'runs' } }
    )
    try {
      await flushMicrotasks()
      assert.deepEqual(
        ui.requests.map((r) => r.method),
        ['fleet.snapshot']
      )

      let postDisposeRenders = 0
      const origReplaceChildren = ui.doc.root.replaceChildren.bind(ui.doc.root)
      ui.doc.root.replaceChildren = (...nodes: MockNode[]) => {
        postDisposeRenders += 1
        origReplaceChildren(...nodes)
      }

      ui.dispose()
      resolveSnapshot(makeUiSnapshot({ updatedAt: 2000 }))
      await flushMicrotasks()

      assert.equal(postDisposeRenders, 0, 'late fleet.snapshot resolution must not render after dispose')
      assert.deepEqual(
        ui.requests.map((r) => r.method),
        ['fleet.snapshot'],
        'late fleet.snapshot resolution must not trigger loadRuns() or loadBoardDetail()'
      )
    } finally {
      ui.cleanup()
    }
  }

  // 4. Disposed while fleet.snapshot is in flight (rejects late)
  {
    let rejectSnapshot!: (err: Error) => void
    const ui = mountUiHarness('sidebar', (method) => {
      if (method === 'fleet.snapshot') {
        return new Promise<FleetStatePayload>((_resolve, reject) => {
          rejectSnapshot = reject
        })
      }
      return {}
    })
    try {
      await flushMicrotasks()
      assert.deepEqual(
        ui.requests.map((r) => r.method),
        ['fleet.snapshot']
      )

      let postDisposeRenders = 0
      const origReplaceChildren = ui.doc.root.replaceChildren.bind(ui.doc.root)
      ui.doc.root.replaceChildren = (...nodes: MockNode[]) => {
        postDisposeRenders += 1
        origReplaceChildren(...nodes)
      }

      ui.dispose()
      rejectSnapshot(new Error('late boot snapshot error'))
      await flushMicrotasks()

      assert.equal(postDisposeRenders, 0, 'late fleet.snapshot rejection must not render error toast after dispose')
      assert.ok(!ui.doc.root.textContent.includes('late boot snapshot error'))
    } finally {
      ui.cleanup()
    }
  }
})

test('IME composition Enter/Cmd+Enter does not submit Steer, Ask reply, or Task note inputs, while non-composing submits', async () => {
  const snapshot = makeUiSnapshot({
    snapshot: {
      ...makeUiSnapshot().snapshot,
      asks: [
        {
          id: 42,
          board: 'agent-board',
          task: 'agent-board-1',
          kind: 'decision',
          status: 'open',
          question: 'Proceed with release?',
          options: ['Yes', 'No'],
          agent: 'antigravity:test',
          createdAt: '2026-12-26T12:00:00Z',
          answer: null,
          answeredAt: null,
          answeredVia: null
        }
      ]
    }
  })

  const ui = mountUiHarness('dashboard', (method, input) => {
    if (method === 'fleet.snapshot') return snapshot
    if (method === 'fleet.steer') return { ok: true, message: 'Steered' } satisfies ActionResult
    if (method === 'fleet.answerAsk') return { ok: true, message: 'Answered' } satisfies ActionResult
    if (method === 'fleet.addNote') return { ok: true, message: 'Note added' } satisfies ActionResult
    if (method === 'fleet.taskDetail') {
      return {
        taskId: String(input.taskId),
        detail: {
          id: String(input.taskId),
          board: 'agent-board',
          title: 'Initial run task',
          body: 'Task body',
          acceptance: 'Tests pass',
          summary: null,
          status: 'doing',
          priority: 'p2',
          size: 's',
          auto: true,
          ready: true,
          isProposal: false,
          expedited: false,
          rank: 1,
          reportCount: 0,
          notBefore: null,
          cooledAt: null,
          origin: null,
          ownerHandle: null,
          parent: null,
          blockers: [],
          blocks: [],
          children: [],
          blockedReason: null,
          prUrl: null,
          createdAt: '2026-12-26T10:00:00Z',
          updatedAt: '2026-12-26T12:00:00Z',
          notes: [],
          evidence: []
        },
        error: null
      } satisfies TaskDetailPayload
    }
    return {}
  })

  const findButton = (label: string): MockElement => {
    const btn = ui.doc.root
      .findAll((el) => el.tagName === 'BUTTON')
      .find((el) => el.textContent.trim() === label)
    assert.ok(btn, `Expected button "${label}"`)
    return btn
  }

  try {
    await flushMicrotasks()

    // 1. Steer drawer input: composing Enter and keyCode 229 must not dispatch fleet.steer
    findButton('Steer').click()
    await flushMicrotasks()
    const steerInput = ui.doc.root
      .findAll((el) => el.tagName === 'INPUT')
      .find((el) => (el.attributes.get('placeholder') ?? '').startsWith('Send instruction to '))
    assert.ok(steerInput, 'expected Steer drawer input')
    steerInput.value = '请先检查日志'
    steerInput.dispatchEvent('input')

    steerInput.dispatchEvent('keydown', { key: 'Enter', isComposing: true })
    steerInput.dispatchEvent('keydown', { key: 'Enter', isComposing: false, keyCode: 229 })
    await flushMicrotasks()
    assert.deepEqual(
      ui.requests.filter((r) => r.method === 'fleet.steer'),
      [],
      'IME composing Enter must not dispatch fleet.steer'
    )

    steerInput.dispatchEvent('keydown', { key: 'Enter', isComposing: false, keyCode: 13 })
    await flushMicrotasks()
    assert.deepEqual(
      ui.requests.filter((r) => r.method === 'fleet.steer').map((r) => r.input),
      [{ runId: 'run-1', message: '请先检查日志' }]
    )

    // 2. Ask reply input: composing Cmd/Ctrl+Enter must not preventDefault or dispatch fleet.answerAsk
    const askInput = ui.doc.root
      .findAll((el) => el.tagName === 'INPUT')
      .find((el) => (el.attributes.get('placeholder') ?? '').includes('Write a reply'))
    assert.ok(askInput, 'expected Ask reply input')
    askInput.value = '可以发布'
    askInput.dispatchEvent('input')

    let prevented = false
    askInput.dispatchEvent('keydown', {
      key: 'Enter',
      metaKey: true,
      isComposing: true,
      preventDefault: () => {
        prevented = true
      }
    })
    askInput.dispatchEvent('keydown', {
      key: 'Enter',
      ctrlKey: true,
      isComposing: false,
      keyCode: 229,
      preventDefault: () => {
        prevented = true
      }
    })
    await flushMicrotasks()
    assert.equal(prevented, false, 'IME composing Cmd/Ctrl+Enter in Ask reply must not call preventDefault')
    assert.deepEqual(
      ui.requests.filter((r) => r.method === 'fleet.answerAsk'),
      [],
      'IME composing Cmd/Ctrl+Enter must not dispatch fleet.answerAsk'
    )

    askInput.dispatchEvent('keydown', {
      key: 'Enter',
      metaKey: true,
      isComposing: false,
      keyCode: 13,
      preventDefault: () => {
        prevented = true
      }
    })
    await flushMicrotasks()
    assert.equal(prevented, true, 'non-composing Cmd+Enter in Ask reply should call preventDefault')
    assert.deepEqual(
      ui.requests.filter((r) => r.method === 'fleet.answerAsk').map((r) => r.input),
      [{ askId: 42, answer: '可以发布' }]
    )

    // 3. Task detail note input: open task detail via quick search Cmd+Enter, then verify IME guard on noteInput
    const quickSearch = ui.doc.getElementById('af-global-search')
    assert.ok(quickSearch, 'expected topbar quick search input')
    quickSearch.value = 'agent-board-1'
    quickSearch.dispatchEvent('input')
    quickSearch.dispatchEvent('keydown', { key: 'Enter', metaKey: true, isComposing: false, keyCode: 13 })
    await flushMicrotasks()

    const noteInput = ui.doc.root
      .findAll((el) => el.tagName === 'INPUT')
      .find((el) => (el.attributes.get('placeholder') ?? '').startsWith('Add a note to agent-board-1'))
    assert.ok(noteInput, 'expected Task detail note input')
    noteInput.value = '补充说明'
    noteInput.dispatchEvent('input')

    let notePrevented = false
    noteInput.dispatchEvent('keydown', {
      key: 'Enter',
      metaKey: true,
      isComposing: true,
      preventDefault: () => {
        notePrevented = true
      }
    })
    noteInput.dispatchEvent('keydown', {
      key: 'Enter',
      ctrlKey: true,
      isComposing: false,
      keyCode: 229,
      preventDefault: () => {
        notePrevented = true
      }
    })
    await flushMicrotasks()
    assert.equal(notePrevented, false, 'IME composing Cmd/Ctrl+Enter in Task note must not call preventDefault')
    assert.deepEqual(
      ui.requests.filter((r) => r.method === 'fleet.addNote'),
      [],
      'IME composing Cmd/Ctrl+Enter must not dispatch fleet.addNote'
    )

    noteInput.dispatchEvent('keydown', {
      key: 'Enter',
      ctrlKey: true,
      isComposing: false,
      keyCode: 13,
      preventDefault: () => {
        notePrevented = true
      }
    })
    await flushMicrotasks()
    assert.equal(notePrevented, true, 'non-composing Ctrl+Enter in Task note should call preventDefault')
    assert.deepEqual(
      ui.requests.filter((r) => r.method === 'fleet.addNote').map((r) => r.input),
      [{ taskId: 'agent-board-1', text: '补充说明' }]
    )
  } finally {
    ui.cleanup()
  }
})

test('IME composition Enter does not submit Board queue filter, Global search, Topbar quick search, or Sidebar search inputs', async () => {
  // Dashboard: Topbar quick search, Board queue filter, and Global search page
  {
    const ui = mountUiHarness('dashboard', (method, input) => {
      if (method === 'fleet.snapshot') return makeUiSnapshot()
      if (method === 'fleet.boardDetail') {
        return {
          board: String(input.board),
          tasks: [makeUiTask('agent-board-2', 'Queue Task')],
          iceboxTasks: [],
          recentDone: [],
          recentDropped: [],
          error: null
        } satisfies BoardDetailPayload
      }
      if (method === 'fleet.search') {
        return {
          query: String(input.query),
          board: input.board ? String(input.board) : null,
          tasks: [makeUiTask('agent-board-3', 'Matched Task')],
          error: null
        } satisfies SearchResultPayload
      }
      if (method === 'fleet.taskDetail') {
        return {
          taskId: String(input.taskId),
          detail: null,
          error: null
        } satisfies TaskDetailPayload
      }
      return {}
    })

    try {
      await flushMicrotasks()

      // 1. Topbar quick search (both plain Enter search and Cmd+Enter task-ID jump)
      const quickSearch = ui.doc.getElementById('af-global-search')
      assert.ok(quickSearch, 'expected topbar quick search input')
      quickSearch.value = 'agent-board-7'
      quickSearch.dispatchEvent('input')

      quickSearch.dispatchEvent('keydown', { key: 'Enter', isComposing: true })
      quickSearch.dispatchEvent('keydown', { key: 'Enter', metaKey: true, isComposing: false, keyCode: 229 })
      await flushMicrotasks()
      assert.deepEqual(
        ui.requests.filter((r) => r.method === 'fleet.search' || r.method === 'fleet.taskDetail'),
        [],
        'IME composing Enter in topbar quick search must not trigger search or task detail'
      )

      quickSearch.value = '中文查询'
      quickSearch.dispatchEvent('input')
      quickSearch.dispatchEvent('keydown', { key: 'Enter', isComposing: false, keyCode: 13 })
      await flushMicrotasks()
      assert.deepEqual(
        ui.requests.filter((r) => r.method === 'fleet.search').map((r) => r.input),
        [{ query: '中文查询', board: undefined, includeIcebox: true }]
      )

      // 2. Global search page input (we are now on scope === 'search')
      const searchPageInput = ui.doc.getElementById('af-search-page-input')
      assert.ok(searchPageInput, 'expected global search page input')
      searchPageInput.value = '第二次查询'
      searchPageInput.dispatchEvent('input')

      searchPageInput.dispatchEvent('keydown', { key: 'Enter', isComposing: true })
      searchPageInput.dispatchEvent('keydown', { key: 'Enter', isComposing: false, keyCode: 229 })
      await flushMicrotasks()
      assert.equal(
        ui.requests.filter((r) => r.method === 'fleet.search').length,
        1,
        'IME composing Enter on search page must not dispatch fleet.search'
      )

      searchPageInput.dispatchEvent('keydown', { key: 'Enter', isComposing: false, keyCode: 13 })
      await flushMicrotasks()
      assert.equal(ui.requests.filter((r) => r.method === 'fleet.search').length, 2)
      assert.deepEqual(
        ui.requests.filter((r) => r.method === 'fleet.search').at(-1)?.input,
        { query: '第二次查询', board: undefined, includeIcebox: true }
      )

      // 3. Board queue filter input (#af-queue-filter)
      ui.emit('fleet.focusScope', { scope: 'agent-board', surface: 'dashboard' })
      await flushMicrotasks()

      const queueFilter = ui.doc.getElementById('af-queue-filter')
      assert.ok(queueFilter, 'expected board queue filter input')
      queueFilter.value = '筛选任务'
      queueFilter.dispatchEvent('input', { isComposing: true })

      queueFilter.dispatchEvent('keydown', { key: 'Enter', isComposing: true })
      queueFilter.dispatchEvent('keydown', { key: 'Enter', isComposing: false, keyCode: 229 })
      await flushMicrotasks()
      assert.equal(
        ui.requests.filter((r) => r.method === 'fleet.search').length,
        2,
        'IME composing Enter in board queue filter must not hijack view into global search'
      )
      assert.ok(ui.doc.getElementById('af-queue-filter'), 'view must remain on board queue zoom after composing Enter')

      queueFilter.dispatchEvent('keydown', { key: 'Enter', isComposing: false, keyCode: 13 })
      await flushMicrotasks()
      assert.equal(ui.requests.filter((r) => r.method === 'fleet.search').length, 3)
      assert.deepEqual(
        ui.requests.filter((r) => r.method === 'fleet.search').at(-1)?.input,
        { query: '筛选任务', board: 'agent-board', includeIcebox: true }
      )
      assert.ok(ui.doc.getElementById('af-search-page-input'), 'non-composing Enter in board queue filter should navigate to search')
    } finally {
      ui.cleanup()
    }
  }

  // Sidebar: Boards tab search input (#af-global-search)
  {
    const ui = mountUiHarness('sidebar', (method, input) => {
      if (method === 'fleet.snapshot') return makeUiSnapshot()
      if (method === 'fleet.search') {
        return {
          query: String(input.query),
          board: null,
          tasks: [makeUiTask('agent-board-4', 'Sidebar Match')],
          error: null
        } satisfies SearchResultPayload
      }
      return {}
    })

    try {
      await flushMicrotasks()
      const boardsTab = ui.doc.root
        .findAll((el) => el.tagName === 'BUTTON')
        .find((el) => el.textContent.includes('Boards'))
      assert.ok(boardsTab, 'expected sidebar Boards tab')
      boardsTab.click()
      await flushMicrotasks()

      const sbSearch = ui.doc.getElementById('af-global-search')
      assert.ok(sbSearch, 'expected sidebar search input')
      sbSearch.value = '侧边栏搜索'
      sbSearch.dispatchEvent('input')

      sbSearch.dispatchEvent('keydown', { key: 'Enter', isComposing: true })
      sbSearch.dispatchEvent('keydown', { key: 'Enter', isComposing: false, keyCode: 229 })
      await flushMicrotasks()
      assert.deepEqual(
        ui.requests.filter((r) => r.method === 'fleet.search'),
        [],
        'IME composing Enter in sidebar search must not dispatch fleet.search'
      )

      sbSearch.dispatchEvent('keydown', { key: 'Enter', isComposing: false, keyCode: 13 })
      await flushMicrotasks()
      assert.deepEqual(
        ui.requests.filter((r) => r.method === 'fleet.search').map((r) => r.input),
        [{ query: '侧边栏搜索', board: undefined, includeIcebox: true }]
      )
    } finally {
      ui.cleanup()
    }
  }
})

test('out-of-order concurrent workspace.changed and poll syncFocusedWorkspace calls never overwrite focus or emit stale events', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'af-ws-sync-seq-'))
  try {
    const { runner } = makeMockCli()
    const workspaces = [
      {
        id: 'ws-home',
        kind: 'folder' as const,
        name: 'Home',
        project: 'Home',
        path: join(tmp, 'orca', 'projects', 'Home'),
        branch: null,
        hostId: 'local'
      },
      {
        id: 'ws-ab',
        kind: 'worktree' as const,
        name: 'main',
        project: 'agent-board',
        path: '/Users/demo/Developer/agent-board',
        branch: 'main',
        hostId: 'local'
      },
      {
        id: 'ws-dot',
        kind: 'folder' as const,
        name: 'dotfiles',
        project: 'dotfiles',
        path: '/Users/demo/.config',
        branch: 'main',
        hostId: 'local'
      }
    ]

    type WsCtx = { workspaceId: string; branch: string; displayName: string; terminals: [] }
    let readCtxHandler: () => WsCtx | Promise<WsCtx> = () => ({
      workspaceId: 'ws-ab',
      branch: 'main',
      displayName: 'agent-board',
      terminals: []
    })
    let listWsHandler: () =>
      | { workspaces: typeof workspaces; truncated: boolean }
      | Promise<{ workspaces: typeof workspaces; truncated: boolean }> = () => ({
      workspaces,
      truncated: false
    })

    const posted: { event: string; payload: unknown }[] = []
    const storageWrites: { key: string; value: unknown }[] = []
    const storageMap = new Map<string, unknown>()
    const handlers = new Map<string, (input: Record<string, unknown>, ctx: { signal: AbortSignal }) => Promise<unknown>>()
    const events = new Map<string, () => Promise<unknown>>()

    const fakeOrca = {
      settings: {
        get: async () => ({
          boardBin: '/usr/local/bin/board',
          boardUserHome: join(tmp, 'missing-user-home'),
          boardWebUrl: '',
          pollIntervalSec: 15,
          notifyOnNewAsk: false,
          autoFollowWorkspace: true
        }),
        onDidChange: () => () => undefined
      },
      storage: {
        get: async (key: string) => storageMap.get(key) ?? null,
        set: async (key: string, value: unknown) => {
          storageWrites.push({ key, value })
          storageMap.set(key, value)
        },
        delete: async (key: string) => {
          storageMap.delete(key)
        }
      },
      host: {
        call: async (method: string) => {
          if (method === 'workspace.readContext') return await readCtxHandler()
          if (method === 'workspace.list') return await listWsHandler()
          return { ok: true }
        }
      },
      panels: {
        handle: (
          name: string,
          fn: (input: Record<string, unknown>, ctx: { signal: AbortSignal }) => Promise<unknown>
        ) => {
          handlers.set(name, fn)
        },
        post: (event: string, payload: unknown) => {
          posted.push({ event, payload })
        }
      },
      commands: { register: () => undefined },
      events: {
        on: (name: string, fn: () => Promise<unknown>) => {
          events.set(name, fn)
        }
      },
      log: () => undefined
    }

    createWorker({ runner, home: tmp, disableTimer: true })(fakeOrca as never)

    try {
      const wsChanged = events.get('workspace.changed')
      const getSnapshot = handlers.get('fleet.snapshot')
      assert.ok(wsChanged, 'expected workspace.changed listener')
      assert.ok(getSnapshot, 'expected fleet.snapshot handler')

      // Wait for initial refresh to complete so updatedAt > 0
      const initial = (await getSnapshot({}, { signal: new AbortController().signal })) as FleetStatePayload
      assert.ok(initial.updatedAt > 0)
      assert.equal(initial.focusedBoard, 'agent-board')
      assert.equal(storageMap.get('lastNonFleetWorkspaceId'), 'ws-ab')

      // 1. Rapid workspace.changed: #1 stalls in workspace.readContext, #2 finishes first with dotfiles
      let resolveStaleCtx!: (ctx: WsCtx) => void
      let ctxCall = 0
      readCtxHandler = () => {
        ctxCall += 1
        if (ctxCall === 1) {
          return new Promise<WsCtx>((resolve) => {
            resolveStaleCtx = resolve
          })
        }
        return {
          workspaceId: 'ws-dot',
          branch: 'main',
          displayName: 'dotfiles',
          terminals: []
        }
      }

      const beforeRapid = posted.length
      const writesBeforeRapid = storageWrites.length
      const slowChange = wsChanged()
      await flushMicrotasks()
      const fastChange = wsChanged()
      await fastChange

      const afterFastPosts = posted.slice(beforeRapid)
      assert.deepEqual(
        afterFastPosts.filter((p) => p.event === 'fleet.focusScope').map((p) => p.payload),
        [{ scope: 'dotfiles' }]
      )
      assert.equal(
        (afterFastPosts.find((p) => p.event === 'fleet.updated')?.payload as FleetStatePayload | undefined)
          ?.focusedBoard,
        'dotfiles'
      )
      assert.equal(storageMap.get('lastNonFleetWorkspaceId'), 'ws-dot')

      // Now resolve the older #1 workspace.readContext with stale ws-ab
      const postsBeforeStaleResolve = posted.length
      const writesBeforeStaleResolve = storageWrites.length
      resolveStaleCtx({
        workspaceId: 'ws-ab',
        branch: 'main',
        displayName: 'agent-board',
        terminals: []
      })
      await slowChange

      assert.equal(
        posted.length,
        postsBeforeStaleResolve,
        'superseded workspace.changed must not post fleet.updated or fleet.focusScope'
      )
      assert.equal(
        storageWrites.length,
        writesBeforeStaleResolve,
        'superseded workspace.changed must not overwrite lastNonFleetWorkspaceId'
      )
      assert.equal(storageMap.get('lastNonFleetWorkspaceId'), 'ws-dot')
      const stateAfterRapid = (await getSnapshot({}, { signal: new AbortController().signal })) as FleetStatePayload
      assert.equal(stateAfterRapid.focusedBoard, 'dotfiles')
      assert.ok(storageWrites.length > writesBeforeRapid)

      // 2. Rapid workspace.changed: #1 stalls in workspace.list, #2 finishes first with agent-board
      let resolveStaleList!: (res: { workspaces: typeof workspaces; truncated: boolean }) => void
      let listCall = 0
      let listCtxCall = 0
      readCtxHandler = () => {
        listCtxCall += 1
        return listCtxCall === 1
          ? { workspaceId: 'ws-dot', branch: 'main', displayName: 'dotfiles', terminals: [] }
          : { workspaceId: 'ws-ab', branch: 'main', displayName: 'agent-board', terminals: [] }
      }
      listWsHandler = () => {
        listCall += 1
        if (listCall === 1) {
          return new Promise((resolve) => {
            resolveStaleList = resolve
          })
        }
        return { workspaces, truncated: false }
      }

      const slowListChange = wsChanged()
      await flushMicrotasks()
      const fastListChange = wsChanged()
      await fastListChange

      assert.equal(storageMap.get('lastNonFleetWorkspaceId'), 'ws-ab')
      const postsBeforeListResolve = posted.length
      const writesBeforeListResolve = storageWrites.length
      resolveStaleList({ workspaces, truncated: false })
      await slowListChange

      assert.equal(
        posted.length,
        postsBeforeListResolve,
        'workspace.changed superseded during workspace.list must not post events'
      )
      assert.equal(
        storageWrites.length,
        writesBeforeListResolve,
        'workspace.changed superseded during workspace.list must not overwrite lastNonFleetWorkspaceId'
      )
      assert.equal(storageMap.get('lastNonFleetWorkspaceId'), 'ws-ab')
      const stateAfterListRace = (await getSnapshot({}, { signal: new AbortController().signal })) as FleetStatePayload
      assert.equal(stateAfterListRace.focusedBoard, 'agent-board')

      // 3. Poll syncFocusedWorkspace overlaps with newer workspace.changed
      listWsHandler = () => ({ workspaces, truncated: false })
      let resolvePollCtx!: (ctx: WsCtx) => void
      let pollCtxReady!: () => void
      const pollCtxEntered = new Promise<void>((resolve) => {
        pollCtxReady = resolve
      })
      let overlapCtxCall = 0
      readCtxHandler = () => {
        overlapCtxCall += 1
        if (overlapCtxCall === 1) {
          pollCtxReady()
          return new Promise<WsCtx>((resolve) => {
            resolvePollCtx = resolve
          })
        }
        return {
          workspaceId: 'ws-dot',
          branch: 'main',
          displayName: 'dotfiles',
          terminals: []
        }
      }

      const beforeOverlap = posted.length
      const pollPromise = getSnapshot({ force: true }, { signal: new AbortController().signal }) as Promise<FleetStatePayload>
      await pollCtxEntered

      // Newer workspace.changed completes while poll's syncFocusedWorkspace is suspended
      await wsChanged()
      assert.equal(storageMap.get('lastNonFleetWorkspaceId'), 'ws-dot')

      const writesBeforePollResolve = storageWrites.length
      resolvePollCtx({
        workspaceId: 'ws-ab',
        branch: 'main',
        displayName: 'agent-board',
        terminals: []
      })
      const pollResult = await pollPromise

      assert.equal(pollResult.focusedBoard, 'dotfiles', 'stale poll sync must not overwrite focusedBoard')
      assert.equal(
        storageWrites.length,
        writesBeforePollResolve,
        'stale poll sync must not overwrite lastNonFleetWorkspaceId'
      )
      assert.equal(storageMap.get('lastNonFleetWorkspaceId'), 'ws-dot')

      const overlapPosts = posted.slice(beforeOverlap)
      assert.deepEqual(
        overlapPosts.filter((p) => p.event === 'fleet.focusScope').map((p) => p.payload),
        [{ scope: 'dotfiles' }],
        'stale poll sync must not trigger stale focusScope'
      )
      const updatedAfterOverlap = overlapPosts
        .filter((p) => p.event === 'fleet.updated')
        .map((p) => (p.payload as FleetStatePayload).focusedBoard)
      assert.ok(updatedAfterOverlap.length >= 2)
      assert.ok(
        updatedAfterOverlap.every((board) => board === 'dotfiles'),
        `expected all post-switch fleet.updated payloads to keep dotfiles, saw: ${JSON.stringify(updatedAfterOverlap)}`
      )
    } finally {
      deactivate()
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('workspace.changed while updatedAt === 0 suppresses EMPTY_SNAPSHOT broadcast and still works normally after initial snapshot', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'af-pre-snapshot-ws-'))
  try {
    let releaseFirstPoll!: () => void
    const firstPollGate = new Promise<void>((resolve) => {
      releaseFirstPoll = resolve
    })
    let pollStarted!: () => void
    const firstPollStarted = new Promise<void>((resolve) => {
      pollStarted = resolve
    })
    let blockedOnce = false
    const { runner: baseRunner } = makeMockCli()
    const runner: CliRunner = async (bin, args, options) => {
      if (!blockedOnce) {
        blockedOnce = true
        pollStarted()
      }
      await firstPollGate
      return baseRunner(bin, args, options)
    }

    const workspaces = [
      {
        id: 'ws-home',
        kind: 'folder' as const,
        name: 'Home',
        project: 'Home',
        path: join(tmp, 'orca', 'projects', 'Home'),
        branch: null,
        hostId: 'local'
      },
      {
        id: 'ws-ab',
        kind: 'worktree' as const,
        name: 'main',
        project: 'agent-board',
        path: '/Users/demo/Developer/agent-board',
        branch: 'main',
        hostId: 'local'
      },
      {
        id: 'ws-dot',
        kind: 'folder' as const,
        name: 'dotfiles',
        project: 'dotfiles',
        path: '/Users/demo/.config',
        branch: 'main',
        hostId: 'local'
      }
    ]

    let currentCtx = {
      workspaceId: 'ws-dot',
      branch: 'main',
      displayName: 'dotfiles',
      terminals: []
    }
    const posted: { event: string; payload: unknown }[] = []
    const storageMap = new Map<string, unknown>()
    const events = new Map<string, () => Promise<unknown>>()
    const handlers = new Map<string, (input: Record<string, unknown>, ctx: { signal: AbortSignal }) => Promise<unknown>>()

    const fakeOrca = {
      settings: {
        get: async () => ({
          boardBin: '/usr/local/bin/board',
          boardUserHome: join(tmp, 'missing-user-home'),
          boardWebUrl: '',
          pollIntervalSec: 15,
          notifyOnNewAsk: false,
          autoFollowWorkspace: true
        }),
        onDidChange: () => () => undefined
      },
      storage: {
        get: async (key: string) => storageMap.get(key) ?? null,
        set: async (key: string, value: unknown) => {
          storageMap.set(key, value)
        },
        delete: async (key: string) => {
          storageMap.delete(key)
        }
      },
      host: {
        call: async (method: string) => {
          if (method === 'workspace.readContext') return currentCtx
          if (method === 'workspace.list') return { workspaces, truncated: false }
          return { ok: true }
        }
      },
      panels: {
        handle: (
          name: string,
          fn: (input: Record<string, unknown>, ctx: { signal: AbortSignal }) => Promise<unknown>
        ) => {
          handlers.set(name, fn)
        },
        post: (event: string, payload: unknown) => {
          posted.push({ event, payload })
        }
      },
      commands: { register: () => undefined },
      events: {
        on: (name: string, fn: () => Promise<unknown>) => {
          events.set(name, fn)
        }
      },
      log: () => undefined
    }

    createWorker({ runner, home: tmp, disableTimer: true })(fakeOrca as never)

    try {
      const wsChanged = events.get('workspace.changed')
      const getSnapshot = handlers.get('fleet.snapshot')
      assert.ok(wsChanged, 'expected workspace.changed listener')
      assert.ok(getSnapshot, 'expected fleet.snapshot handler')

      // Wait until initPromise has resolved and the initial poll is in flight (updatedAt === 0)
      await firstPollStarted
      await wsChanged()

      assert.equal(
        posted.length,
        0,
        `workspace.changed before initial snapshot must not post EMPTY_SNAPSHOT, saw: ${JSON.stringify(posted)}`
      )
      assert.equal(
        storageMap.get('lastNonFleetWorkspaceId'),
        'ws-dot',
        'pre-snapshot workspace.changed should still remember lastNonFleetWorkspaceId'
      )

      // Release initial poll and verify the first fleet.updated carries real snapshot data
      releaseFirstPoll()
      const loaded = (await getSnapshot({}, { signal: new AbortController().signal })) as FleetStatePayload
      assert.ok(loaded.updatedAt > 0)
      assert.equal(loaded.focusedBoard, 'dotfiles')

      const initialUpdates = posted.filter((p) => p.event === 'fleet.updated')
      assert.equal(initialUpdates.length, 1)
      const firstPayload = initialUpdates[0].payload as FleetStatePayload
      assert.ok(firstPayload.updatedAt > 0, 'first fleet.updated must never have updatedAt === 0')
      assert.ok(firstPayload.snapshot.boards.length > 0)
      assert.equal(firstPayload.focusedBoard, 'dotfiles')

      // Normal workspace.changed after initial snapshot updates focusedBoard, posts fleet.updated & fleet.focusScope
      const beforeNormal = posted.length
      currentCtx = {
        workspaceId: 'ws-ab',
        branch: 'main',
        displayName: 'agent-board',
        terminals: []
      }
      await wsChanged()

      const normalPosts = posted.slice(beforeNormal)
      const normalUpdated = normalPosts.filter((p) => p.event === 'fleet.updated')
      assert.equal(normalUpdated.length, 1)
      assert.equal((normalUpdated[0].payload as FleetStatePayload).focusedBoard, 'agent-board')
      assert.ok((normalUpdated[0].payload as FleetStatePayload).updatedAt > 0)
      assert.deepEqual(
        normalPosts.filter((p) => p.event === 'fleet.focusScope').map((p) => p.payload),
        [{ scope: 'agent-board' }]
      )
    } finally {
      deactivate()
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('dashboard boot document and requestedScope reads do not clobber live fleet.focusScope or user scope selection', async () => {
  const snapshot = makeUiSnapshot({
    updatedAt: 2000,
    snapshot: {
      ...makeUiSnapshot().snapshot,
      asks: [
        {
          id: 701,
          board: 'agent-board',
          task: 'agent-board-1',
          kind: 'decision',
          status: 'open',
          question: 'Live Asks Scope Question',
          options: ['Proceed'],
          agent: 'antigravity:test',
          createdAt: '2026-12-30T01:00:00Z',
          answer: null,
          answeredAt: null,
          answeredVia: null
        }
      ]
    }
  })

  const boardDetail: BoardDetailPayload = {
    board: 'agent-board',
    tasks: [makeUiTask('agent-board-77', 'Zoomed Board Live Focus Task', 'agent-board')],
    iceboxTasks: [],
    recentDone: [],
    recentDropped: [],
    error: null
  }

  const runsPayload: RunsListPayload = {
    runs: [
      {
        id: 'run-boot-1',
        board: 'agent-board',
        taskId: 'agent-board-77',
        title: 'Cold Boot Runs Item',
        kind: 'worker',
        origin: 'managed',
        runner: 'acp',
        device: 'dev-laptop',
        state: 'running',
        startedAt: '2026-12-30T01:00:00Z',
        updatedAt: '2026-12-30T01:01:00Z',
        cwd: null,
        attachHint: null,
        locks: []
      }
    ],
    error: null
  }

  const activeNavText = (root: MockElement): string[] =>
    root
      .findAll((n) => n.className.split(/\s+/).includes('nav-item') && n.className.split(/\s+/).includes('active'))
      .map((n) => n.textContent)

  // 1. fleet.focusScope arrives while orca.document.get() is pending (static target 'fleet')
  {
    let resolveDoc!: (v: { content: { kind: 'text'; text: string } }) => void
    const storage: Record<string, unknown> = { requestedScope: 'fleet' }
    const ui = mountUiHarness(
      'dashboard',
      (method) => {
        if (method === 'fleet.snapshot') return snapshot
        return {}
      },
      {
        storage,
        documentGet: () =>
          new Promise((resolve) => {
            resolveDoc = resolve
          })
      }
    )
    try {
      ui.emit('fleet.focusScope', { scope: 'fleet', surface: 'dashboard' })
      await flushMicrotasks()
      assert.equal('requestedScope' in storage, false)

      resolveDoc({ content: { kind: 'text', text: '{"scope":"all"}' } })
      await flushMicrotasks()

      assert.ok(ui.doc.root.textContent.includes('Fleet Devices'), 'expected live fleet scope to survive document.get()')
      assert.ok(
        activeNavText(ui.doc.root).some((t) => t.includes('Quota & Fleet')),
        `expected Quota & Fleet nav item active, got: ${JSON.stringify(activeNavText(ui.doc.root))}`
      )
      assert.equal('requestedScope' in storage, false)
    } finally {
      ui.cleanup()
    }
  }

  // 2. fleet.focusScope arrives while orca.document.get() is pending (board target 'agent-board', stale requestedScope)
  {
    let resolveDoc!: (v: { content: { kind: 'text'; text: string } }) => void
    const storage: Record<string, unknown> = { requestedScope: 'runs' }
    const ui = mountUiHarness(
      'dashboard',
      (method, input) => {
        if (method === 'fleet.snapshot') return snapshot
        if (method === 'fleet.boardDetail' && input.board === 'agent-board') return boardDetail
        return {}
      },
      {
        storage,
        documentGet: () =>
          new Promise((resolve) => {
            resolveDoc = resolve
          })
      }
    )
    try {
      ui.emit('fleet.focusScope', { scope: 'agent-board', surface: 'dashboard' })
      await flushMicrotasks()

      resolveDoc({ content: { kind: 'text', text: '{"scope":"all"}' } })
      await flushMicrotasks()

      assert.ok(
        ui.doc.root.textContent.includes('Zoomed Board Live Focus Task'),
        'expected zoomed board detail to survive document.get()'
      )
      assert.ok(
        activeNavText(ui.doc.root).some((t) => t.includes('agent-board')),
        `expected agent-board nav item active, got: ${JSON.stringify(activeNavText(ui.doc.root))}`
      )
      assert.equal('requestedScope' in storage, false)
    } finally {
      ui.cleanup()
    }
  }

  // 3. fleet.focusScope arrives while orca.storage.get('requestedScope') is pending (resolves older value)
  {
    let resolveStorage!: (v: unknown) => void
    const storage: Record<string, unknown> = { requestedScope: 'fleet' }
    const ui = mountUiHarness(
      'dashboard',
      (method) => {
        if (method === 'fleet.snapshot') return snapshot
        return {}
      },
      {
        storage,
        documentGet: async () => ({ content: { kind: 'text', text: '{"scope":"all"}' } }),
        storageGet: () =>
          new Promise((resolve) => {
            resolveStorage = resolve
          })
      }
    )
    try {
      await flushMicrotasks()
      assert.deepEqual(ui.storageReads, ['requestedScope'])

      ui.emit('fleet.focusScope', { scope: 'asks', surface: 'dashboard' })
      await flushMicrotasks()

      // Older storage read resolves after live focusScope
      resolveStorage('fleet')
      await flushMicrotasks()

      assert.ok(
        ui.doc.root.textContent.includes('Live Asks Scope Question'),
        'expected live asks scope to survive late requestedScope resolution'
      )
      assert.ok(!ui.doc.root.textContent.includes('Fleet Devices'), 'older requestedScope must not overwrite live asks scope')
      assert.ok(
        activeNavText(ui.doc.root).some((t) => t.includes('Needs You')),
        `expected Needs You nav item active, got: ${JSON.stringify(activeNavText(ui.doc.root))}`
      )
      assert.equal('requestedScope' in storage, false)
    } finally {
      ui.cleanup()
    }
  }

  // 4. User clicks a nav scope while orca.storage.get('requestedScope') is pending (still cleans up stale requestedScope)
  {
    let resolveStorage!: (v: unknown) => void
    const storage: Record<string, unknown> = { requestedScope: 'fleet' }
    const ui = mountUiHarness(
      'dashboard',
      (method) => {
        if (method === 'fleet.snapshot') return snapshot
        return {}
      },
      {
        storage,
        documentGet: async () => ({ content: { kind: 'text', text: '{"scope":"all"}' } }),
        storageGet: () =>
          new Promise((resolve) => {
            resolveStorage = resolve
          })
      }
    )
    try {
      await flushMicrotasks()
      // Early fleet.updated renders the nav rail before storage.get resolves
      ui.emit('fleet.updated', snapshot)
      const asksBtn = ui.doc.root.findAll(
        (n) => n.className.split(/\s+/).includes('nav-item') && n.textContent.includes('Needs You')
      )[0]
      assert.ok(asksBtn, 'expected Needs You nav button after early fleet.updated')
      asksBtn.click()
      await flushMicrotasks()

      resolveStorage('fleet')
      await flushMicrotasks()

      assert.ok(ui.doc.root.textContent.includes('Live Asks Scope Question'))
      assert.ok(!ui.doc.root.textContent.includes('Fleet Devices'))
      assert.equal('requestedScope' in storage, false, 'stale requestedScope must still be cleaned up')
    } finally {
      ui.cleanup()
    }
  }

  // 5. Normal cold boot from .fleet document scope (no concurrent events) still works identically
  {
    const ui = mountUiHarness(
      'dashboard',
      (method) => {
        if (method === 'fleet.snapshot') return snapshot
        if (method === 'fleet.runs') return runsPayload
        return {}
      },
      {
        documentGet: async () => ({ content: { kind: 'text', text: '{"scope":"runs"}' } })
      }
    )
    try {
      await flushMicrotasks()
      assert.ok(ui.doc.root.textContent.includes('Cold Boot Runs Item'))
      assert.ok(
        activeNavText(ui.doc.root).some((t) => t.includes('Runs & Logs')),
        `expected Runs & Logs nav item active, got: ${JSON.stringify(activeNavText(ui.doc.root))}`
      )
    } finally {
      ui.cleanup()
    }
  }

  // 6. Normal cold boot from requestedScope (ignoring sidebar-targeted focusScope) still works identically
  {
    let resolveStorage!: (v: unknown) => void
    const storage: Record<string, unknown> = { requestedScope: 'fleet' }
    const ui = mountUiHarness(
      'dashboard',
      (method) => {
        if (method === 'fleet.snapshot') return snapshot
        return {}
      },
      {
        storage,
        documentGet: async () => ({ content: { kind: 'text', text: '{"scope":"all"}' } }),
        storageGet: () =>
          new Promise((resolve) => {
            resolveStorage = resolve
          })
      }
    )
    try {
      await flushMicrotasks()
      // Sidebar-targeted focusScope must not block dashboard requestedScope
      ui.emit('fleet.focusScope', { scope: 'asks', surface: 'sidebar' })
      resolveStorage('fleet')
      await flushMicrotasks()

      assert.ok(ui.doc.root.textContent.includes('Fleet Devices'))
      assert.equal('requestedScope' in storage, false)
      assert.deepEqual(ui.storageDeletes, ['requestedScope'])
    } finally {
      ui.cleanup()
    }
  }
})

test('settings.onDidChange cancels stale pendingFreshRefresh during reload and waits for updated settings', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'af-settings-pending-fresh-'))
  const userHomeV1 = join(tmp, 'user-v1')
  const userHomeV2 = join(tmp, 'user-v2')
  mkdirSync(userHomeV1, { recursive: true })
  mkdirSync(userHomeV2, { recursive: true })
  writeFileSync(join(userHomeV1, 'token'), 'user-token-v1\n', 'utf8')
  writeFileSync(join(userHomeV2, 'token'), 'user-token-v2\n', 'utf8')

  try {
    const settingsV1 = {
      boardBin: '/opt/board-v1',
      boardUserHome: userHomeV1,
      boardWebUrl: 'https://v1.example.test',
      pollIntervalSec: 15,
      notifyOnNewAsk: false,
      autoFollowWorkspace: false
    }
    const settingsV2 = {
      boardBin: '/opt/board-v2',
      boardUserHome: userHomeV2,
      boardWebUrl: 'https://v2.example.test',
      pollIntervalSec: 20,
      notifyOnNewAsk: false,
      autoFollowWorkspace: false
    }

    let settingsCallCount = 0
    let resolveReloadSettings!: (value: Record<string, unknown>) => void
    const reloadSettingsPromise = new Promise<Record<string, unknown>>((resolve) => {
      resolveReloadSettings = resolve
    })

    let pollCounter = 0
    const pollHistory: { pollNum: number; bin: string; aborted: boolean }[] = []
    const secretsCalls: { bin: string; boardHome?: string }[] = []

    let gate2StartedResolve!: () => void
    const gate2Started = new Promise<void>((resolve) => {
      gate2StartedResolve = resolve
    })

    const runner: CliRunner = async (bin, args, options) => {
      const cmd = args[0]
      if (cmd === 'secrets') {
        secretsCalls.push({ bin, boardHome: options.env.BOARD_HOME })
        return { stdout: '[]', stderr: '' }
      }
      if (cmd === 'runs' && !args.includes('--active')) {
        const pollNum = ++pollCounter
        const record = { pollNum, bin, aborted: false }
        pollHistory.push(record)
        if (pollNum === 2) {
          gate2StartedResolve()
          await new Promise<void>((_resolve, reject) => {
            const onAbort = () => {
              record.aborted = true
              reject(new Error('Request cancelled'))
            }
            if (options.signal?.aborted) {
              onAbort()
              return
            }
            options.signal?.addEventListener('abort', onAbort, { once: true })
          })
        }
        return { stdout: '[]', stderr: '' }
      }
      if (cmd === 'usage') return { stdout: 'null', stderr: '' }
      return { stdout: '[]', stderr: '' }
    }

    let onSettingsChange: (() => void) | null = null
    const triggerSettingsChange = (): void => {
      assert.ok(onSettingsChange, 'expected settings.onDidChange listener')
      onSettingsChange()
    }
    const posted: { event: string; payload: unknown }[] = []
    const handlers = new Map<
      string,
      (input: unknown, ctx: { signal?: AbortSignal }) => Promise<unknown>
    >()
    const fakeOrca = {
      settings: {
        get: async () => {
          settingsCallCount += 1
          if (settingsCallCount === 1) return { ...settingsV1 }
          return reloadSettingsPromise
        },
        onDidChange: (cb: () => void) => {
          onSettingsChange = cb
          return () => undefined
        }
      },
      storage: {
        get: async () => null,
        set: async () => undefined,
        delete: async () => undefined
      },
      host: {
        call: async () => ({ workspaces: [], truncated: false })
      },
      panels: {
        handle: (
          name: string,
          fn: (input: unknown, ctx: { signal?: AbortSignal }) => Promise<unknown>
        ) => {
          handlers.set(name, fn)
        },
        post: (event: string, payload: unknown) => {
          posted.push({ event, payload })
        }
      },
      commands: { register: () => undefined },
      events: { on: () => undefined },
      log: () => undefined
    }

    createWorker({ runner, home: tmp, disableTimer: true })(fakeOrca as never)

    try {
      const initial = (await handlers.get('fleet.snapshot')!({}, {})) as FleetStatePayload
      assert.equal(initial.webUrl, 'https://v1.example.test')
      assert.equal(pollCounter, 1)

      // Start poll #2 (inFlight) and queue pendingFreshRefresh behind it
      const inFlightPoll2 = handlers.get('fleet.refresh')!({}, {}) as Promise<FleetStatePayload>
      await gate2Started

      let queuedSettled = false
      const queuedFreshPromise = (
        handlers.get('fleet.refresh')!({}, {}) as Promise<FleetStatePayload>
      ).then((state) => {
        queuedSettled = true
        return state
      })

      // Trigger settings.onDidChange while poll #2 + pendingFreshRefresh are active and loadSettings() is pending
      const postedBeforeChange = posted.length
      const secretsCountBeforeChange = secretsCalls.length
      triggerSettingsChange()

      // Aborting poll #2 settles inFlightPoll2 immediately, while loadSettings() has NOT resolved yet
      await inFlightPoll2
      await new Promise((r) => setTimeout(r, 20))

      assert.equal(pollHistory[1]?.aborted, true, 'poll #2 must be aborted by settings.onDidChange')
      assert.equal(
        pollCounter,
        2,
        'queued pendingFreshRefresh must NOT start a poll with stale settings before loadSettings() resolves'
      )
      assert.equal(
        secretsCalls.length,
        secretsCountBeforeChange,
        'no secrets poll may start with stale boardUserHome during reload'
      )
      assert.equal(queuedSettled, false, 'queued fresh refresh must wait for post-reload poll')
      assert.equal(posted.length, postedBeforeChange, 'no stale fleet.updated may be posted during reload')

      // A refresh invoked mid-reload must also wait for reload, and honor caller AbortSignal cancellation
      const midReloadAbort = new AbortController()
      const abortedMidReload = handlers.get('fleet.refresh')!({}, { signal: midReloadAbort.signal })
      midReloadAbort.abort()
      await assert.rejects(
        abortedMidReload,
        (err: unknown) => err instanceof Error && err.name === 'AbortError'
      )

      let midReloadSettled = false
      const midReloadFresh = (
        handlers.get('fleet.refresh')!({}, {}) as Promise<FleetStatePayload>
      ).then((state) => {
        midReloadSettled = true
        return state
      })
      await new Promise((r) => setTimeout(r, 15))
      assert.equal(pollCounter, 2, 'mid-reload refresh must not start a poll before loadSettings() resolves')
      assert.equal(midReloadSettled, false)

      // Resolve loadSettings() with v2 settings: a single post-reload poll #3 runs with v2 settings
      resolveReloadSettings({ ...settingsV2 })
      const [queuedState, midReloadState] = await Promise.all([queuedFreshPromise, midReloadFresh])

      assert.equal(pollCounter, 3, 'exactly one post-reload poll #3 should run')
      assert.deepEqual(
        pollHistory.map((p) => p.bin),
        ['/opt/board-v1', '/opt/board-v1', '/opt/board-v2']
      )
      assert.deepEqual(
        secretsCalls.slice(secretsCountBeforeChange),
        [{ bin: '/opt/board-v2', boardHome: userHomeV2 }]
      )
      assert.equal(queuedState.webUrl, 'https://v2.example.test')
      assert.equal(midReloadState.webUrl, 'https://v2.example.test')
      assert.equal(posted.length, postedBeforeChange + 1)
      assert.equal((posted[posted.length - 1].payload as FleetStatePayload).webUrl, 'https://v2.example.test')
    } finally {
      deactivate()
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('settings.onDidChange immediately clears pollTimer, converges rapid consecutive changes on one final poll, and cleans up on deactivate', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'af-settings-timer-rapid-'))
  const g = globalThis as unknown as {
    setInterval: typeof setInterval
    clearInterval: typeof clearInterval
  }
  const realSetInterval = g.setInterval
  const realClearInterval = g.clearInterval

  interface FakeIntervalEntry {
    id: number
    fn: () => void
    ms: number
    cleared: boolean
  }
  const intervals: FakeIntervalEntry[] = []
  let nextIntervalId = 1

  g.setInterval = ((fn: () => void, ms?: number) => {
    const entry: FakeIntervalEntry = {
      id: nextIntervalId++,
      fn,
      ms: Number(ms ?? 0),
      cleared: false
    }
    intervals.push(entry)
    return entry.id as unknown as ReturnType<typeof setInterval>
  }) as typeof setInterval
  g.clearInterval = ((id: ReturnType<typeof setInterval>) => {
    const entry = intervals.find((e) => e.id === (id as unknown as number))
    if (entry) entry.cleared = true
  }) as typeof clearInterval

  try {
    const activeIntervals = () => intervals.filter((e) => !e.cleared)
    const deferredGets: ((val: Record<string, unknown>) => void)[] = []
    let settingsGetCount = 0

    const pollBins: string[] = []
    const runner: CliRunner = async (bin, args) => {
      if (args[0] === 'runs' && !args.includes('--active')) {
        pollBins.push(bin)
        return { stdout: '[]', stderr: '' }
      }
      if (args[0] === 'usage') return { stdout: 'null', stderr: '' }
      return { stdout: '[]', stderr: '' }
    }

    let onSettingsChange: (() => void) | null = null
    const triggerSettingsChange = (): void => {
      assert.ok(onSettingsChange, 'expected settings.onDidChange callback')
      onSettingsChange()
    }
    const handlers = new Map<
      string,
      (input: unknown, ctx: { signal?: AbortSignal }) => Promise<unknown>
    >()
    const fakeOrca = {
      settings: {
        get: async () => {
          settingsGetCount += 1
          if (settingsGetCount === 1) {
            return {
              boardBin: '/opt/board-v1',
              boardUserHome: join(tmp, 'missing-user'),
              boardWebUrl: 'https://v1.example.test',
              pollIntervalSec: 10,
              notifyOnNewAsk: false,
              autoFollowWorkspace: false
            }
          }
          return new Promise<Record<string, unknown>>((resolve) => {
            deferredGets.push(resolve)
          })
        },
        onDidChange: (cb: () => void) => {
          onSettingsChange = cb
          return () => undefined
        }
      },
      storage: {
        get: async () => null,
        set: async () => undefined,
        delete: async () => undefined
      },
      host: {
        call: async () => ({ workspaces: [], truncated: false })
      },
      panels: {
        handle: (
          name: string,
          fn: (input: unknown, ctx: { signal?: AbortSignal }) => Promise<unknown>
        ) => {
          handlers.set(name, fn)
        },
        post: () => undefined
      },
      commands: { register: () => undefined },
      events: { on: () => undefined },
      log: () => undefined
    }

    createWorker({ runner, home: tmp, disableTimer: false })(fakeOrca as never)

    try {
      const initial = (await handlers.get('fleet.snapshot')!({}, {})) as FleetStatePayload
      assert.equal(initial.webUrl, 'https://v1.example.test')
      await flushMicrotasks()

      assert.equal(activeIntervals().length, 1, 'initial pollTimer should be active after startup')
      assert.equal(activeIntervals()[0]?.ms, 10000)
      assert.deepEqual(pollBins, ['/opt/board-v1'])

      const firstTimerCallback = activeIntervals()[0]!.fn

      // Trigger 3 rapid consecutive settings changes
      triggerSettingsChange()
      assert.equal(activeIntervals().length, 0, 'pollTimer must be cleared immediately on settings.onDidChange')
      assert.equal(intervals[0]?.cleared, true)

      // Even if a coinciding timer tick fires while reload is pending, no stale poll may run
      firstTimerCallback()
      await flushMicrotasks()
      assert.deepEqual(pollBins, ['/opt/board-v1'], 'timer tick during reload must not poll with stale settings')

      triggerSettingsChange()
      triggerSettingsChange()
      assert.equal(deferredGets.length, 3, 'three rapid changes should issue three settings.get() calls')
      assert.equal(activeIntervals().length, 0, 'pollTimer must remain cleared across consecutive changes')

      // Resolve #2 and #1 out of order before #3 (final)
      deferredGets[1]!({
        boardBin: '/opt/board-v3',
        boardUserHome: join(tmp, 'missing-user'),
        boardWebUrl: 'https://v3.example.test',
        pollIntervalSec: 20,
        notifyOnNewAsk: false,
        autoFollowWorkspace: false
      })
      deferredGets[0]!({
        boardBin: '/opt/board-v2',
        boardUserHome: join(tmp, 'missing-user'),
        boardWebUrl: 'https://v2.example.test',
        pollIntervalSec: 12,
        notifyOnNewAsk: false,
        autoFollowWorkspace: false
      })
      await flushMicrotasks()
      await new Promise((r) => setTimeout(r, 15))

      assert.equal(activeIntervals().length, 0, 'stale loadSettings() resolutions must not restart pollTimer')
      assert.deepEqual(pollBins, ['/opt/board-v1'], 'stale loadSettings() resolutions must not trigger polls')

      // Resolve final change #3: timer restarts once with 30s interval and a single fresh poll runs with v4
      deferredGets[2]!({
        boardBin: '/opt/board-v4',
        boardUserHome: join(tmp, 'missing-user'),
        boardWebUrl: 'https://v4.example.test',
        pollIntervalSec: 30,
        notifyOnNewAsk: false,
        autoFollowWorkspace: false
      })
      for (let i = 0; i < 40 && pollBins.length < 2; i += 1) {
        await new Promise((r) => setTimeout(r, 5))
      }
      await flushMicrotasks()

      assert.equal(activeIntervals().length, 1, 'pollTimer must restart once after latest loadSettings() resolves')
      assert.equal(activeIntervals()[0]?.ms, 30000)
      assert.deepEqual(pollBins, ['/opt/board-v1', '/opt/board-v4'])
      const latest = (await handlers.get('fleet.snapshot')!({}, {})) as FleetStatePayload
      assert.equal(latest.webUrl, 'https://v4.example.test')

      // Trigger another reload and call deactivate() before loadSettings() resolves:
      // waiting refresh callers must settle cleanly and late resolution must not restart timer or poll
      triggerSettingsChange()
      assert.equal(activeIntervals().length, 0)
      assert.equal(deferredGets.length, 4)

      const waitingDuringDispose = handlers.get('fleet.refresh')!({}, {}) as Promise<FleetStatePayload>
      deactivate()
      const disposedState = await waitingDuringDispose
      assert.equal(disposedState.webUrl, 'https://v4.example.test')

      deferredGets[3]!({
        boardBin: '/opt/board-v5',
        boardUserHome: join(tmp, 'missing-user'),
        boardWebUrl: 'https://v5.example.test',
        pollIntervalSec: 45,
        notifyOnNewAsk: false,
        autoFollowWorkspace: false
      })
      await flushMicrotasks()
      assert.equal(activeIntervals().length, 0, 'late loadSettings() after deactivate must not restart pollTimer')
      assert.deepEqual(pollBins, ['/opt/board-v1', '/opt/board-v4'])
    } finally {
      deactivate()
    }
  } finally {
    g.setInterval = realSetInterval
    g.clearInterval = realClearInterval
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('bootFleetApp guards pre-snapshot render and fleet.snapshot against newer fleet.updated and active deferral', async () => {
  const baseSnap = makeUiSnapshot({ updatedAt: 1000 })
  const makeSnap = (
    updatedAt: number,
    runTitle: string,
    opts: { withAsk?: boolean; twoBoards?: boolean; boardOrder?: string[] } = {}
  ): FleetStatePayload => {
    return {
      ...baseSnap,
      updatedAt,
      boardOrder: opts.boardOrder ?? baseSnap.boardOrder,
      snapshot: {
        ...baseSnap.snapshot,
        runs: [{ ...baseSnap.snapshot.runs[0], title: runTitle }],
        asks: opts.withAsk
          ? [
              {
                id: 801,
                board: 'agent-board',
                task: 'agent-board-1',
                kind: 'decision',
                status: 'open',
                question: 'Confirm boot guard?',
                options: ['Yes', 'No'],
                agent: 'worker:1',
                createdAt: '2026-12-26T12:00:00Z',
                answer: null,
                answeredAt: null,
                answeredVia: null
              }
            ]
          : [],
        boards: opts.twoBoards
          ? [
              { ...baseSnap.snapshot.boards[0], slug: 'alpha', title: 'alpha' },
              { ...baseSnap.snapshot.boards[0], slug: 'beta', title: 'beta' }
            ]
          : baseSnap.snapshot.boards
      }
    }
  }

  // 1. Stale initial fleet.snapshot does not overwrite newer fleet.updated that arrived before snapshot resolved
  {
    let resolveSnapshot!: (payload: FleetStatePayload) => void
    const ui = mountUiHarness('dashboard', (method) => {
      if (method === 'fleet.snapshot') {
        return new Promise<FleetStatePayload>((resolve) => {
          resolveSnapshot = resolve
        })
      }
      return {}
    })
    try {
      await flushMicrotasks()
      ui.emit('fleet.updated', makeSnap(3000, 'work agent-board-1 Live Poll v3000'))
      await flushMicrotasks()
      assert.ok(ui.doc.root.textContent.includes('Live Poll v3000'))

      resolveSnapshot(makeSnap(1000, 'work agent-board-1 Stale Boot Snapshot v1000'))
      await flushMicrotasks()
      assert.ok(ui.doc.root.textContent.includes('Live Poll v3000'))
      assert.ok(!ui.doc.root.textContent.includes('Stale Boot Snapshot v1000'))
    } finally {
      ui.cleanup()
    }
  }

  // 2. Typing in an Ask input defers boot pre-snapshot render(), fleet.snapshot, and post-snapshot loadRuns until focusout
  {
    let resolveStorage!: (value: unknown) => void
    let resolveSnapshot!: (payload: FleetStatePayload) => void
    let runsRequested = 0
    const ui = mountUiHarness(
      'dashboard',
      (method) => {
        if (method === 'fleet.snapshot') {
          return new Promise<FleetStatePayload>((resolve) => {
            resolveSnapshot = resolve
          })
        }
        if (method === 'fleet.runs') {
          runsRequested += 1
          return {
            runs: [
              {
                ...baseSnap.snapshot.runs[0],
                id: 'run-deferred-boot',
                title: 'work agent-board-1 Deferred Boot Runs Item'
              }
            ],
            error: null
          } satisfies RunsListPayload
        }
        return {}
      },
      {
        documentGet: async () => ({ content: { kind: 'text', text: '{"scope":"all"}' } }),
        storageGet: () =>
          new Promise((resolve) => {
            resolveStorage = resolve
          })
      }
    )
    try {
      await flushMicrotasks()
      // Early live poll renders Ask input before storage.get / fleet.snapshot settle
      ui.emit('fleet.updated', makeSnap(1500, 'work agent-board-1 Early Live v1500', { withAsk: true }))
      const askInput = ui.doc.root
        .findAll((el) => el.tagName === 'INPUT')
        .find((el) => (el.getAttribute('placeholder') ?? '').includes('Write a reply'))
      assert.ok(askInput, 'expected Ask reply input after early fleet.updated')
      askInput.focus()
      askInput.value = 'Draft reply in progress'
      askInput.dispatchEvent('input')
      const rootBeforeBootSettle = ui.doc.root.children[0]

      // Boot storage.get resolves with requestedScope 'runs' (reaches pre-snapshot render) and requests fleet.snapshot
      resolveStorage('runs')
      await flushMicrotasks()
      assert.equal(ui.doc.root.children[0], rootBeforeBootSettle, 'pre-snapshot render() must defer while typing')
      assert.equal(ui.doc.activeElement, askInput)
      assert.equal(ui.doc.root.contains(askInput), true)

      // Initial fleet.snapshot resolves with newer data and triggers silent loadRuns
      resolveSnapshot(makeSnap(2500, 'work agent-board-1 Fresh Boot v2500', { withAsk: true }))
      await flushMicrotasks()
      assert.equal(runsRequested, 1, 'boot should still load runs silently in background')
      assert.equal(
        ui.doc.root.children[0],
        rootBeforeBootSettle,
        'fleet.snapshot and silent loadRuns must not steal focus while typing'
      )
      assert.equal(ui.doc.activeElement, askInput)
      assert.ok(!ui.doc.root.textContent.includes('Deferred Boot Runs Item'))

      // Once typing ends, deferred snapshot + runs scope render cleanly
      ui.doc.activeElement = null
      ui.doc.dispatchEvent('focusout')
      await new Promise((r) => setTimeout(r, 70))
      await flushMicrotasks()
      assert.ok(ui.doc.root.textContent.includes('Deferred Boot Runs Item'))
    } finally {
      ui.cleanup()
    }
  }

  // 3. Active board drag defers boot pre-snapshot render() and fleet.snapshot until dragend
  {
    let resolveDoc!: (value: { content: { kind: 'text'; text: string } }) => void
    let resolveSnapshot!: (payload: FleetStatePayload) => void
    const ui = mountUiHarness(
      'dashboard',
      (method) => {
        if (method === 'fleet.snapshot') {
          return new Promise<FleetStatePayload>((resolve) => {
            resolveSnapshot = resolve
          })
        }
        return {}
      },
      {
        documentGet: () =>
          new Promise((resolve) => {
            resolveDoc = resolve
          })
      }
    )
    try {
      await flushMicrotasks()
      ui.emit('fleet.updated', makeSnap(1000, 'work agent-board-1 Pre-Drag v1000', { twoBoards: true }))
      const boardButtons = ui.doc.root.findAll(
        (el) => el.tagName === 'BUTTON' && el.getAttribute('data-board-group') === 'active'
      )
      assert.equal(boardButtons.length, 2)
      const draggedBtn = boardButtons[1]!
      draggedBtn.dispatchEvent('dragstart', {
        clientY: 20,
        preventDefault: () => {},
        dataTransfer: { effectAllowed: '', dropEffect: '', setData: () => {} }
      })
      assert.ok(draggedBtn.className.includes('is-dragging'))
      const rootDuringDrag = ui.doc.root.children[0]

      resolveDoc({ content: { kind: 'text', text: '{"scope":"all"}' } })
      await flushMicrotasks()
      assert.equal(ui.doc.root.children[0], rootDuringDrag, 'pre-snapshot render() must not cancel active drag')
      assert.ok(draggedBtn.className.includes('is-dragging'))

      resolveSnapshot(makeSnap(2000, 'work agent-board-1 Post-Drag Boot v2000', { twoBoards: true }))
      await flushMicrotasks()
      assert.equal(ui.doc.root.children[0], rootDuringDrag, 'fleet.snapshot must defer while dragging')
      assert.ok(draggedBtn.className.includes('is-dragging'))
      assert.ok(!ui.doc.root.textContent.includes('Post-Drag Boot v2000'))

      ui.doc.dispatchEvent('dragend')
      await flushMicrotasks()
      assert.ok(ui.doc.root.textContent.includes('Post-Drag Boot v2000'))
    } finally {
      ui.cleanup()
    }
  }

  // 4. Primary pointer press defers boot pre-snapshot render() and fleet.snapshot until pointerup
  {
    let resolveDoc!: (value: { content: { kind: 'text'; text: string } }) => void
    let resolveSnapshot!: (payload: FleetStatePayload) => void
    const ui = mountUiHarness(
      'dashboard',
      (method) => {
        if (method === 'fleet.snapshot') {
          return new Promise<FleetStatePayload>((resolve) => {
            resolveSnapshot = resolve
          })
        }
        return {}
      },
      {
        documentGet: () =>
          new Promise((resolve) => {
            resolveDoc = resolve
          })
      }
    )
    try {
      await flushMicrotasks()
      ui.emit('fleet.updated', makeSnap(1000, 'work agent-board-1 Pre-Pointer v1000'))
      const rootDuringPress = ui.doc.root.children[0]
      ui.doc.dispatchEvent('pointerdown', { button: 0 })

      resolveDoc({ content: { kind: 'text', text: '{"scope":"all"}' } })
      await flushMicrotasks()
      assert.equal(ui.doc.root.children[0], rootDuringPress, 'pre-snapshot render() must defer during pointer press')

      resolveSnapshot(makeSnap(2000, 'work agent-board-1 Post-Pointer Boot v2000'))
      await flushMicrotasks()
      assert.equal(ui.doc.root.children[0], rootDuringPress, 'fleet.snapshot must defer during pointer press')
      assert.ok(!ui.doc.root.textContent.includes('Post-Pointer Boot v2000'))

      ui.doc.dispatchEvent('pointerup', { button: 0 })
      await new Promise((r) => setTimeout(r, 15))
      await flushMicrotasks()
      assert.ok(ui.doc.root.textContent.includes('Post-Pointer Boot v2000'))
    } finally {
      ui.cleanup()
    }
  }
})

test('pendingData queueing enforces updatedAt monotonicity across bootFleetApp, refreshCurrentView, and fleet.updated', async () => {
  const baseSnap = makeUiSnapshot({ updatedAt: 1000 })
  const makeSnap = (updatedAt: number, runTitle: string): FleetStatePayload => {
    return {
      ...baseSnap,
      updatedAt,
      snapshot: {
        ...baseSnap.snapshot,
        runs: [{ ...baseSnap.snapshot.runs[0], title: runTitle }]
      }
    }
  }

  // 1. Deferred boot fleet.snapshot and older fleet.updated cannot overwrite a newer queued pendingData
  {
    let resolveSnapshot!: (payload: FleetStatePayload) => void
    const ui = mountUiHarness('dashboard', (method) => {
      if (method === 'fleet.snapshot') {
        return new Promise<FleetStatePayload>((resolve) => {
          resolveSnapshot = resolve
        })
      }
      return {}
    })
    try {
      await flushMicrotasks()
      ui.emit('fleet.updated', makeSnap(1000, 'work agent-board-1 Live v1000'))
      const searchInput = ui.doc.getElementById('af-global-search')
      assert.ok(searchInput)
      searchInput.focus()

      // Queue newer pendingData (3000), then receive older boot snapshot (2000) and older fleet.updated (1500)
      ui.emit('fleet.updated', makeSnap(3000, 'work agent-board-1 Newer Queued v3000'))
      resolveSnapshot(makeSnap(2000, 'work agent-board-1 Stale Boot v2000'))
      await flushMicrotasks()
      ui.emit('fleet.updated', makeSnap(1500, 'work agent-board-1 Stale Event v1500'))

      ui.doc.activeElement = null
      ui.doc.dispatchEvent('focusout')
      await new Promise((r) => setTimeout(r, 70))
      await flushMicrotasks()
      assert.ok(ui.doc.root.textContent.includes('Newer Queued v3000'))
      assert.ok(!ui.doc.root.textContent.includes('Stale Boot v2000'))
      assert.ok(!ui.doc.root.textContent.includes('Stale Event v1500'))
    } finally {
      ui.cleanup()
    }
  }

  // 2. Stale fleet.refresh cannot overwrite newer pendingData or live state.data while deferring,
  //    and a newer fleet.updated during the 50ms focusout window supersedes older pendingData
  {
    const refreshResolvers: Array<(payload: FleetStatePayload) => void> = []
    const ui = mountUiHarness('dashboard', (method) => {
      if (method === 'fleet.snapshot') return makeSnap(1000, 'work agent-board-1 Initial v1000')
      if (method === 'fleet.refresh') {
        return new Promise<FleetStatePayload>((resolve) => {
          refreshResolvers.push(resolve)
        })
      }
      return {}
    })
    try {
      await flushMicrotasks()
      const findRefreshBtn = (): MockElement => {
        const btn = ui.doc.root
          .findAll((el) => el.tagName === 'BUTTON')
          .find((el) => el.textContent.trim() === '↻')
        assert.ok(btn, 'expected refresh button')
        return btn
      }

      // Trigger manual refresh, then focus search input so incoming payloads queue into pendingData
      findRefreshBtn().click()
      assert.equal(refreshResolvers.length, 1)
      const searchInput = ui.doc.getElementById('af-global-search')
      assert.ok(searchInput)
      searchInput.focus()

      // Newer fleet.updated queues v4000; slower fleet.refresh resolves with stale v2000
      ui.emit('fleet.updated', makeSnap(4000, 'work agent-board-1 Newer Poll v4000'))
      refreshResolvers[0]!(makeSnap(2000, 'work agent-board-1 Stale Refresh v2000'))
      await flushMicrotasks()

      ui.doc.activeElement = null
      ui.doc.dispatchEvent('focusout')
      await new Promise((r) => setTimeout(r, 70))
      await flushMicrotasks()
      assert.ok(ui.doc.root.textContent.includes('Newer Poll v4000'))
      assert.ok(!ui.doc.root.textContent.includes('Stale Refresh v2000'))

      // With live state.data at v4000 and pendingData null, stale refresh/event while typing must NOT queue
      findRefreshBtn().click()
      assert.equal(refreshResolvers.length, 2)
      const searchInput2 = ui.doc.getElementById('af-global-search')
      assert.ok(searchInput2)
      searchInput2.focus()

      ui.emit('fleet.updated', makeSnap(3000, 'work agent-board-1 Stale Event v3000'))
      refreshResolvers[1]!(makeSnap(3500, 'work agent-board-1 Stale Refresh v3500'))
      await flushMicrotasks()

      ui.doc.activeElement = null
      ui.doc.dispatchEvent('focusout')
      await new Promise((r) => setTimeout(r, 70))
      await flushMicrotasks()
      assert.ok(ui.doc.root.textContent.includes('Newer Poll v4000'))
      assert.ok(!ui.doc.root.textContent.includes('Stale Event v3000'))
      assert.ok(!ui.doc.root.textContent.includes('Stale Refresh v3500'))

      // Newer fleet.updated arriving during the 50ms focusout window clears obsolete pendingData
      const searchInput3 = ui.doc.getElementById('af-global-search')
      assert.ok(searchInput3)
      searchInput3.focus()
      ui.emit('fleet.updated', makeSnap(5000, 'work agent-board-1 Queued v5000'))
      ui.doc.activeElement = null
      ui.doc.dispatchEvent('focusout')
      ui.emit('fleet.updated', makeSnap(6000, 'work agent-board-1 Fresh Window v6000'))
      assert.ok(ui.doc.root.textContent.includes('Fresh Window v6000'))

      await new Promise((r) => setTimeout(r, 70))
      await flushMicrotasks()
      assert.ok(ui.doc.root.textContent.includes('Fresh Window v6000'))
      assert.ok(!ui.doc.root.textContent.includes('Queued v5000'))
    } finally {
      ui.cleanup()
    }
  }
})

test('fetchSnapshot (HTTP and CLI) retains long-running active runs beyond limit=40 in Running Now and status bar count', async () => {
  const terminalRuns = Array.from({ length: 40 }, (_, i) => ({
    id: `run-term-${String(i + 1).padStart(2, '0')}`,
    board: 'agent-board',
    task_id: `agent-board-${2000 + i}`,
    title: `verdict agent-board-${2000 + i}`,
    kind: 'verdict',
    origin: 'managed',
    runner: 'acp',
    device: 'dev-laptop',
    state: 'succeeded',
    started_at: `2026-12-30T15:${String(59 - i).padStart(2, '0')}:00Z`,
    updated_at: `2026-12-30T15:${String(59 - i).padStart(2, '0')}:30Z`
  }))
  // Also include a run that appears in both recent (older heartbeat) and active (newer heartbeat)
  const overlapRecentRun = {
    id: 'run-overlap-live',
    board: 'orca-plugins',
    task_id: 'orca-plugins-39',
    title: 'work orca-plugins-39 Merge active runs',
    kind: 'worker',
    origin: 'managed',
    runner: 'acp',
    device: 'dev-workstation',
    state: 'starting',
    started_at: '2026-12-30T15:58:00Z',
    updated_at: '2026-12-30T15:58:05Z'
  }
  const overlapActiveRun = {
    ...overlapRecentRun,
    state: 'running',
    updated_at: '2026-12-30T16:05:00Z'
  }
  const recent40 = [overlapRecentRun, ...terminalRuns.slice(0, 39)]
  const longRunningLive = {
    id: 'run-long-live',
    board: 'kb-rag',
    task_id: 'kb-rag-312',
    title: 'work kb-rag-312 Long running indexing worker',
    kind: 'worker',
    origin: 'managed',
    runner: 'acp',
    device: 'intel-mbp',
    state: 'running',
    started_at: '2026-12-30T14:54:57Z',
    updated_at: '2026-12-30T16:05:47Z'
  }
  const doingTasks = [
    {
      id: 'kb-rag-312',
      board: 'kb-rag',
      title: 'Long running indexing worker',
      status: 'doing',
      effective_priority: 'p2',
      updated_at: '2026-12-30T14:54:57Z'
    },
    {
      id: 'orca-plugins-39',
      board: 'orca-plugins',
      title: 'Merge active runs',
      status: 'doing',
      effective_priority: 'p2',
      updated_at: '2026-12-30T15:58:00Z'
    }
  ]
  const boards = [
    {
      slug: 'kb-rag',
      title: 'kb-rag',
      status: 'active',
      autopilot: true,
      parallel_tasks: 2,
      open_asks: 0,
      repos: ['github.com/knowledge-base-rag/kb-rag'],
      counts: { open: 1, doing: 1, review: 0, blocked: 0, done: 10, ready: 0, ready_auto: 0 }
    },
    {
      slug: 'orca-plugins',
      title: 'orca-plugins',
      status: 'active',
      autopilot: true,
      parallel_tasks: 2,
      open_asks: 0,
      repos: ['github.com/syz51/orca-plugins'],
      counts: { open: 1, doing: 1, review: 0, blocked: 0, done: 10, ready: 0, ready_auto: 0 }
    }
  ]

  const assertActiveRetention = (snap: Awaited<ReturnType<BoardClient['fetchSnapshot']>>) => {
    assert.equal(snap.runs.length, 41)
    assert.equal(
      snap.runs.filter((r) => r.id === 'run-overlap-live').length,
      1,
      'overlapping active run must be deduplicated'
    )
    assert.equal(
      snap.runs.find((r) => r.id === 'run-overlap-live')?.state,
      'running',
      'fresher timestamp on active run should replace older recent copy'
    )

    const part = partitionFleetWork(snap.runs, snap.activeTasks)
    assert.deepEqual(
      part.liveItems.map((item) => item.run.id),
      ['run-overlap-live', 'run-long-live']
    )
    assert.equal(
      part.waitingTasks.length,
      0,
      'doing tasks with active workers must not fall into Waiting / Claimed · no active worker'
    )

    const bar = computeStatusBar(snap, null, Date.parse('2026-12-30T16:06:00Z'))
    assert.equal(bar.fleet.text, '2 active')
    assert.ok(bar.fleet.tooltip.includes('2 active runs'))
  }

  // 1. HTTP path
  const seenHttpUrls: string[] = []
  const httpClient = new BoardClient(defaultCliRunner, '/nonexistent-home', {
    httpConfig: { baseUrl: 'http://127.0.0.1:4321', token: 'tok', quotaProvider: 'antigravity' },
    httpGet: async (url) => {
      seenHttpUrls.push(url)
      if (url.endsWith('/v1/runs?limit=40')) return recent40
      if (url.endsWith(`/v1/runs?active=true&limit=${ACTIVE_RUNS_LIMIT}`)) {
        return [overlapActiveRun, longRunningLive]
      }
      if (url.endsWith('/v1/asks?status=open&limit=40')) return []
      if (url.endsWith('/v1/boards')) return boards
      if (url.endsWith('/v1/tasks?status=doing,review&limit=40')) return doingTasks
      return []
    }
  })
  const httpSnap = await httpClient.fetchSnapshot('/usr/local/bin/board')
  assert.ok(seenHttpUrls.includes('http://127.0.0.1:4321/v1/runs?limit=40'))
  assert.ok(seenHttpUrls.includes(`http://127.0.0.1:4321/v1/runs?active=true&limit=${ACTIVE_RUNS_LIMIT}`))
  assertActiveRetention(httpSnap)

  // 2. CLI path
  const seenCliArgs: string[][] = []
  const cliClient = new BoardClient(
    async (_bin, args) => {
      seenCliArgs.push(args)
      if (args[0] === 'runs' && args.includes('--active')) {
        return { stdout: JSON.stringify([overlapActiveRun, longRunningLive]), stderr: '' }
      }
      if (args[0] === 'runs') {
        return { stdout: JSON.stringify(recent40), stderr: '' }
      }
      if (args[0] === 'boards') return { stdout: JSON.stringify(boards), stderr: '' }
      if (args[0] === 'ls') return { stdout: JSON.stringify(doingTasks), stderr: '' }
      if (args[0] === 'usage') return { stdout: 'null', stderr: '' }
      return { stdout: '[]', stderr: '' }
    },
    '/nonexistent-home',
    { httpConfig: null }
  )
  const cliSnap = await cliClient.fetchSnapshot('/usr/local/bin/board')
  assert.ok(seenCliArgs.some((a) => a.join(' ') === 'runs --limit 40 --json'))
  assert.ok(seenCliArgs.some((a) => a.join(' ') === `runs --active --limit ${ACTIVE_RUNS_LIMIT} --json`))
  assertActiveRetention(cliSnap)

  // 3. mergeRuns keeps terminal state from recent when recent has newer updatedAt than stale active
  const mergedStaleActive = mergeRuns(
    parseRuns([
      {
        id: 'run-raced',
        state: 'succeeded',
        started_at: '2026-12-30T15:00:00Z',
        updated_at: '2026-12-30T16:00:05Z'
      }
    ]),
    parseRuns([
      {
        id: 'run-raced',
        state: 'running',
        started_at: '2026-12-30T15:00:00Z',
        updated_at: '2026-12-30T16:00:00Z'
      }
    ])
  )
  assert.equal(mergedStaleActive.length, 1)
  assert.equal(mergedStaleActive[0]?.state, 'succeeded')
})

test('fetchRuns (HTTP and CLI) merges active runs with matching filters and degrades gracefully if active query fails', async () => {
  const recentOnly = [
    {
      id: 'run-recent-1',
      board: 'kb-rag',
      task_id: 'kb-rag-300',
      title: 'verdict kb-rag-300',
      kind: 'verdict',
      state: 'succeeded',
      started_at: '2026-12-30T16:00:00Z'
    }
  ]
  const olderActive = [
    {
      id: 'run-old-active',
      board: 'kb-rag',
      task_id: 'kb-rag-300',
      title: 'work kb-rag-300',
      kind: 'worker',
      state: 'running',
      started_at: '2026-12-30T14:00:00Z'
    }
  ]

  // HTTP path: merges active runs with matching board/task filters
  const httpUrls: URL[] = []
  const httpClient = new BoardClient(defaultCliRunner, '/nonexistent-home', {
    httpConfig: { baseUrl: 'http://127.0.0.1:4321', token: 'tok', quotaProvider: 'antigravity' },
    httpGet: async (url) => {
      const parsed = new URL(url)
      httpUrls.push(parsed)
      return parsed.searchParams.get('active') === 'true' ? olderActive : recentOnly
    }
  })
  const httpRuns = await httpClient.fetchRuns('/usr/local/bin/board', {
    board: 'kb-rag',
    taskId: 'kb-rag-300',
    limit: 20
  })
  assert.deepEqual(
    httpRuns.map((r) => r.id),
    ['run-recent-1', 'run-old-active']
  )
  assert.equal(httpUrls.length, 2)
  assert.equal(httpUrls[0].searchParams.get('limit'), '20')
  assert.equal(httpUrls[0].searchParams.get('active'), null)
  assert.equal(httpUrls[1].searchParams.get('active'), 'true')
  assert.equal(httpUrls[1].searchParams.get('limit'), String(ACTIVE_RUNS_LIMIT))
  assert.equal(httpUrls[1].searchParams.get('board'), 'kb-rag')
  assert.equal(httpUrls[1].searchParams.get('task'), 'kb-rag-300')

  // HTTP path: optional active=true failure does not fail fetchRuns
  const degradedHttpClient = new BoardClient(defaultCliRunner, '/nonexistent-home', {
    httpConfig: { baseUrl: 'http://127.0.0.1:4321', token: 'tok', quotaProvider: 'antigravity' },
    httpGet: async (url) => {
      if (url.includes('active=true')) throw new BoardHttpError('bad request', 'http', 400)
      return recentOnly
    }
  })
  const degradedRuns = await degradedHttpClient.fetchRuns('/usr/local/bin/board', { board: 'kb-rag' })
  assert.deepEqual(
    degradedRuns.map((r) => r.id),
    ['run-recent-1']
  )

  // CLI path: merges active runs with matching flags
  const cliArgs: string[][] = []
  const cliClient = new BoardClient(
    async (_bin, args) => {
      cliArgs.push(args)
      return { stdout: JSON.stringify(args.includes('--active') ? olderActive : recentOnly), stderr: '' }
    },
    '/nonexistent-home',
    { httpConfig: null }
  )
  const cliRuns = await cliClient.fetchRuns('/usr/local/bin/board', {
    board: 'kb-rag',
    taskId: 'kb-rag-300',
    limit: 20
  })
  assert.deepEqual(
    cliRuns.map((r) => r.id),
    ['run-recent-1', 'run-old-active']
  )
  assert.ok(cliArgs.some((a) => a.join(' ') === 'runs --limit 20 --board kb-rag --task kb-rag-300 --json'))
  assert.ok(
    cliArgs.some(
      (a) => a.join(' ') === `runs --active --limit ${ACTIVE_RUNS_LIMIT} --board kb-rag --task kb-rag-300 --json`
    )
  )
})

test('fetchRunLogs defaults to 200 events across BoardClient (HTTP/CLI), worker RPC, and UI drawer', async () => {
  assert.equal(DEFAULT_RUN_LOGS_LIMIT, 200)

  // 1. BoardClient HTTP default limit = 200
  const seenHttpUrls: URL[] = []
  const httpClient = new BoardClient(defaultCliRunner, '/nonexistent-home', {
    httpConfig: { baseUrl: 'http://127.0.0.1:4321', token: 'tok', quotaProvider: 'antigravity' },
    httpGet: async (url) => {
      seenHttpUrls.push(new URL(url))
      return [
        { seq: 579, run_id: 'run-tail', kind: 'tool', at: '2026-12-30T16:01:14Z', summary: 'latest' }
      ]
    }
  })
  const httpEvents = await httpClient.fetchRunLogs('/usr/local/bin/board', 'run-tail')
  assert.equal(httpEvents[0]?.seq, 579)
  assert.equal(seenHttpUrls[0]?.pathname, '/v1/runs/run-tail/events')
  assert.equal(seenHttpUrls[0]?.searchParams.get('limit'), '200')

  // 2. BoardClient CLI default limit = 200
  const seenCliArgs: string[][] = []
  const cliClient = new BoardClient(
    async (_bin, args) => {
      seenCliArgs.push(args)
      return {
        stdout: JSON.stringify([
          { seq: 579, run_id: 'run-tail', kind: 'tool', at: '2026-12-30T16:01:14Z', summary: 'latest' }
        ]),
        stderr: ''
      }
    },
    '/nonexistent-home',
    { httpConfig: null }
  )
  const cliEvents = await cliClient.fetchRunLogs('/usr/local/bin/board', 'run-tail')
  assert.equal(cliEvents[0]?.seq, 579)
  assert.equal(seenCliArgs[0]?.join(' '), 'logs run-tail --limit 200 --json')

  // 3. Worker fleet.runLogs handler default limit = 200 when omitted
  const tmp = mkdtempSync(join(tmpdir(), 'af-runlogs-200-'))
  try {
    const workerCalls: string[][] = []
    const worker = await mountWorker(
      {
        default: createWorker({
          runner: async (_bin, args) => {
            workerCalls.push(args)
            if (args[0] === 'logs') {
              return {
                stdout: JSON.stringify([
                  { seq: 579, run_id: 'run-tail', kind: 'tool', at: '2026-12-30T16:01:14Z', summary: 'latest' }
                ]),
                stderr: ''
              }
            }
            if (args[0] === 'usage') return { stdout: 'null', stderr: '' }
            return { stdout: '[]', stderr: '' }
          },
          home: tmp,
          disableTimer: true
        })
      },
      {
        host: mockHost({
          results: {
            'workspace.readContext': null,
            'workspace.list': { workspaces: [], truncated: false },
            'statusBar.update': { ok: true }
          }
        })
      }
    )
    try {
      const res = (await worker.request('fleet.runLogs', { runId: 'run-tail' })) as RunLogsPayload
      assert.equal(res.error, null)
      assert.equal(res.events[0]?.seq, 579)
      assert.ok(workerCalls.some((a) => a.join(' ') === 'logs run-tail --limit 200 --json'))
    } finally {
      await worker.deactivate()
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }

  // 4. UI Run Logs drawer requests limit=200
  const runLogRequests: { runId?: string; limit?: number }[] = []
  const ui = mountUiHarness('dashboard', (method, input) => {
    if (method === 'fleet.snapshot') return makeUiSnapshot({ updatedAt: 1000 })
    if (method === 'fleet.runs') return { runs: [], error: null } satisfies RunsListPayload
    if (method === 'fleet.runLogs') {
      runLogRequests.push(input as { runId?: string; limit?: number })
      return {
        runId: 'run-1',
        events: [
          {
            seq: 579,
            runId: 'run-1',
            kind: 'tool',
            at: '2026-12-30T16:01:14Z',
            summary: 'live tail event',
            meta: {}
          }
        ],
        error: null
      } satisfies RunLogsPayload
    }
    return {}
  })
  try {
    await flushMicrotasks()
    const logsBtn = ui.doc.root
      .findAll((el) => el.tagName === 'BUTTON')
      .find((el) => el.textContent.trim() === 'Logs')
    assert.ok(logsBtn, 'expected Logs button on live run card')
    logsBtn.click()
    await flushMicrotasks()
    assert.equal(runLogRequests.length, 1)
    assert.equal(runLogRequests[0]?.runId, 'run-1')
    assert.equal(runLogRequests[0]?.limit, 200)
    assert.ok(ui.doc.root.textContent.includes('live tail event'))
  } finally {
    ui.cleanup()
  }
})

test('parseBoards sorts active < paused < closed and board reorder helpers strictly isolate paused from closed', () => {
  const boards = parseBoards([
    { slug: 'closed-b', status: 'closed', counts: { doing: 3, review: 0 } },
    { slug: 'paused-b', status: 'paused', counts: { doing: 0, review: 0 } },
    { slug: 'active-b', status: 'active', counts: { doing: 0, review: 0 } },
    { slug: 'closed-a', status: 'closed', counts: { doing: 0, review: 0 } },
    { slug: 'paused-a', status: 'paused', counts: { doing: 1, review: 0 } },
    { slug: 'active-a', status: 'active', counts: { doing: 2, review: 0 } }
  ])

  assert.deepEqual(
    boards.map((b) => `${b.slug}:${b.status}`),
    [
      'active-a:active',
      'active-b:active',
      'paused-a:paused',
      'paused-b:paused',
      'closed-b:closed',
      'closed-a:closed'
    ]
  )

  // Reordering paused boards ignores closed boards completely
  const reorderedPaused = reorderBoardGroup(
    boards,
    ['active-b', 'active-a'],
    'paused',
    'paused-b',
    'paused-a',
    'before'
  )
  assert.deepEqual(reorderedPaused, ['active-b', 'active-a', 'paused-b', 'paused-a'])

  // Closed boards cannot be dragged into or within the paused group
  assert.equal(
    reorderBoardGroup(boards, reorderedPaused!, 'paused', 'closed-a', 'paused-a', 'before'),
    null
  )
  assert.equal(
    reorderBoardGroup(boards, reorderedPaused!, 'paused', 'paused-a', 'closed-a', 'after'),
    null
  )
  assert.equal(
    reorderBoardGroup(boards, reorderedPaused!, 'paused', 'closed-a', 'closed-b', 'before'),
    null
  )

  // Keyboard move in paused group stops at the paused boundary (does not cross into closed)
  assert.equal(moveBoardInGroup(boards, reorderedPaused!, 'paused', 'paused-a', 1), null)
  assert.equal(moveBoardInGroup(boards, reorderedPaused!, 'paused', 'closed-b', -1), null)
  assert.deepEqual(moveBoardInGroup(boards, reorderedPaused!, 'paused', 'paused-a', -1), [
    'active-b',
    'active-a',
    'paused-a',
    'paused-b'
  ])
})

test('dashboard and sidebar render closed boards separately from paused, show Closed badge in Board Zoom, and hide Pause/Resume on closed boards', async () => {
  const makeBoard = (slug: string, status: 'active' | 'paused' | 'closed') => ({
    slug,
    title: slug,
    goal: '',
    kind: 'project',
    status,
    autopilot: true,
    parallelTasks: 2,
    usageStopAt: 90,
    deployMode: 'manual',
    goalReviewEverySecs: null,
    homeDevices: [],
    openAsks: 0,
    repos: [],
    counts: { open: 1, doing: 0, review: 0, blocked: 0, done: 2, dropped: 0, ready: 1, readyAuto: 1 }
  })

  const payload = makeUiSnapshot({
    updatedAt: 1000,
    boardOrder: ['paused-2', 'paused-1'],
    snapshot: {
      ...makeUiSnapshot().snapshot,
      boards: [
        makeBoard('alpha', 'active'),
        makeBoard('paused-1', 'paused'),
        makeBoard('paused-2', 'paused'),
        makeBoard('closed-1', 'closed'),
        makeBoard('closed-2', 'closed')
      ]
    }
  })

  const toggleCalls: { board: string; pause: boolean }[] = []
  const dash = mountUiHarness('dashboard', (method, input) => {
    if (method === 'fleet.snapshot') return payload
    if (method === 'fleet.boardDetail') {
      return {
        board: String(input.board ?? ''),
        tasks: [],
        iceboxTasks: [],
        recentDone: [],
        recentDropped: [],
        error: null
      } satisfies BoardDetailPayload
    }
    if (method === 'fleet.togglePause') {
      toggleCalls.push(input as { board: string; pause: boolean })
      return { ok: true, message: 'ok' } satisfies ActionResult
    }
    return {}
  })

  try {
    await flushMicrotasks()

    const detailsGroups = dash.doc.root.findAll((el) => el.tagName === 'DETAILS')
    const pausedGroup = detailsGroups.find((el) => el.textContent.includes('Paused (2)'))
    const closedGroup = detailsGroups.find((el) => el.textContent.includes('Closed (2)'))
    assert.ok(pausedGroup, 'expected Paused (2) rail group')
    assert.ok(closedGroup, 'expected Closed (2) rail group')
    assert.ok(!pausedGroup.textContent.includes('closed-1'), 'closed boards must not be inside Paused group')
    assert.ok(closedGroup.textContent.includes('closed-1'))
    assert.ok(closedGroup.textContent.includes('closed-2'))
    assert.equal(closedGroup.getAttribute('open'), null, 'Closed group starts collapsed')

    // Closed rail items are non-draggable and not part of active/paused drag groups
    const closedNavBtns = closedGroup.findAll((el) => el.tagName === 'BUTTON')
    assert.equal(closedNavBtns.length, 2)
    assert.ok(closedNavBtns.every((el) => el.getAttribute('draggable') === null))
    assert.ok(closedNavBtns.every((el) => el.getAttribute('data-board-group') === null))

    // Filtering by a closed board auto-expands Closed (1)
    const filterInput = dash.doc.getElementById('af-board-filter')
    assert.ok(filterInput)
    filterInput.value = 'closed-2'
    filterInput.dispatchEvent('input', { isComposing: false })
    const filteredClosedGroup = dash.doc.root
      .findAll((el) => el.tagName === 'DETAILS')
      .find((el) => el.textContent.includes('Closed (1)'))
    assert.ok(filteredClosedGroup, 'expected Closed (1) while filtering for closed-2')
    assert.equal(filteredClosedGroup.getAttribute('open'), '')

    filterInput.value = ''
    filterInput.dispatchEvent('input', { isComposing: false })

    // Zooming into a closed board shows Closed tag (not Paused), auto-expands Closed group, and hides Pause/Resume button
    const closed1Btn = dash.doc.root.findAll(
      (el) => el.tagName === 'BUTTON' && el.getAttribute('data-board-slug') === 'closed-1'
    )[0]
    assert.ok(closed1Btn)
    closed1Btn.click()
    await flushMicrotasks()

    const zoomedClosedGroup = dash.doc.root
      .findAll((el) => el.tagName === 'DETAILS')
      .find((el) => el.textContent.includes('Closed (2)'))
    assert.ok(zoomedClosedGroup)
    assert.equal(zoomedClosedGroup.getAttribute('open'), '', 'Closed group expands when viewing a closed board')

    const topbar = dash.doc.root.findAll((el) => el.tagName === 'HEADER')[0]
    assert.ok(topbar)
    const topbarTags = topbar.findAll((el) => el.className.includes('tag')).map((el) => el.textContent.trim())
    assert.ok(topbarTags.includes('Closed'), `expected Closed tag in topbar, got ${JSON.stringify(topbarTags)}`)
    assert.ok(!topbarTags.includes('Paused'), `closed board must not show Paused tag, got ${JSON.stringify(topbarTags)}`)
    const topbarButtons = topbar.findAll((el) => el.tagName === 'BUTTON').map((el) => el.textContent.trim())
    assert.ok(topbarButtons.includes('Open Workspace'))
    assert.ok(!topbarButtons.includes('Pause'), 'closed board zoom must not render Pause button')
    assert.ok(!topbarButtons.includes('Resume'), 'closed board zoom must not render Resume button')

    // Zooming into a paused board shows Paused tag and renders Resume button
    const paused1Btn = dash.doc.root.findAll(
      (el) => el.tagName === 'BUTTON' && el.getAttribute('data-board-slug') === 'paused-1'
    )[0]
    assert.ok(paused1Btn)
    paused1Btn.click()
    await flushMicrotasks()

    const pausedTopbar = dash.doc.root.findAll((el) => el.tagName === 'HEADER')[0]
    const pausedTopbarTags = pausedTopbar
      .findAll((el) => el.className.includes('tag'))
      .map((el) => el.textContent.trim())
    assert.ok(pausedTopbarTags.includes('Paused'))
    const resumeBtn = pausedTopbar
      .findAll((el) => el.tagName === 'BUTTON')
      .find((el) => el.textContent.trim() === 'Resume')
    assert.ok(resumeBtn, 'paused board zoom must render Resume button')

    // Search All dropdown orders active -> paused (custom order) -> closed
    const searchBtn = dash.doc.root
      .findAll((el) => el.tagName === 'BUTTON')
      .find((el) => el.textContent.includes('Search All'))
    assert.ok(searchBtn)
    searchBtn.click()
    const optionValues = dash.doc.root
      .findAll((el) => el.tagName === 'OPTION')
      .map((el) => el.getAttribute('value'))
    assert.deepEqual(optionValues, ['', 'alpha', 'paused-2', 'paused-1', 'closed-1', 'closed-2'])
  } finally {
    dash.cleanup()
  }

  // Sidebar Boards tab and Sidebar Board Zoom
  const sb = mountUiHarness('sidebar', (method, input) => {
    if (method === 'fleet.snapshot') return payload
    if (method === 'fleet.boardDetail') {
      return {
        board: String(input.board ?? ''),
        tasks: [],
        iceboxTasks: [],
        recentDone: [],
        recentDropped: [],
        error: null
      } satisfies BoardDetailPayload
    }
    return {}
  })

  try {
    await flushMicrotasks()
    const boardsTab = sb.doc.root
      .findAll((el) => el.tagName === 'BUTTON')
      .find((el) => el.textContent.trim() === 'Boards')
    assert.ok(boardsTab)
    boardsTab.click()

    const sbDetails = sb.doc.root.findAll((el) => el.tagName === 'DETAILS')
    const sbPaused = sbDetails.find((el) => el.textContent.includes('Paused (2)'))
    const sbClosed = sbDetails.find((el) => el.textContent.includes('Closed (2)'))
    assert.ok(sbPaused, 'expected Paused (2) in Sidebar Boards')
    assert.ok(sbClosed, 'expected Closed (2) in Sidebar Boards')
    assert.ok(!sbPaused.textContent.includes('closed-1'))

    // Paused rows keep Resume buttons; closed rows have NO Pause/Resume buttons and are non-draggable
    const pausedRowBtns = sbPaused.findAll((el) => el.tagName === 'BUTTON').map((el) => el.textContent.trim())
    assert.deepEqual(pausedRowBtns, ['Resume', 'Resume'])

    const closedRows = sbClosed.findAll((el) => el.getAttribute('data-board-status') === 'closed')
    assert.equal(closedRows.length, 2)
    assert.ok(closedRows.every((el) => el.getAttribute('draggable') === null))
    assert.equal(sbClosed.findAll((el) => el.tagName === 'BUTTON').length, 0)

    // Clicking a closed board in Sidebar opens Board Zoom with Closed tag (not Paused)
    closedRows[0].click()
    await flushMicrotasks()
    const sbHeader = sb.doc.root.findAll((el) => el.className.includes('sb-header'))[0]
    assert.ok(sbHeader)
    const sbHeaderTags = sbHeader.findAll((el) => el.className.includes('tag')).map((el) => el.textContent.trim())
    assert.ok(sbHeaderTags.includes('Closed'))
    assert.ok(!sbHeaderTags.includes('Paused'))
  } finally {
    sb.cleanup()
  }
})

test('fleet.togglePause rejects closed boards and no-op pause/resume responses excluding the requested board', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'af-toggle-closed-'))
  try {
    let externalStatus = 'paused'
    let resumeResponse: unknown = []
    let pauseResponse: unknown = []
    const cliCalls: string[][] = []

    const runner: CliRunner = async (_bin, args) => {
      cliCalls.push(args)
      const cmd = args[0]
      if (cmd === 'boards') {
        return {
          stdout: JSON.stringify([
            {
              slug: 'known-closed',
              title: 'known-closed',
              status: 'closed',
              autopilot: false,
              parallel_tasks: 1,
              open_asks: 0,
              repos: [],
              counts: { open: 0, doing: 0, review: 0, blocked: 0, done: 5, ready: 0, ready_auto: 0 }
            },
            {
              slug: 'external-close',
              title: 'external-close',
              status: externalStatus,
              autopilot: false,
              parallel_tasks: 1,
              open_asks: 0,
              repos: [],
              counts: { open: 0, doing: 0, review: 0, blocked: 0, done: 1, ready: 0, ready_auto: 0 }
            },
            {
              slug: 'dotfiles',
              title: 'dotfiles',
              status: 'active',
              autopilot: true,
              parallel_tasks: 1,
              open_asks: 0,
              repos: [],
              counts: { open: 1, doing: 0, review: 0, blocked: 0, done: 1, ready: 1, ready_auto: 1 }
            }
          ]),
          stderr: ''
        }
      }
      if (cmd === 'resume') {
        return { stdout: JSON.stringify(resumeResponse), stderr: '' }
      }
      if (cmd === 'pause') {
        return { stdout: JSON.stringify(pauseResponse), stderr: '' }
      }
      if (cmd === 'usage') return { stdout: 'null', stderr: '' }
      return { stdout: '[]', stderr: '' }
    }

    const host = mockHost({
      results: {
        'workspace.readContext': null,
        'workspace.list': { workspaces: [], truncated: false },
        'statusBar.update': { ok: true }
      }
    })

    const worker = await mountWorker(
      { default: createWorker({ runner, home: tmp, disableTimer: true }) },
      { host }
    )

    try {
      // Populate latest snapshot with known-closed (closed), external-close (paused), dotfiles (active)
      const initial = (await worker.request('fleet.snapshot', { force: true })) as FleetStatePayload
      assert.equal(initial.snapshot.boards.find((b) => b.slug === 'known-closed')?.status, 'closed')

      // 1. Known closed board is rejected before invoking CLI
      cliCalls.length = 0
      const closedResumeRes = (await worker.request('fleet.togglePause', {
        board: 'known-closed',
        pause: false
      })) as ActionResult
      assert.equal(closedResumeRes.ok, false)
      assert.match(closedResumeRes.message, /known-closed is closed/i)
      assert.match(closedResumeRes.message, /--status active/i)
      assert.equal(
        cliCalls.filter((a) => a[0] === 'resume' || a[0] === 'pause').length,
        0,
        'must not invoke board resume/pause CLI for a board known to be closed'
      )

      const closedPauseRes = (await worker.request('fleet.togglePause', {
        board: 'known-closed',
        pause: true
      })) as ActionResult
      assert.equal(closedPauseRes.ok, false)
      assert.match(closedPauseRes.message, /known-closed is closed/i)

      // 2. Board closed externally after stale snapshot: board resume returns [] -> refreshes and returns closed error
      externalStatus = 'closed'
      resumeResponse = []
      const staleClosedRes = (await worker.request('fleet.togglePause', {
        board: 'external-close',
        pause: false
      })) as ActionResult
      assert.equal(staleClosedRes.ok, false)
      assert.match(staleClosedRes.message, /external-close is closed/i)

      // 3. CLI returns array excluding requested board (e.g. another board or empty) -> ok: false
      pauseResponse = [{ slug: 'other-board', status: 'paused' }]
      const excludedPauseRes = (await worker.request('fleet.togglePause', {
        board: 'dotfiles',
        pause: true
      })) as ActionResult
      assert.equal(excludedPauseRes.ok, false)
      assert.match(excludedPauseRes.message, /dotfiles was not paused/i)

      resumeResponse = []
      const emptyResumeRes = (await worker.request('fleet.togglePause', {
        board: 'dotfiles',
        pause: false
      })) as ActionResult
      assert.equal(emptyResumeRes.ok, false)
      assert.match(emptyResumeRes.message, /dotfiles was not resumed/i)

      // 4. String-array response containing the board succeeds cleanly
      pauseResponse = ['dotfiles']
      const okStringRes = (await worker.request('fleet.togglePause', {
        board: 'dotfiles',
        pause: true
      })) as ActionResult
      assert.equal(okStringRes.ok, true)
      assert.equal(okStringRes.message, 'Paused dotfiles')
    } finally {
      await worker.deactivate()
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('resolveBoardActiveTasks prevents stale resurrection and merges truncated snapshots without dropping tasks', () => {
  const makeBoard = (doing: number, review: number) => ({
    slug: 'agent-board',
    counts: { open: 2, doing, review, blocked: 0, done: 5, dropped: 0, ready: 1, readyAuto: 1 }
  })

  const snapDoingFresh = {
    ...makeUiTask('agent-board-10', 'Fresh title from snapshot', 'agent-board'),
    status: 'doing',
    updatedAt: '2026-12-30T12:05:00Z'
  }
  const detailDoingStale = {
    ...makeUiTask('agent-board-10', 'Stale title from boardDetail', 'agent-board'),
    status: 'doing',
    updatedAt: '2026-12-30T12:00:00Z'
  }
  const detailReviewTruncated = {
    ...makeUiTask('agent-board-11', 'Truncated review task', 'agent-board'),
    status: 'review',
    prUrl: 'https://github.com/syz51/agent-board/pull/701',
    updatedAt: '2026-12-30T12:02:00Z'
  }
  const detailDoingTruncated = {
    ...makeUiTask('agent-board-12', 'Truncated doing task', 'agent-board'),
    status: 'doing',
    updatedAt: '2026-12-30T12:01:00Z'
  }
  const detailOpenTask = {
    ...makeUiTask('agent-board-13', 'Open queue task', 'agent-board'),
    status: 'open'
  }
  const otherBoardDoing = {
    ...makeUiTask('dotfiles-99', 'Other board doing task', 'dotfiles'),
    status: 'doing'
  }

  // 1. Stale resurrection guard: counts.doing + counts.review === 0 always returns []
  assert.deepEqual(
    resolveBoardActiveTasks(
      makeBoard(0, 0),
      [otherBoardDoing],
      [detailDoingStale, detailReviewTruncated, detailOpenTask],
      false
    ),
    []
  )

  // 2. Snapshot already satisfies expected count: prefer snapBoardActive and do not resurrect extra stale detail tasks
  const fullSnap = resolveBoardActiveTasks(
    makeBoard(1, 0),
    [snapDoingFresh, otherBoardDoing],
    [detailDoingStale, detailReviewTruncated],
    false
  )
  assert.deepEqual(
    fullSnap.map((t) => [t.id, t.title]),
    [['agent-board-10', 'Fresh title from snapshot']]
  )

  // 3. Truncated snapshot (1 of 3 active tasks present): merge with detailActive, dedupe by ID preferring snapshot
  const mergedTruncated = resolveBoardActiveTasks(
    makeBoard(2, 1),
    [snapDoingFresh, otherBoardDoing],
    [detailDoingStale, detailReviewTruncated, detailDoingTruncated, detailOpenTask, otherBoardDoing],
    false
  )
  assert.deepEqual(
    mergedTruncated.map((t) => [t.id, t.title]),
    [
      ['agent-board-10', 'Fresh title from snapshot'],
      ['agent-board-11', 'Truncated review task'],
      ['agent-board-12', 'Truncated doing task']
    ]
  )

  // 4. Empty snapBoardActive (e.g. failed optional activeTasks fetch or other boards filled limit=40) with positive counts
  const mergedFromDetailOnly = resolveBoardActiveTasks(
    makeBoard(1, 1),
    [otherBoardDoing],
    [detailDoingStale, detailReviewTruncated, detailOpenTask],
    false
  )
  assert.deepEqual(
    mergedFromDetailOnly.map((t) => t.id),
    ['agent-board-10', 'agent-board-11']
  )

  // 5. When detail has an error or is missing, keep available snapBoardActive without merging errored detailTasks
  assert.deepEqual(
    resolveBoardActiveTasks(
      makeBoard(2, 1),
      [snapDoingFresh],
      [detailDoingStale, detailReviewTruncated],
      true
    ).map((t) => t.id),
    ['agent-board-10']
  )
  assert.deepEqual(
    resolveBoardActiveTasks(makeBoard(2, 1), [snapDoingFresh], undefined, false).map((t) => t.id),
    ['agent-board-10']
  )
})

test('Board Zoom renders merged truncated active tasks and clears Active Now without stale resurrection on fleet.updated', async () => {
  const snapSharedTask = {
    ...makeUiTask('agent-board-20', 'Shared task (fresh snapshot)', 'agent-board'),
    status: 'review',
    prUrl: 'https://github.com/syz51/agent-board/pull/820',
    updatedAt: '2026-12-30T12:10:00Z'
  }
  const detailSharedTaskStale = {
    ...makeUiTask('agent-board-20', 'Shared task (older detail)', 'agent-board'),
    status: 'doing',
    prUrl: null,
    updatedAt: '2026-12-30T12:00:00Z'
  }
  const detailTruncatedReview = {
    ...makeUiTask('agent-board-21', 'Truncated review task', 'agent-board'),
    status: 'review',
    prUrl: 'https://github.com/syz51/agent-board/pull/821',
    updatedAt: '2026-12-30T12:05:00Z'
  }
  const detailTruncatedDoing = {
    ...makeUiTask('agent-board-22', 'Truncated doing task', 'agent-board'),
    status: 'doing',
    updatedAt: '2026-12-30T12:04:00Z'
  }

  const initialPayload = makeUiSnapshot({
    updatedAt: 1000,
    snapshot: {
      ...makeUiSnapshot().snapshot,
      runs: [],
      boards: [
        {
          ...makeUiSnapshot().snapshot.boards[0],
          counts: {
            open: 1,
            doing: 1,
            review: 2,
            blocked: 0,
            done: 1,
            dropped: 0,
            ready: 1,
            readyAuto: 1
          }
        }
      ],
      // Simulates fleet-wide limit=40 truncation: only 1 of 3 active board tasks appears in snapshot.activeTasks
      activeTasks: [snapSharedTask]
    }
  })

  let detailCallCount = 0
  const pendingDetailResolvers: ((payload: BoardDetailPayload) => void)[] = []

  const dash = mountUiHarness('dashboard', (method, input) => {
    if (method === 'fleet.snapshot') return initialPayload
    if (method === 'fleet.boardDetail') {
      detailCallCount += 1
      if (detailCallCount === 1) {
        return {
          board: String(input.board ?? ''),
          tasks: [detailSharedTaskStale, detailTruncatedReview, detailTruncatedDoing],
          iceboxTasks: [],
          recentDone: [],
          recentDropped: [],
          error: null
        } satisfies BoardDetailPayload
      }
      // Keep the second silent refresh pending to simulate cached stale boardDetail during snapshot update
      return new Promise<BoardDetailPayload>((resolve) => {
        pendingDetailResolvers.push(resolve)
      })
    }
    return {}
  })

  try {
    await flushMicrotasks()

    const boardBtn = dash.doc.root.findAll(
      (el) => el.tagName === 'BUTTON' && el.getAttribute('data-board-slug') === 'agent-board'
    )[0]
    assert.ok(boardBtn, 'expected agent-board nav button')
    boardBtn.click()
    await flushMicrotasks()

    const findActiveSection = () =>
      dash.doc.root
        .findAll((el) => el.className.includes('section-block'))
        .find((el) => el.textContent.includes('Active Now'))

    // 1. Truncation-merge in Board Zoom: all 3 active tasks render, deduped with fresh snapshot version winning
    const activeSection = findActiveSection()
    assert.ok(activeSection, 'expected Active Now section in Board Zoom')
    assert.ok(
      activeSection.textContent.includes('0 running · 3 waiting'),
      `expected 3 waiting tasks in Active Now, got: ${activeSection.textContent}`
    )
    assert.ok(activeSection.textContent.includes('Shared task (fresh snapshot)'))
    assert.ok(!activeSection.textContent.includes('Shared task (older detail)'))
    assert.ok(activeSection.textContent.includes('Truncated review task'))
    assert.ok(activeSection.textContent.includes('Truncated doing task'))

    // 2. Stale-resurrection guard in Board Zoom: newer snapshot reports 0 active tasks while cached boardDetail is stale
    dash.emit(
      'fleet.updated',
      makeUiSnapshot({
        updatedAt: 2000,
        snapshot: {
          ...makeUiSnapshot().snapshot,
          runs: [],
          boards: [
            {
              ...makeUiSnapshot().snapshot.boards[0],
              counts: {
                open: 1,
                doing: 0,
                review: 0,
                blocked: 0,
                done: 4,
                dropped: 0,
                ready: 1,
                readyAuto: 1
              }
            }
          ],
          activeTasks: []
        }
      })
    )
    await flushMicrotasks()

    assert.equal(detailCallCount, 2, 'expected silent boardDetail refresh to be in-flight')
    const clearedSection = findActiveSection()
    assert.ok(clearedSection, 'expected Active Now section after fleet.updated')
    assert.ok(
      clearedSection.textContent.includes('0 running · 0 waiting'),
      `expected 0 waiting after counts dropped to 0, got: ${clearedSection.textContent}`
    )
    assert.ok(clearedSection.textContent.includes('No active runs on agent-board.'))
    assert.ok(!clearedSection.textContent.includes('Shared task'))
    assert.ok(!clearedSection.textContent.includes('Truncated review task'))
    assert.ok(!clearedSection.textContent.includes('Truncated doing task'))

    // Resolve pending detail request cleanly before teardown
    for (const resolve of pendingDetailResolvers) {
      resolve({
        board: 'agent-board',
        tasks: [],
        iceboxTasks: [],
        recentDone: [],
        recentDropped: [],
        error: null
      })
    }
    await flushMicrotasks()
  } finally {
    dash.cleanup()
  }
})

test('All Fleet Dashboard shows overflow button only when >8 open asks exist and navigates to Needs You with all open asks', async () => {
  const makeOpenAsks = (count: number) =>
    Array.from({ length: count }, (_, idx) => ({
      id: idx + 1,
      board: 'agent-board',
      task: `agent-board-${idx + 1}`,
      kind: 'decision',
      status: 'open',
      question: `Open ask question #${idx + 1}`,
      options: ['Approve', 'Reject'],
      agent: 'antigravity:test',
      answer: null,
      answeredVia: null,
      createdAt: '2026-12-30T12:00:00Z',
      answeredAt: null
    }))

  // 1. <= 8 open asks (exact boundary 8): renders all 8 ask cards and no overflow button
  const dash8 = mountUiHarness('dashboard', (method) => {
    if (method === 'fleet.snapshot') {
      const base = makeUiSnapshot({ updatedAt: 1000 })
      return {
        ...base,
        snapshot: {
          ...base.snapshot,
          asks: makeOpenAsks(8)
        }
      }
    }
    return {}
  })
  try {
    await flushMicrotasks()
    const askCards8 = dash8.doc.root.findAll((el) => el.className.includes('ask-headline'))
    assert.equal(askCards8.length, 8)
    const overflowBtn8 = dash8.doc.root
      .findAll((el) => el.tagName === 'BUTTON')
      .find((el) => /View all \d+ open asks/.test(el.textContent))
    assert.equal(overflowBtn8, undefined, 'must not render overflow button when <=8 open asks exist')
  } finally {
    dash8.cleanup()
  }

  // 2. > 8 open asks (11): renders 8 ask cards + "View all 11 open asks →" button; clicking switches to Needs You showing all 11
  const dash11 = mountUiHarness('dashboard', (method) => {
    if (method === 'fleet.snapshot') {
      const base = makeUiSnapshot({ updatedAt: 1000 })
      return {
        ...base,
        snapshot: {
          ...base.snapshot,
          asks: makeOpenAsks(11)
        }
      }
    }
    if (method === 'fleet.asks') {
      return { asks: [], status: 'answered', board: null, error: null } satisfies AsksListPayload
    }
    return {}
  })
  try {
    await flushMicrotasks()

    const needsSection = dash11.doc.root
      .findAll((el) => el.className.includes('section-block'))
      .find((el) => el.textContent.includes('Needs Your Input'))
    assert.ok(needsSection, 'expected Needs Your Input section on All Fleet Dashboard')
    assert.ok(needsSection.textContent.includes('11 open'))

    const askCardsBefore = needsSection.findAll((el) => el.className.includes('ask-headline'))
    assert.equal(askCardsBefore.length, 8, 'All Fleet Dashboard should cap inline asks at 8')
    assert.ok(!needsSection.textContent.includes('Open ask question #9'))

    const overflowBtn = needsSection
      .findAll((el) => el.tagName === 'BUTTON')
      .find((el) => el.textContent.trim() === 'View all 11 open asks →')
    assert.ok(overflowBtn, 'expected "View all 11 open asks →" button in Needs Your Input section')

    overflowBtn.click()
    await flushMicrotasks()

    const scopeHeading = dash11.doc.root.findAll((el) => el.className.includes('scope-heading'))[0]
    assert.equal(scopeHeading?.textContent.trim(), 'Needs You')
    const needsYouNav = dash11.doc.root
      .findAll((el) => el.tagName === 'BUTTON' && el.className.includes('nav-item'))
      .find((el) => el.textContent.includes('Needs You'))
    assert.ok(needsYouNav?.className.includes('active'), 'Needs You nav item should be active')

    const askCardsAfter = dash11.doc.root.findAll((el) => el.className.includes('ask-headline'))
    assert.equal(askCardsAfter.length, 11, 'Needs You scope should render all 11 open asks')
    assert.ok(dash11.doc.root.textContent.includes('Open ask question #11'))

    // Even if operator previously switched to Answered tab and returned to All Fleet,
    // clicking "View all 11 open asks →" resets back to Open asks view.
    const answeredTab = dash11.doc.root
      .findAll((el) => el.tagName === 'BUTTON' && el.className.includes('tier-tab'))
      .find((el) => el.textContent.trim() === 'Answered')
    assert.ok(answeredTab)
    answeredTab.click()
    await flushMicrotasks()

    const allFleetNav = dash11.doc.root
      .findAll((el) => el.tagName === 'BUTTON' && el.className.includes('nav-item'))
      .find((el) => el.textContent.includes('All Fleet'))
    assert.ok(allFleetNav)
    allFleetNav.click()
    await flushMicrotasks()

    const overflowBtnAgain = dash11.doc.root
      .findAll((el) => el.tagName === 'BUTTON')
      .find((el) => el.textContent.trim() === 'View all 11 open asks →')
    assert.ok(overflowBtnAgain)
    overflowBtnAgain.click()
    await flushMicrotasks()

    const openTab = dash11.doc.root
      .findAll((el) => el.tagName === 'BUTTON' && el.className.includes('tier-tab'))
      .find((el) => el.textContent.trim() === 'Open (11)')
    assert.ok(openTab?.className.includes('active'), 'Open tab should be active after clicking overflow button')
    assert.equal(dash11.doc.root.findAll((el) => el.className.includes('ask-headline')).length, 11)
  } finally {
    dash11.cleanup()
  }
})

test('manual Refresh (refreshCurrentView) force-refreshes active board detail, runs, and non-open asks instead of coalescing onto stale in-flight fetches', async () => {
  let snapUpdatedAt = 1000
  const boardDetailResolvers: Array<(payload: BoardDetailPayload) => void> = []
  const runsResolvers: Array<(payload: RunsListPayload) => void> = []
  const asksResolvers: Array<(payload: AsksListPayload) => void> = []
  let boardDetailCalls = 0
  let runsCalls = 0
  let asksCalls = 0

  const makeRun = (id: string, label: string) => ({
    id,
    board: 'agent-board',
    taskId: 'agent-board-1',
    title: `work agent-board-1 ${label}`,
    kind: 'worker',
    origin: 'managed',
    runner: 'acp',
    device: 'dev-workstation',
    state: 'succeeded',
    startedAt: '2026-12-30T12:00:00Z',
    updatedAt: '2026-12-30T12:05:00Z',
    cwd: null,
    attachHint: null,
    locks: []
  })

  const makeAnsweredAsk = (id: number, question: string) => ({
    id,
    board: 'agent-board',
    task: 'agent-board-1',
    kind: 'decision',
    status: 'answered',
    question,
    options: ['Approve'],
    agent: 'orca:1',
    createdAt: '2026-12-30T11:00:00Z',
    answer: 'Approve',
    answeredAt: '2026-12-30T11:05:00Z',
    answeredVia: 'web'
  })

  const ui = mountUiHarness('dashboard', (method, input) => {
    if (method === 'fleet.snapshot') {
      return makeUiSnapshot({ updatedAt: snapUpdatedAt })
    }
    if (method === 'fleet.refresh') {
      snapUpdatedAt += 1000
      const payload = makeUiSnapshot({ updatedAt: snapUpdatedAt })
      ui.emit('fleet.updated', payload)
      return payload
    }
    if (method === 'fleet.boardDetail') {
      boardDetailCalls += 1
      if (boardDetailCalls === 1) {
        return {
          board: String(input.board),
          tasks: [makeUiTask('agent-board-1', 'Initial Board Task')],
          iceboxTasks: [],
          recentDone: [],
          recentDropped: [],
          error: null
        } satisfies BoardDetailPayload
      }
      return new Promise<BoardDetailPayload>((resolve) => {
        boardDetailResolvers.push(resolve)
      })
    }
    if (method === 'fleet.runs') {
      runsCalls += 1
      if (runsCalls === 1) {
        return {
          runs: [makeRun('run-init', 'Initial Run')],
          error: null
        } satisfies RunsListPayload
      }
      return new Promise<RunsListPayload>((resolve) => {
        runsResolvers.push(resolve)
      })
    }
    if (method === 'fleet.asks') {
      asksCalls += 1
      if (asksCalls === 1) {
        return {
          status: String(input.status),
          board: null,
          asks: [makeAnsweredAsk(801, 'Initial Answered Ask')],
          error: null
        } satisfies AsksListPayload
      }
      return new Promise<AsksListPayload>((resolve) => {
        asksResolvers.push(resolve)
      })
    }
    return {}
  })

  try {
    await flushMicrotasks()

    const findButton = (label: string): MockElement => {
      const btn = ui.doc.root
        .findAll((el) => el.tagName === 'BUTTON')
        .find((el) => el.textContent.trim() === label || el.textContent.includes(label))
      assert.ok(btn, `Expected button containing "${label}"`)
      return btn
    }

    // 1. Board detail: background poll leaves a stale fetch in flight; manual Refresh starts a fresh fetch
    findButton('agent-board').click()
    await flushMicrotasks()
    assert.equal(boardDetailCalls, 1)
    assert.ok(ui.doc.root.textContent.includes('Initial Board Task'))

    snapUpdatedAt += 1000
    ui.emit('fleet.updated', makeUiSnapshot({ updatedAt: snapUpdatedAt }))
    await flushMicrotasks()
    assert.equal(boardDetailCalls, 2)
    assert.equal(boardDetailResolvers.length, 1, 'expected background boardDetail fetch to be in flight')

    ui.requests.length = 0
    findButton('↻').click()
    await flushMicrotasks()
    assert.deepEqual(
      ui.requests.map((r) => r.method),
      ['fleet.boardDetail', 'fleet.refresh']
    )
    assert.equal(boardDetailCalls, 3)
    assert.equal(boardDetailResolvers.length, 2, 'manual Refresh must issue a fresh boardDetail fetch')

    // Stale in-flight fetch resolving before the newer manual refresh must be ignored
    boardDetailResolvers[0]!({
      board: 'agent-board',
      tasks: [makeUiTask('agent-board-2', 'Stale In-Flight Board Task')],
      iceboxTasks: [],
      recentDone: [],
      recentDropped: [],
      error: null
    })
    await flushMicrotasks()
    assert.ok(ui.doc.root.textContent.includes('Initial Board Task'))
    assert.ok(!ui.doc.root.textContent.includes('Stale In-Flight Board Task'))

    boardDetailResolvers[1]!({
      board: 'agent-board',
      tasks: [makeUiTask('agent-board-3', 'Fresh Manual Board Task')],
      iceboxTasks: [],
      recentDone: [],
      recentDropped: [],
      error: null
    })
    await flushMicrotasks()
    assert.ok(ui.doc.root.textContent.includes('Fresh Manual Board Task'))
    assert.ok(!ui.doc.root.textContent.includes('Stale In-Flight Board Task'))

    // 2. Runs view: manual Refresh supersedes an in-flight background fleet.runs fetch
    findButton('Runs & Logs').click()
    await flushMicrotasks()
    assert.equal(runsCalls, 1)
    assert.ok(ui.doc.root.textContent.includes('Initial Run'))

    snapUpdatedAt += 1000
    ui.emit('fleet.updated', makeUiSnapshot({ updatedAt: snapUpdatedAt }))
    await flushMicrotasks()
    assert.equal(runsCalls, 2)
    assert.equal(runsResolvers.length, 1, 'expected background runs fetch to be in flight')

    ui.requests.length = 0
    findButton('↻').click()
    await flushMicrotasks()
    assert.deepEqual(
      ui.requests.map((r) => r.method),
      ['fleet.runs', 'fleet.refresh']
    )
    assert.equal(runsCalls, 3)
    assert.equal(runsResolvers.length, 2, 'manual Refresh must issue a fresh runs fetch')

    // Newer manual fetch resolves first, then stale in-flight fetch resolves afterwards and must not overwrite
    runsResolvers[1]!({
      runs: [makeRun('run-fresh', 'Fresh Manual Run')],
      error: null
    })
    await flushMicrotasks()
    assert.ok(ui.doc.root.textContent.includes('Fresh Manual Run'))

    runsResolvers[0]!({
      runs: [makeRun('run-stale', 'Stale In-Flight Run')],
      error: null
    })
    await flushMicrotasks()
    assert.ok(ui.doc.root.textContent.includes('Fresh Manual Run'))
    assert.ok(!ui.doc.root.textContent.includes('Stale In-Flight Run'))

    // 3. Non-open asks view: manual Refresh supersedes an in-flight background fleet.asks fetch
    findButton('Needs You').click()
    await flushMicrotasks()
    findButton('Answered').click()
    await flushMicrotasks()
    assert.equal(asksCalls, 1)
    assert.ok(ui.doc.root.textContent.includes('Initial Answered Ask'))

    snapUpdatedAt += 1000
    ui.emit('fleet.updated', makeUiSnapshot({ updatedAt: snapUpdatedAt }))
    await flushMicrotasks()
    assert.equal(asksCalls, 2)
    assert.equal(asksResolvers.length, 1, 'expected background asks fetch to be in flight')

    ui.requests.length = 0
    findButton('↻').click()
    await flushMicrotasks()
    assert.deepEqual(
      ui.requests.map((r) => r.method),
      ['fleet.asks', 'fleet.refresh']
    )
    assert.equal(asksCalls, 3)
    assert.equal(asksResolvers.length, 2, 'manual Refresh must issue a fresh asks fetch')

    asksResolvers[1]!({
      status: 'answered',
      board: null,
      asks: [makeAnsweredAsk(803, 'Fresh Manual Answered Ask')],
      error: null
    })
    await flushMicrotasks()
    assert.ok(ui.doc.root.textContent.includes('Fresh Manual Answered Ask'))

    asksResolvers[0]!({
      status: 'answered',
      board: null,
      asks: [makeAnsweredAsk(802, 'Stale In-Flight Answered Ask')],
      error: null
    })
    await flushMicrotasks()
    assert.ok(ui.doc.root.textContent.includes('Fresh Manual Answered Ask'))
    assert.ok(!ui.doc.root.textContent.includes('Stale In-Flight Answered Ask'))
  } finally {
    ui.cleanup()
  }
})

test('Run Log Drawer renders Steer, two-click Stop, and Open Chat only for live runs and refreshes fleet.runs + fleet.runLogs after actions', async () => {
  const makeRun = (
    id: string,
    state: string,
    opts: { taskId?: string | null; kind?: string; title?: string } = {}
  ) => ({
    id,
    kind: opts.kind ?? 'worker',
    origin: 'daemon',
    board: 'agent-board',
    taskId: opts.taskId === undefined ? 'agent-board-1' : opts.taskId,
    state,
    device: 'mac-pro',
    runner: 'antigravity',
    title: opts.title ?? `Run ${id}`,
    startedAt: '2026-12-30T10:00:00Z',
    updatedAt: '2026-12-30T10:01:00Z',
    cwd: null,
    attachHint: null,
    locks: []
  })

  const runsState = [
    makeRun('run-live-task', 'running', { taskId: 'agent-board-1', title: 'Live task run' }),
    makeRun('run-queued', 'queued', { taskId: 'agent-board-2', title: 'Queued task run' }),
    makeRun('run-starting', 'starting', { taskId: 'agent-board-3', title: 'Starting task run' }),
    makeRun('run-leased', 'leased', { taskId: 'agent-board-4', title: 'Leased task run' }),
    makeRun('run-live-taskless', 'running', { taskId: null, kind: 'curate', title: 'Curate board queue' }),
    makeRun('run-done', 'succeeded', { taskId: 'agent-board-5', title: 'Finished run' }),
    makeRun('run-failed', 'failed', { taskId: 'agent-board-6', title: 'Failed run' }),
    makeRun('run-cancelled', 'cancelled', { taskId: null, kind: 'goal', title: 'Cancelled goal run' })
  ]

  const logEventsByRun: Record<string, { seq: number; summary: string }[]> = {
    'run-live-task': [{ seq: 1, summary: 'Working on task' }],
    'run-queued': [{ seq: 1, summary: 'Queued on host' }],
    'run-starting': [{ seq: 1, summary: 'Starting container' }],
    'run-leased': [{ seq: 1, summary: 'Leased by daemon' }],
    'run-live-taskless': [{ seq: 1, summary: 'Curating proposals' }],
    'run-done': [{ seq: 1, summary: 'Completed cleanly' }],
    'run-failed': [{ seq: 1, summary: 'Exited with status 1' }],
    'run-cancelled': [{ seq: 1, summary: 'Cancelled by operator' }]
  }

  let nextActionFails = false
  let runsFetches = 0
  const runLogFetches: string[] = []
  const surfaceRequests: { input: Record<string, unknown>; opts?: { timeoutMs?: number } }[] = []

  const dash = mountUiHarness('dashboard', (method, input, opts) => {
    if (method === 'fleet.snapshot') {
      const base = makeUiSnapshot({ updatedAt: 1000 })
      return {
        ...base,
        webUrl: 'https://board.example.test',
        snapshot: {
          ...base.snapshot,
          runs: runsState.map((r) => ({ ...r }))
        }
      }
    }
    if (method === 'fleet.runs') {
      runsFetches += 1
      return { runs: runsState.map((r) => ({ ...r })), error: null } satisfies RunsListPayload
    }
    if (method === 'fleet.runLogs') {
      const runId = String(input.runId)
      runLogFetches.push(runId)
      const events = (logEventsByRun[runId] ?? []).map((ev) => ({
        seq: ev.seq,
        runId,
        kind: 'phase',
        at: '2026-12-30T10:02:00Z',
        summary: ev.summary,
        meta: {}
      }))
      return { runId, events, error: null } satisfies RunLogsPayload
    }
    if (method === 'fleet.surface') {
      surfaceRequests.push({ input, opts })
      return { ok: true, message: 'Opened chat' } satisfies ActionResult
    }
    if (method === 'fleet.steer') {
      if (nextActionFails) {
        nextActionFails = false
        return { ok: false, message: 'Steer rejected' } satisfies ActionResult
      }
      const runId = String(input.runId)
      logEventsByRun[runId] = [
        ...(logEventsByRun[runId] ?? []),
        { seq: 2, summary: `Steered: ${String(input.message)}` }
      ]
      return { ok: true, message: 'Sent steer' } satisfies ActionResult
    }
    if (method === 'fleet.cancel') {
      const runId = String(input.runId)
      const target = runsState.find((r) => r.id === runId)
      if (target) target.state = 'cancelled'
      logEventsByRun[runId] = [
        ...(logEventsByRun[runId] ?? []),
        { seq: 3, summary: 'Run cancelled from drawer' }
      ]
      return { ok: true, message: 'Cancelled run' } satisfies ActionResult
    }
    return {}
  })

  try {
    await flushMicrotasks()

    const openRunsView = async (): Promise<void> => {
      const navBtn = dash.doc.root
        .findAll((el) => el.tagName === 'BUTTON' && el.className.includes('nav-item'))
        .find((el) => el.textContent.includes('Runs & Logs'))
      assert.ok(navBtn, 'expected Runs & Logs nav item')
      navBtn.click()
      await flushMicrotasks()
    }

    const openRunFromList = async (title: string): Promise<void> => {
      const row = dash.doc.root
        .findAll((el) => el.className.includes('compact-row'))
        .find((el) => el.textContent.includes(title))
      assert.ok(row, `expected run row for ${title}`)
      const logsBtn = row
        .findAll((el) => el.tagName === 'BUTTON')
        .find((el) => el.textContent.trim() === 'Logs')
      assert.ok(logsBtn, `expected Logs button on row ${title}`)
      logsBtn.click()
      await flushMicrotasks()
    }

    const overlayButtons = () => {
      const overlay = dash.doc.root.querySelector('.detail-overlay')
      assert.ok(overlay, 'expected Run Log Drawer overlay')
      return overlay.findAll((el) => el.tagName === 'BUTTON')
    }

    const closeDrawer = async (): Promise<void> => {
      const closeBtn = overlayButtons().find((el) => el.textContent.trim() === '✕')
      assert.ok(closeBtn, 'expected drawer close button')
      closeBtn.click()
      await flushMicrotasks()
    }

    await openRunsView()
    assert.equal(runsFetches, 1)

    // 1. All four live states (running/queued/starting/leased) with taskId render Open Chat, Steer, Stop, Open Run in Web
    for (const title of ['Live task run', 'Queued task run', 'Starting task run', 'Leased task run']) {
      await openRunFromList(title)
      const labels = overlayButtons().map((b) => b.textContent.trim())
      assert.ok(labels.includes('Open Chat'), `${title}: expected Open Chat button`)
      assert.ok(labels.includes('Steer'), `${title}: expected Steer button`)
      assert.ok(labels.includes('Stop'), `${title}: expected Stop button`)
      assert.ok(labels.includes('Open Run in Web ↗'), `${title}: expected Open Run in Web button`)
      await closeDrawer()
    }

    // 2. Live task run: Open Chat dispatches fleet.surface with timeoutMs=90000 and refreshes runs + logs
    await openRunFromList('Live task run')
    const runsBeforeOpenChat = runsFetches
    const logsBeforeOpenChat = runLogFetches.length
    const openChatBtn = overlayButtons().find((b) => b.textContent.trim() === 'Open Chat')
    assert.ok(openChatBtn)
    openChatBtn.click()
    await flushMicrotasks()
    assert.equal(surfaceRequests.length, 1)
    assert.deepEqual(surfaceRequests[0]?.input, { taskId: 'agent-board-1' })
    assert.equal(surfaceRequests[0]?.opts?.timeoutMs, 90000)
    assert.equal(runsFetches, runsBeforeOpenChat + 1, 'Open Chat should refresh fleet.runs in Runs & Logs scope')
    assert.equal(runLogFetches.length, logsBeforeOpenChat + 1, 'Open Chat should refresh open fleet.runLogs')
    assert.equal(runLogFetches[runLogFetches.length - 1], 'run-live-task')
    await closeDrawer()

    // 3. Taskless live run (opened by clicking the row directly) shows Steer + Stop + Open Run in Web, omits Open Chat
    const tasklessRow = dash.doc.root
      .findAll((el) => el.className.includes('compact-row'))
      .find((el) => el.textContent.includes('Curating board queue'))
    assert.ok(tasklessRow)
    tasklessRow.click()
    await flushMicrotasks()

    const tasklessLabels = overlayButtons().map((b) => b.textContent.trim())
    assert.ok(!tasklessLabels.includes('Open Chat'), 'taskless run must omit Open Chat')
    assert.ok(tasklessLabels.includes('Steer'), 'taskless live run must render Steer')
    assert.ok(tasklessLabels.includes('Stop'), 'taskless live run must render Stop')
    assert.ok(tasklessLabels.includes('Open Run in Web ↗'), 'taskless live run must preserve Open Run in Web')

    // 4. Steer failure does NOT refresh fleet.runs or fleet.runLogs and shows error toast inside drawer
    const steerToggle = overlayButtons().find((b) => b.textContent.trim() === 'Steer')
    assert.ok(steerToggle)
    steerToggle.click()
    await flushMicrotasks()
    assert.ok(
      overlayButtons().some((b) => b.textContent.trim() === 'Close steer'),
      'clicking Steer should toggle label to Close steer'
    )
    const steerInputFail = dash.doc.root.querySelector('.detail-overlay')!.findAll((el) => el.tagName === 'INPUT')[0]
    assert.ok(steerInputFail, 'expected steer text input inside Run Log Drawer')
    steerInputFail.value = 'Check queue priority'
    steerInputFail.dispatchEvent('input')
    nextActionFails = true
    const runsBeforeFail = runsFetches
    const logsBeforeFail = runLogFetches.length
    overlayButtons()
      .find((b) => b.textContent.trim() === 'Send')!
      .click()
    await flushMicrotasks()
    assert.equal(runsFetches, runsBeforeFail, 'failed action must not refresh fleet.runs')
    assert.equal(runLogFetches.length, logsBeforeFail, 'failed action must not refresh fleet.runLogs')
    assert.ok(dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Steer rejected'))

    // 5. Steer success dispatches fleet.steer, closes steer drawer, and refreshes fleet.runs + fleet.runLogs
    const runsBeforeSteer = runsFetches
    const logsBeforeSteer = runLogFetches.length
    overlayButtons()
      .find((b) => b.textContent.trim() === 'Send')!
      .click()
    await flushMicrotasks()
    assert.ok(
      dash.requests.some(
        (r) => r.method === 'fleet.steer' && r.input.runId === 'run-live-taskless' && r.input.message === 'Check queue priority'
      ),
      'expected fleet.steer RPC with runId and message'
    )
    assert.equal(runsFetches, runsBeforeSteer + 1, 'successful steer in Runs & Logs should refresh fleet.runs')
    assert.equal(runLogFetches.length, logsBeforeSteer + 1, 'successful steer in open Run Log Drawer should refresh fleet.runLogs')
    assert.equal(runLogFetches[runLogFetches.length - 1], 'run-live-taskless')
    assert.ok(
      dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Steered: Check queue priority'),
      'refreshed log event should render in Run Log Drawer'
    )
    assert.equal(
      dash.doc.root.querySelector('.detail-overlay')!.findAll((el) => el.tagName === 'INPUT').length,
      0,
      'steer drawer should close after successful steer'
    )

    // 6. Two-click Stop dispatches fleet.cancel, refreshes fleet.runs + fleet.runLogs, and hides live controls once cancelled
    const runsBeforeCancel = runsFetches
    const logsBeforeCancel = runLogFetches.length
    const stopBtn = overlayButtons().find((b) => b.textContent.trim() === 'Stop')
    assert.ok(stopBtn)
    stopBtn.click()
    await flushMicrotasks()
    assert.equal(
      dash.requests.filter((r) => r.method === 'fleet.cancel').length,
      0,
      'first click on Stop must require confirmation'
    )
    const confirmBtn = overlayButtons().find((b) => b.textContent.trim() === 'Confirm stop?')
    assert.ok(confirmBtn, 'first click on Stop should reveal Confirm stop?')
    confirmBtn.click()
    await flushMicrotasks()

    assert.ok(
      dash.requests.some(
        (r) =>
          r.method === 'fleet.cancel' &&
          r.input.runId === 'run-live-taskless' &&
          r.input.reason === 'Cancelled from Orca Agent Fleet'
      ),
      'second click on Confirm stop? must dispatch fleet.cancel'
    )
    assert.equal(runsFetches, runsBeforeCancel + 1, 'successful stop in Runs & Logs should refresh fleet.runs')
    assert.equal(runLogFetches.length, logsBeforeCancel + 1, 'successful stop in open Run Log Drawer should refresh fleet.runLogs')
    const afterCancelLabels = overlayButtons().map((b) => b.textContent.trim())
    assert.ok(!afterCancelLabels.includes('Steer'), 'cancelled run must hide Steer after refresh')
    assert.ok(!afterCancelLabels.includes('Stop'), 'cancelled run must hide Stop after refresh')
    assert.ok(!afterCancelLabels.includes('Open Chat'), 'cancelled run must hide Open Chat after refresh')
    assert.ok(afterCancelLabels.includes('Open Run in Web ↗'), 'cancelled run keeps Open Run in Web')
    assert.ok(dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Run cancelled from drawer'))
    await closeDrawer()

    // 7. Terminal runs (succeeded, failed, cancelled) hide Steer, Stop, and Open Chat while keeping Open Run in Web
    for (const title of ['Finished run', 'Failed run', 'Cancelled goal run']) {
      await openRunFromList(title)
      const labels = overlayButtons().map((b) => b.textContent.trim())
      assert.ok(!labels.includes('Steer'), `${title}: terminal run must hide Steer`)
      assert.ok(!labels.includes('Stop'), `${title}: terminal run must hide Stop`)
      assert.ok(!labels.includes('Open Chat'), `${title}: terminal run must hide Open Chat`)
      assert.ok(labels.includes('Open Run in Web ↗'), `${title}: terminal run should still show Open Run in Web`)
      await closeDrawer()
    }

    // 8. Outside Runs & Logs scope (All Fleet), steering in Run Log Drawer refreshes fleet.runLogs without calling fleet.runs
    const allFleetNav = dash.doc.root
      .findAll((el) => el.tagName === 'BUTTON' && el.className.includes('nav-item'))
      .find((el) => el.textContent.includes('All Fleet'))
    assert.ok(allFleetNav)
    allFleetNav.click()
    await flushMicrotasks()

    const liveCardLogsBtn = dash.doc.root
      .findAll((el) => el.tagName === 'BUTTON')
      .find((el) => el.textContent.trim() === 'Logs')
    assert.ok(liveCardLogsBtn, 'expected Logs button on Live Work card')
    liveCardLogsBtn.click()
    await flushMicrotasks()

    const runsBeforeAllFleetSteer = runsFetches
    const logsBeforeAllFleetSteer = runLogFetches.length
    overlayButtons()
      .find((b) => b.textContent.trim() === 'Steer')!
      .click()
    await flushMicrotasks()
    const steerInputAll = dash.doc.root.querySelector('.detail-overlay')!.findAll((el) => el.tagName === 'INPUT')[0]
    assert.ok(steerInputAll)
    steerInputAll.value = 'Focus on tests'
    steerInputAll.dispatchEvent('input')
    overlayButtons()
      .find((b) => b.textContent.trim() === 'Send')!
      .click()
    await flushMicrotasks()

    assert.equal(runsFetches, runsBeforeAllFleetSteer, 'must not call fleet.runs when not in Runs & Logs scope')
    assert.equal(runLogFetches.length, logsBeforeAllFleetSteer + 1, 'must still refresh open fleet.runLogs outside Runs & Logs scope')
    assert.ok(dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Steered: Focus on tests'))
  } finally {
    dash.cleanup()
  }

  // 9. Sidebar Run Log Drawer also renders live controls (Open Chat, Steer, Stop) and refreshes fleet.runLogs on action
  const sbLogFetches: string[] = []
  let sbRunsFetches = 0
  const sb = mountUiHarness('sidebar', (method, input) => {
    if (method === 'fleet.snapshot') {
      const base = makeUiSnapshot({ updatedAt: 1000 })
      return {
        ...base,
        webUrl: 'https://board.example.test',
        snapshot: {
          ...base.snapshot,
          runs: [makeRun('run-sb-live', 'running', { taskId: 'agent-board-1', title: 'Sidebar live run' })]
        }
      }
    }
    if (method === 'fleet.runs') {
      sbRunsFetches += 1
      return { runs: [], error: null } satisfies RunsListPayload
    }
    if (method === 'fleet.runLogs') {
      const runId = String(input.runId)
      sbLogFetches.push(runId)
      return {
        runId,
        events: [{ seq: sbLogFetches.length, runId, kind: 'phase', at: '2026-12-30T10:02:00Z', summary: `SB log #${sbLogFetches.length}`, meta: {} }],
        error: null
      } satisfies RunLogsPayload
    }
    if (method === 'fleet.steer') return { ok: true, message: 'Sent steer' } satisfies ActionResult
    return {}
  })
  try {
    await flushMicrotasks()
    const logsBtn = sb.doc.root
      .findAll((el) => el.tagName === 'BUTTON')
      .find((el) => el.textContent.trim() === 'Logs')
    assert.ok(logsBtn, 'expected Logs button in sidebar')
    logsBtn.click()
    await flushMicrotasks()

    const sbLabels = sb.doc.root.findAll((el) => el.tagName === 'BUTTON').map((b) => b.textContent.trim())
    assert.ok(sbLabels.includes('Open Chat'), 'sidebar live Run Log Drawer should show Open Chat')
    assert.ok(sbLabels.includes('Steer'), 'sidebar live Run Log Drawer should show Steer')
    assert.ok(sbLabels.includes('Stop'), 'sidebar live Run Log Drawer should show Stop')
    assert.ok(sbLabels.includes('Open Run in Web ↗'), 'sidebar live Run Log Drawer should show Open Run in Web')

    sb.doc.root
      .findAll((el) => el.tagName === 'BUTTON')
      .find((b) => b.textContent.trim() === 'Steer')!
      .click()
    await flushMicrotasks()
    const sbInput = sb.doc.root.findAll((el) => el.tagName === 'INPUT')[0]
    assert.ok(sbInput)
    sbInput.value = 'Check sidebar'
    sbInput.dispatchEvent('input')
    sb.doc.root
      .findAll((el) => el.tagName === 'BUTTON')
      .find((b) => b.textContent.trim() === 'Send')!
      .click()
    await flushMicrotasks()

    assert.equal(sbRunsFetches, 0, 'sidebar action must not call fleet.runs')
    assert.equal(sbLogFetches.length, 2, 'sidebar steer must refresh fleet.runLogs')
    assert.ok(sb.doc.root.textContent.includes('SB log #2'))
  } finally {
    sb.cleanup()
  }
})

test('Run Log Drawer silently polls live runs on fleet.updated, coalesces in-flight fetches, runs one final fetch on terminal transition, skips already-terminal runs, and defers render while typing', async () => {
  let snapUpdatedAt = 1000
  const makeRun = (id: string, state: string, title: string) => ({
    id,
    kind: 'worker',
    origin: 'daemon',
    board: 'agent-board',
    taskId: 'agent-board-1',
    state,
    device: 'mac-pro',
    runner: 'antigravity',
    title,
    startedAt: '2026-12-30T10:00:00Z',
    updatedAt: '2026-12-30T10:01:00Z',
    cwd: null,
    attachHint: null,
    locks: []
  })

  let runsState = [
    makeRun('run-live', 'running', 'Live polling run'),
    makeRun('run-terminal', 'succeeded', 'Already finished run'),
    makeRun('run-err-retry', 'succeeded', 'Terminal run with initial error')
  ]

  const runLogResolvers: Record<string, Array<(payload: RunLogsPayload) => void>> = {}
  const runLogCalls: string[] = []
  let deferNextLiveRunLog = false
  let errRetryCount = 0

  const makeLogEvent = (runId: string, seq: number, summary: string) => ({
    seq,
    runId,
    kind: 'phase',
    at: '2026-12-30T10:02:00Z',
    summary,
    meta: {}
  })

  const snapshotPayload = () => {
    const base = makeUiSnapshot({ updatedAt: snapUpdatedAt })
    return {
      ...base,
      snapshot: {
        ...base.snapshot,
        runs: runsState.map((r) => ({ ...r }))
      }
    }
  }

  const dash = mountUiHarness('dashboard', (method, input) => {
    if (method === 'fleet.snapshot') return snapshotPayload()
    if (method === 'fleet.runs') {
      return { runs: runsState.map((r) => ({ ...r })), error: null } satisfies RunsListPayload
    }
    if (method === 'fleet.runLogs') {
      const runId = String(input.runId)
      runLogCalls.push(runId)
      if (runId === 'run-live' && deferNextLiveRunLog) {
        return new Promise<RunLogsPayload>((resolve) => {
          ;(runLogResolvers[runId] ??= []).push(resolve)
        })
      }
      if (runId === 'run-err-retry') {
        errRetryCount += 1
        if (errRetryCount === 1) {
          return { runId, events: [], error: 'transient log fetch failure' } satisfies RunLogsPayload
        }
        return {
          runId,
          events: [makeLogEvent(runId, 1, 'Recovered terminal log')],
          error: null
        } satisfies RunLogsPayload
      }
      const n = runLogCalls.filter((id) => id === runId).length
      return {
        runId,
        events: [makeLogEvent(runId, n, `${runId} log #${n}`)],
        error: null
      } satisfies RunLogsPayload
    }
    return {}
  })

  try {
    await flushMicrotasks()

    // Navigate to Runs & Logs so all runs (live + terminal) are accessible
    const runsNav = dash.doc.root
      .findAll((el) => el.tagName === 'BUTTON' && el.className.includes('nav-item'))
      .find((el) => el.textContent.includes('Runs & Logs'))
    assert.ok(runsNav)
    runsNav.click()
    await flushMicrotasks()

    const openRun = async (title: string): Promise<void> => {
      const row = dash.doc.root
        .findAll((el) => el.className.includes('compact-row'))
        .find((el) => el.textContent.includes(title))
      assert.ok(row, `expected row for ${title}`)
      const logsBtn = row
        .findAll((el) => el.tagName === 'BUTTON')
        .find((el) => el.textContent.trim() === 'Logs')
      assert.ok(logsBtn)
      logsBtn.click()
      await flushMicrotasks()
    }

    const closeDrawer = async (): Promise<void> => {
      const closeBtn = dash.doc.root
        .querySelector('.detail-overlay')!
        .findAll((el) => el.tagName === 'BUTTON')
        .find((el) => el.textContent.trim() === '✕')
      assert.ok(closeBtn)
      closeBtn.click()
      await flushMicrotasks()
    }

    const emitPoll = async (): Promise<void> => {
      snapUpdatedAt += 1000
      dash.emit('fleet.updated', snapshotPayload())
      await flushMicrotasks()
    }

    // 1. Live run: open -> initial fetch #1; fleet.updated -> silent fetch #2
    await openRun('Live polling run')
    assert.equal(runLogCalls.filter((id) => id === 'run-live').length, 1)
    assert.ok(dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('run-live log #1'))

    await emitPoll()
    assert.equal(runLogCalls.filter((id) => id === 'run-live').length, 2)
    assert.ok(dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('run-live log #2'))

    // 2. Coalescing + typing deferral while silent fetch is in flight
    deferNextLiveRunLog = true
    await emitPoll()
    assert.equal(runLogCalls.filter((id) => id === 'run-live').length, 3)
    assert.equal(runLogResolvers['run-live']?.length, 1)

    // Another poll while still live and fetch #3 is in flight must coalesce (still 3 calls)
    await emitPoll()
    assert.equal(runLogCalls.filter((id) => id === 'run-live').length, 3, 'in-flight silent runLogs fetch must coalesce')

    // Focus Steer input while fetch #3 resolves -> render must defer until focusout
    const steerBtn = dash.doc.root
      .querySelector('.detail-overlay')!
      .findAll((el) => el.tagName === 'BUTTON')
      .find((el) => el.textContent.trim() === 'Steer')
    assert.ok(steerBtn)
    steerBtn.click()
    await flushMicrotasks()
    const steerInput = dash.doc.root.querySelector('.detail-overlay')!.findAll((el) => el.tagName === 'INPUT')[0]
    assert.ok(steerInput)
    steerInput.focus()
    steerInput.value = 'Draft steer text'
    steerInput.dispatchEvent('input')

    runLogResolvers['run-live']!.shift()!({
      runId: 'run-live',
      events: [makeLogEvent('run-live', 3, 'Deferred live log #3')],
      error: null
    })
    await flushMicrotasks()
    assert.equal(dash.doc.activeElement, steerInput)
    assert.ok(dash.doc.root.contains(steerInput), 'steer input must stay mounted while typing')
    assert.ok(!dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Deferred live log #3'))

    dash.doc.activeElement = null
    dash.doc.dispatchEvent('focusout')
    await new Promise((r) => setTimeout(r, 70))
    await flushMicrotasks()
    assert.ok(dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Deferred live log #3'))

    // 3. Live -> terminal transition while an older live fetch (#4) is still in flight:
    //    forces ONE fresh closing fetch (#5), ignores stale #4 via runLogsSeq, and stops on subsequent polls
    await emitPoll()
    assert.equal(runLogCalls.filter((id) => id === 'run-live').length, 4)
    assert.equal(runLogResolvers['run-live']?.length, 1)

    runsState = runsState.map((r) => (r.id === 'run-live' ? { ...r, state: 'succeeded' } : r))
    await emitPoll()
    assert.equal(
      runLogCalls.filter((id) => id === 'run-live').length,
      5,
      'live-to-terminal transition must trigger one final closing fleet.runLogs fetch'
    )
    assert.equal(runLogResolvers['run-live']?.length, 2)

    // Newer closing fetch (#5) resolves first, then older pre-terminal fetch (#4) resolves after -> #4 ignored
    const stalePreTerminalResolve = runLogResolvers['run-live']!.shift()!
    const closingResolve = runLogResolvers['run-live']!.shift()!
    closingResolve({
      runId: 'run-live',
      events: [makeLogEvent('run-live', 5, 'Final closing event #5')],
      error: null
    })
    await flushMicrotasks()
    assert.ok(dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Final closing event #5'))

    stalePreTerminalResolve({
      runId: 'run-live',
      events: [makeLogEvent('run-live', 4, 'Stale pre-terminal event #4')],
      error: null
    })
    await flushMicrotasks()
    assert.ok(dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Final closing event #5'))
    assert.ok(!dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Stale pre-terminal event #4'))

    // Subsequent polls after terminal transition must NOT re-fetch fleet.runLogs
    deferNextLiveRunLog = false
    await emitPoll()
    await emitPoll()
    assert.equal(
      runLogCalls.filter((id) => id === 'run-live').length,
      5,
      'subsequent fleet.updated polls must not re-fetch a terminal run'
    )
    await closeDrawer()

    // 4. Already-terminal run: initial fetch on open, zero re-fetches on subsequent fleet.updated polls
    await openRun('Already finished run')
    assert.equal(runLogCalls.filter((id) => id === 'run-terminal').length, 1)
    await emitPoll()
    await emitPoll()
    assert.equal(
      runLogCalls.filter((id) => id === 'run-terminal').length,
      1,
      'already-terminal run must not be polled on background fleet.updated ticks'
    )
    await closeDrawer()

    // 5. Already-terminal run with cached error retries silently once, then stops after success
    await openRun('Terminal run with initial error')
    assert.equal(runLogCalls.filter((id) => id === 'run-err-retry').length, 1)
    assert.ok(dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('transient log fetch failure'))

    await emitPoll()
    assert.equal(runLogCalls.filter((id) => id === 'run-err-retry').length, 2)
    assert.ok(dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Recovered terminal log'))

    await emitPoll()
    assert.equal(
      runLogCalls.filter((id) => id === 'run-err-retry').length,
      2,
      'recovered terminal run must not continue polling'
    )
  } finally {
    dash.cleanup()
  }
})

test('Task Detail Drawer silently polls active/non-terminal tasks on fleet.updated, stops after terminal transition, skips done/dropped tasks, and coalesces in-flight polls', async () => {
  let snapUpdatedAt = 1000
  const makeRun = (id: string, taskId: string, state: string) => ({
    id,
    kind: 'worker',
    origin: 'daemon',
    board: 'agent-board',
    taskId,
    state,
    device: 'mac-pro',
    runner: 'antigravity',
    title: `Run ${id}`,
    startedAt: '2026-12-30T10:00:00Z',
    updatedAt: '2026-12-30T10:01:00Z',
    cwd: null,
    attachHint: null,
    locks: []
  })

  let liveRuns = [
    makeRun('run-active-task', 'agent-board-10', 'running'),
    makeRun('run-postdone', 'agent-board-14', 'running')
  ]
  let activeTasks = [{ ...makeUiTask('agent-board-10', 'Active doing task'), status: 'doing' }]

  const taskStatusById: Record<string, string> = {
    'agent-board-10': 'doing',
    'agent-board-11': 'done',
    'agent-board-12': 'dropped',
    'agent-board-13': 'open',
    'agent-board-14': 'done'
  }
  const taskNoteById: Record<string, string> = {
    'agent-board-10': 'Doing note v1',
    'agent-board-11': 'Done note v1',
    'agent-board-12': 'Dropped note v1',
    'agent-board-13': 'Open note v1',
    'agent-board-14': 'Post-done note v1'
  }

  const detailCalls: string[] = []
  const taskRunCalls: string[] = []
  let deferTaskDetailId: string | null = null
  const deferredTaskDetailResolvers: Array<(payload: TaskDetailPayload) => void> = []

  const snapshotPayload = () => {
    const base = makeUiSnapshot({ updatedAt: snapUpdatedAt })
    return {
      ...base,
      snapshot: {
        ...base.snapshot,
        runs: liveRuns.map((r) => ({ ...r })),
        activeTasks: activeTasks.map((t) => ({ ...t }))
      }
    }
  }

  const dash = mountUiHarness('dashboard', (method, input) => {
    if (method === 'fleet.snapshot') return snapshotPayload()
    if (method === 'fleet.boardDetail') {
      return {
        board: 'agent-board',
        tasks: [
          { ...makeUiTask('agent-board-10', 'Active doing task'), status: taskStatusById['agent-board-10'] },
          { ...makeUiTask('agent-board-13', 'Non-terminal open task'), status: taskStatusById['agent-board-13'], auto: true, ready: true }
        ],
        iceboxTasks: [],
        recentDone: [
          { ...makeUiTask('agent-board-11', 'Already done task'), status: 'done' },
          { ...makeUiTask('agent-board-14', 'Done task with live run'), status: 'done' }
        ],
        recentDropped: [{ ...makeUiTask('agent-board-12', 'Already dropped task'), status: 'dropped' }],
        error: null
      } satisfies BoardDetailPayload
    }
    if (method === 'fleet.taskDetail') {
      const taskId = String(input.taskId)
      detailCalls.push(taskId)
      if (deferTaskDetailId === taskId) {
        return new Promise<TaskDetailPayload>((resolve) => {
          deferredTaskDetailResolvers.push(resolve)
        })
      }
      const payload = makeUiTaskDetail(taskId, `Task ${taskId}`, [
        { id: detailCalls.length, text: taskNoteById[taskId] ?? 'note' }
      ])
      payload.detail!.status = taskStatusById[taskId] ?? 'open'
      return payload
    }
    if (method === 'fleet.runs') {
      const taskId = typeof input.taskId === 'string' ? input.taskId : ''
      if (taskId) taskRunCalls.push(taskId)
      return {
        runs: liveRuns.filter((r) => !taskId || r.taskId === taskId).map((r) => ({ ...r })),
        error: null
      } satisfies RunsListPayload
    }
    return {}
  })

  try {
    await flushMicrotasks()

    const emitPoll = async (): Promise<void> => {
      snapUpdatedAt += 1000
      dash.emit('fleet.updated', snapshotPayload())
      await flushMicrotasks()
    }

    const closeDrawer = async (): Promise<void> => {
      const closeBtn = dash.doc.root
        .querySelector('.detail-overlay')!
        .findAll((el) => el.tagName === 'BUTTON')
        .find((el) => el.textContent.trim() === '✕')
      assert.ok(closeBtn)
      closeBtn.click()
      await flushMicrotasks()
    }

    // Open tasks by typing task ID into topbar quick-open search input
    const openTaskById = async (taskId: string): Promise<void> => {
      const quickInput = dash.doc.getElementById('af-global-search')
      assert.ok(quickInput, 'expected quick search input')
      quickInput.value = taskId
      quickInput.dispatchEvent('input')
      quickInput.dispatchEvent('keydown', { key: 'Enter', metaKey: true, isComposing: false })
      await flushMicrotasks()
    }

    // 1. Active doing task with live run: polls fleet.taskDetail + task fleet.runs on fleet.updated
    await openTaskById('agent-board-10')
    assert.equal(detailCalls.filter((id) => id === 'agent-board-10').length, 1)
    assert.equal(taskRunCalls.filter((id) => id === 'agent-board-10').length, 1)
    assert.ok(dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Doing note v1'))

    taskNoteById['agent-board-10'] = 'Doing note v2 from worker'
    await emitPoll()
    assert.equal(detailCalls.filter((id) => id === 'agent-board-10').length, 2)
    assert.equal(taskRunCalls.filter((id) => id === 'agent-board-10').length, 2)
    assert.ok(dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Doing note v2 from worker'))

    // 2. Coalescing: second fleet.updated while silent fetch is in flight does not issue duplicate RPCs
    deferTaskDetailId = 'agent-board-10'
    await emitPoll()
    assert.equal(detailCalls.filter((id) => id === 'agent-board-10').length, 3)
    assert.equal(taskRunCalls.filter((id) => id === 'agent-board-10').length, 3)

    await emitPoll()
    assert.equal(
      detailCalls.filter((id) => id === 'agent-board-10').length,
      3,
      'in-flight silent taskDetail fetch must coalesce'
    )
    assert.equal(taskRunCalls.filter((id) => id === 'agent-board-10').length, 3)

    // Typing deferral: focus Note input before silent fetch resolves -> DOM update waits until focusout
    const noteInput = dash.doc.root
      .querySelector('.detail-overlay')!
      .findAll((el) => el.tagName === 'INPUT')
      .find((el) => (el.getAttribute('placeholder') ?? '').includes('Add a note to agent-board-10'))
    assert.ok(noteInput)
    noteInput.focus()
    noteInput.value = 'User note draft'
    noteInput.dispatchEvent('input')

    const deferredPayload = makeUiTaskDetail('agent-board-10', 'Task agent-board-10', [
      { id: 3, text: 'Deferred note v3' }
    ])
    deferredPayload.detail!.status = 'doing'
    deferredTaskDetailResolvers.shift()!(deferredPayload)
    await flushMicrotasks()
    assert.equal(dash.doc.activeElement, noteInput)
    assert.ok(!dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Deferred note v3'))

    dash.doc.activeElement = null
    dash.doc.dispatchEvent('focusout')
    await new Promise((r) => setTimeout(r, 70))
    await flushMicrotasks()
    assert.ok(dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Deferred note v3'))

    // 3. Transition to done: next poll fetches done detail + runs, then subsequent polls stop
    deferTaskDetailId = null
    taskStatusById['agent-board-10'] = 'done'
    taskNoteById['agent-board-10'] = 'Final done note v4'
    liveRuns = liveRuns.map((r) => (r.id === 'run-active-task' ? { ...r, state: 'succeeded' } : r))
    activeTasks = []

    await emitPoll()
    assert.equal(detailCalls.filter((id) => id === 'agent-board-10').length, 4)
    assert.equal(taskRunCalls.filter((id) => id === 'agent-board-10').length, 4)
    assert.ok(dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Final done note v4'))

    await emitPoll()
    await emitPoll()
    assert.equal(
      detailCalls.filter((id) => id === 'agent-board-10').length,
      4,
      'once task detail reports done with no live run, subsequent polls must stop'
    )
    assert.equal(taskRunCalls.filter((id) => id === 'agent-board-10').length, 4)
    await closeDrawer()

    // 4. Non-terminal task without live run (open) still silently polls until dropped
    await openTaskById('agent-board-13')
    assert.equal(detailCalls.filter((id) => id === 'agent-board-13').length, 1)
    taskNoteById['agent-board-13'] = 'Open updated note'
    await emitPoll()
    assert.equal(detailCalls.filter((id) => id === 'agent-board-13').length, 2)
    assert.ok(dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Open updated note'))

    taskStatusById['agent-board-13'] = 'dropped'
    taskNoteById['agent-board-13'] = 'Dropped closing note'
    await emitPoll()
    assert.equal(detailCalls.filter((id) => id === 'agent-board-13').length, 3)
    assert.ok(dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Dropped closing note'))

    await emitPoll()
    assert.equal(
      detailCalls.filter((id) => id === 'agent-board-13').length,
      3,
      'dropped task must stop polling after terminal fetch'
    )
    await closeDrawer()

    // 5. Done task with an active live run polls while run is live, does one final fetch on run completion, then stops
    await openTaskById('agent-board-14')
    assert.equal(detailCalls.filter((id) => id === 'agent-board-14').length, 1)
    await emitPoll()
    assert.equal(detailCalls.filter((id) => id === 'agent-board-14').length, 2)

    liveRuns = liveRuns.map((r) => (r.id === 'run-postdone' ? { ...r, state: 'succeeded' } : r))
    taskNoteById['agent-board-14'] = 'Closing post-done note'
    await emitPoll()
    assert.equal(
      detailCalls.filter((id) => id === 'agent-board-14').length,
      3,
      'post-done live run transition must trigger one final taskDetail fetch'
    )
    assert.ok(dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Closing post-done note'))

    await emitPoll()
    assert.equal(
      detailCalls.filter((id) => id === 'agent-board-14').length,
      3,
      'subsequent polls after post-done run finishes must not re-fetch'
    )
    await closeDrawer()

    // 6. Already-terminal tasks (done and dropped) are NOT re-polled on background fleet.updated ticks
    for (const terminalId of ['agent-board-11', 'agent-board-12']) {
      await openTaskById(terminalId)
      assert.equal(detailCalls.filter((id) => id === terminalId).length, 1)
      assert.equal(taskRunCalls.filter((id) => id === terminalId).length, 1)

      await emitPoll()
      await emitPoll()
      assert.equal(
        detailCalls.filter((id) => id === terminalId).length,
        1,
        `already-terminal task ${terminalId} must not be polled on fleet.updated`
      )
      assert.equal(taskRunCalls.filter((id) => id === terminalId).length, 1)
      await closeDrawer()
    }
  } finally {
    dash.cleanup()
  }
})

test('top-level manual Refresh (refreshCurrentView) force-refreshes underlying view plus open Run Log and Task Detail drawers (including terminal items) without coalescing', async () => {
  let snapUpdatedAt = 1000
  const makeRun = (id: string, taskId: string, state: string, title: string) => ({
    id,
    kind: 'worker',
    origin: 'daemon',
    board: 'agent-board',
    taskId,
    state,
    device: 'mac-pro',
    runner: 'antigravity',
    title,
    startedAt: '2026-12-30T10:00:00Z',
    updatedAt: '2026-12-30T10:01:00Z',
    cwd: null,
    attachHint: null,
    locks: []
  })

  const runsState = [
    makeRun('run-done-1', 'agent-board-50', 'succeeded', 'Terminal run for manual refresh'),
    makeRun('run-live-2', 'agent-board-51', 'running', 'Live run opened from task detail')
  ]

  let boardDetailCalls = 0
  let runsListCalls = 0
  let runLogCalls = 0
  let taskDetailCalls = 0
  let taskRunsCalls = 0
  let deferFetches = false
  const boardResolvers: Array<(payload: BoardDetailPayload) => void> = []
  const runsResolvers: Array<(payload: RunsListPayload) => void> = []
  const runLogResolvers: Array<(payload: RunLogsPayload) => void> = []
  const taskDetailResolvers: Array<(payload: TaskDetailPayload) => void> = []

  const snapshotPayload = () => {
    const base = makeUiSnapshot({ updatedAt: snapUpdatedAt })
    return {
      ...base,
      snapshot: {
        ...base.snapshot,
        runs: runsState.map((r) => ({ ...r })),
        activeTasks: [{ ...makeUiTask('agent-board-51', 'Active dual-drawer task'), status: 'doing' }]
      }
    }
  }

  const dash = mountUiHarness('dashboard', (method, input) => {
    if (method === 'fleet.snapshot') return snapshotPayload()
    if (method === 'fleet.refresh') {
      snapUpdatedAt += 1000
      const payload = snapshotPayload()
      dash.emit('fleet.updated', payload)
      return payload
    }
    if (method === 'fleet.boardDetail') {
      boardDetailCalls += 1
      if (deferFetches) {
        return new Promise<BoardDetailPayload>((resolve) => {
          boardResolvers.push(resolve)
        })
      }
      return {
        board: String(input.board),
        tasks: [makeUiTask('agent-board-51', `Board task v${boardDetailCalls}`)],
        iceboxTasks: [],
        recentDone: [{ ...makeUiTask('agent-board-50', 'Terminal board task'), status: 'done' }],
        recentDropped: [],
        error: null
      } satisfies BoardDetailPayload
    }
    if (method === 'fleet.runs') {
      if (typeof input.taskId === 'string' && input.taskId) {
        taskRunsCalls += 1
        return {
          runs: runsState.filter((r) => r.taskId === input.taskId).map((r) => ({ ...r })),
          error: null
        } satisfies RunsListPayload
      }
      runsListCalls += 1
      if (deferFetches) {
        return new Promise<RunsListPayload>((resolve) => {
          runsResolvers.push(resolve)
        })
      }
      return { runs: runsState.map((r) => ({ ...r })), error: null } satisfies RunsListPayload
    }
    if (method === 'fleet.runLogs') {
      runLogCalls += 1
      const runId = String(input.runId)
      if (deferFetches) {
        return new Promise<RunLogsPayload>((resolve) => {
          runLogResolvers.push(resolve)
        })
      }
      return {
        runId,
        events: [
          {
            seq: runLogCalls,
            runId,
            kind: 'phase',
            at: '2026-12-30T10:02:00Z',
            summary: `Run log v${runLogCalls}`,
            meta: {}
          }
        ],
        error: null
      } satisfies RunLogsPayload
    }
    if (method === 'fleet.taskDetail') {
      taskDetailCalls += 1
      const taskId = String(input.taskId)
      if (deferFetches) {
        return new Promise<TaskDetailPayload>((resolve) => {
          taskDetailResolvers.push(resolve)
        })
      }
      const payload = makeUiTaskDetail(taskId, `Task ${taskId} v${taskDetailCalls}`, [
        { id: taskDetailCalls, text: `Detail note v${taskDetailCalls}` }
      ])
      payload.detail!.status = taskId === 'agent-board-50' ? 'done' : 'doing'
      return payload
    }
    return {}
  })

  try {
    await flushMicrotasks()

    const clickMainRefresh = async (): Promise<void> => {
      const btn = dash.doc.root
        .findAll((el) => el.tagName === 'BUTTON')
        .find((el) => el.getAttribute('title') === 'Refresh now' && el.textContent.trim() === '↻')
      assert.ok(btn, 'expected top-level manual Refresh button')
      btn.click()
      await flushMicrotasks()
    }

    const closeDrawer = async (): Promise<void> => {
      const closeBtn = dash.doc.root
        .querySelector('.detail-overlay')!
        .findAll((el) => el.tagName === 'BUTTON')
        .find((el) => el.textContent.trim() === '✕')
      assert.ok(closeBtn)
      closeBtn.click()
      await flushMicrotasks()
    }

    // 1. Board Zoom + terminal Task Detail Drawer: manual Refresh force-refreshes BOTH without coalescing
    const boardBtn = dash.doc.root.findAll(
      (el) => el.tagName === 'BUTTON' && el.getAttribute('data-board-slug') === 'agent-board'
    )[0]
    assert.ok(boardBtn)
    boardBtn.click()
    await flushMicrotasks()
    assert.equal(boardDetailCalls, 1)

    const quickInput = dash.doc.getElementById('af-global-search')
    assert.ok(quickInput)
    quickInput.value = 'agent-board-50'
    quickInput.dispatchEvent('input')
    quickInput.dispatchEvent('keydown', { key: 'Enter', metaKey: true, isComposing: false })
    await flushMicrotasks()
    assert.equal(taskDetailCalls, 1)
    assert.equal(taskRunsCalls, 1)

    // Start an in-flight manual/drawer refresh first, then click topbar manual Refresh while it's in flight
    deferFetches = true
    const drawerRefreshBtn = dash.doc.root
      .querySelector('.detail-overlay')!
      .findAll((el) => el.tagName === 'BUTTON')
      .find((el) => el.textContent.trim() === '↻')
    assert.ok(drawerRefreshBtn)
    drawerRefreshBtn.click()
    await flushMicrotasks()
    assert.equal(taskDetailCalls, 2)
    assert.equal(taskDetailResolvers.length, 1)

    dash.requests.length = 0
    await clickMainRefresh()
    assert.equal(boardDetailCalls, 2, 'manual Refresh must refresh underlying Board Zoom')
    assert.equal(taskDetailCalls, 3, 'manual Refresh must force-refresh open terminal Task Detail without coalescing')
    assert.equal(taskRunsCalls, 3, 'manual Refresh must refresh task runs alongside taskDetail')
    assert.ok(dash.requests.some((r) => r.method === 'fleet.refresh'))
    assert.equal(taskDetailResolvers.length, 2)

    // Newer manual response (#3) resolves first; stale in-flight (#2) resolves after and is ignored
    const staleDetailResolve = taskDetailResolvers.shift()!
    const freshDetailResolve = taskDetailResolvers.shift()!
    const freshDetail = makeUiTaskDetail('agent-board-50', 'Fresh Manual Terminal Detail', [
      { id: 3, text: 'Fresh manual terminal note' }
    ])
    freshDetail.detail!.status = 'done'
    freshDetailResolve(freshDetail)
    boardResolvers.shift()!({
      board: 'agent-board',
      tasks: [makeUiTask('agent-board-51', 'Fresh Board Zoom v2')],
      iceboxTasks: [],
      recentDone: [{ ...makeUiTask('agent-board-50', 'Terminal board task'), status: 'done' }],
      recentDropped: [],
      error: null
    })
    await flushMicrotasks()
    assert.ok(dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Fresh manual terminal note'))

    const staleDetail = makeUiTaskDetail('agent-board-50', 'Stale In-Flight Detail', [
      { id: 2, text: 'Stale in-flight note' }
    ])
    staleDetail.detail!.status = 'done'
    staleDetailResolve(staleDetail)
    await flushMicrotasks()
    assert.ok(dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Fresh manual terminal note'))
    assert.ok(!dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Stale in-flight note'))
    await closeDrawer()

    // 2. Runs & Logs + terminal Run Log Drawer: manual Refresh force-refreshes BOTH without coalescing
    deferFetches = false
    const runsNav = dash.doc.root
      .findAll((el) => el.tagName === 'BUTTON' && el.className.includes('nav-item'))
      .find((el) => el.textContent.includes('Runs & Logs'))
    assert.ok(runsNav)
    runsNav.click()
    await flushMicrotasks()
    assert.equal(runsListCalls, 1)

    const terminalRunRow = dash.doc.root
      .findAll((el) => el.className.includes('compact-row'))
      .find((el) => el.textContent.includes('Terminal run for manual refresh'))
    assert.ok(terminalRunRow)
    terminalRunRow
      .findAll((el) => el.tagName === 'BUTTON')
      .find((el) => el.textContent.trim() === 'Logs')!
      .click()
    await flushMicrotasks()
    assert.equal(runLogCalls, 1)

    deferFetches = true
    dash.doc.root
      .querySelector('.detail-overlay')!
      .findAll((el) => el.tagName === 'BUTTON')
      .find((el) => el.textContent.trim() === '↻')!
      .click()
    await flushMicrotasks()
    assert.equal(runLogCalls, 2)
    assert.equal(runLogResolvers.length, 1)

    dash.requests.length = 0
    await clickMainRefresh()
    assert.equal(runsListCalls, 2, 'manual Refresh must refresh underlying Runs & Logs view')
    assert.equal(runLogCalls, 3, 'manual Refresh must force-refresh open terminal Run Log Drawer without coalescing')
    assert.ok(dash.requests.some((r) => r.method === 'fleet.refresh'))
    assert.equal(runLogResolvers.length, 2)

    const staleLogResolve = runLogResolvers.shift()!
    const freshLogResolve = runLogResolvers.shift()!
    freshLogResolve({
      runId: 'run-done-1',
      events: [
        {
          seq: 3,
          runId: 'run-done-1',
          kind: 'phase',
          at: '2026-12-30T10:03:00Z',
          summary: 'Fresh manual terminal run log',
          meta: {}
        }
      ],
      error: null
    })
    runsResolvers.shift()!({ runs: runsState.map((r) => ({ ...r })), error: null })
    await flushMicrotasks()
    assert.ok(dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Fresh manual terminal run log'))

    staleLogResolve({
      runId: 'run-done-1',
      events: [
        {
          seq: 2,
          runId: 'run-done-1',
          kind: 'phase',
          at: '2026-12-30T10:02:00Z',
          summary: 'Stale in-flight run log',
          meta: {}
        }
      ],
      error: null
    })
    await flushMicrotasks()
    assert.ok(dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Fresh manual terminal run log'))
    assert.ok(!dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Stale in-flight run log'))
    await closeDrawer()

    // 3. Board Zoom + BOTH Task Detail Drawer and Run Log Drawer open simultaneously (via "View Logs"):
    //    manual Refresh refreshes Board Zoom, Run Log Drawer, Task Detail Drawer, and snapshot together
    deferFetches = false
    const boardBtnAgain = dash.doc.root.findAll(
      (el) => el.tagName === 'BUTTON' && el.getAttribute('data-board-slug') === 'agent-board'
    )[0]
    assert.ok(boardBtnAgain)
    boardBtnAgain.click()
    await flushMicrotasks()

    const quickInput2 = dash.doc.getElementById('af-global-search')
    assert.ok(quickInput2)
    quickInput2.value = 'agent-board-51'
    quickInput2.dispatchEvent('input')
    quickInput2.dispatchEvent('keydown', { key: 'Enter', metaKey: true, isComposing: false })
    await flushMicrotasks()

    const viewLogsBtn = dash.doc.root
      .querySelector('.detail-overlay')!
      .findAll((el) => el.tagName === 'BUTTON')
      .find((el) => el.textContent.trim() === 'View Logs')
    assert.ok(viewLogsBtn, 'expected View Logs button inside live Task Detail Drawer')
    viewLogsBtn.click()
    await flushMicrotasks()

    const boardBefore = boardDetailCalls
    const logsBefore = runLogCalls
    const taskBefore = taskDetailCalls
    const taskRunsBefore = taskRunsCalls

    dash.requests.length = 0
    await clickMainRefresh()
    assert.equal(boardDetailCalls, boardBefore + 1, 'expected Board Zoom refresh')
    assert.equal(runLogCalls, logsBefore + 1, 'expected open Run Log Drawer refresh')
    assert.equal(taskDetailCalls, taskBefore + 1, 'expected open Task Detail Drawer refresh')
    assert.equal(taskRunsCalls, taskRunsBefore + 1, 'expected open Task Detail runs refresh')
    assert.ok(dash.requests.some((r) => r.method === 'fleet.refresh'))
  } finally {
    dash.cleanup()
  }
})

test('Runs & Logs inline Refresh button supersedes in-flight background loadRuns (force: true) and shows loading state when recovering from a cached error', async () => {
  let snapUpdatedAt = 1000
  const makeRun = (id: string, title: string) => ({
    id,
    kind: 'worker',
    origin: 'daemon',
    board: 'agent-board',
    taskId: 'agent-board-60',
    state: 'succeeded',
    device: 'dev-workstation',
    runner: 'antigravity',
    title,
    startedAt: '2026-12-30T10:00:00Z',
    updatedAt: '2026-12-30T10:01:00Z',
    cwd: null,
    attachHint: null,
    locks: []
  })

  let runsCalls = 0
  let deferRuns = false
  let nextRunsResponse: RunsListPayload = {
    runs: [],
    error: 'runs backend unavailable'
  }
  const runsResolvers: Array<(payload: RunsListPayload) => void> = []

  const dash = mountUiHarness('dashboard', (method) => {
    if (method === 'fleet.snapshot') return makeUiSnapshot({ updatedAt: snapUpdatedAt })
    if (method === 'fleet.runs') {
      runsCalls += 1
      if (deferRuns) {
        return new Promise<RunsListPayload>((resolve) => {
          runsResolvers.push(resolve)
        })
      }
      return nextRunsResponse
    }
    return {}
  })

  try {
    await flushMicrotasks()

    const findInlineRefreshBtn = (): MockElement => {
      const btn = dash.doc.root
        .findAll((el) => el.tagName === 'BUTTON')
        .find((el) => el.textContent.trim() === '↻ Refresh')
      assert.ok(btn, 'expected inline ↻ Refresh button in Runs & Logs view')
      return btn
    }

    const runsNav = dash.doc.root
      .findAll((el) => el.tagName === 'BUTTON' && el.className.includes('nav-item'))
      .find((el) => el.textContent.includes('Runs & Logs'))
    assert.ok(runsNav)
    runsNav.click()
    await flushMicrotasks()
    assert.equal(runsCalls, 1)
    assert.ok(dash.doc.root.textContent.includes('runs backend unavailable'))

    // 1. Cached error state + in-flight background poll: inline Refresh supersedes non-silently and shows loading state
    deferRuns = true
    snapUpdatedAt += 1000
    dash.emit('fleet.updated', makeUiSnapshot({ updatedAt: snapUpdatedAt }))
    await flushMicrotasks()
    assert.equal(runsCalls, 2)
    assert.equal(runsResolvers.length, 1)

    findInlineRefreshBtn().click()
    await flushMicrotasks()
    assert.equal(runsCalls, 3, 'inline ↻ Refresh must supersede background poll when recovering from error')
    assert.equal(runsResolvers.length, 2)
    assert.ok(
      dash.doc.root.textContent.includes('Loading fleet run history…'),
      'recovering from cached error via inline ↻ Refresh must show loading state'
    )
    assert.ok(!dash.doc.root.textContent.includes('runs backend unavailable'))

    // Stale background poll resolving first must not clear loading state or restore error
    const staleErrPollResolve = runsResolvers.shift()!
    const recoveredResolve = runsResolvers.shift()!
    staleErrPollResolve({ runs: [], error: 'stale poll error' })
    await flushMicrotasks()
    assert.ok(
      dash.doc.root.textContent.includes('Loading fleet run history…'),
      'stale superseded poll must not prematurely clear loading state'
    )

    recoveredResolve({ runs: [makeRun('run-3', 'Recovered Runs History v3')], error: null })
    await flushMicrotasks()
    assert.ok(!dash.doc.root.textContent.includes('Loading fleet run history…'))
    assert.ok(dash.doc.root.textContent.includes('Recovered Runs History v3'))

    // 2. Valid cache + in-flight background poll: inline Refresh supersedes silently (force: true)
    snapUpdatedAt += 1000
    dash.emit('fleet.updated', makeUiSnapshot({ updatedAt: snapUpdatedAt }))
    await flushMicrotasks()
    assert.equal(runsCalls, 4)
    assert.equal(runsResolvers.length, 1)

    findInlineRefreshBtn().click()
    await flushMicrotasks()
    assert.equal(
      runsCalls,
      5,
      'inline ↻ Refresh must issue a fresh fleet.runs request instead of coalescing onto in-flight poll'
    )
    assert.equal(runsResolvers.length, 2)
    assert.ok(
      dash.doc.root.textContent.includes('Recovered Runs History v3'),
      'refreshing valid cached runs should remain silent without clearing the visible list'
    )
    assert.ok(!dash.doc.root.textContent.includes('Loading fleet run history…'))

    // Fresh response (#5) arrives before stale background poll (#4); stale response is ignored
    const stalePollResolve = runsResolvers.shift()!
    const freshManualResolve = runsResolvers.shift()!
    freshManualResolve({ runs: [makeRun('run-5', 'Fresh Inline Refresh v5')], error: null })
    await flushMicrotasks()
    assert.ok(dash.doc.root.textContent.includes('Fresh Inline Refresh v5'))

    stalePollResolve({ runs: [makeRun('run-4', 'Stale Background Poll v4')], error: null })
    await flushMicrotasks()
    assert.ok(dash.doc.root.textContent.includes('Fresh Inline Refresh v5'))
    assert.ok(!dash.doc.root.textContent.includes('Stale Background Poll v4'))
  } finally {
    dash.cleanup()
  }
})

test('Task Detail Back navigation re-fetches previously errored tasks non-silently and silently refreshes valid cached tasks', async () => {
  const detailCalls: string[] = []
  let deferTaskDetailId: string | null = null
  const deferredResolvers: Array<(payload: TaskDetailPayload) => void> = []
  let taskAErrMode = true
  let taskCVersion = 1

  const dash = mountUiHarness('dashboard', (method, input) => {
    if (method === 'fleet.snapshot') return makeUiSnapshot()
    if (method === 'fleet.runs') return { runs: [], error: null } satisfies RunsListPayload
    if (method === 'fleet.taskDetail') {
      const taskId = String(input.taskId)
      detailCalls.push(taskId)
      if (deferTaskDetailId === taskId) {
        return new Promise<TaskDetailPayload>((resolve) => {
          deferredResolvers.push(resolve)
        })
      }
      if (taskId === 'agent-board-70') {
        if (taskAErrMode) {
          return {
            taskId,
            detail: null,
            error: 'transient task A fetch error'
          } satisfies TaskDetailPayload
        }
        return makeUiTaskDetail(taskId, 'Recovered Task A', [{ id: 1, text: 'Task A recovered note' }])
      }
      if (taskId === 'agent-board-71') {
        return makeUiTaskDetail(taskId, 'Linked Task B', [{ id: 2, text: 'Task B note' }])
      }
      if (taskId === 'agent-board-72') {
        return makeUiTaskDetail(taskId, `Valid Task C v${taskCVersion}`, [
          { id: taskCVersion, text: `Task C note v${taskCVersion}` }
        ])
      }
      return makeUiTaskDetail(taskId, `Task ${taskId}`, [])
    }
    return {}
  })

  try {
    await flushMicrotasks()

    const openTaskById = async (taskId: string): Promise<void> => {
      const quickInput = dash.doc.getElementById('af-global-search')
      assert.ok(quickInput, 'expected quick search input')
      quickInput.value = taskId
      quickInput.dispatchEvent('input')
      quickInput.dispatchEvent('keydown', { key: 'Enter', metaKey: true, isComposing: false })
      await flushMicrotasks()
    }

    const clickBack = async (): Promise<void> => {
      const backBtn = dash.doc.root
        .querySelector('.detail-overlay')!
        .findAll((el) => el.tagName === 'BUTTON')
        .find((el) => el.textContent.trim() === '← Back')
      assert.ok(backBtn, 'expected ← Back button in Task Detail drawer')
      backBtn.click()
      await flushMicrotasks()
    }

    // 1. Task A fails on initial open -> navigate to Task B -> click ← Back
    await openTaskById('agent-board-70')
    assert.equal(detailCalls.filter((id) => id === 'agent-board-70').length, 1)
    assert.ok(dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('transient task A fetch error'))

    await openTaskById('agent-board-71')
    assert.ok(dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Linked Task B'))

    taskAErrMode = false
    deferTaskDetailId = 'agent-board-70'
    await clickBack()
    assert.equal(
      detailCalls.filter((id) => id === 'agent-board-70').length,
      2,
      '← Back must re-fetch a previously errored task'
    )
    assert.ok(
      dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Loading agent-board-70…'),
      '← Back to a previously errored task must be non-silent and show loading state'
    )
    assert.ok(
      !dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('transient task A fetch error')
    )

    deferredResolvers.shift()!(
      makeUiTaskDetail('agent-board-70', 'Recovered Task A', [{ id: 1, text: 'Task A recovered note' }])
    )
    await flushMicrotasks()
    assert.ok(dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Task A recovered note'))

    // 2. Valid cached Task C -> navigate to Task B -> click ← Back -> silent refresh preserves cache then updates
    deferTaskDetailId = null
    await openTaskById('agent-board-72')
    assert.equal(detailCalls.filter((id) => id === 'agent-board-72').length, 1)
    assert.ok(dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Task C note v1'))

    await openTaskById('agent-board-71')
    assert.ok(dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Linked Task B'))

    taskCVersion = 2
    deferTaskDetailId = 'agent-board-72'
    await clickBack()
    assert.equal(
      detailCalls.filter((id) => id === 'agent-board-72').length,
      2,
      '← Back must silently refresh a valid cached task'
    )
    assert.ok(
      dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Task C note v1'),
      'silent refresh on ← Back must keep valid cached detail visible while fetching'
    )
    assert.ok(
      !dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Loading agent-board-72…')
    )

    deferredResolvers.shift()!(
      makeUiTaskDetail('agent-board-72', 'Valid Task C v2', [{ id: 2, text: 'Task C note v2' }])
    )
    await flushMicrotasks()
    assert.ok(dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Task C note v2'))
  } finally {
    dash.cleanup()
  }
})

test('Run Log Drawer shows loading state when recovering from a cached error via Refresh or reopen and ignores superseded loads', async () => {
  let snapUpdatedAt = 1000
  let logCalls = 0
  let deferLogs = false
  let nextLogsResponse: RunLogsPayload = {
    runId: 'run-1',
    events: [],
    error: 'run logs backend unavailable'
  }
  const logResolvers: Array<(payload: RunLogsPayload) => void> = []

  const dash = mountUiHarness('dashboard', (method, input) => {
    if (method === 'fleet.snapshot') return makeUiSnapshot({ updatedAt: snapUpdatedAt })
    if (method === 'fleet.runLogs') {
      logCalls += 1
      const runId = String(input.runId)
      if (deferLogs) {
        return new Promise<RunLogsPayload>((resolve) => {
          logResolvers.push(resolve)
        })
      }
      return { ...nextLogsResponse, runId }
    }
    return {}
  })

  try {
    await flushMicrotasks()

    const openRunLog = async (): Promise<void> => {
      const logsBtn = dash.doc.root
        .findAll((el) => el.tagName === 'BUTTON')
        .find((el) => el.textContent.trim() === 'Logs')
      assert.ok(logsBtn, 'expected Logs button on live run card')
      logsBtn.click()
      await flushMicrotasks()
    }

    const clickDrawerRefresh = async (): Promise<void> => {
      const refreshBtn = dash.doc.root
        .querySelector('.detail-overlay')!
        .findAll((el) => el.tagName === 'BUTTON')
        .find((el) => el.textContent.trim() === '↻')
      assert.ok(refreshBtn, 'expected ↻ button in Run Log Drawer')
      refreshBtn.click()
      await flushMicrotasks()
    }

    const closeDrawer = async (): Promise<void> => {
      const closeBtn = dash.doc.root
        .querySelector('.detail-overlay')!
        .findAll((el) => el.tagName === 'BUTTON')
        .find((el) => el.textContent.trim() === '✕')
      assert.ok(closeBtn, 'expected ✕ button in Run Log Drawer')
      closeBtn.click()
      await flushMicrotasks()
    }

    // 1. Initial open caches an error payload
    await openRunLog()
    assert.equal(logCalls, 1)
    assert.ok(dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('run logs backend unavailable'))

    // 2. Background poll starts silently; drawer ↻ supersedes non-silently and shows loading state
    deferLogs = true
    snapUpdatedAt += 1000
    dash.emit('fleet.updated', makeUiSnapshot({ updatedAt: snapUpdatedAt }))
    await flushMicrotasks()
    assert.equal(logCalls, 2)
    assert.equal(logResolvers.length, 1)

    await clickDrawerRefresh()
    assert.equal(logCalls, 3)
    assert.equal(logResolvers.length, 2)
    assert.ok(
      dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Loading structured run events…'),
      'retrying cached error in Run Log Drawer must render loading state'
    )
    assert.ok(
      !dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('run logs backend unavailable')
    )

    // Superseded background poll resolving first must not clear loading state or restore error
    const stalePollResolve = logResolvers.shift()!
    const retryResolve = logResolvers.shift()!
    stalePollResolve({ runId: 'run-1', events: [], error: 'stale poll error' })
    await flushMicrotasks()
    assert.ok(
      dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Loading structured run events…'),
      'superseded run log poll must not clear loading state prematurely'
    )

    retryResolve({
      runId: 'run-1',
      events: [
        {
          seq: 1,
          runId: 'run-1',
          kind: 'phase',
          at: '2026-12-30T10:00:00Z',
          summary: 'Recovered run log event',
          meta: {}
        }
      ],
      error: null
    })
    await flushMicrotasks()
    assert.ok(dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Recovered run log event'))

    // 3. Re-opening a run with a cached error shows loading state until retry resolves
    deferLogs = false
    nextLogsResponse = { runId: 'run-1', events: [], error: 'second transient error' }
    await clickDrawerRefresh()
    assert.ok(dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('second transient error'))
    await closeDrawer()

    deferLogs = true
    await openRunLog()
    assert.equal(logResolvers.length, 1)
    assert.ok(
      dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Loading structured run events…'),
      'reopening a cached-error run log must render loading state'
    )

    logResolvers.shift()!({
      runId: 'run-1',
      events: [
        {
          seq: 2,
          runId: 'run-1',
          kind: 'phase',
          at: '2026-12-30T10:01:00Z',
          summary: 'Reopened recovered event',
          meta: {}
        }
      ],
      error: null
    })
    await flushMicrotasks()
    assert.ok(dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Reopened recovered event'))
  } finally {
    dash.cleanup()
  }
})

test('Board Zoom shows loading state when recovering from a cached error via manual Refresh, selectScope, or runAction and guards finally cleanup with sequence checks', async () => {
  let snapUpdatedAt = 1000
  let boardDetailCalls = 0
  let deferBoard = false
  let nextBoardResponse: BoardDetailPayload = {
    board: 'agent-board',
    tasks: [],
    iceboxTasks: [],
    recentDone: [],
    recentDropped: [],
    error: 'board detail backend unavailable'
  }
  const boardResolvers: Array<(payload: BoardDetailPayload) => void> = []

  const dash = mountUiHarness('dashboard', (method) => {
    if (method === 'fleet.snapshot' || method === 'fleet.refresh') {
      return makeUiSnapshot({ updatedAt: snapUpdatedAt })
    }
    if (method === 'fleet.togglePause') {
      return { ok: true, message: 'Paused agent-board' } satisfies ActionResult
    }
    if (method === 'fleet.boardDetail') {
      boardDetailCalls += 1
      if (deferBoard) {
        return new Promise<BoardDetailPayload>((resolve) => {
          boardResolvers.push(resolve)
        })
      }
      return nextBoardResponse
    }
    return {}
  })

  try {
    await flushMicrotasks()

    const clickBoardScope = async (): Promise<void> => {
      const btn = dash.doc.root.findAll(
        (el) => el.tagName === 'BUTTON' && el.getAttribute('data-board-slug') === 'agent-board'
      )[0]
      assert.ok(btn, 'expected agent-board nav button')
      btn.click()
      await flushMicrotasks()
    }

    const clickAllScope = async (): Promise<void> => {
      const btn = dash.doc.root
        .findAll((el) => el.tagName === 'BUTTON' && el.className.includes('nav-item'))
        .find((el) => el.textContent.includes('All Fleet'))
      assert.ok(btn, 'expected All Fleet nav button')
      btn.click()
      await flushMicrotasks()
    }

    const clickMainRefresh = async (): Promise<void> => {
      const btn = dash.doc.root
        .findAll((el) => el.tagName === 'BUTTON')
        .find((el) => el.getAttribute('title') === 'Refresh now' && el.textContent.trim() === '↻')
      assert.ok(btn, 'expected top-level manual Refresh button')
      btn.click()
      await flushMicrotasks()
    }

    // 1. Initial Board Zoom load caches an error
    await clickBoardScope()
    assert.equal(boardDetailCalls, 1)
    assert.ok(dash.doc.root.textContent.includes('board detail backend unavailable'))

    // 2. Re-entering Board Zoom via selectScope after a cached error runs non-silently and shows loading state
    await clickAllScope()
    deferBoard = true
    await clickBoardScope()
    assert.equal(boardDetailCalls, 2)
    assert.equal(boardResolvers.length, 1)
    assert.ok(
      dash.doc.root.textContent.includes('Loading agent-board tasks'),
      'selectScope into cached-error Board Zoom must run non-silently and show loading state'
    )
    assert.ok(!dash.doc.root.textContent.includes('board detail backend unavailable'))

    // 3. Running an action (Pause) while Board Zoom has a cached error supersedes non-silently;
    //    earlier superseded load resolving first must not clear loading state prematurely
    const pauseBtn = dash.doc.root
      .findAll((el) => el.tagName === 'BUTTON')
      .find((el) => el.textContent.trim() === 'Pause')
    assert.ok(pauseBtn, 'expected Pause button in Board Zoom topbar')
    pauseBtn.click()
    await flushMicrotasks()
    assert.equal(boardDetailCalls, 3)
    assert.equal(boardResolvers.length, 2)
    assert.ok(dash.doc.root.textContent.includes('Loading agent-board tasks'))

    const supersededSelectResolve = boardResolvers.shift()!
    const actionRefreshResolve = boardResolvers.shift()!
    supersededSelectResolve({
      board: 'agent-board',
      tasks: [],
      iceboxTasks: [],
      recentDone: [],
      recentDropped: [],
      error: 'superseded selectScope error'
    })
    await flushMicrotasks()
    assert.ok(
      dash.doc.root.textContent.includes('Loading agent-board tasks'),
      'superseded non-silent loadBoardDetail must not clear loading state for newer load'
    )

    actionRefreshResolve({
      board: 'agent-board',
      tasks: [],
      iceboxTasks: [],
      recentDone: [],
      recentDropped: [],
      error: 'board still down after pause'
    })
    await flushMicrotasks()
    assert.ok(dash.doc.root.textContent.includes('board still down after pause'))

    // 4. Background poll starts silently; manual Refresh supersedes non-silently and shows loading state
    snapUpdatedAt += 1000
    dash.emit('fleet.updated', makeUiSnapshot({ updatedAt: snapUpdatedAt }))
    await flushMicrotasks()
    assert.equal(boardDetailCalls, 4)
    assert.equal(boardResolvers.length, 1)

    await clickMainRefresh()
    assert.equal(boardDetailCalls, 5)
    assert.equal(boardResolvers.length, 2)
    assert.ok(
      dash.doc.root.textContent.includes('Loading agent-board tasks'),
      'manual Refresh on cached-error Board Zoom must render loading state'
    )
    assert.ok(!dash.doc.root.textContent.includes('board still down after pause'))

    // Superseded background poll resolving first must not clear loadingBoard prematurely
    const stalePollResolve = boardResolvers.shift()!
    const freshRetryResolve = boardResolvers.shift()!
    stalePollResolve({
      board: 'agent-board',
      tasks: [],
      iceboxTasks: [],
      recentDone: [],
      recentDropped: [],
      error: 'stale board poll error'
    })
    await flushMicrotasks()
    assert.ok(
      dash.doc.root.textContent.includes('Loading agent-board tasks'),
      'superseded loadBoardDetail must not clear loading state prematurely'
    )

    freshRetryResolve({
      board: 'agent-board',
      tasks: [makeUiTask('agent-board-81', 'Recovered Board Zoom Task')],
      iceboxTasks: [],
      recentDone: [],
      recentDropped: [],
      error: null
    })
    await flushMicrotasks()
    assert.ok(!dash.doc.root.textContent.includes('Loading agent-board tasks'))
    assert.ok(dash.doc.root.textContent.includes('Recovered Board Zoom Task'))
  } finally {
    dash.cleanup()
  }
})

test('Asks history shows loading state when recovering from a cached error via manual Refresh, selectScope, or tab retry and guards finally cleanup with per-status sequence checks', async () => {
  let snapUpdatedAt = 1000
  let asksCalls = 0
  let deferAsks = false
  const nextAnsweredResponse: AsksListPayload = {
    status: 'answered',
    board: null,
    asks: [],
    error: 'asks history unavailable'
  }
  const asksResolvers: Array<{ status: string; resolve: (payload: AsksListPayload) => void }> = []

  const dash = mountUiHarness('dashboard', (method, input) => {
    if (method === 'fleet.snapshot' || method === 'fleet.refresh') {
      return makeUiSnapshot({ updatedAt: snapUpdatedAt })
    }
    if (method === 'fleet.asks') {
      asksCalls += 1
      const status = String(input.status)
      if (deferAsks) {
        return new Promise<AsksListPayload>((resolve) => {
          asksResolvers.push({ status, resolve })
        })
      }
      if (status === 'answered') return nextAnsweredResponse
      return { status, board: null, asks: [], error: null } satisfies AsksListPayload
    }
    return {}
  })

  try {
    await flushMicrotasks()

    const clickNav = async (label: string): Promise<void> => {
      const btn = dash.doc.root
        .findAll((el) => el.tagName === 'BUTTON' && el.className.includes('nav-item'))
        .find((el) => el.textContent.includes(label))
      assert.ok(btn, `expected ${label} nav button`)
      btn.click()
      await flushMicrotasks()
    }

    const clickAsksTab = async (label: string): Promise<void> => {
      const btn = dash.doc.root
        .findAll((el) => el.tagName === 'BUTTON' && el.className.includes('tier-tab'))
        .find((el) => el.textContent.trim() === label)
      assert.ok(btn, `expected ${label} asks tab`)
      btn.click()
      await flushMicrotasks()
    }

    const clickMainRefresh = async (): Promise<void> => {
      const btn = dash.doc.root
        .findAll((el) => el.tagName === 'BUTTON')
        .find((el) => el.getAttribute('title') === 'Refresh now' && el.textContent.trim() === '↻')
      assert.ok(btn, 'expected top-level manual Refresh button')
      btn.click()
      await flushMicrotasks()
    }

    // 1. Open Asks -> Answered tab caches an error
    await clickNav('Needs You')
    await clickAsksTab('Answered')
    assert.equal(asksCalls, 1)
    assert.ok(dash.doc.root.textContent.includes('asks history unavailable'))

    // 2. Leave Asks -> selectScope back into cached-error Asks history runs non-silently and shows loading state
    await clickNav('All Fleet')
    deferAsks = true
    await clickNav('Needs You')
    assert.equal(asksCalls, 2)
    assert.equal(asksResolvers.length, 1)
    assert.equal(asksResolvers[0].status, 'answered')
    assert.ok(
      dash.doc.root.textContent.includes('Loading ask history…'),
      'selectScope into cached-error Asks history must run non-silently and show loading state'
    )
    assert.ok(!dash.doc.root.textContent.includes('asks history unavailable'))

    asksResolvers.shift()!.resolve({
      status: 'answered',
      board: null,
      asks: [],
      error: 'answered cache errored again'
    })
    await flushMicrotasks()
    assert.ok(dash.doc.root.textContent.includes('answered cache errored again'))

    // 3. Background poll starts silently; manual Refresh supersedes non-silently and shows loading state
    snapUpdatedAt += 1000
    dash.emit('fleet.updated', makeUiSnapshot({ updatedAt: snapUpdatedAt }))
    await flushMicrotasks()
    assert.equal(asksCalls, 3)
    assert.equal(asksResolvers.length, 1)

    await clickMainRefresh()
    assert.equal(asksCalls, 4)
    assert.equal(asksResolvers.length, 2)
    assert.ok(
      dash.doc.root.textContent.includes('Loading ask history…'),
      'manual Refresh on cached-error Asks history must render loading state'
    )
    assert.ok(!dash.doc.root.textContent.includes('answered cache errored again'))

    // Superseded background poll resolving first must not clear loading state prematurely
    const stalePoll = asksResolvers.shift()!
    const freshRetry = asksResolvers.shift()!
    stalePoll.resolve({ status: 'answered', board: null, asks: [], error: 'stale asks poll error' })
    await flushMicrotasks()
    assert.ok(
      dash.doc.root.textContent.includes('Loading ask history…'),
      'superseded loadAsks must not clear loading state prematurely'
    )

    freshRetry.resolve({
      status: 'answered',
      board: null,
      asks: [
        {
          id: 901,
          board: 'agent-board',
          task: 'agent-board-90',
          kind: 'question',
          status: 'answered',
          question: 'Recovered answered ask',
          options: ['Yes'],
          agent: 'antigravity:abcd',
          answer: 'Yes',
          answeredVia: 'cli',
          answeredAt: '2026-12-30T10:05:00Z',
          createdAt: '2026-12-30T10:00:00Z'
        }
      ],
      error: null
    })
    await flushMicrotasks()
    assert.ok(!dash.doc.root.textContent.includes('Loading ask history…'))
    assert.ok(dash.doc.root.textContent.includes('Recovered answered ask'))

    // 4. Per-status isolation: switching to All History while Answered is in flight;
    //    All History error clears its own loading state, and retrying All History shows loading state
    await clickAsksTab('Answered')
    assert.equal(asksResolvers.length, 1)
    assert.equal(asksResolvers[0].status, 'answered')

    await clickAsksTab('All History')
    assert.equal(asksResolvers.length, 2)
    assert.equal(asksResolvers[1].status, 'all')
    assert.ok(dash.doc.root.textContent.includes('Loading ask history…'))

    const answeredInFlight = asksResolvers.shift()!
    const allHistoryInFlight = asksResolvers.shift()!
    allHistoryInFlight.resolve({
      status: 'all',
      board: null,
      asks: [],
      error: 'all history fetch failed'
    })
    await flushMicrotasks()
    assert.ok(
      dash.doc.root.textContent.includes('all history fetch failed'),
      'All History error must render even while a different asks filter is still in flight'
    )
    assert.ok(!dash.doc.root.textContent.includes('Loading ask history…'))

    // Retrying All History by clicking its tab again shows loading state until resolved
    await clickAsksTab('All History')
    assert.equal(asksResolvers.length, 1)
    assert.ok(dash.doc.root.textContent.includes('Loading ask history…'))

    // Earlier Answered request finishing does not clear All History loading state
    answeredInFlight.resolve({ status: 'answered', board: null, asks: [], error: null })
    await flushMicrotasks()
    assert.ok(
      dash.doc.root.textContent.includes('Loading ask history…'),
      'completing a different asks filter must not clear active tab loading state'
    )

    asksResolvers.shift()!.resolve({ status: 'all', board: null, asks: [], error: null })
    await flushMicrotasks()
    assert.ok(dash.doc.root.textContent.includes('No all asks found.'))
  } finally {
    dash.cleanup()
  }
})

test('clicking a run row inside Task Detail Drawer opens Run Logs without re-fetching taskDetail while Runs & Logs and All Fleet preserve row routing', async () => {
  const taskDetailCalls: string[] = []
  const runLogCalls: string[] = []
  const taskRunsCalls: Array<Record<string, unknown>> = []

  const taskRun = {
    id: 'run-task-finished-1',
    board: 'agent-board',
    taskId: 'agent-board-52',
    title: 'work agent-board-52 Finished task run',
    kind: 'worker',
    origin: 'managed',
    runner: 'acp',
    device: 'dev-workstation',
    state: 'succeeded',
    startedAt: '2026-12-30T10:00:00Z',
    updatedAt: '2026-12-30T10:05:00Z',
    cwd: null,
    attachHint: null,
    locks: []
  }

  const tasklessRun = {
    id: 'run-taskless-1',
    board: 'agent-board',
    taskId: null,
    title: 'goal review agent-board Maintenance',
    kind: 'review',
    origin: 'managed',
    runner: 'acp',
    device: 'dev-workstation',
    state: 'succeeded',
    startedAt: '2026-12-30T10:06:00Z',
    updatedAt: '2026-12-30T10:08:00Z',
    cwd: null,
    attachHint: null,
    locks: []
  }

  const snap = makeUiSnapshot({
    snapshot: {
      ...makeUiSnapshot().snapshot,
      runs: [taskRun, tasklessRun]
    }
  })

  const makeHandler =
    () =>
    (method: string, input: Record<string, unknown>) => {
      if (method === 'fleet.snapshot') return snap
      if (method === 'fleet.taskDetail') {
        const taskId = String(input.taskId)
        taskDetailCalls.push(taskId)
        return makeUiTaskDetail(taskId, `Detail for ${taskId}`)
      }
      if (method === 'fleet.runs') {
        taskRunsCalls.push(input)
        if (input.taskId === 'agent-board-52') {
          return { runs: [taskRun], error: null } satisfies RunsListPayload
        }
        return { runs: [taskRun, tasklessRun], error: null } satisfies RunsListPayload
      }
      if (method === 'fleet.runLogs') {
        const runId = String(input.runId)
        runLogCalls.push(runId)
        return {
          runId,
          events: [
            {
              seq: 1,
              runId,
              kind: 'phase',
              at: '2026-12-30T10:01:00Z',
              summary: `Event for ${runId}`,
              meta: {}
            }
          ],
          error: null
        } satisfies RunLogsPayload
      }
      return {}
    }

  const dash = mountUiHarness('dashboard', makeHandler())

  try {
    await flushMicrotasks()

    const findCompactRunRow = (root: ReturnType<typeof dash.doc.root.querySelector>, needle: string) =>
      root!
        .findAll((el) => el.tagName === 'DIV' && el.className.includes('compact-row'))
        .find((el) => el.textContent.includes(needle))

    const closeDrawer = async (): Promise<void> => {
      const closeBtn = dash.doc.root
        .querySelector('.detail-overlay')!
        .findAll((el) => el.tagName === 'BUTTON')
        .find((el) => el.textContent.trim() === '✕')
      assert.ok(closeBtn, 'expected ✕ close button in drawer')
      closeBtn.click()
      await flushMicrotasks()
    }

    // 1. All Fleet (Recently Finished): clicking a run row with taskId opens Task Detail Drawer
    const allFleetTaskRow = findCompactRunRow(dash.doc.root, 'Finished task run')
    assert.ok(allFleetTaskRow, 'expected task run row in All Fleet Recently Finished')
    allFleetTaskRow.click()
    await flushMicrotasks()

    assert.deepEqual(taskDetailCalls, ['agent-board-52'])
    assert.deepEqual(runLogCalls, [])
    assert.ok(
      dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Detail for agent-board-52'),
      'clicking a run with taskId in All Fleet must open Task Detail Drawer'
    )

    // 2. Inside Task Detail Drawer's Runs section: clicking the run row opens Run Log Drawer
    //    directly without triggering a redundant fleet.taskDetail or task fleet.runs request
    const taskRunsCallsBeforeRowClick = taskRunsCalls.length
    const drawerRunRow = findCompactRunRow(
      dash.doc.root.querySelector('.detail-overlay'),
      'Finished task run'
    )
    assert.ok(drawerRunRow, 'expected run row inside Task Detail Drawer Runs section')
    drawerRunRow.click()
    await flushMicrotasks()

    assert.deepEqual(
      taskDetailCalls,
      ['agent-board-52'],
      'clicking a run row inside Task Detail Drawer must not trigger a redundant fleet.taskDetail request'
    )
    assert.equal(
      taskRunsCalls.length,
      taskRunsCallsBeforeRowClick,
      'clicking a run row inside Task Detail Drawer must not trigger a redundant fleet.runs request'
    )
    assert.deepEqual(runLogCalls, ['run-task-finished-1'])
    assert.ok(
      dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Event for run-task-finished-1'),
      'clicking a run row inside Task Detail Drawer must open Run Log Drawer'
    )

    // Closing Run Log Drawer returns to the open Task Detail Drawer; closing that clears overlay
    await closeDrawer()
    assert.ok(
      dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Detail for agent-board-52'),
      'closing Run Log Drawer must return to Task Detail Drawer'
    )
    await closeDrawer()
    assert.equal(dash.doc.root.querySelector('.detail-overlay'), null)

    // 3. All Fleet (Recently Finished): clicking a taskless run row opens Run Log Drawer
    const allFleetTasklessRow = findCompactRunRow(dash.doc.root, 'Maintenance')
    assert.ok(allFleetTasklessRow, 'expected taskless run row in All Fleet Recently Finished')
    allFleetTasklessRow.click()
    await flushMicrotasks()

    assert.deepEqual(taskDetailCalls, ['agent-board-52'])
    assert.deepEqual(runLogCalls, ['run-task-finished-1', 'run-taskless-1'])
    assert.ok(
      dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Event for run-taskless-1'),
      'clicking a taskless run row in All Fleet must open Run Log Drawer'
    )
    await closeDrawer()

    // 4. Runs & Logs scope: run row with taskId opens Task Detail; taskless run row opens Run Logs
    const runsNav = dash.doc.root
      .findAll((el) => el.tagName === 'BUTTON' && el.className.includes('nav-item'))
      .find((el) => el.textContent.includes('Runs & Logs'))
    assert.ok(runsNav, 'expected Runs & Logs nav item')
    runsNav.click()
    await flushMicrotasks()

    const runsViewTaskRow = findCompactRunRow(dash.doc.root, 'Finished task run')
    assert.ok(runsViewTaskRow, 'expected task run row in Runs & Logs')
    runsViewTaskRow.click()
    await flushMicrotasks()

    assert.deepEqual(taskDetailCalls, ['agent-board-52', 'agent-board-52'])
    assert.deepEqual(runLogCalls, ['run-task-finished-1', 'run-taskless-1'])
    assert.ok(
      dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Detail for agent-board-52'),
      'clicking a run with taskId in Runs & Logs must open Task Detail Drawer'
    )
    await closeDrawer()

    const runsViewTasklessRow = findCompactRunRow(dash.doc.root, 'Maintenance')
    assert.ok(runsViewTasklessRow, 'expected taskless run row in Runs & Logs')
    runsViewTasklessRow.click()
    await flushMicrotasks()

    assert.deepEqual(taskDetailCalls, ['agent-board-52', 'agent-board-52'])
    assert.deepEqual(runLogCalls, ['run-task-finished-1', 'run-taskless-1', 'run-taskless-1'])
    assert.ok(
      dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Event for run-taskless-1'),
      'clicking a taskless run row in Runs & Logs must open Run Log Drawer'
    )
  } finally {
    dash.cleanup()
  }

  // 5. Sidebar Task Detail Drawer: clicking a run row also opens Run Log Drawer without re-fetching taskDetail
  taskDetailCalls.length = 0
  runLogCalls.length = 0
  const sb = mountUiHarness('sidebar', makeHandler())
  try {
    await flushMicrotasks()

    const sbTaskRow = sb.doc.root
      .findAll((el) => el.tagName === 'DIV' && el.className.includes('compact-row'))
      .find((el) => el.textContent.includes('Finished task run'))
    assert.ok(sbTaskRow, 'expected task run row in Sidebar Recently Finished')
    sbTaskRow.click()
    await flushMicrotasks()

    assert.deepEqual(taskDetailCalls, ['agent-board-52'])
    assert.deepEqual(runLogCalls, [])
    assert.ok(sb.doc.root.textContent.includes('Detail for agent-board-52'))

    const sbDrawerRunRow = sb.doc.root
      .findAll((el) => el.tagName === 'DIV' && el.className.includes('compact-row'))
      .find((el) => el.textContent.includes('Finished task run'))
    assert.ok(sbDrawerRunRow, 'expected run row inside Sidebar Task Detail Drawer')
    sbDrawerRunRow.click()
    await flushMicrotasks()

    assert.deepEqual(
      taskDetailCalls,
      ['agent-board-52'],
      'clicking a run row inside Sidebar Task Detail Drawer must not re-fetch fleet.taskDetail'
    )
    assert.deepEqual(runLogCalls, ['run-task-finished-1'])
    assert.ok(sb.doc.root.textContent.includes('Event for run-task-finished-1'))
  } finally {
    sb.cleanup()
  }
})

test('selectScope via fleet.focusScope closes open Dashboard and Sidebar drawers, clears taskHistory, and renders the target scope', async () => {
  const taskDetailCalls: string[] = []
  const runLogCalls: string[] = []
  const boardDetailCalls: string[] = []

  const liveRun = {
    id: 'run-live-scope-1',
    board: 'agent-board',
    taskId: 'agent-board-90',
    title: 'work agent-board-90 Live drawer task',
    kind: 'worker',
    origin: 'managed',
    runner: 'acp',
    device: 'dev-workstation',
    state: 'running',
    startedAt: '2026-12-30T10:00:00Z',
    updatedAt: '2026-12-30T10:01:00Z',
    cwd: null,
    attachHint: null,
    locks: []
  }

  const tasklessLiveRun = {
    id: 'run-taskless-scope-2',
    board: 'agent-board',
    taskId: null,
    title: 'goal review agent-board Routine check',
    kind: 'review',
    origin: 'managed',
    runner: 'acp',
    device: 'dev-workstation',
    state: 'succeeded',
    startedAt: '2026-12-30T09:50:00Z',
    updatedAt: '2026-12-30T09:55:00Z',
    cwd: null,
    attachHint: null,
    locks: []
  }

  const makeSnap = (runState: string, updatedAt: number): FleetStatePayload =>
    makeUiSnapshot({
      updatedAt,
      snapshot: {
        ...makeUiSnapshot().snapshot,
        runs: [{ ...liveRun, state: runState }, tasklessLiveRun],
        asks: [
          {
            id: 901,
            board: 'agent-board',
            task: 'agent-board-90',
            kind: 'action',
            status: 'open',
            question: 'Confirm scope switch ask',
            options: ['Approve'],
            agent: 'worker:90',
            answer: null,
            answeredAt: null,
            answeredVia: null,
            createdAt: '2026-12-30T10:00:00Z'
          }
        ],
        activeTasks: [
          {
            ...makeUiTask('agent-board-90', 'Live drawer task'),
            status: runState === 'running' ? 'doing' : 'done'
          }
        ],
        devices: [
          {
            name: 'dev-workstation',
            role: 'runner',
            status: 'online',
            preference: 10,
            runners: ['acp'],
            capabilities: ['orca'],
            repos: [],
            freeUnits: 8,
            totalUnits: 12,
            telemetryAt: null,
            taints: []
          }
        ]
      }
    })

  const makeHandler = () => (method: string, input: Record<string, unknown>) => {
    if (method === 'fleet.snapshot') return makeSnap('running', 1000)
    if (method === 'fleet.taskDetail') {
      const taskId = String(input.taskId)
      taskDetailCalls.push(taskId)
      const base = makeUiTaskDetail(taskId, `Detail for ${taskId}`)
      if (taskId === 'agent-board-90' && base.detail) {
        base.detail.parent = 'agent-board-parent'
      }
      return base
    }
    if (method === 'fleet.runs') {
      if (input.taskId === 'agent-board-90') {
        return { runs: [liveRun], error: null } satisfies RunsListPayload
      }
      return { runs: [liveRun, tasklessLiveRun], error: null } satisfies RunsListPayload
    }
    if (method === 'fleet.runLogs') {
      const runId = String(input.runId)
      runLogCalls.push(runId)
      return {
        runId,
        events: [
          {
            seq: 1,
            runId,
            kind: 'phase',
            at: '2026-12-30T10:01:00Z',
            summary: `Log event for ${runId}`,
            meta: {}
          }
        ],
        error: null
      } satisfies RunLogsPayload
    }
    if (method === 'fleet.boardDetail') {
      const board = String(input.board)
      boardDetailCalls.push(board)
      return {
        board,
        tasks: [makeUiTask('agent-board-91', 'Board zoom target task', board)],
        iceboxTasks: [],
        recentDone: [],
        recentDropped: [],
        error: null
      } satisfies BoardDetailPayload
    }
    return {}
  }

  // 1. Dashboard: Task Detail Drawer with populated taskHistory is dismissed by fleet.focusScope -> fleet
  const dash = mountUiHarness('dashboard', makeHandler())
  try {
    await flushMicrotasks()

    const openTaskFromLiveRow = async () => {
      const taskBtn = dash.doc.root
        .findAll((el) => el.tagName === 'BUTTON')
        .find((el) => el.textContent.includes('agent-board-90'))
      assert.ok(taskBtn, 'expected button to open agent-board-90 Task Detail')
      taskBtn.click()
      await flushMicrotasks()
    }

    await openTaskFromLiveRow()
    assert.ok(
      dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Detail for agent-board-90'),
      'expected Task Detail Drawer open for agent-board-90'
    )

    // Navigate to linked parent task so taskHistory = ['agent-board-90']
    const parentLink = dash.doc.root
      .querySelector('.detail-overlay')!
      .findAll((el) => el.tagName === 'BUTTON')
      .find((el) => el.textContent.includes('agent-board-parent'))
    assert.ok(parentLink, 'expected parent task link inside Task Detail Drawer')
    parentLink.click()
    await flushMicrotasks()

    const overlayBeforeFocus = dash.doc.root.querySelector('.detail-overlay')!
    assert.ok(overlayBeforeFocus.textContent.includes('Detail for agent-board-parent'))
    assert.ok(
      overlayBeforeFocus
        .findAll((el) => el.tagName === 'BUTTON')
        .some((el) => el.textContent.includes('← Back')),
      'expected ← Back button when taskHistory is non-empty'
    )

    // External navigation (e.g. Quota status-bar pill -> fleet)
    dash.emit('fleet.focusScope', { scope: 'fleet', surface: 'dashboard' })
    await flushMicrotasks()

    assert.equal(
      dash.doc.root.querySelector('.detail-overlay'),
      null,
      'fleet.focusScope must dismiss open Dashboard Task Detail Drawer'
    )
    assert.ok(
      dash.doc.root.textContent.includes('Fleet Devices'),
      'Dashboard must render target fleet scope'
    )

    // Switch back to all and open agent-board-90 again: taskHistory must have been cleared (no ← Back)
    dash.emit('fleet.focusScope', { scope: 'all', surface: 'dashboard' })
    await flushMicrotasks()
    await openTaskFromLiveRow()

    const reopenedOverlay = dash.doc.root.querySelector('.detail-overlay')!
    assert.ok(reopenedOverlay.textContent.includes('Detail for agent-board-90'))
    assert.equal(
      reopenedOverlay
        .findAll((el) => el.tagName === 'BUTTON')
        .some((el) => el.textContent.includes('← Back')),
      false,
      'taskHistory must be cleared by selectScope so reopened Task Detail has no stale ← Back button'
    )

    // 2. Dashboard: Run Log Drawer opened on top of Task Detail Drawer (both activeTaskId & activeRunLogId set)
    //    must both be cleared by fleet.focusScope -> asks
    const drawerRunRow = reopenedOverlay
      .findAll((el) => el.tagName === 'DIV' && el.className.includes('compact-row'))
      .find((el) => el.textContent.includes('Live drawer task'))
    assert.ok(drawerRunRow, 'expected run row inside Task Detail Drawer')
    drawerRunRow.click()
    await flushMicrotasks()

    assert.ok(
      dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Log event for run-live-scope-1'),
      'expected Run Log Drawer open on top of Task Detail Drawer'
    )

    const taskDetailCallsBeforeAsks = taskDetailCalls.length
    const runLogCallsBeforeAsks = runLogCalls.length

    // External navigation (e.g. Sidebar Full -> asks)
    dash.emit('fleet.focusScope', { scope: 'asks', surface: 'dashboard' })
    await flushMicrotasks()

    assert.equal(
      dash.doc.root.querySelector('.detail-overlay'),
      null,
      'fleet.focusScope must clear both activeRunLogId and activeTaskId so no stale .detail-overlay remains'
    )
    assert.ok(
      dash.doc.root.textContent.includes('Confirm scope switch ask'),
      'Dashboard must render target asks scope'
    )

    // Transitioning the previously-open run/task to terminal via fleet.updated must not re-fetch closed drawers
    dash.emit('fleet.updated', makeSnap('succeeded', 2000))
    await flushMicrotasks()
    assert.equal(
      taskDetailCalls.length,
      taskDetailCallsBeforeAsks,
      'closed Task Detail Drawer must not refresh on subsequent fleet.updated'
    )
    assert.equal(
      runLogCalls.length,
      runLogCallsBeforeAsks,
      'closed Run Log Drawer must not refresh on subsequent fleet.updated'
    )

    // 3. Dashboard: standalone Run Log Drawer dismissed by fleet.focusScope -> board zoom
    dash.emit('fleet.focusScope', { scope: 'all', surface: 'dashboard' })
    await flushMicrotasks()

    const tasklessRow = dash.doc.root
      .findAll((el) => el.tagName === 'DIV' && el.className.includes('compact-row'))
      .find((el) => el.textContent.includes('Routine check'))
    assert.ok(tasklessRow, 'expected taskless run row in All Fleet')
    tasklessRow.click()
    await flushMicrotasks()

    assert.ok(
      dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Log event for run-taskless-scope-2'),
      'expected standalone Run Log Drawer open'
    )

    dash.emit('fleet.focusScope', { scope: 'agent-board', surface: 'dashboard' })
    await flushMicrotasks()

    assert.equal(
      dash.doc.root.querySelector('.detail-overlay'),
      null,
      'fleet.focusScope to board scope must dismiss open Run Log Drawer'
    )
    assert.deepEqual(boardDetailCalls, ['agent-board'])
    assert.ok(
      dash.doc.root.textContent.includes('Board zoom target task'),
      'Dashboard must render target board zoom scope'
    )
  } finally {
    dash.cleanup()
  }

  // 4. Sidebar: drawer closing and taskHistory reset on selectScope remain intact
  const sb = mountUiHarness('sidebar', makeHandler())
  try {
    await flushMicrotasks()

    const openSbTask = async () => {
      const card = sb.doc.root
        .findAll((el) => el.tagName === 'DIV' && el.className.includes('card-clickable'))
        .find((el) => el.textContent.includes('Live drawer task'))
      assert.ok(card, 'expected live work card in Sidebar')
      card.click()
      await flushMicrotasks()
    }

    await openSbTask()
    assert.ok(sb.doc.root.textContent.includes('Detail for agent-board-90'))

    const sbParent = sb.doc.root
      .findAll((el) => el.tagName === 'BUTTON')
      .find((el) => el.textContent.includes('agent-board-parent'))
    assert.ok(sbParent, 'expected parent link in Sidebar Task Detail')
    sbParent.click()
    await flushMicrotasks()
    assert.ok(sb.doc.root.textContent.includes('Detail for agent-board-parent'))

    sb.emit('fleet.focusScope', { scope: 'asks', surface: 'sidebar' })
    await flushMicrotasks()

    assert.ok(
      !sb.doc.root.textContent.includes('Detail for agent-board-parent'),
      'Sidebar fleet.focusScope must dismiss open Task Detail view'
    )
    assert.ok(
      sb.doc.root.textContent.includes('Confirm scope switch ask'),
      'Sidebar must switch to asks tab'
    )

    sb.emit('fleet.focusScope', { scope: 'all', surface: 'sidebar' })
    await flushMicrotasks()
    await openSbTask()
    assert.equal(
      sb.doc.root
        .findAll((el) => el.tagName === 'BUTTON')
        .some((el) => el.textContent.includes('← Back')),
      false,
      'Sidebar selectScope must clear taskHistory'
    )
  } finally {
    sb.cleanup()
  }
})

test('Board Zoom omits detail-derived health stats and tier-tab count pills on cached error and during retry loading, then restores them on recovery', async () => {
  let deferBoard = false
  let boardResolver: ((payload: BoardDetailPayload) => void) | null = null

  const dash = mountUiHarness('dashboard', (method) => {
    if (method === 'fleet.snapshot' || method === 'fleet.refresh') {
      return makeUiSnapshot()
    }
    if (method === 'fleet.boardDetail') {
      if (deferBoard) {
        return new Promise<BoardDetailPayload>((resolve) => {
          boardResolver = resolve
        })
      }
      return {
        board: 'agent-board',
        tasks: [],
        iceboxTasks: [],
        recentDone: [],
        recentDropped: [],
        error: 'board detail unavailable'
      } satisfies BoardDetailPayload
    }
    return {}
  })

  try {
    await flushMicrotasks()

    const boardBtn = dash.doc.root.findAll(
      (el) => el.tagName === 'BUTTON' && el.getAttribute('data-board-slug') === 'agent-board'
    )[0]
    assert.ok(boardBtn, 'expected agent-board nav button')
    boardBtn.click()
    await flushMicrotasks()

    const assertDetailCountsHidden = (phase: string): void => {
      const health = dash.doc.root.querySelector('.board-health')
      assert.ok(health, `${phase}: expected .board-health strip`)
      assert.ok(health.textContent.includes('running'), `${phase}: snapshot running stat should remain`)
      assert.ok(health.textContent.includes('review'), `${phase}: snapshot review stat should remain`)
      assert.ok(health.textContent.includes('ready'), `${phase}: snapshot ready stat should remain`)
      assert.ok(!health.textContent.includes('proposals'), `${phase}: must omit proposals stat`)
      assert.ok(!health.textContent.includes('backlog'), `${phase}: must omit backlog stat`)
      assert.ok(!health.textContent.includes('icebox'), `${phase}: must omit icebox stat`)

      const tabs = dash.doc.root.findAll(
        (el) => el.tagName === 'BUTTON' && el.className.includes('tier-tab')
      )
      assert.equal(tabs.length, 5, `${phase}: expected 5 tier tabs`)
      for (const tab of tabs) {
        assert.equal(
          tab.querySelector('.pill'),
          null,
          `${phase}: tier tab "${tab.textContent.trim()}" must omit count pill`
        )
      }
    }

    // 1. Cached error state: error banner shown, detail-derived stats and tier pills omitted
    assert.ok(dash.doc.root.textContent.includes('board detail unavailable'))
    assertDetailCountsHidden('cached error')

    // 2. Retry loading state (while cached error payload is still stored): still omitted
    deferBoard = true
    const refreshBtn = dash.doc.root
      .findAll((el) => el.tagName === 'BUTTON')
      .find((el) => el.getAttribute('title') === 'Refresh now' && el.textContent.trim() === '↻')
    assert.ok(refreshBtn, 'expected Refresh now button')
    refreshBtn.click()
    await flushMicrotasks()

    assert.ok(boardResolver, 'expected pending boardDetail retry')
    assert.ok(dash.doc.root.textContent.includes('Loading agent-board tasks'))
    assertDetailCountsHidden('retry loading')

    // 3. Recovery: detail-derived health stats and all 5 tier-tab count pills appear with real counts
    const resolveBoard = boardResolver as (payload: BoardDetailPayload) => void
    resolveBoard({
      board: 'agent-board',
      tasks: [
        { ...makeUiTask('agent-board-101', 'Ready task', 'agent-board'), status: 'open', auto: true, ready: true },
        { ...makeUiTask('agent-board-102', 'Proposal task', 'agent-board'), status: 'open', auto: false, isProposal: true },
        { ...makeUiTask('agent-board-103', 'Waiting task', 'agent-board'), status: 'open', auto: true, ready: false }
      ],
      iceboxTasks: [
        { ...makeUiTask('agent-board-104', 'Icebox task', 'agent-board'), status: 'open', cooledAt: '2026-12-28T00:00:00Z' }
      ],
      recentDone: [
        { ...makeUiTask('agent-board-105', 'Done task', 'agent-board'), status: 'done' }
      ],
      recentDropped: [],
      error: null
    })
    await flushMicrotasks()

    const healthAfter = dash.doc.root.querySelector('.board-health')!
    assert.ok(healthAfter.textContent.includes('1 proposals'))
    assert.ok(healthAfter.textContent.includes('1 backlog'))
    assert.ok(healthAfter.textContent.includes('1 icebox'))

    const tabPillsAfter = dash.doc.root
      .findAll((el) => el.tagName === 'BUTTON' && el.className.includes('tier-tab'))
      .map((tab) => ({
        label: tab.textContent.trim(),
        pill: tab.querySelector('.pill')?.textContent.trim() ?? null
      }))
    assert.deepEqual(
      tabPillsAfter.map((t) => t.pill),
      ['1', '1', '1', '1', '1']
    )
  } finally {
    dash.cleanup()
  }
})

test('Runs & Logs falls back to snapshot runs on runsList error and omits empty-filter state when no runs exist', async () => {
  const snapshotRun = {
    id: 'run-snap-fallback-1',
    board: 'agent-board',
    taskId: 'agent-board-77',
    title: 'work agent-board-77 Snapshot fallback run',
    kind: 'worker',
    origin: 'managed',
    runner: 'acp',
    device: 'dev-workstation',
    state: 'running',
    startedAt: '2026-12-30T10:00:00Z',
    updatedAt: '2026-12-30T10:02:00Z',
    cwd: null,
    attachHint: null,
    locks: []
  }

  const fetchedRun = {
    ...snapshotRun,
    id: 'run-fetched-2',
    taskId: 'agent-board-78',
    title: 'work agent-board-78 Full history run',
    state: 'succeeded'
  }

  // 1. With snapshot runs present: runsList error renders error banner + fallback snapshot runs
  let runsResponse: RunsListPayload = { runs: [], error: 'runs history backend failed' }
  const dashWithSnap = mountUiHarness('dashboard', (method) => {
    if (method === 'fleet.snapshot' || method === 'fleet.refresh') {
      return makeUiSnapshot({
        snapshot: {
          ...makeUiSnapshot().snapshot,
          runs: [snapshotRun]
        }
      })
    }
    if (method === 'fleet.runs') return runsResponse
    return {}
  })

  try {
    await flushMicrotasks()

    const runsNav = dashWithSnap.doc.root
      .findAll((el) => el.tagName === 'BUTTON' && el.className.includes('nav-item'))
      .find((el) => el.textContent.includes('Runs & Logs'))
    assert.ok(runsNav, 'expected Runs & Logs nav item')
    runsNav.click()
    await flushMicrotasks()

    assert.ok(
      dashWithSnap.doc.root.textContent.includes('runs history backend failed'),
      'expected error banner when fleet.runs fails'
    )
    assert.ok(
      dashWithSnap.doc.root.textContent.includes('1 of 1'),
      'expected Unified Fleet Runs count to reflect fallback snapshot runs'
    )
    assert.ok(
      dashWithSnap.doc.root.textContent.includes('Snapshot fallback run'),
      'expected fallback snapshot runs to render beneath error banner'
    )
    assert.ok(
      !dashWithSnap.doc.root.textContent.includes('No runs match filter.'),
      'must not show empty-filter message when fallback snapshot runs exist'
    )

    // Recovery switches cleanly to fetched runs and removes error banner
    runsResponse = { runs: [fetchedRun], error: null }
    const refreshBtn = dashWithSnap.doc.root
      .findAll((el) => el.tagName === 'BUTTON')
      .find((el) => el.textContent.trim() === '↻ Refresh')
    assert.ok(refreshBtn, 'expected Runs & Logs Refresh button')
    refreshBtn.click()
    await flushMicrotasks()

    assert.ok(!dashWithSnap.doc.root.textContent.includes('runs history backend failed'))
    assert.ok(dashWithSnap.doc.root.textContent.includes('Full history run'))
  } finally {
    dashWithSnap.cleanup()
  }

  // 2. With no snapshot runs: runsList error renders banner only and omits '0 of 0' / 'No runs match filter.'
  let emptyRunsResponse: RunsListPayload = { runs: [], error: 'runs history unreachable' }
  const dashEmpty = mountUiHarness('dashboard', (method) => {
    if (method === 'fleet.snapshot' || method === 'fleet.refresh') {
      return makeUiSnapshot({
        snapshot: {
          ...makeUiSnapshot().snapshot,
          runs: []
        }
      })
    }
    if (method === 'fleet.runs') return emptyRunsResponse
    return {}
  })

  try {
    await flushMicrotasks()

    const runsNav = dashEmpty.doc.root
      .findAll((el) => el.tagName === 'BUTTON' && el.className.includes('nav-item'))
      .find((el) => el.textContent.includes('Runs & Logs'))
    assert.ok(runsNav, 'expected Runs & Logs nav item')
    runsNav.click()
    await flushMicrotasks()

    assert.ok(
      dashEmpty.doc.root.textContent.includes('runs history unreachable'),
      'expected error banner when fleet.runs fails with no fallback runs'
    )
    assert.ok(
      !dashEmpty.doc.root.textContent.includes('Unified Fleet Runs'),
      'must omit Unified Fleet Runs 0 of 0 header when error has no fallback runs'
    )
    assert.ok(
      !dashEmpty.doc.root.textContent.includes('No runs match filter.'),
      'must omit misleading No runs match filter empty state on runsList error with no fallback runs'
    )

    // Legitimate empty success still renders Unified Fleet Runs + No runs match filter.
    emptyRunsResponse = { runs: [], error: null }
    const refreshBtn = dashEmpty.doc.root
      .findAll((el) => el.tagName === 'BUTTON')
      .find((el) => el.textContent.trim() === '↻ Refresh')
    assert.ok(refreshBtn, 'expected Runs & Logs Refresh button')
    refreshBtn.click()
    await flushMicrotasks()

    assert.ok(!dashEmpty.doc.root.textContent.includes('runs history unreachable'))
    assert.ok(dashEmpty.doc.root.textContent.includes('Unified Fleet Runs'))
    assert.ok(dashEmpty.doc.root.textContent.includes('0 of 0'))
    assert.ok(dashEmpty.doc.root.textContent.includes('No runs match filter.'))
  } finally {
    dashEmpty.cleanup()
  }
})

test('onDocumentKeyDown ignores IME-composing Escape, /, and Ctrl+Space while preserving non-composing behavior', async () => {
  const liveRun = {
    id: 'run-ime-esc-1',
    board: 'agent-board',
    taskId: 'agent-board-95',
    title: 'work agent-board-95 IME Escape test task',
    kind: 'worker',
    origin: 'managed',
    runner: 'acp',
    device: 'dev-workstation',
    state: 'running',
    startedAt: '2026-12-30T10:00:00Z',
    updatedAt: '2026-12-30T10:01:00Z',
    cwd: null,
    attachHint: null,
    locks: []
  }

  const dash = mountUiHarness('dashboard', (method, input) => {
    if (method === 'fleet.snapshot') {
      return makeUiSnapshot({
        snapshot: {
          ...makeUiSnapshot().snapshot,
          runs: [liveRun],
          activeTasks: [{ ...makeUiTask('agent-board-95', 'IME Escape test task'), status: 'doing' }]
        }
      })
    }
    if (method === 'fleet.search') {
      return {
        query: String(input.query),
        board: input.board ? String(input.board) : null,
        tasks: [makeUiTask('agent-board-95', 'IME Escape test task')],
        error: null
      } satisfies SearchResultPayload
    }
    if (method === 'fleet.taskDetail') {
      return makeUiTaskDetail(String(input.taskId), `Detail for ${String(input.taskId)}`)
    }
    if (method === 'fleet.runs') {
      return { runs: [liveRun], error: null } satisfies RunsListPayload
    }
    if (method === 'fleet.runLogs') {
      const runId = String(input.runId)
      return {
        runId,
        events: [
          {
            seq: 1,
            runId,
            kind: 'phase',
            at: '2026-12-30T10:01:00Z',
            summary: `Log event for ${runId}`,
            meta: {}
          }
        ],
        error: null
      } satisfies RunLogsPayload
    }
    if (method === 'fleet.toggleDashboard') {
      return { ok: true, message: 'toggled' } satisfies ActionResult
    }
    return {}
  })

  try {
    await flushMicrotasks()

    // 1. Global / shortcut: IME-composing events must not preventDefault or focus #af-global-search
    dash.doc.activeElement = null
    let slashPrevented = false
    dash.doc.dispatchEvent('keydown', {
      key: '/',
      isComposing: true,
      preventDefault: () => {
        slashPrevented = true
      }
    })
    dash.doc.dispatchEvent('keydown', {
      key: '/',
      isComposing: false,
      keyCode: 229,
      preventDefault: () => {
        slashPrevented = true
      }
    })
    assert.equal(slashPrevented, false, 'IME-composing / must not call preventDefault')
    assert.equal(dash.doc.activeElement, null, 'IME-composing / must not focus #af-global-search')

    // Non-composing / still focuses #af-global-search
    dash.doc.dispatchEvent('keydown', {
      key: '/',
      isComposing: false,
      keyCode: 191,
      preventDefault: () => {
        slashPrevented = true
      }
    })
    const quickSearch = dash.doc.getElementById('af-global-search')
    assert.ok(quickSearch, 'expected topbar quick search input')
    assert.equal(slashPrevented, true, 'non-composing / should call preventDefault')
    assert.equal(dash.doc.activeElement, quickSearch, 'non-composing / should focus #af-global-search')

    // Enter Search scope, then open Task Detail Drawer, then open Run Log Drawer on top
    quickSearch.value = 'IME Escape'
    quickSearch.dispatchEvent('input')
    quickSearch.dispatchEvent('keydown', { key: 'Enter', isComposing: false, keyCode: 13 })
    await flushMicrotasks()
    assert.ok(dash.doc.getElementById('af-search-page-input'), 'expected Search scope open')

    const searchResultRow = dash.doc.root
      .findAll((el) => el.tagName === 'BUTTON' && el.className.split(/\s+/).includes('compact-row'))
      .find((el) => el.textContent.includes('agent-board-95'))
    assert.ok(searchResultRow, 'expected search result row for agent-board-95')
    searchResultRow.click()
    await flushMicrotasks()
    assert.ok(
      dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Detail for agent-board-95'),
      'expected Task Detail Drawer open on top of Search scope'
    )

    const drawerRunRow = dash.doc.root
      .querySelector('.detail-overlay')!
      .findAll((el) => el.tagName === 'DIV' && el.className.includes('compact-row'))
      .find((el) => el.textContent.includes('IME Escape test task'))
    assert.ok(drawerRunRow, 'expected run row inside Task Detail Drawer')
    drawerRunRow.click()
    await flushMicrotasks()
    assert.ok(
      dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Log event for run-ime-esc-1'),
      'expected Run Log Drawer open on top of Task Detail Drawer'
    )

    // 2. Run Log Drawer: IME-composing Escape must not close Run Log Drawer (while focused in steer input)
    const steerBtn = dash.doc.root
      .querySelector('.detail-overlay')!
      .findAll((el) => el.tagName === 'BUTTON')
      .find((el) => el.textContent.trim() === 'Steer')
    assert.ok(steerBtn, 'expected Steer button in Run Log Drawer')
    steerBtn.click()
    await flushMicrotasks()

    const runLogSteerInput = dash.doc.root
      .querySelector('.detail-overlay')!
      .findAll((el) => el.tagName === 'INPUT')
      .find((el) => (el.attributes.get('placeholder') ?? '').startsWith('Send instruction to '))
    assert.ok(runLogSteerInput, 'expected Steer input in Run Log Drawer')
    runLogSteerInput.focus()

    dash.doc.dispatchEvent('keydown', { key: 'Escape', isComposing: true })
    dash.doc.dispatchEvent('keydown', { key: 'Escape', isComposing: false, keyCode: 229 })
    assert.ok(
      dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Log event for run-ime-esc-1'),
      'IME-composing Escape must not close Run Log Drawer'
    )

    // Non-composing Escape closes Run Log Drawer, revealing Task Detail Drawer underneath
    dash.doc.dispatchEvent('keydown', { key: 'Escape', isComposing: false, keyCode: 27 })
    assert.ok(
      dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Detail for agent-board-95'),
      'non-composing Escape should close Run Log Drawer and reveal Task Detail Drawer'
    )

    // 3. Task Detail Drawer: IME-composing Escape must not close Task Detail Drawer (while focused in note input)
    const noteInput = dash.doc.root
      .querySelector('.detail-overlay')!
      .findAll((el) => el.tagName === 'INPUT')
      .find((el) => (el.attributes.get('placeholder') ?? '').startsWith('Add a note to agent-board-95'))
    assert.ok(noteInput, 'expected Task Detail note input')
    noteInput.focus()

    dash.doc.dispatchEvent('keydown', { key: 'Escape', isComposing: true })
    dash.doc.dispatchEvent('keydown', { key: 'Escape', isComposing: false, keyCode: 229 })
    assert.ok(
      dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Detail for agent-board-95'),
      'IME-composing Escape must not close Task Detail Drawer'
    )

    // Non-composing Escape closes Task Detail Drawer, revealing Search scope underneath
    dash.doc.dispatchEvent('keydown', { key: 'Escape', isComposing: false, keyCode: 27 })
    assert.equal(
      dash.doc.root.querySelector('.detail-overlay'),
      null,
      'non-composing Escape should close Task Detail Drawer'
    )
    assert.ok(
      dash.doc.getElementById('af-search-page-input'),
      'Search scope should remain open after closing Task Detail Drawer'
    )

    // 4. Search scope: IME-composing Escape must not close Search scope
    dash.doc.activeElement = null
    dash.doc.dispatchEvent('keydown', { key: 'Escape', isComposing: true })
    dash.doc.dispatchEvent('keydown', { key: 'Escape', isComposing: false, keyCode: 229 })
    assert.ok(
      dash.doc.getElementById('af-search-page-input'),
      'IME-composing Escape must not close Search scope'
    )

    // Non-composing Escape closes Search scope back to previous scope (all)
    dash.doc.dispatchEvent('keydown', { key: 'Escape', isComposing: false, keyCode: 27 })
    assert.equal(
      dash.doc.getElementById('af-search-page-input'),
      null,
      'non-composing Escape should close Search scope'
    )

    // 5. Ctrl+Space remains guarded against IME composition and still toggles when non-composing
    let togglePrevented = false
    dash.doc.dispatchEvent('keydown', {
      key: ' ',
      code: 'Space',
      ctrlKey: true,
      isComposing: true,
      preventDefault: () => {
        togglePrevented = true
      }
    })
    dash.doc.dispatchEvent('keydown', {
      key: ' ',
      code: 'Space',
      ctrlKey: true,
      isComposing: false,
      keyCode: 229,
      preventDefault: () => {
        togglePrevented = true
      }
    })
    await flushMicrotasks()
    assert.equal(togglePrevented, false, 'IME-composing Ctrl+Space must not call preventDefault')
    assert.deepEqual(
      dash.requests.filter((r) => r.method === 'fleet.toggleDashboard'),
      [],
      'IME-composing Ctrl+Space must not request fleet.toggleDashboard'
    )

    dash.doc.dispatchEvent('keydown', {
      key: ' ',
      code: 'Space',
      ctrlKey: true,
      isComposing: false,
      keyCode: 32,
      preventDefault: () => {
        togglePrevented = true
      }
    })
    await flushMicrotasks()
    assert.equal(togglePrevented, true, 'non-composing Ctrl+Space should call preventDefault')
    assert.equal(
      dash.requests.filter((r) => r.method === 'fleet.toggleDashboard').length,
      1,
      'non-composing Ctrl+Space should request fleet.toggleDashboard'
    )
  } finally {
    dash.cleanup()
  }
})

test('parseTasks and parseTaskDetail enforce http(s) scheme on pr_url and fall back to valid PR evidence', () => {
  const tasks = parseTasks([
    { id: 't-https', board: 'orca-plugins', title: 'Valid HTTPS', pr_url: '  https://github.com/syz51/orca-plugins/pull/56  ' },
    { id: 't-http', board: 'orca-plugins', title: 'Valid HTTP', pr_url: 'HTTP://localhost:3000/pr/12' },
    { id: 't-file', board: 'orca-plugins', title: 'File scheme', pr_url: 'file:///etc/passwd' },
    { id: 't-js', board: 'orca-plugins', title: 'JS scheme', pr_url: 'javascript:alert(1)' },
    { id: 't-ssh', board: 'orca-plugins', title: 'SSH scheme', pr_url: 'ssh://git@github.com/syz51/orca-plugins' },
    { id: 't-bare', board: 'orca-plugins', title: 'Bare ref', pr_url: '#42' },
    { id: 't-ws', board: 'orca-plugins', title: 'Whitespace', pr_url: '   ' }
  ])

  assert.equal(tasks[0].prUrl, 'https://github.com/syz51/orca-plugins/pull/56')
  assert.equal(tasks[1].prUrl, 'HTTP://localhost:3000/pr/12')
  assert.equal(tasks[2].prUrl, null)
  assert.equal(tasks[3].prUrl, null)
  assert.equal(tasks[4].prUrl, null)
  assert.equal(tasks[5].prUrl, null)
  assert.equal(tasks[6].prUrl, null)

  // Non-http(s) t.pr_url falls back to the first valid http(s) PR evidence entry
  const fallbackDetail = parseTaskDetail({
    task: {
      id: 'orca-plugins-56',
      board: 'orca-plugins',
      title: 'Fallback test',
      pr_url: 'javascript:alert(1)'
    },
    evidence: [
      { kind: 'pr', value: 'file:///etc/passwd', exit_code: null, at: '2027-01-01T00:00:00Z', agent: 'a:1' },
      { kind: 'pr', value: '  https://github.com/syz51/orca-plugins/pull/56  ', exit_code: null, at: '2027-01-01T00:01:00Z', agent: 'a:1' }
    ]
  })
  assert.equal(fallbackDetail?.prUrl, 'https://github.com/syz51/orca-plugins/pull/56')

  // Non-http(s) t.pr_url with no valid PR evidence yields null
  const rejectedDetail = parseTaskDetail({
    task: {
      id: 'orca-plugins-57',
      board: 'orca-plugins',
      title: 'Rejected test',
      pr_url: '#42'
    },
    evidence: [
      { kind: 'pr', value: 'ssh://git@github.com/syz51/orca-plugins', exit_code: null, at: '2027-01-01T00:00:00Z', agent: 'a:1' }
    ]
  })
  assert.equal(rejectedDetail?.prUrl, null)

  // Valid http(s) t.pr_url is preserved (trimmed) ahead of PR evidence
  const validDetail = parseTaskDetail({
    task: {
      id: 'orca-plugins-58',
      board: 'orca-plugins',
      title: 'Valid test',
      pr_url: ' https://github.com/syz51/orca-plugins/pull/58 '
    },
    evidence: [
      { kind: 'pr', value: 'https://github.com/syz51/orca-plugins/pull/1', exit_code: null, at: '2027-01-01T00:00:00Z', agent: 'a:1' }
    ]
  })
  assert.equal(validDetail?.prUrl, 'https://github.com/syz51/orca-plugins/pull/58')
})

test('openExternal refuses non-http(s) URLs with an error toast and opens valid http(s) PR, web, and secret links', async () => {
  const openedExternal: string[] = []

  // 1. Unsafe URLs (file://, javascript:, ssh://, bare ref, unsafe webUrl) are blocked with an error toast
  const unsafeRun = {
    id: 'run-unsafe-pr-1',
    board: 'agent-board',
    taskId: 'agent-board-901',
    title: 'work agent-board-901 Unsafe live PR',
    kind: 'worker',
    origin: 'managed',
    runner: 'acp',
    device: 'dev-workstation',
    state: 'running',
    startedAt: '2027-01-01T00:00:00Z',
    updatedAt: '2027-01-01T00:01:00Z',
    cwd: null,
    attachHint: null,
    locks: []
  }

  const unsafeDash = mountUiHarness('dashboard', (method, input) => {
    if (method === 'fleet.snapshot') {
      return makeUiSnapshot({
        webUrl: 'file:///etc/passwd',
        snapshot: {
          ...makeUiSnapshot().snapshot,
          runs: [unsafeRun],
          activeTasks: [
            { ...makeUiTask('agent-board-901', 'Unsafe live PR'), status: 'doing', prUrl: 'javascript:alert(1)' },
            { ...makeUiTask('agent-board-902', 'Unsafe waiting PR'), status: 'review', prUrl: 'file:///etc/passwd' }
          ]
        }
      })
    }
    if (method === 'fleet.taskDetail') {
      const id = String(input.taskId)
      const base = makeUiTaskDetail(id, `Detail for ${id}`)
      return {
        ...base,
        detail: {
          ...base.detail!,
          prUrl: id === 'agent-board-901' ? 'ssh://git@example.com/repo' : '#42'
        }
      }
    }
    return {}
  })
  ;(globalThis as { orca: { shell?: { openExternal: (u: string) => Promise<void> } } }).orca.shell = {
    openExternal: async (url: string) => {
      openedExternal.push(url)
    }
  }

  try {
    await flushMicrotasks()

    // Click PR button on Live Work Card (javascript:) and Waiting Card (file://)
    const prButtons = unsafeDash.doc.root
      .findAll((el) => el.tagName === 'BUTTON')
      .filter((el) => el.textContent.trim() === 'PR ↗')
    assert.equal(prButtons.length, 2, 'expected PR buttons on live and waiting cards')

    for (const btn of prButtons) {
      btn.click()
      await flushMicrotasks()
      const errBanner = unsafeDash.doc.root.querySelector('.banner-err')
      assert.ok(errBanner, 'expected error toast banner when blocking non-http(s) URL')
      assert.ok(errBanner.textContent.includes('only http(s) links are allowed'))
      const dismissBtn = errBanner.querySelector('.banner-dismiss')
      assert.ok(dismissBtn)
      dismissBtn.click()
      await flushMicrotasks()
    }

    // Open Task Detail Drawer for agent-board-901 (prUrl: ssh://, webUrl: file://)
    const liveCard = unsafeDash.doc.root
      .findAll((el) => el.tagName === 'DIV' && el.className.includes('card-clickable'))
      .find((el) => el.textContent.includes('Unsafe live PR'))
    assert.ok(liveCard, 'expected live work card')
    liveCard.click()
    await flushMicrotasks()

    const drawer = unsafeDash.doc.root.querySelector('.detail-overlay')
    assert.ok(drawer, 'expected task detail drawer')

    const drawerPrBtn = drawer
      .findAll((el) => el.tagName === 'BUTTON')
      .find((el) => el.textContent.trim() === 'PR ↗')
    assert.ok(drawerPrBtn, 'expected PR button in task detail drawer')
    drawerPrBtn.click()
    await flushMicrotasks()
    assert.ok(unsafeDash.doc.root.querySelector('.banner-err')?.textContent.includes('only http(s) links are allowed'))

    unsafeDash.doc.root.querySelector('.banner-dismiss')?.click()
    await flushMicrotasks()

    const drawerWebBtn = drawer
      .findAll((el) => el.tagName === 'BUTTON')
      .find((el) => el.textContent.trim() === 'Open in Web ↗')
    assert.ok(drawerWebBtn, 'expected Open in Web button in task detail drawer')
    drawerWebBtn.click()
    await flushMicrotasks()
    assert.ok(unsafeDash.doc.root.querySelector('.banner-err')?.textContent.includes('only http(s) links are allowed'))

    unsafeDash.doc.root.querySelector('.banner-dismiss')?.click()
    unsafeDash.doc.dispatchEvent('keydown', { key: 'Escape', isComposing: false, keyCode: 27 })
    await flushMicrotasks()

    // Open Task Detail Drawer for agent-board-902 (bare prUrl: '#42')
    const waitingCardUnsafe = unsafeDash.doc.root
      .findAll((el) => el.tagName === 'DIV' && el.className.includes('card-clickable'))
      .find((el) => el.textContent.includes('Unsafe waiting PR'))
    assert.ok(waitingCardUnsafe, 'expected unsafe waiting card')
    waitingCardUnsafe.click()
    await flushMicrotasks()

    const drawer2 = unsafeDash.doc.root.querySelector('.detail-overlay')
    assert.ok(drawer2, 'expected task detail drawer for agent-board-902')
    const drawer2PrBtn = drawer2
      .findAll((el) => el.tagName === 'BUTTON')
      .find((el) => el.textContent.trim() === 'PR ↗')
    assert.ok(drawer2PrBtn, 'expected bare PR button in task detail drawer')
    drawer2PrBtn.click()
    await flushMicrotasks()
    assert.ok(unsafeDash.doc.root.querySelector('.banner-err')?.textContent.includes('only http(s) links are allowed'))

    assert.deepEqual(openedExternal, [], 'orca.shell.openExternal must never be called for non-http(s) URLs')
  } finally {
    unsafeDash.cleanup()
  }

  // 2. Valid http(s) PR, web, and secret links continue to open unchanged (trimmed)
  const validOpenedExternal: string[] = []
  const validDash = mountUiHarness('dashboard', (method, input) => {
    if (method === 'fleet.snapshot') {
      return makeUiSnapshot({
        webUrl: 'https://board.example.test',
        snapshot: {
          ...makeUiSnapshot().snapshot,
          secrets: [
            {
              requestId: 'sec-valid-1',
              device: 'dev-workstation',
              agent: 'antigravity:1',
              label: 'Deploy token',
              reason: 'Verify valid secret link',
              fields: [{ name: 'token', label: 'Token', optional: false }],
              url: null,
              sudoScope: null,
              ttlSecs: 900,
              status: 'pending',
              createdAt: '2027-01-01T00:00:00Z',
              expiresAt: '2027-01-01T00:15:00Z',
              webUrl: 'https://board.example.test/secrets/sec-valid-1'
            }
          ],
          activeTasks: [
            {
              ...makeUiTask('agent-board-903', 'Valid waiting PR'),
              status: 'review',
              prUrl: '  https://github.com/syz51/orca-plugins/pull/56  '
            }
          ]
        }
      })
    }
    if (method === 'fleet.taskDetail') {
      const id = String(input.taskId)
      const base = makeUiTaskDetail(id, `Detail for ${id}`)
      return {
        ...base,
        detail: {
          ...base.detail!,
          prUrl: 'http://localhost:8080/pull/56'
        }
      }
    }
    return {}
  })
  ;(globalThis as { orca: { shell?: { openExternal: (u: string) => Promise<void> } } }).orca.shell = {
    openExternal: async (url: string) => {
      validOpenedExternal.push(url)
    }
  }

  try {
    await flushMicrotasks()

    const secretBtn = validDash.doc.root
      .findAll((el) => el.tagName === 'BUTTON')
      .find((el) => el.textContent.includes('Open Secure Form'))
    assert.ok(secretBtn, 'expected Open Secure Form button')
    secretBtn.click()

    const cardPrBtn = validDash.doc.root
      .findAll((el) => el.tagName === 'BUTTON')
      .find((el) => el.textContent.includes('#56 ↗'))
    assert.ok(cardPrBtn, 'expected PR #56 button on waiting card')
    cardPrBtn.click()

    const waitingCard = validDash.doc.root
      .findAll((el) => el.tagName === 'DIV' && el.className.includes('card-clickable'))
      .find((el) => el.textContent.includes('Valid waiting PR'))
    assert.ok(waitingCard, 'expected waiting card')
    waitingCard.click()
    await flushMicrotasks()

    const drawer = validDash.doc.root.querySelector('.detail-overlay')!
    const drawerPrBtn = drawer
      .findAll((el) => el.tagName === 'BUTTON')
      .find((el) => el.textContent.includes('#56 ↗'))
    assert.ok(drawerPrBtn, 'expected HTTP PR button in drawer')
    drawerPrBtn.click()

    const drawerWebBtn = drawer
      .findAll((el) => el.tagName === 'BUTTON')
      .find((el) => el.textContent.trim() === 'Open in Web ↗')
    assert.ok(drawerWebBtn, 'expected Open in Web button in drawer')
    drawerWebBtn.click()
    await flushMicrotasks()

    assert.equal(validDash.doc.root.querySelector('.banner-err'), null, 'valid http(s) links must not show an error toast')
    assert.deepEqual(validOpenedExternal, [
      'https://board.example.test/secrets/sec-valid-1',
      'https://github.com/syz51/orca-plugins/pull/56',
      'http://localhost:8080/pull/56',
      'https://board.example.test/tasks/agent-board-903'
    ])
  } finally {
    validDash.cleanup()
  }
})

test('onDocumentKeyDown ignores / shortcut while Task Detail or Run Log drawer is open and focuses/selects #af-global-search when closed', async () => {
  const liveRun = {
    id: 'run-slash-drawer-1',
    board: 'agent-board',
    taskId: 'agent-board-96',
    title: 'work agent-board-96 Slash shortcut drawer task',
    kind: 'worker',
    origin: 'managed',
    runner: 'acp',
    device: 'dev-workstation',
    state: 'running',
    startedAt: '2026-12-30T10:00:00Z',
    updatedAt: '2026-12-30T10:01:00Z',
    cwd: null,
    attachHint: null,
    locks: []
  }

  const tasklessLiveRun = {
    ...liveRun,
    id: 'run-slash-taskless-2',
    taskId: null,
    title: 'Standalone slash run'
  }

  const dash = mountUiHarness('dashboard', (method, input) => {
    if (method === 'fleet.snapshot') {
      return makeUiSnapshot({
        snapshot: {
          ...makeUiSnapshot().snapshot,
          runs: [liveRun, tasklessLiveRun],
          activeTasks: [{ ...makeUiTask('agent-board-96', 'Slash shortcut drawer task'), status: 'doing' }]
        }
      })
    }
    if (method === 'fleet.taskDetail') {
      return makeUiTaskDetail(String(input.taskId), `Detail for ${String(input.taskId)}`)
    }
    if (method === 'fleet.runs') {
      if (input.taskId === 'agent-board-96') {
        return { runs: [liveRun], error: null } satisfies RunsListPayload
      }
      return { runs: [liveRun, tasklessLiveRun], error: null } satisfies RunsListPayload
    }
    if (method === 'fleet.runLogs') {
      const runId = String(input.runId)
      return {
        runId,
        events: [
          {
            seq: 1,
            runId,
            kind: 'phase',
            at: '2026-12-30T10:01:00Z',
            summary: `Log event for ${runId}`,
            meta: {}
          }
        ],
        error: null
      } satisfies RunLogsPayload
    }
    return {}
  })

  try {
    await flushMicrotasks()

    const dispatchSlash = () => {
      const input = dash.doc.getElementById('af-global-search')
      assert.ok(input, 'expected #af-global-search mounted in Dashboard topbar')
      let selected = false
      const origSelect = input.select.bind(input)
      input.select = () => {
        selected = true
        origSelect()
      }
      let prevented = false
      dash.doc.dispatchEvent('keydown', {
        key: '/',
        isComposing: false,
        keyCode: 191,
        preventDefault: () => {
          prevented = true
        }
      })
      return { input, prevented, selected }
    }

    // 1. No drawer open: / focuses and selects #af-global-search and calls preventDefault()
    dash.doc.activeElement = null
    const closedBefore = dispatchSlash()
    assert.equal(closedBefore.prevented, true, '/ with no drawer open should call preventDefault()')
    assert.equal(
      dash.doc.activeElement,
      closedBefore.input,
      '/ with no drawer open should focus #af-global-search'
    )
    assert.equal(closedBefore.selected, true, '/ with no drawer open should select #af-global-search')

    // 2. Task Detail Drawer open (activeTaskId set): / is ignored
    const taskCard = dash.doc.root
      .findAll((el) => el.tagName === 'DIV' && el.className.includes('card'))
      .find((el) => el.textContent.includes('Slash shortcut drawer task'))
    assert.ok(taskCard, 'expected live work card to open agent-board-96 Task Detail Drawer')
    taskCard.click()
    await flushMicrotasks()
    assert.ok(
      dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Detail for agent-board-96'),
      'expected Task Detail Drawer open'
    )

    dash.doc.activeElement = null
    const withTaskDrawer = dispatchSlash()
    assert.equal(
      withTaskDrawer.prevented,
      false,
      '/ while Task Detail Drawer is open must not call preventDefault()'
    )
    assert.equal(
      dash.doc.activeElement,
      null,
      '/ while Task Detail Drawer is open must not focus #af-global-search'
    )
    assert.equal(
      withTaskDrawer.selected,
      false,
      '/ while Task Detail Drawer is open must not select #af-global-search'
    )

    // 3. Run Log Drawer opened on top of Task Detail Drawer (both activeRunLogId & activeTaskId set): / is ignored
    const drawerRunRow = dash.doc.root
      .querySelector('.detail-overlay')!
      .findAll((el) => el.tagName === 'DIV' && el.className.includes('compact-row'))
      .find((el) => el.textContent.includes('Slash shortcut drawer task'))
    assert.ok(drawerRunRow, 'expected run row inside Task Detail Drawer')
    drawerRunRow.click()
    await flushMicrotasks()
    assert.ok(
      dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Log event for run-slash-drawer-1'),
      'expected Run Log Drawer open on top of Task Detail Drawer'
    )

    dash.doc.activeElement = null
    const withStackedDrawers = dispatchSlash()
    assert.equal(
      withStackedDrawers.prevented,
      false,
      '/ while stacked Run Log Drawer is open must not call preventDefault()'
    )
    assert.equal(
      dash.doc.activeElement,
      null,
      '/ while stacked Run Log Drawer is open must not focus #af-global-search'
    )
    assert.equal(withStackedDrawers.selected, false)

    // Close both drawers via Escape
    dash.doc.dispatchEvent('keydown', { key: 'Escape', isComposing: false, keyCode: 27 })
    dash.doc.dispatchEvent('keydown', { key: 'Escape', isComposing: false, keyCode: 27 })
    assert.equal(dash.doc.root.querySelector('.detail-overlay'), null)

    // 4. Standalone Run Log Drawer open (only activeRunLogId set): / is ignored
    const tasklessCard = dash.doc.root
      .findAll((el) => el.tagName === 'DIV' && el.className.includes('card'))
      .find((el) => el.textContent.includes('Standalone slash run'))
    assert.ok(tasklessCard, 'expected taskless live run card in Dashboard')
    tasklessCard.click()
    await flushMicrotasks()
    assert.ok(
      dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Log event for run-slash-taskless-2'),
      'expected standalone Run Log Drawer open'
    )

    dash.doc.activeElement = null
    const withStandaloneRunLog = dispatchSlash()
    assert.equal(
      withStandaloneRunLog.prevented,
      false,
      '/ while standalone Run Log Drawer is open must not call preventDefault()'
    )
    assert.equal(
      dash.doc.activeElement,
      null,
      '/ while standalone Run Log Drawer is open must not focus #af-global-search'
    )
    assert.equal(withStandaloneRunLog.selected, false)

    // 5. Close standalone Run Log Drawer: / works again
    dash.doc.dispatchEvent('keydown', { key: 'Escape', isComposing: false, keyCode: 27 })
    assert.equal(dash.doc.root.querySelector('.detail-overlay'), null)

    dash.doc.activeElement = null
    const closedAfter = dispatchSlash()
    assert.equal(closedAfter.prevented, true, '/ after closing drawers should call preventDefault()')
    assert.equal(
      dash.doc.activeElement,
      closedAfter.input,
      '/ after closing drawers should focus #af-global-search'
    )
    assert.equal(closedAfter.selected, true, '/ after closing drawers should select #af-global-search')
  } finally {
    dash.cleanup()
  }
})

test('runGlobalSearch dismisses open Task Detail and Run Log drawers and clears taskHistory and live-tracking maps', async () => {
  const liveRun = {
    id: 'run-search-dismiss-1',
    board: 'agent-board',
    taskId: 'agent-board-97',
    title: 'work agent-board-97 Search drawer dismiss task',
    kind: 'worker',
    origin: 'managed',
    runner: 'acp',
    device: 'dev-workstation',
    state: 'running',
    startedAt: '2026-12-30T10:00:00Z',
    updatedAt: '2026-12-30T10:01:00Z',
    cwd: null,
    attachHint: null,
    locks: []
  }

  const tasklessLiveRun = {
    ...liveRun,
    id: 'run-search-taskless-2',
    taskId: null,
    title: 'Standalone search dismiss run'
  }

  const taskDetailCalls: string[] = []
  const runLogCalls: string[] = []
  const searchQueries: string[] = []

  const makeSnap = (runState: 'running' | 'succeeded', updatedAt: number): FleetStatePayload =>
    makeUiSnapshot({
      updatedAt,
      snapshot: {
        ...makeUiSnapshot().snapshot,
        runs: [
          { ...liveRun, state: runState },
          { ...tasklessLiveRun, state: runState }
        ],
        activeTasks:
          runState === 'running'
            ? [
                { ...makeUiTask('agent-board-97', 'Search drawer dismiss task'), status: 'doing' },
                { ...makeUiTask('agent-board-parent-97', 'Search parent task'), status: 'doing' }
              ]
            : []
      }
    })

  const dash = mountUiHarness('dashboard', (method, input) => {
    if (method === 'fleet.snapshot') return makeSnap('running', 1000)
    if (method === 'fleet.taskDetail') {
      const taskId = String(input.taskId)
      taskDetailCalls.push(taskId)
      const base = makeUiTaskDetail(taskId, `Detail for ${taskId}`)
      if (taskId === 'agent-board-97' && base.detail) {
        base.detail.parent = 'agent-board-parent-97'
      }
      return base
    }
    if (method === 'fleet.runs') {
      if (input.taskId === 'agent-board-97' || input.taskId === 'agent-board-parent-97') {
        return { runs: [liveRun], error: null } satisfies RunsListPayload
      }
      return { runs: [liveRun, tasklessLiveRun], error: null } satisfies RunsListPayload
    }
    if (method === 'fleet.runLogs') {
      const runId = String(input.runId)
      runLogCalls.push(runId)
      return {
        runId,
        events: [
          {
            seq: 1,
            runId,
            kind: 'phase',
            at: '2026-12-30T10:01:00Z',
            summary: `Log event for ${runId}`,
            meta: {}
          }
        ],
        error: null
      } satisfies RunLogsPayload
    }
    if (method === 'fleet.search') {
      const query = String(input.query)
      searchQueries.push(query)
      return {
        query,
        board: input.board ? String(input.board) : null,
        tasks: [makeUiTask('agent-board-97', 'Search drawer dismiss task')],
        error: null
      } satisfies SearchResultPayload
    }
    return {}
  })

  try {
    await flushMicrotasks()

    // 1. Open Task Detail Drawer -> navigate to parent (populates taskHistory) -> open Run Log Drawer on top
    const taskCard = dash.doc.root
      .findAll((el) => el.tagName === 'DIV' && el.className.includes('card'))
      .find((el) => el.textContent.includes('Search drawer dismiss task'))
    assert.ok(taskCard, 'expected live work card to open agent-board-97 Task Detail')
    taskCard.click()
    await flushMicrotasks()

    const parentLink = dash.doc.root
      .querySelector('.detail-overlay')!
      .findAll((el) => el.tagName === 'BUTTON')
      .find((el) => el.textContent.includes('agent-board-parent-97'))
    assert.ok(parentLink, 'expected parent link inside Task Detail Drawer')
    parentLink.click()
    await flushMicrotasks()

    assert.ok(
      dash.doc.root
        .querySelector('.detail-overlay')!
        .findAll((el) => el.tagName === 'BUTTON')
        .some((el) => el.textContent.includes('← Back')),
      'expected ← Back button while taskHistory is non-empty'
    )

    const drawerRunRow = dash.doc.root
      .querySelector('.detail-overlay')!
      .findAll((el) => el.tagName === 'DIV' && el.className.includes('compact-row'))
      .find((el) => el.textContent.includes('Search drawer dismiss task'))
    assert.ok(drawerRunRow, 'expected run row inside Task Detail Drawer')
    drawerRunRow.click()
    await flushMicrotasks()

    assert.ok(
      dash.doc.root
        .querySelector('.detail-overlay')!
        .textContent.includes('Log event for run-search-dismiss-1'),
      'expected Run Log Drawer open on top of Task Detail Drawer'
    )

    const taskDetailCallsBeforeSearch = taskDetailCalls.length
    const runLogCallsBeforeSearch = runLogCalls.length

    // Submit global search from topbar #af-global-search while both drawers are open
    const quickSearch = dash.doc.getElementById('af-global-search')
    assert.ok(quickSearch, 'expected #af-global-search in Dashboard topbar')
    quickSearch.value = 'dismiss task'
    quickSearch.dispatchEvent('input')
    quickSearch.dispatchEvent('keydown', { key: 'Enter', isComposing: false, keyCode: 13 })
    await flushMicrotasks()

    assert.deepEqual(searchQueries, ['dismiss task'])
    assert.equal(
      dash.doc.root.querySelector('.detail-overlay'),
      null,
      'runGlobalSearch must dismiss both open Run Log and Task Detail drawers'
    )
    assert.ok(dash.doc.getElementById('af-search-page-input'), 'Dashboard must render Search scope')

    // Transitioning previously-open task/run to terminal via fleet.updated must not re-fetch closed drawers
    dash.emit('fleet.updated', makeSnap('succeeded', 2000))
    await flushMicrotasks()
    assert.equal(
      taskDetailCalls.length,
      taskDetailCallsBeforeSearch,
      'closed Task Detail Drawer must not refresh on subsequent fleet.updated'
    )
    assert.equal(
      runLogCalls.length,
      runLogCallsBeforeSearch,
      'closed Run Log Drawer must not refresh on subsequent fleet.updated'
    )

    // Re-opening agent-board-97 from Search results must not have a stale ← Back button (taskHistory cleared)
    const searchResultRow = dash.doc.root
      .findAll((el) => el.tagName === 'BUTTON' && el.className.split(/\s+/).includes('compact-row'))
      .find((el) => el.textContent.includes('agent-board-97'))
    assert.ok(searchResultRow, 'expected search result row for agent-board-97')
    searchResultRow.click()
    await flushMicrotasks()

    const reopenedOverlay = dash.doc.root.querySelector('.detail-overlay')!
    assert.ok(reopenedOverlay.textContent.includes('Detail for agent-board-97'))
    assert.equal(
      reopenedOverlay
        .findAll((el) => el.tagName === 'BUTTON')
        .some((el) => el.textContent.includes('← Back')),
      false,
      'runGlobalSearch must clear taskHistory so reopened Task Detail has no stale ← Back button'
    )

    // 2. Submitting search while already in search scope with a drawer open still dismisses the drawer
    //    and preserves prevScopeBeforeSearch ('all')
    const searchPageInput = dash.doc.getElementById('af-search-page-input')
    assert.ok(searchPageInput, 'expected #af-search-page-input behind open drawer in search scope')
    searchPageInput.value = 'second query'
    searchPageInput.dispatchEvent('input')
    searchPageInput.dispatchEvent('keydown', { key: 'Enter', isComposing: false, keyCode: 13 })
    await flushMicrotasks()

    assert.deepEqual(searchQueries, ['dismiss task', 'second query'])
    assert.equal(
      dash.doc.root.querySelector('.detail-overlay'),
      null,
      'runGlobalSearch must dismiss open drawer even when already in search scope'
    )
    assert.ok(dash.doc.getElementById('af-search-page-input'), 'should remain in search scope')

    // Escape exits search scope back to prevScopeBeforeSearch ('all'), not stuck in 'search'
    dash.doc.activeElement = null
    dash.doc.dispatchEvent('keydown', { key: 'Escape', isComposing: false, keyCode: 27 })
    assert.equal(
      dash.doc.getElementById('af-search-page-input'),
      null,
      'Escape from search scope should return to prior non-search scope'
    )

    // 3. Standalone Run Log Drawer (activeRunLogId only) dismissed by runGlobalSearch
    dash.emit('fleet.updated', makeSnap('running', 3000))
    await flushMicrotasks()

    const tasklessCard = dash.doc.root
      .findAll((el) => el.tagName === 'DIV' && el.className.includes('card'))
      .find((el) => el.textContent.includes('Standalone search dismiss run'))
    assert.ok(tasklessCard, 'expected standalone live run card in All Fleet')
    tasklessCard.click()
    await flushMicrotasks()

    assert.ok(
      dash.doc.root
        .querySelector('.detail-overlay')!
        .textContent.includes('Log event for run-search-taskless-2'),
      'expected standalone Run Log Drawer open'
    )

    const runLogCallsBeforeStandaloneSearch = runLogCalls.length
    const topSearch = dash.doc.getElementById('af-global-search')
    assert.ok(topSearch, 'expected #af-global-search in Dashboard topbar')
    topSearch.value = 'third query'
    topSearch.dispatchEvent('input')
    topSearch.dispatchEvent('keydown', { key: 'Enter', isComposing: false, keyCode: 13 })
    await flushMicrotasks()

    assert.equal(
      dash.doc.root.querySelector('.detail-overlay'),
      null,
      'runGlobalSearch must dismiss standalone Run Log Drawer'
    )
    assert.ok(dash.doc.getElementById('af-search-page-input'))

    dash.emit('fleet.updated', makeSnap('succeeded', 4000))
    await flushMicrotasks()
    assert.equal(
      runLogCalls.length,
      runLogCallsBeforeStandaloneSearch,
      'closed standalone Run Log Drawer must not refresh on subsequent fleet.updated'
    )
  } finally {
    dash.cleanup()
  }
})

test('Telemetry Strip preserves quota percent for empty/unparseable resetsAt, liveTimeEl omits data-live-* for invalid timestamps, and tickLiveTimes guards empty formatLiveTime', async () => {
  const validFuture5h = new Date(Date.now() + 2 * 3600 * 1000 + 30 * 60 * 1000).toISOString()
  const validFuture7d = new Date(Date.now() + 26 * 3600 * 1000).toISOString()

  // 1. Empty and unparseable resetsAt preserve '<pct>%' without trailing bullet or data-live-* attributes
  const invalidDash = mountUiHarness('dashboard', (method) => {
    if (method === 'fleet.snapshot') {
      return makeUiSnapshot({
        snapshot: {
          ...makeUiSnapshot().snapshot,
          usage: {
            device: 'dev-workstation',
            readAt: new Date().toISOString(),
            fiveHour: { percent: 42.4, resetsAt: '' },
            sevenDay: { percent: 78.6, resetsAt: 'not-a-timestamp' }
          }
        }
      })
    }
    return {}
  })

  try {
    await flushMicrotasks()

    const teleStrip = invalidDash.doc.root.querySelector('.tele-strip')
    assert.ok(teleStrip, 'expected Dashboard Telemetry Strip')
    const teleItems = teleStrip.querySelectorAll('.tele-item')
    assert.ok(teleItems.length >= 2, 'expected 5h and 7d telemetry items')

    const fhValue = teleItems[0].querySelector('.mono')
    const sdValue = teleItems[1].querySelector('.mono')
    assert.ok(fhValue, 'expected 5h mono value span')
    assert.ok(sdValue, 'expected 7d mono value span')
    assert.equal(fhValue.textContent, '42%', 'empty resetsAt must render "<pct>%" without trailing bullet')
    assert.equal(sdValue.textContent, '79%', 'unparseable resetsAt must render "<pct>%" without trailing bullet')
    assert.equal(fhValue.getAttribute('data-live-iso'), null)
    assert.equal(fhValue.getAttribute('data-live-kind'), null)
    assert.equal(fhValue.getAttribute('data-live-prefix'), null)
    assert.equal(sdValue.getAttribute('data-live-iso'), null)
    assert.equal(sdValue.getAttribute('data-live-kind'), null)
    assert.equal(sdValue.getAttribute('data-live-prefix'), null)

    // Trigger tickLiveTimes via visibilitychange and verify quota values stay intact
    invalidDash.doc.hidden = false
    invalidDash.doc.dispatchEvent('visibilitychange')
    assert.equal(fhValue.textContent, '42%')
    assert.equal(sdValue.textContent, '79%')

    // Click Telemetry Strip to navigate to Quota & Fleet view where renderFullQuotaCards calls liveTimeEl with 'Resets in '
    teleStrip.click()
    await flushMicrotasks()
    const quotaGrid = invalidDash.doc.root.querySelector('.quota-grid')
    assert.ok(quotaGrid, 'expected Quota & Fleet grid')
    assert.equal(
      quotaGrid.querySelectorAll('[data-live-iso]').length,
      0,
      'liveTimeEl must omit data-live-* for invalid/unparseable resetsAt in quota cards'
    )
    const statTopSpans = quotaGrid.querySelectorAll('.meta-time')
    for (const span of statTopSpans) {
      assert.equal(span.getAttribute('data-live-iso'), null)
      assert.equal(span.getAttribute('data-live-kind'), null)
      assert.equal(span.getAttribute('data-live-prefix'), null)
      assert.equal(span.textContent, '', 'unparseable resetsAt must not emit dangling "Resets in " prefix')
    }
    assert.ok(!quotaGrid.textContent.includes('Resets in'), 'quota grid must not show dangling "Resets in " prefix')

    // Re-trigger tickLiveTimes to ensure no dangling prefix appears on clock ticks
    invalidDash.doc.hidden = true
    invalidDash.doc.dispatchEvent('visibilitychange')
    invalidDash.doc.hidden = false
    invalidDash.doc.dispatchEvent('visibilitychange')
    assert.ok(!quotaGrid.textContent.includes('Resets in'))
  } finally {
    invalidDash.cleanup()
  }

  // 2. Valid resetsAt renders '<pct>% · <countdown>' with data-live-*, while tickLiveTimes never writes dangling prefixes for invalid data-live-iso nodes
  const validDash = mountUiHarness('dashboard', (method) => {
    if (method === 'fleet.snapshot') {
      return makeUiSnapshot({
        snapshot: {
          ...makeUiSnapshot().snapshot,
          usage: {
            device: 'dev-workstation',
            readAt: new Date().toISOString(),
            fiveHour: { percent: 15, resetsAt: validFuture5h },
            sevenDay: { percent: 64, resetsAt: validFuture7d }
          }
        }
      })
    }
    return {}
  })

  try {
    await flushMicrotasks()

    const teleStrip = validDash.doc.root.querySelector('.tele-strip')
    assert.ok(teleStrip, 'expected Dashboard Telemetry Strip for valid resetsAt')
    const teleItems = teleStrip.querySelectorAll('.tele-item')
    const fhValue = teleItems[0].querySelector('.mono')
    const sdValue = teleItems[1].querySelector('.mono')
    assert.ok(fhValue && sdValue)

    assert.match(fhValue.textContent, /^15% · \d+[smhd]/, 'valid 5h resetsAt should render "<pct>% · <countdown>"')
    assert.equal(fhValue.getAttribute('data-live-kind'), 'countdown')
    assert.equal(fhValue.getAttribute('data-live-iso'), validFuture5h)
    assert.equal(fhValue.getAttribute('data-live-prefix'), '15% · ')

    assert.match(sdValue.textContent, /^64% · \d+[smhd]/, 'valid 7d resetsAt should render "<pct>% · <countdown>"')
    assert.equal(sdValue.getAttribute('data-live-kind'), 'countdown')
    assert.equal(sdValue.getAttribute('data-live-iso'), validFuture7d)
    assert.equal(sdValue.getAttribute('data-live-prefix'), '64% · ')

    // Inject synthetic DOM nodes with invalid data-live-iso and non-empty data-live-prefix to directly verify tickLiveTimes guard
    const badCountdown = validDash.doc.createElement('span')
    badCountdown.setAttribute('data-live-kind', 'countdown')
    badCountdown.setAttribute('data-live-iso', 'not-a-date')
    badCountdown.setAttribute('data-live-prefix', '42% · ')
    badCountdown.textContent = 'stale'
    validDash.doc.root.appendChild(badCountdown)

    const badAgo = validDash.doc.createElement('span')
    badAgo.setAttribute('data-live-kind', 'ago')
    badAgo.setAttribute('data-live-iso', 'invalid-iso')
    badAgo.setAttribute('data-live-prefix', 'Updated ')
    badAgo.textContent = 'stale'
    validDash.doc.root.appendChild(badAgo)

    // Clear fhValue text so we also verify tickLiveTimes actually executed on valid nodes
    fhValue.textContent = ''
    validDash.doc.hidden = false
    validDash.doc.dispatchEvent('visibilitychange')

    assert.match(fhValue.textContent, /^15% · \d+[smhd]/, 'tickLiveTimes should update valid countdown node')
    assert.equal(
      badCountdown.textContent,
      '',
      'tickLiveTimes must write "" instead of dangling prefix when countdown formatLiveTime returns ""'
    )
    assert.equal(
      badAgo.textContent,
      '',
      'tickLiveTimes must write "" instead of dangling prefix when ago formatLiveTime returns ""'
    )
  } finally {
    validDash.cleanup()
  }
})

test('parseUsage returns null for empty/malformed/non-finite windows and fetchUsageViaHttp guards empty-window buckets', async () => {
  assert.equal(parseUsage({ five_hour: {} }), null)
  assert.equal(parseUsage({ five_hour: {}, seven_day: null }), null)
  assert.equal(
    parseUsage({ five_hour: { percent: Number.NaN, resets_at: '2026-12-26T14:00:00Z' } }),
    null
  )
  assert.equal(
    parseUsage({
      five_hour: { percent: Number.POSITIVE_INFINITY, resets_at: '2026-12-26T14:00:00Z' },
      seven_day: { percent: Number.NEGATIVE_INFINITY, resets_at: '2026-12-27T00:00:00Z' }
    }),
    null
  )

  const partial = parseUsage({
    device: 'dev-workstation',
    read_at: '2026-12-26T12:00:00Z',
    five_hour: { percent: Number.NaN, resets_at: '2026-12-26T14:00:00Z' },
    seven_day: { percent: 42.5, resets_at: '2026-12-27T00:00:00Z' }
  })
  assert.deepEqual(partial, {
    device: 'dev-workstation',
    readAt: '2026-12-26T12:00:00Z',
    fiveHour: null,
    sevenDay: { percent: 42.5, resetsAt: '2026-12-27T00:00:00Z' }
  })

  // Matched /v1/usage/buckets entry with empty window objects returns null without falling back to /v1/usage
  for (const bucketPayload of [
    {
      provider: 'antigravity',
      account: 'default',
      device: 'dev-workstation',
      five_hour: {},
      seven_day: null
    },
    {
      provider: 'antigravity',
      account: 'default',
      device: 'dev-workstation',
      five_hour: { percent: Number.NaN, resets_at: '2026-12-26T14:00:00Z' },
      seven_day: {}
    }
  ]) {
    const seenUrls: string[] = []
    const client = new BoardClient(defaultCliRunner, '/nonexistent-home', {
      httpConfig: {
        baseUrl: 'http://127.0.0.1:4321',
        token: 'test-token',
        quotaProvider: 'antigravity'
      },
      httpGet: async (url) => {
        seenUrls.push(url)
        if (url.endsWith('/v1/usage/buckets')) return [bucketPayload]
        return []
      }
    })
    const snap = await client.fetchSnapshot('/nonexistent/board-should-not-run')
    assert.equal(snap.usage, null)
    assert.ok(seenUrls.some((u) => u.endsWith('/v1/usage/buckets')))
    assert.ok(!seenUrls.some((u) => u.endsWith('/v1/usage')))
  }
})

test('computeStatusBar omits empty reset parenthetical in quota tooltip while preserving valid countdowns', () => {
  const now = Date.parse('2026-12-26T12:00:00Z')
  const makeSnap = (usageRaw: unknown) => ({
    runs: [],
    asks: [],
    secrets: [],
    boards: [],
    feedbackBoard: null,
    activeTasks: [],
    leases: [],
    usage: parseUsage(usageRaw),
    devices: []
  })

  // Both resetsAt empty / unparseable
  const bothInvalid = computeStatusBar(
    makeSnap({
      five_hour: { percent: 42.4, resets_at: '' },
      seven_day: { percent: 78.6, resets_at: 'not-a-timestamp' }
    }),
    null,
    now
  )
  assert.equal(bothInvalid.quota.text, '79% wk')
  assert.equal(bothInvalid.quota.tooltip, '5h: 42% · 7d: 79%')

  // Mixed: 5h empty resetsAt, 7d valid timestamp
  const mixed = computeStatusBar(
    makeSnap({
      five_hour: { percent: 60, resets_at: '' },
      seven_day: { percent: 40, resets_at: '2026-12-27T00:00:00Z' }
    }),
    null,
    now
  )
  assert.equal(mixed.quota.text, '60% 5h')
  assert.equal(mixed.quota.tooltip, '5h: 60% · 7d: 40% (resets 12h)')

  // Both valid timestamps preserve "(resets <countdown>)"
  const bothValid = computeStatusBar(
    makeSnap({
      five_hour: { percent: 15, resets_at: '2026-12-26T14:00:00Z' },
      seven_day: { percent: 78, resets_at: '2026-12-27T00:00:00Z' }
    }),
    null,
    now
  )
  assert.equal(bothValid.quota.text, '78% wk · 12h')
  assert.equal(bothValid.quota.tooltip, '5h: 15% (resets 2h) · 7d: 78% (resets 12h)')

  // Stale state with single unparseable window preserves " · stale" without dangling "(resets )"
  const staleInvalid = computeStatusBar(
    makeSnap({
      five_hour: { percent: 25, resets_at: 'bad-iso' }
    }),
    'Transient error',
    now,
    { consecutiveFailures: STATUS_BAR_STALE_FAILURES }
  )
  assert.equal(staleInvalid.quota.text, '25% 5h')
  assert.equal(staleInvalid.quota.tooltip, '5h: 25% · stale')
})

test('unknown or removed board scopes fall back to All Fleet without polling boardDetail while transient errors preserve scope', async () => {
  const dotfilesBoard = {
    ...makeUiSnapshot().snapshot.boards[0],
    slug: 'dotfiles',
    title: 'dotfiles',
    repos: ['github.com/syz51/dotfiles']
  }
  const openAsk = {
    id: 901,
    board: 'agent-board',
    task: 'agent-board-1',
    kind: 'action',
    status: 'open',
    question: 'Approve deployment?',
    options: ['Approve'],
    agent: 'antigravity:test',
    createdAt: '2026-12-30T10:00:00Z',
    answer: null,
    answeredAt: null,
    answeredVia: null
  }
  const findNavButton = (doc: MockDocument, label: string) =>
    doc.root
      .querySelectorAll('.nav-item')
      .find((btn) => btn.textContent.includes(label))
  const isActiveNav = (btn: MockElement | undefined) =>
    Boolean(btn && btn.className.split(/\s+/).includes('active'))

  // 1. Nonexistent board slug in .fleet boot falls back to All Fleet and never polls boardDetail
  {
    const boardDetailCalls: string[] = []
    const answerCalls: unknown[] = []
    let snapUpdatedAt = 1000
    const makeHealthySnap = (updatedAt: number): FleetStatePayload =>
      makeUiSnapshot({
        updatedAt,
        snapshot: {
          ...makeUiSnapshot().snapshot,
          asks: [openAsk]
        }
      })

    const dash = mountUiHarness(
      'dashboard',
      (method, input) => {
        if (method === 'fleet.snapshot') return makeHealthySnap(snapUpdatedAt)
        if (method === 'fleet.refresh') {
          snapUpdatedAt += 1000
          return makeHealthySnap(snapUpdatedAt)
        }
        if (method === 'fleet.boardDetail') {
          boardDetailCalls.push(String(input.board))
          return {
            board: String(input.board),
            tasks: [],
            iceboxTasks: [],
            recentDone: [],
            recentDropped: [],
            error: `Board ${String(input.board)} not found`
          } satisfies BoardDetailPayload
        }
        if (method === 'fleet.answerAsk') {
          answerCalls.push(input)
          return { ok: true, message: 'Answered ask' } satisfies ActionResult
        }
        return {}
      },
      {
        documentGet: async () => ({
          content: { kind: 'text', text: JSON.stringify({ scope: 'deleted-board' }) }
        })
      }
    )

    try {
      await flushMicrotasks()

      const allFleetBtn = findNavButton(dash.doc, 'All Fleet')
      assert.ok(allFleetBtn, 'expected All Fleet nav button in Dashboard rail')
      assert.equal(
        isActiveNav(allFleetBtn),
        true,
        '.fleet boot with nonexistent board must highlight All Fleet in left rail'
      )
      assert.equal(dash.doc.root.querySelector('.scope-heading')?.textContent, 'All Fleet')
      assert.deepEqual(
        boardDetailCalls,
        [],
        '.fleet boot with nonexistent board must not issue fleet.boardDetail'
      )

      // Subsequent healthy poll, manual refresh, and runAction must not issue fleet.boardDetail
      snapUpdatedAt += 1000
      dash.emit('fleet.updated', makeHealthySnap(snapUpdatedAt))
      await flushMicrotasks()

      const refreshBtn = dash.doc.root
        .findAll((el) => el.tagName === 'BUTTON')
        .find((el) => el.getAttribute('title') === 'Refresh now')
      assert.ok(refreshBtn, 'expected manual refresh button')
      refreshBtn.click()
      await flushMicrotasks()

      const sendOptionBtn = dash.doc.root
        .findAll((el) => el.tagName === 'BUTTON')
        .find((el) => el.textContent === 'Send Option')
      assert.ok(sendOptionBtn, 'expected Send Option button to exercise runAction')
      sendOptionBtn.click()
      await flushMicrotasks()

      assert.equal(answerCalls.length, 1, 'expected runAction to invoke fleet.answerAsk')
      assert.deepEqual(
        boardDetailCalls,
        [],
        'polls, manual refresh, and runAction after unknown .fleet fallback must not fetch boardDetail'
      )
      assert.equal(isActiveNav(findNavButton(dash.doc, 'All Fleet')), true)
    } finally {
      dash.cleanup()
    }
  }

  // 2. Zoomed board removed from a subsequent healthy snapshot resets to All Fleet and stops polling boardDetail
  {
    const boardDetailCalls: string[] = []
    const answerCalls: unknown[] = []
    let snapUpdatedAt = 1000
    const twoBoardsSnap = (updatedAt: number): FleetStatePayload =>
      makeUiSnapshot({
        updatedAt,
        snapshot: {
          ...makeUiSnapshot().snapshot,
          boards: [...makeUiSnapshot().snapshot.boards, dotfilesBoard],
          asks: [openAsk]
        }
      })
    const oneBoardSnap = (updatedAt: number): FleetStatePayload =>
      makeUiSnapshot({
        updatedAt,
        snapshot: {
          ...makeUiSnapshot().snapshot,
          asks: [openAsk]
        }
      })

    const dash = mountUiHarness('dashboard', (method, input) => {
      if (method === 'fleet.snapshot') return twoBoardsSnap(snapUpdatedAt)
      if (method === 'fleet.refresh') {
        snapUpdatedAt += 1000
        return oneBoardSnap(snapUpdatedAt)
      }
      if (method === 'fleet.boardDetail') {
        boardDetailCalls.push(String(input.board))
        return {
          board: String(input.board),
          tasks: [makeUiTask('dotfiles-1', 'Dotfiles task', 'dotfiles')],
          iceboxTasks: [],
          recentDone: [],
          recentDropped: [],
          error: null
        } satisfies BoardDetailPayload
      }
      if (method === 'fleet.answerAsk') {
        answerCalls.push(input)
        return { ok: true, message: 'Answered ask' } satisfies ActionResult
      }
      return {}
    })

    try {
      await flushMicrotasks()

      // Zoom into dotfiles
      const dotfilesNav = findNavButton(dash.doc, 'dotfiles')
      assert.ok(dotfilesNav, 'expected dotfiles nav button')
      dotfilesNav.click()
      await flushMicrotasks()

      assert.equal(isActiveNav(findNavButton(dash.doc, 'dotfiles')), true)
      assert.equal(dash.doc.root.querySelector('.scope-heading')?.textContent, 'dotfiles')
      assert.deepEqual(boardDetailCalls, ['dotfiles'])

      // Next healthy snapshot omits dotfiles
      snapUpdatedAt += 1000
      dash.emit('fleet.updated', oneBoardSnap(snapUpdatedAt))
      await flushMicrotasks()

      assert.equal(
        isActiveNav(findNavButton(dash.doc, 'All Fleet')),
        true,
        'removing zoomed board in healthy snapshot must highlight All Fleet in left rail'
      )
      assert.equal(dash.doc.root.querySelector('.scope-heading')?.textContent, 'All Fleet')
      assert.deepEqual(
        boardDetailCalls,
        ['dotfiles'],
        'removing zoomed board in healthy snapshot must not poll boardDetail for the removed slug'
      )

      // Another poll, manual refresh, and runAction must not poll boardDetail for dotfiles
      snapUpdatedAt += 1000
      dash.emit('fleet.updated', oneBoardSnap(snapUpdatedAt))
      await flushMicrotasks()

      const refreshBtn = dash.doc.root
        .findAll((el) => el.tagName === 'BUTTON')
        .find((el) => el.getAttribute('title') === 'Refresh now')
      assert.ok(refreshBtn)
      refreshBtn.click()
      await flushMicrotasks()

      const sendOptionBtn = dash.doc.root
        .findAll((el) => el.tagName === 'BUTTON')
        .find((el) => el.textContent === 'Send Option')
      assert.ok(sendOptionBtn)
      sendOptionBtn.click()
      await flushMicrotasks()

      assert.equal(answerCalls.length, 1, 'expected runAction to invoke fleet.answerAsk')
      assert.deepEqual(
        boardDetailCalls,
        ['dotfiles'],
        'subsequent polls, refresh, and actions must not fetch boardDetail for removed board'
      )
    } finally {
      dash.cleanup()
    }
  }

  // 3. Transient error snapshots (with empty boards) preserve board scope both during zoom and during .fleet boot
  {
    const boardDetailCalls: string[] = []
    const twoBoardsSnap = (updatedAt: number): FleetStatePayload =>
      makeUiSnapshot({
        updatedAt,
        snapshot: {
          ...makeUiSnapshot().snapshot,
          boards: [...makeUiSnapshot().snapshot.boards, dotfilesBoard]
        }
      })
    const transientErrorSnap = (updatedAt: number): FleetStatePayload =>
      makeUiSnapshot({
        updatedAt,
        error: 'Board server unreachable (transient)',
        snapshot: {
          ...makeUiSnapshot().snapshot,
          boards: []
        }
      })

    // 3a. Zoomed board survives transient error snapshot with empty boards
    const dash = mountUiHarness('dashboard', (method, input) => {
      if (method === 'fleet.snapshot') return twoBoardsSnap(1000)
      if (method === 'fleet.boardDetail') {
        boardDetailCalls.push(String(input.board))
        return {
          board: String(input.board),
          tasks: [makeUiTask('dotfiles-2', 'Survives transient error', 'dotfiles')],
          iceboxTasks: [],
          recentDone: [],
          recentDropped: [],
          error: null
        } satisfies BoardDetailPayload
      }
      return {}
    })

    try {
      await flushMicrotasks()

      const dotfilesNav = findNavButton(dash.doc, 'dotfiles')
      assert.ok(dotfilesNav)
      dotfilesNav.click()
      await flushMicrotasks()
      assert.deepEqual(boardDetailCalls, ['dotfiles'])

      // Transient poll error arrives with empty boards
      dash.emit('fleet.updated', transientErrorSnap(2000))
      await flushMicrotasks()
      assert.ok(
        dash.doc.root.textContent.includes('Board server unreachable (transient)'),
        'expected error banner during transient snapshot error'
      )

      // Healthy snapshot returns with dotfiles — scope was preserved, so dotfiles is active again
      dash.emit('fleet.updated', twoBoardsSnap(3000))
      await flushMicrotasks()

      assert.equal(
        isActiveNav(findNavButton(dash.doc, 'dotfiles')),
        true,
        'transient error snapshot must preserve zoomed board scope once healthy snapshot recovers'
      )
      assert.equal(dash.doc.root.querySelector('.scope-heading')?.textContent, 'dotfiles')
      assert.equal(
        isActiveNav(findNavButton(dash.doc, 'All Fleet')),
        false,
        'All Fleet must not steal active state after transient error recovery'
      )
    } finally {
      dash.cleanup()
    }

    // 3b. .fleet boot preserves board scope across initial transient error until healthy snapshot loads
    const bootDetailCalls: string[] = []
    const bootDash = mountUiHarness(
      'dashboard',
      (method, input) => {
        if (method === 'fleet.snapshot') return transientErrorSnap(1000)
        if (method === 'fleet.boardDetail') {
          bootDetailCalls.push(String(input.board))
          return {
            board: String(input.board),
            tasks: [makeUiTask('dotfiles-3', 'Recovered after error boot', 'dotfiles')],
            iceboxTasks: [],
            recentDone: [],
            recentDropped: [],
            error: null
          } satisfies BoardDetailPayload
        }
        return {}
      },
      {
        documentGet: async () => ({
          content: { kind: 'text', text: JSON.stringify({ scope: 'dotfiles' }) }
        })
      }
    )

    try {
      await flushMicrotasks()
      assert.ok(bootDash.doc.root.textContent.includes('Board server unreachable (transient)'))

      bootDash.emit('fleet.updated', twoBoardsSnap(2000))
      await flushMicrotasks()

      assert.equal(
        isActiveNav(findNavButton(bootDash.doc, 'dotfiles')),
        true,
        '.fleet boot scope must survive initial transient error and zoom to dotfiles when healthy snapshot loads'
      )
      assert.equal(bootDash.doc.root.querySelector('.scope-heading')?.textContent, 'dotfiles')
      assert.ok(bootDetailCalls.includes('dotfiles'))
    } finally {
      bootDash.cleanup()
    }
  }

  // 4. Deferred render during .fleet boot with unknown board avoids phantom boardDetail fetch and falls back on flush
  {
    const deferredDetailCalls: string[] = []
    let resolveSnap!: (payload: FleetStatePayload) => void
    const snapPromise = new Promise<FleetStatePayload>((resolve) => {
      resolveSnap = resolve
    })

    const dash = mountUiHarness(
      'dashboard',
      (method, input) => {
        if (method === 'fleet.snapshot') return snapPromise
        if (method === 'fleet.boardDetail') {
          deferredDetailCalls.push(String(input.board))
          return {
            board: String(input.board),
            tasks: [],
            iceboxTasks: [],
            recentDone: [],
            recentDropped: [],
            error: 'not found'
          } satisfies BoardDetailPayload
        }
        return {}
      },
      {
        documentGet: async () => ({
          content: { kind: 'text', text: JSON.stringify({ scope: 'ghost-board' }) }
        })
      }
    )

    try {
      await flushMicrotasks()
      // Focus the search input so render is deferred when initial snapshot resolves
      const searchInput = dash.doc.getElementById('af-global-search')
      assert.ok(searchInput, 'expected #af-global-search mounted before snapshot loads')
      searchInput.focus()

      resolveSnap(makeUiSnapshot({ updatedAt: 1000 }))
      await flushMicrotasks()

      assert.deepEqual(
        deferredDetailCalls,
        [],
        'deferred .fleet boot with nonexistent board must not issue fleet.boardDetail'
      )

      // Blur input to flush deferred snapshot (focusout debounces 50ms)
      dash.doc.activeElement = null
      dash.doc.dispatchEvent('focusout')
      await new Promise((resolve) => setTimeout(resolve, 70))
      await flushMicrotasks()

      assert.equal(isActiveNav(findNavButton(dash.doc, 'All Fleet')), true)
      assert.deepEqual(deferredDetailCalls, [])
    } finally {
      dash.cleanup()
    }
  }
})

test('Board Zoom keeps snapshot-backed Active Now and Needs You visible on Up Next when boardDetail errors, while detail-only tabs show only the error banner', async () => {
  let detailResponse: BoardDetailPayload = {
    board: 'agent-board',
    tasks: [
      { ...makeUiTask('agent-board-stale-upnext', 'Stale Up Next Task', 'agent-board'), status: 'open', auto: true, ready: true },
      { ...makeUiTask('agent-board-stale-blocked', 'Stale Blocked Task', 'agent-board'), status: 'blocked', blockedReason: 'Stale reason' }
    ],
    iceboxTasks: [],
    recentDone: [{ ...makeUiTask('agent-board-stale-done', 'Stale Done Task', 'agent-board'), status: 'done' }],
    recentDropped: [],
    error: 'board detail RPC timed out'
  }

  const baseSnap = makeUiSnapshot()
  let currentSnap: FleetStatePayload = {
    ...baseSnap,
    snapshot: {
      ...baseSnap.snapshot,
      boards: [
        {
          ...baseSnap.snapshot.boards[0],
          openAsks: 1,
          counts: { open: 3, doing: 1, review: 1, blocked: 1, done: 5, dropped: 0, ready: 2, readyAuto: 2 }
        },
        {
          ...baseSnap.snapshot.boards[0],
          slug: 'other-board',
          title: 'other-board',
          openAsks: 1,
          counts: { open: 1, doing: 0, review: 0, blocked: 0, done: 0, dropped: 0, ready: 1, readyAuto: 1 }
        }
      ],
      runs: [
        {
          id: 'run-live-zoom-1',
          board: 'agent-board',
          taskId: 'agent-board-10',
          title: 'work agent-board-10 Live worker during detail error',
          kind: 'worker',
          origin: 'managed',
          runner: 'acp',
          device: 'dev-workstation',
          state: 'running',
          startedAt: '2026-12-26T12:00:00Z',
          updatedAt: '2026-12-26T12:02:00Z',
          cwd: null,
          attachHint: null,
          locks: []
        }
      ],
      activeTasks: [
        { ...makeUiTask('agent-board-10', 'Live worker during detail error', 'agent-board'), status: 'doing', auto: true, ready: false },
        {
          ...makeUiTask('agent-board-11', 'Waiting review task during detail error', 'agent-board'),
          status: 'review',
          auto: true,
          ready: false,
          prUrl: 'https://github.com/syz51/agent-board/pull/911'
        }
      ],
      asks: [
        {
          id: 501,
          board: 'agent-board',
          task: 'agent-board-10',
          kind: 'question',
          status: 'open',
          question: 'Approve schema migration for zoomed board?',
          options: ['Approve', 'Defer'],
          agent: 'antigravity:1234',
          createdAt: '2026-12-26T12:01:00Z',
          answer: null,
          answeredAt: null,
          answeredVia: null
        },
        {
          id: 502,
          board: 'other-board',
          task: 'other-board-1',
          kind: 'question',
          status: 'open',
          question: 'Unrelated other board ask',
          options: ['Yes'],
          agent: 'antigravity:5678',
          createdAt: '2026-12-26T12:01:00Z',
          answer: null,
          answeredAt: null,
          answeredVia: null
        }
      ]
    }
  }

  const dash = mountUiHarness('dashboard', (method) => {
    if (method === 'fleet.snapshot' || method === 'fleet.refresh') {
      return currentSnap
    }
    if (method === 'fleet.boardDetail') {
      return detailResponse
    }
    return {}
  })

  try {
    await flushMicrotasks()

    const boardBtn = dash.doc.root.findAll(
      (el) => el.tagName === 'BUTTON' && el.getAttribute('data-board-slug') === 'agent-board'
    )[0]
    assert.ok(boardBtn, 'expected agent-board nav button')
    boardBtn.click()
    await flushMicrotasks()

    const getCanvas = () => {
      const canvas = dash.doc.root.querySelector('.main-canvas')
      assert.ok(canvas, 'expected .main-canvas container')
      return canvas
    }

    // 1. Up Next tab on boardDetail error: shows error banner + Active Now (live run + waiting task) + Needs You (board ask only)
    const canvas = getCanvas()
    const banner = canvas.querySelector('.banner-err')
    assert.ok(banner && banner.textContent.includes('board detail RPC timed out'), 'expected error banner on Up Next tab')

    const text = canvas.textContent
    assert.ok(text.includes('Active Now'), 'expected Active Now section on Up Next during boardDetail error')
    assert.ok(text.includes('1 running · 1 waiting'), 'expected snapshot-backed running and waiting counts')
    assert.ok(text.includes('Live worker during detail error'), 'expected live run card in Active Now')
    assert.ok(text.includes('Waiting review task during detail error'), 'expected waiting task card in Active Now')
    assert.ok(text.includes('Needs You'), 'expected Needs You section for open board asks')
    assert.ok(text.includes('Approve schema migration for zoomed board?'), 'expected zoomed board ask card')
    assert.ok(!text.includes('Unrelated other board ask'), 'must not show asks from other boards')
    assert.ok(
      canvas
        .findAll((el) => el.tagName === 'BUTTON')
        .some((el) => el.textContent.trim() === 'Steer'),
      'expected live worker Steer control to remain accessible'
    )
    assert.ok(
      canvas
        .findAll((el) => el.tagName === 'BUTTON' && el.className.includes('opt-btn'))
        .some((el) => el.textContent.includes('Approve')),
      'expected inline ask reply option button to remain accessible'
    )
    assert.ok(canvas.querySelector('.cols-2'), 'expected 2-column grid when Needs You is present on dashboard')

    // Detail-only sections must be omitted on error (no empty placeholders or stale detail items)
    assert.ok(!text.includes('Up Next Frontier'), 'must omit Up Next Frontier on boardDetail error')
    assert.ok(!text.includes('Recent Shipped'), 'must omit Recent Shipped on boardDetail error')
    assert.ok(!text.includes('Stale Up Next Task'), 'must not render stale detail upNext tasks')
    assert.ok(!text.includes('Stale Blocked Task'), 'must not render stale detail blocked tasks')
    assert.ok(!text.includes('Stale Done Task'), 'must not render stale detail done tasks')

    // 2. Detail-only tabs (Proposals, Backlog, Icebox, Closed) return early with only the error banner
    for (const tabLabel of ['Proposals', 'Backlog', 'Icebox', 'Closed']) {
      const tabBtn = getCanvas()
        .findAll((el) => el.tagName === 'BUTTON' && el.className.includes('tier-tab'))
        .find((el) => el.textContent.includes(tabLabel))
      assert.ok(tabBtn, `expected ${tabLabel} tier tab button`)
      tabBtn.click()
      await flushMicrotasks()

      const tabCanvas = getCanvas()
      const tabText = tabCanvas.textContent
      const tabBanner = tabCanvas.querySelector('.banner-err')
      assert.ok(tabBanner && tabBanner.textContent.includes('board detail RPC timed out'), `${tabLabel}: expected error banner`)
      assert.ok(!tabText.includes('Active Now'), `${tabLabel}: must not render Active Now`)
      assert.ok(!tabText.includes('Needs You'), `${tabLabel}: must not render Needs You`)
      assert.ok(!tabText.includes('Proposals & Manual Queue'), `${tabLabel}: must not render empty Proposals section`)
      assert.ok(!tabText.includes('Ready Beyond Top 20'), `${tabLabel}: must not render empty Backlog section`)
      assert.ok(!tabText.includes('Waiting on Blockers'), `${tabLabel}: must not render empty Waiting section`)
      assert.ok(!tabText.includes('Icebox ('), `${tabLabel}: must not render empty Icebox section`)
      assert.ok(!tabText.includes('Shipped ('), `${tabLabel}: must not render empty Shipped section`)
      assert.ok(!tabText.includes('Dropped ('), `${tabLabel}: must not render empty Dropped section`)
    }

    // 3. Return to Up Next with no open board asks and no active work: omits empty .cols-2 right column and shows calm Active Now state
    const upNextBtn = getCanvas()
      .findAll((el) => el.tagName === 'BUTTON' && el.className.includes('tier-tab'))
      .find((el) => el.textContent.includes('Up Next'))
    assert.ok(upNextBtn, 'expected Up Next tier tab button')
    upNextBtn.click()
    await flushMicrotasks()

    currentSnap = {
      ...currentSnap,
      updatedAt: 2000,
      snapshot: {
        ...currentSnap.snapshot,
        runs: [],
        activeTasks: [],
        asks: [],
        boards: currentSnap.snapshot.boards.map((b) =>
          b.slug === 'agent-board'
            ? { ...b, openAsks: 0, counts: { ...b.counts, doing: 0, review: 0 } }
            : b
        )
      }
    }
    dash.emit('fleet.updated', currentSnap)
    await flushMicrotasks()

    const noAsksCanvas = getCanvas()
    const noAsksText = noAsksCanvas.textContent
    assert.ok(noAsksText.includes('board detail RPC timed out'), 'expected error banner to remain after snapshot update')
    assert.ok(noAsksText.includes('Active Now'), 'expected Active Now section')
    assert.ok(noAsksText.includes('No active runs on agent-board.'), 'expected calm empty Active Now message')
    assert.ok(!noAsksText.includes('Needs You'), 'must omit Needs You when no board asks exist')
    assert.ok(!noAsksText.includes('Up Next Frontier'), 'must omit Up Next Frontier while detail error persists')
    assert.ok(!noAsksText.includes('Recent Shipped'), 'must omit Recent Shipped while detail error persists')
    assert.equal(
      noAsksCanvas.querySelector('.cols-2'),
      null,
      'must not render empty 2-column grid when Needs You and detail sections are absent'
    )

    // 4. Recovery restores Up Next Frontier, Blocked, and Recent Shipped
    detailResponse = {
      board: 'agent-board',
      tasks: [
        { ...makeUiTask('agent-board-90', 'Recovered Up Next Task', 'agent-board'), status: 'open', auto: true, ready: true },
        { ...makeUiTask('agent-board-91', 'Recovered Blocked Task', 'agent-board'), status: 'blocked', blockedReason: 'Waiting on API' }
      ],
      iceboxTasks: [],
      recentDone: [{ ...makeUiTask('agent-board-92', 'Recovered Shipped Task', 'agent-board'), status: 'done' }],
      recentDropped: [],
      error: null
    }
    const refreshBtn = dash.doc.root
      .findAll((el) => el.tagName === 'BUTTON')
      .find((el) => el.getAttribute('title') === 'Refresh now' && el.textContent.trim() === '↻')
    assert.ok(refreshBtn, 'expected Refresh now button')
    refreshBtn.click()
    await flushMicrotasks()

    const recoveredCanvas = getCanvas()
    const recoveredText = recoveredCanvas.textContent
    assert.equal(recoveredCanvas.querySelector('.banner-err'), null, 'error banner should clear on recovery')
    assert.ok(recoveredText.includes('Up Next Frontier (1)'), 'expected Up Next Frontier on recovery')
    assert.ok(recoveredText.includes('Recovered Up Next Task'))
    assert.ok(recoveredText.includes('Recovered Blocked Task'))
    assert.ok(recoveredText.includes('Recent Shipped (1)'))
    assert.ok(recoveredText.includes('Recovered Shipped Task'))
  } finally {
    dash.cleanup()
  }
})

test('selectScope records prevScopeBeforeSearch when entering Search All and preserves it when re-selecting search', async () => {
  const dash = mountUiHarness('dashboard', (method, input) => {
    if (method === 'fleet.snapshot') return makeUiSnapshot()
    if (method === 'fleet.boardDetail') {
      return {
        board: String(input.board),
        tasks: [],
        iceboxTasks: [],
        recentDone: [],
        recentDropped: [],
        error: null
      } satisfies BoardDetailPayload
    }
    if (method === 'fleet.runs') {
      return { runs: [], error: null } satisfies RunsListPayload
    }
    if (method === 'fleet.search') {
      return {
        query: String(input.query ?? ''),
        board: input.board ? String(input.board) : null,
        tasks: [],
        error: null
      } satisfies SearchResultPayload
    }
    return {}
  })

  const findNavButton = (label: string) =>
    dash.doc.root
      .querySelectorAll('.nav-item')
      .find((btn) => btn.textContent.includes(label))
  const isActiveNav = (btn: MockElement | undefined) =>
    Boolean(btn && btn.className.split(/\s+/).includes('active'))
  const clickBackButton = () => {
    const backBtn = dash.doc.root
      .findAll((el) => el.tagName === 'BUTTON')
      .find((el) => el.textContent.includes('← Back'))
    assert.ok(backBtn, 'expected ← Back button in Search Fleet topbar')
    backBtn.click()
  }
  const pressEscape = () => {
    dash.doc.activeElement = null
    dash.doc.dispatchEvent('keydown', { key: 'Escape', isComposing: false, keyCode: 27 })
  }

  try {
    await flushMicrotasks()

    // 1. Zoomed board -> Search All via left rail -> re-select Search All (rail + focusScope) -> ← Back returns to zoomed board
    const boardNav = findNavButton('agent-board')
    assert.ok(boardNav, 'expected agent-board nav item')
    boardNav.click()
    await flushMicrotasks()
    assert.equal(dash.doc.root.querySelector('.scope-heading')?.textContent, 'agent-board')
    assert.equal(isActiveNav(findNavButton('agent-board')), true)

    const searchNav1 = findNavButton('Search All')
    assert.ok(searchNav1, 'expected Search All nav item')
    searchNav1.click()
    assert.equal(dash.doc.root.querySelector('.scope-heading')?.textContent, 'Search Fleet')
    assert.equal(isActiveNav(findNavButton('Search All')), true)

    // Re-selecting 'search' while already in 'search' must not overwrite prevScopeBeforeSearch with 'search'
    findNavButton('Search All')!.click()
    dash.emit('fleet.focusScope', { scope: 'search', surface: 'dashboard' })
    assert.equal(dash.doc.root.querySelector('.scope-heading')?.textContent, 'Search Fleet')

    clickBackButton()
    await flushMicrotasks()
    assert.equal(
      dash.doc.root.querySelector('.scope-heading')?.textContent,
      'agent-board',
      '← Back from Search All should return to the zoomed board after re-selecting search'
    )
    assert.equal(isActiveNav(findNavButton('agent-board')), true)
    assert.equal(dash.doc.getElementById('af-search-page-input'), null)

    // 2. Zoomed board -> Search All -> submit search query -> Escape returns to zoomed board
    findNavButton('Search All')!.click()
    const searchInput = dash.doc.getElementById('af-search-page-input')
    assert.ok(searchInput, 'expected #af-search-page-input in Search All scope')
    searchInput.value = 'agent-board-1'
    searchInput.dispatchEvent('input')
    searchInput.dispatchEvent('keydown', { key: 'Enter', isComposing: false, keyCode: 13 })
    await flushMicrotasks()

    pressEscape()
    await flushMicrotasks()
    assert.equal(
      dash.doc.root.querySelector('.scope-heading')?.textContent,
      'agent-board',
      'Escape from Search All should return to the zoomed board'
    )
    assert.equal(isActiveNav(findNavButton('agent-board')), true)

    // 3. Static views (Runs & Logs, Needs You, Quota & Fleet, All Fleet) -> Search All -> Back / Escape
    findNavButton('Runs & Logs')!.click()
    await flushMicrotasks()
    assert.equal(dash.doc.root.querySelector('.scope-heading')?.textContent, 'Runs & Logs')
    findNavButton('Search All')!.click()
    findNavButton('Search All')!.click()
    clickBackButton()
    await flushMicrotasks()
    assert.equal(
      dash.doc.root.querySelector('.scope-heading')?.textContent,
      'Runs & Logs',
      '← Back from Search All should return to Runs & Logs'
    )
    assert.equal(isActiveNav(findNavButton('Runs & Logs')), true)

    findNavButton('Needs You')!.click()
    await flushMicrotasks()
    assert.equal(dash.doc.root.querySelector('.scope-heading')?.textContent, 'Needs You')
    findNavButton('Search All')!.click()
    pressEscape()
    await flushMicrotasks()
    assert.equal(
      dash.doc.root.querySelector('.scope-heading')?.textContent,
      'Needs You',
      'Escape from Search All should return to Needs You'
    )
    assert.equal(isActiveNav(findNavButton('Needs You')), true)

    findNavButton('Quota & Fleet')!.click()
    await flushMicrotasks()
    assert.equal(
      dash.doc.root.querySelector('.scope-heading')?.textContent,
      'Quota, Devices & Leases'
    )
    findNavButton('Search All')!.click()
    clickBackButton()
    await flushMicrotasks()
    assert.equal(
      dash.doc.root.querySelector('.scope-heading')?.textContent,
      'Quota, Devices & Leases',
      '← Back from Search All should return to Quota & Fleet'
    )
    assert.equal(isActiveNav(findNavButton('Quota & Fleet')), true)

    findNavButton('All Fleet')!.click()
    await flushMicrotasks()
    assert.equal(dash.doc.root.querySelector('.scope-heading')?.textContent, 'All Fleet')
    findNavButton('Search All')!.click()
    pressEscape()
    await flushMicrotasks()
    assert.equal(
      dash.doc.root.querySelector('.scope-heading')?.textContent,
      'All Fleet',
      'Escape from Search All should return to All Fleet instead of a stale prior scope'
    )
    assert.equal(isActiveNav(findNavButton('All Fleet')), true)
  } finally {
    dash.cleanup()
  }
})

test('applyIncomingData reconciles removed searchBoard on healthy snapshot while preserving it on transient errors, and runGlobalSearch clears unknown board', async () => {
  const dotfilesBoard = {
    ...makeUiSnapshot().snapshot.boards[0],
    slug: 'dotfiles',
    title: 'dotfiles',
    repos: ['github.com/syz51/dotfiles']
  }
  const twoBoardsSnap = (updatedAt: number): FleetStatePayload =>
    makeUiSnapshot({
      updatedAt,
      snapshot: {
        ...makeUiSnapshot().snapshot,
        boards: [...makeUiSnapshot().snapshot.boards, dotfilesBoard]
      }
    })
  const oneBoardSnap = (updatedAt: number): FleetStatePayload =>
    makeUiSnapshot({
      updatedAt,
      snapshot: {
        ...makeUiSnapshot().snapshot
      }
    })
  const transientErrorSnap = (updatedAt: number): FleetStatePayload =>
    makeUiSnapshot({
      updatedAt,
      error: 'Board server unreachable (transient)',
      snapshot: {
        ...makeUiSnapshot().snapshot,
        boards: []
      }
    })

  // 1. Transient snapshot errors preserve searchBoard; healthy snapshot omitting the board clears it
  {
    const searchCalls: { query: string; board: unknown; includeIcebox: unknown }[] = []
    const dash = mountUiHarness('dashboard', (method, input) => {
      if (method === 'fleet.snapshot') return twoBoardsSnap(1000)
      if (method === 'fleet.boardDetail') {
        return {
          board: String(input.board),
          tasks: [makeUiTask('dotfiles-1', 'Dotfiles match', 'dotfiles')],
          iceboxTasks: [],
          recentDone: [],
          recentDropped: [],
          error: null
        } satisfies BoardDetailPayload
      }
      if (method === 'fleet.search') {
        searchCalls.push({
          query: String(input.query ?? ''),
          board: input.board,
          includeIcebox: input.includeIcebox
        })
        return {
          query: String(input.query ?? ''),
          board: input.board ? String(input.board) : null,
          tasks: [makeUiTask('dotfiles-1', 'Dotfiles match', 'dotfiles')],
          error: null
        } satisfies SearchResultPayload
      }
      return {}
    })

    const findNavButton = (label: string) =>
      dash.doc.root.querySelectorAll('.nav-item').find((btn) => btn.textContent.includes(label))
    const findButton = (label: string) =>
      dash.doc.root
        .findAll((el) => el.tagName === 'BUTTON')
        .find((el) => el.textContent.trim() === label)
    const findBoardSelect = () =>
      dash.doc.root.findAll((el) => el.tagName === 'SELECT')[0]

    try {
      await flushMicrotasks()

      // Zoom into dotfiles, then enter Search All and scope search to dotfiles
      findNavButton('dotfiles')!.click()
      await flushMicrotasks()
      findNavButton('Search All')!.click()

      const select1 = findBoardSelect()
      assert.ok(select1, 'expected board <select> in Search All')
      select1.value = 'dotfiles'
      select1.dispatchEvent('change')

      const searchInput = dash.doc.getElementById('af-search-page-input')
      assert.ok(searchInput, 'expected #af-search-page-input')
      searchInput.value = 'match'
      searchInput.dispatchEvent('input')
      searchInput.dispatchEvent('keydown', { key: 'Enter', isComposing: false, keyCode: 13 })
      await flushMicrotasks()

      assert.equal(searchCalls.length, 1)
      assert.equal(searchCalls[0].board, 'dotfiles')
      assert.ok(
        !dash.doc.root.textContent.includes('dotfiles · dotfiles-1'),
        'board prefix should be hidden when searchBoard filters to a single board'
      )

      // Transient snapshot error arrives with empty boards -> searchBoard must be preserved
      dash.emit('fleet.updated', transientErrorSnap(2000))
      await flushMicrotasks()
      assert.ok(dash.doc.root.textContent.includes('Board server unreachable (transient)'))

      findButton('Search')!.click()
      await flushMicrotasks()
      assert.equal(searchCalls.length, 2)
      assert.equal(
        searchCalls[1].board,
        'dotfiles',
        'transient snapshot error must preserve state.searchBoard on subsequent searches'
      )

      // Healthy snapshot recovers with dotfiles -> dotfiles option remains selected
      dash.emit('fleet.updated', twoBoardsSnap(3000))
      await flushMicrotasks()
      const recoveredSelect = findBoardSelect()
      const dotfilesOpt = recoveredSelect?.children.find(
        (c): c is MockElement => c instanceof MockElement && c.getAttribute('value') === 'dotfiles'
      )
      assert.ok(dotfilesOpt, 'expected dotfiles option after recovery')
      assert.equal(
        (dotfilesOpt as MockElement & { selected?: boolean }).selected,
        true,
        'dotfiles option should stay selected after transient error recovery'
      )

      // Healthy snapshot omits dotfiles -> searchBoard must be cleared to ''
      dash.emit('fleet.updated', oneBoardSnap(4000))
      await flushMicrotasks()

      assert.ok(
        dash.doc.root.textContent.includes('dotfiles · dotfiles-1'),
        'clearing removed searchBoard must restore board prefixes on rendered search results'
      )

      // Toggling Include Icebox and re-submitting Search must query all boards (board: undefined)
      findButton('Include Icebox')!.click()
      await flushMicrotasks()
      assert.equal(searchCalls.length, 3)
      assert.equal(
        searchCalls[2].board,
        undefined,
        'toggling Include Icebox after board removal must not filter by removed searchBoard'
      )

      findButton('Search')!.click()
      await flushMicrotasks()
      assert.equal(searchCalls.length, 4)
      assert.equal(
        searchCalls[3].board,
        undefined,
        'submitting Search after board removal must not filter by removed searchBoard'
      )

      // ← Back returns to All Fleet because prevScopeBeforeSearch was also reconciled
      const backBtn = dash.doc.root
        .findAll((el) => el.tagName === 'BUTTON')
        .find((el) => el.textContent.includes('← Back'))
      assert.ok(backBtn)
      backBtn.click()
      await flushMicrotasks()
      assert.equal(dash.doc.root.querySelector('.scope-heading')?.textContent, 'All Fleet')
    } finally {
      dash.cleanup()
    }
  }

  // 2. runGlobalSearch clears an unknown opts.board against the loaded healthy snapshot
  {
    const searchCalls: { query: string; board: unknown }[] = []
    const dash = mountUiHarness('dashboard', (method, input) => {
      if (method === 'fleet.snapshot') return twoBoardsSnap(1000)
      if (method === 'fleet.boardDetail') {
        return {
          board: String(input.board),
          tasks: [],
          iceboxTasks: [],
          recentDone: [],
          recentDropped: [],
          error: null
        } satisfies BoardDetailPayload
      }
      if (method === 'fleet.search') {
        searchCalls.push({ query: String(input.query ?? ''), board: input.board })
        return {
          query: String(input.query ?? ''),
          board: input.board ? String(input.board) : null,
          tasks: [],
          error: null
        } satisfies SearchResultPayload
      }
      return {}
    })

    try {
      await flushMicrotasks()
      const dotfilesNav = dash.doc.root
        .querySelectorAll('.nav-item')
        .find((btn) => btn.textContent.includes('dotfiles'))
      assert.ok(dotfilesNav)
      dotfilesNav.click()
      await flushMicrotasks()

      // Capture Board Zoom's queue filter input (whose Enter handler passes { board: 'dotfiles' })
      const staleQueueSearch = dash.doc.getElementById('af-queue-filter')
      assert.ok(staleQueueSearch, 'expected #af-queue-filter in Board Zoom')
      staleQueueSearch.value = 'stale-query'

      // Healthy snapshot removes dotfiles before the stale handler triggers runGlobalSearch
      dash.emit('fleet.updated', oneBoardSnap(2000))
      await flushMicrotasks()

      staleQueueSearch.dispatchEvent('keydown', { key: 'Enter', isComposing: false, keyCode: 13 })
      await flushMicrotasks()

      assert.equal(searchCalls.length, 1)
      assert.equal(
        searchCalls[0].board,
        undefined,
        'runGlobalSearch must clear opts.board when it is unknown in the loaded healthy snapshot'
      )
    } finally {
      dash.cleanup()
    }
  }
})

test('Search All Icebox tier filter only includes open cooled tasks and excludes closed or active cooled tasks', async () => {
  const searchTasks = [
    {
      ...makeUiTask('agent-board-201', 'True Icebox Task', 'agent-board'),
      status: 'open' as const,
      cooledAt: '2026-12-28T00:00:00Z'
    },
    {
      ...makeUiTask('agent-board-202', 'Cooled Done Task', 'agent-board'),
      status: 'done' as const,
      cooledAt: '2026-12-27T00:00:00Z'
    },
    {
      ...makeUiTask('agent-board-203', 'Cooled Dropped Task', 'agent-board'),
      status: 'dropped' as const,
      cooledAt: '2026-12-26T00:00:00Z'
    },
    {
      ...makeUiTask('agent-board-204', 'Cooled Active Task', 'agent-board'),
      status: 'doing' as const,
      cooledAt: '2026-12-25T00:00:00Z'
    },
    {
      ...makeUiTask('agent-board-205', 'Open Active Queue Task', 'agent-board'),
      status: 'open' as const,
      auto: true,
      cooledAt: null
    }
  ]

  const dash = mountUiHarness('dashboard', (method, input) => {
    if (method === 'fleet.snapshot') return makeUiSnapshot()
    if (method === 'fleet.search') {
      return {
        query: String(input.query ?? ''),
        board: input.board ? String(input.board) : null,
        tasks: searchTasks,
        error: null
      } satisfies SearchResultPayload
    }
    return {}
  })

  const findPill = (label: string) =>
    dash.doc.root
      .findAll((el) => el.tagName === 'BUTTON' && el.className.split(/\s+/).includes('filter-pill'))
      .find((el) => el.textContent.trim() === label)

  try {
    await flushMicrotasks()

    const searchNav = dash.doc.root
      .querySelectorAll('.nav-item')
      .find((btn) => btn.textContent.includes('Search All'))
    assert.ok(searchNav)
    searchNav.click()

    const searchInput = dash.doc.getElementById('af-search-page-input')
    assert.ok(searchInput)
    searchInput.value = 'Task'
    searchInput.dispatchEvent('input')
    searchInput.dispatchEvent('keydown', { key: 'Enter', isComposing: false, keyCode: 13 })
    await flushMicrotasks()

    assert.ok(dash.doc.root.textContent.includes('5 of 5'), 'expected all 5 results initially')

    // Click Icebox tier filter pill
    const iceboxPill = findPill('Icebox')
    assert.ok(iceboxPill, 'expected Icebox tier filter pill')
    iceboxPill.click()

    const iceboxText = dash.doc.root.textContent
    assert.ok(iceboxText.includes('1 of 5'), `expected 1 of 5 under Icebox filter, got: ${iceboxText}`)
    assert.ok(iceboxText.includes('True Icebox Task'), 'expected open cooled task under Icebox')
    assert.ok(!iceboxText.includes('Cooled Done Task'), 'done task with cooledAt must not appear under Icebox')
    assert.ok(!iceboxText.includes('Cooled Dropped Task'), 'dropped task with cooledAt must not appear under Icebox')
    assert.ok(!iceboxText.includes('Cooled Active Task'), 'doing task with cooledAt must not appear under Icebox')
    assert.ok(!iceboxText.includes('Open Active Queue Task'), 'uncooled open task must not appear under Icebox')

    // Done / Dropped filter still contains both closed cooled tasks
    const closedPill = findPill('Done / Dropped')
    assert.ok(closedPill, 'expected Done / Dropped tier filter pill')
    closedPill.click()
    const closedText = dash.doc.root.textContent
    assert.ok(closedText.includes('2 of 5'), 'expected 2 of 5 under Done / Dropped filter')
    assert.ok(closedText.includes('Cooled Done Task'))
    assert.ok(closedText.includes('Cooled Dropped Task'))
    assert.ok(!closedText.includes('True Icebox Task'))

    // Doing / Review / Blocked filter still contains the active cooled task
    const activePill = findPill('Doing / Review / Blocked')
    assert.ok(activePill, 'expected Doing / Review / Blocked tier filter pill')
    activePill.click()
    const activeText = dash.doc.root.textContent
    assert.ok(activeText.includes('1 of 5'), 'expected 1 of 5 under Doing / Review / Blocked filter')
    assert.ok(activeText.includes('Cooled Active Task'))
  } finally {
    dash.cleanup()
  }
})

test('Sidebar Search header ← Back button returns to prevScopeBeforeSearch while Board Zoom keeps ← All', async () => {
  const ui = mountUiHarness('sidebar', (method, input) => {
    if (method === 'fleet.snapshot') {
      return makeUiSnapshot({ autoFollowWorkspace: false, focusedBoard: 'agent-board' })
    }
    if (method === 'fleet.boardDetail') {
      return {
        board: String(input.board),
        tasks: [makeUiTask('agent-board-1', 'Zoomed Sidebar Task')],
        iceboxTasks: [],
        recentDone: [],
        recentDropped: [],
        error: null
      } satisfies BoardDetailPayload
    }
    if (method === 'fleet.search') {
      return {
        query: String(input.query ?? ''),
        board: input.board ? String(input.board) : null,
        tasks: [makeUiTask('agent-board-1', 'Zoomed Sidebar Task')],
        error: null
      } satisfies SearchResultPayload
    }
    return {}
  })

  const findButton = (label: string) =>
    ui.doc.root
      .findAll((el) => el.tagName === 'BUTTON')
      .find((el) => el.textContent.trim() === label || el.textContent.includes(label))
  const findTab = (label: string) =>
    ui.doc.root.querySelectorAll('.sb-tab').find((el) => el.textContent.includes(label))
  const isActiveTab = (btn: MockElement | undefined) =>
    Boolean(btn && btn.className.split(/\s+/).includes('active'))

  try {
    await flushMicrotasks()

    // 1. Zoom into agent-board -> launch deep search from #af-queue-filter -> ← Back returns to zoomed board
    const thisRepoBtn = findButton('This repo')
    assert.ok(thisRepoBtn, 'expected This repo button in Sidebar header')
    thisRepoBtn.click()
    await flushMicrotasks()
    assert.equal(ui.doc.root.querySelector('.nav-name')?.textContent, 'agent-board')
    assert.ok(findButton('← All'), 'expected ← All button in Sidebar Board Zoom header')
    assert.equal(findButton('← Back'), undefined, 'Board Zoom should render ← All, not ← Back')

    const queueFilter = ui.doc.getElementById('af-queue-filter')
    assert.ok(queueFilter, 'expected #af-queue-filter in Sidebar Board Zoom')
    queueFilter.value = 'agent-board-1'
    queueFilter.dispatchEvent('input')
    queueFilter.dispatchEvent('keydown', { key: 'Enter', isComposing: false, keyCode: 13 })
    await flushMicrotasks()

    assert.equal(ui.doc.root.querySelector('.nav-name')?.textContent, 'Search')
    const backBtn = findButton('← Back')
    assert.ok(backBtn, 'expected ← Back button in Sidebar Search header')
    assert.equal(findButton('← All'), undefined, 'Sidebar Search should render ← Back, not ← All')

    backBtn.click()
    await flushMicrotasks()
    assert.equal(
      ui.doc.root.querySelector('.nav-name')?.textContent,
      'agent-board',
      '← Back from Sidebar Search should return to the prior zoomed board'
    )
    assert.ok(findButton('← All'), 'returned Board Zoom should still render ← All')

    // 2. Clicking ← All from Board Zoom still returns to All (Now tab)
    findButton('← All')!.click()
    await flushMicrotasks()
    assert.equal(ui.doc.root.querySelector('.nav-name')?.textContent, 'Agent Fleet')
    assert.equal(isActiveTab(findTab('Now')), true)

    // 3. Asks tab -> Search via focusScope -> ← Back returns to Asks tab
    findTab('Asks')!.click()
    await flushMicrotasks()
    assert.equal(isActiveTab(findTab('Asks')), true)
    ui.emit('fleet.focusScope', { scope: 'search', surface: 'sidebar' })
    assert.equal(ui.doc.root.querySelector('.nav-name')?.textContent, 'Search')
    findButton('← Back')!.click()
    await flushMicrotasks()
    assert.equal(ui.doc.root.querySelector('.nav-name')?.textContent, 'Agent Fleet')
    assert.equal(isActiveTab(findTab('Asks')), true)

    // 4. Fleet tab -> Search via focusScope -> ← Back returns to Fleet tab
    findTab('Fleet')!.click()
    await flushMicrotasks()
    assert.equal(isActiveTab(findTab('Fleet')), true)
    ui.emit('fleet.focusScope', { scope: 'search', surface: 'sidebar' })
    assert.equal(ui.doc.root.querySelector('.nav-name')?.textContent, 'Search')
    findButton('← Back')!.click()
    await flushMicrotasks()
    assert.equal(ui.doc.root.querySelector('.nav-name')?.textContent, 'Agent Fleet')
    assert.equal(isActiveTab(findTab('Fleet')), true)
  } finally {
    ui.cleanup()
  }
})

test('Sidebar tab switches sync state.scope after fleet.focusScope for prevScopeBeforeSearch and autoFollowWorkspace', async () => {
  let updatedAt = 1000
  const ui = mountUiHarness('sidebar', (method, input) => {
    if (method === 'fleet.snapshot') {
      return makeUiSnapshot({
        updatedAt,
        autoFollowWorkspace: false,
        focusedBoard: 'agent-board'
      })
    }
    if (method === 'fleet.boardDetail') {
      return {
        board: String(input.board),
        tasks: [makeUiTask('agent-board-9', 'AutoFollow Synced Task')],
        iceboxTasks: [],
        recentDone: [],
        recentDropped: [],
        error: null
      } satisfies BoardDetailPayload
    }
    if (method === 'fleet.search') {
      return {
        query: String(input.query ?? ''),
        board: input.board ? String(input.board) : null,
        tasks: [makeUiTask('agent-board-9', 'AutoFollow Synced Task')],
        error: null
      } satisfies SearchResultPayload
    }
    return {}
  })

  const findButton = (label: string) =>
    ui.doc.root
      .findAll((el) => el.tagName === 'BUTTON')
      .find((el) => el.textContent.trim() === label || el.textContent.includes(label))
  const findTab = (label: string) =>
    ui.doc.root.querySelectorAll('.sb-tab').find((el) => el.textContent.includes(label))
  const isActiveTab = (btn: MockElement | undefined) =>
    Boolean(btn && btn.className.split(/\s+/).includes('active'))
  const emitAutoFollowUpdate = () => {
    updatedAt += 1000
    ui.emit(
      'fleet.updated',
      makeUiSnapshot({
        updatedAt,
        autoFollowWorkspace: true,
        focusedBoard: 'agent-board'
      })
    )
  }

  try {
    await flushMicrotasks()

    // 1. fleet.focusScope('asks') -> click Boards tab -> runGlobalSearch must record 'all', not stale 'asks'
    ui.emit('fleet.focusScope', { scope: 'asks', surface: 'sidebar' })
    assert.equal(isActiveTab(findTab('Asks')), true)
    findTab('Boards')!.click()
    assert.equal(isActiveTab(findTab('Boards')), true)

    const sbSearch1 = ui.doc.getElementById('af-global-search')
    assert.ok(sbSearch1, 'expected #af-global-search on Boards tab')
    sbSearch1.value = 'needle'
    sbSearch1.dispatchEvent('input')
    sbSearch1.dispatchEvent('keydown', { key: 'Enter', isComposing: false, keyCode: 13 })
    await flushMicrotasks()
    assert.equal(ui.doc.root.querySelector('.nav-name')?.textContent, 'Search')

    // Escape exits search to prevScopeBeforeSearch ('all' + Boards tab), not stale 'asks'
    ui.doc.activeElement = null
    ui.doc.dispatchEvent('keydown', { key: 'Escape', isComposing: false, keyCode: 27 })
    await flushMicrotasks()
    assert.equal(
      isActiveTab(findTab('Boards')),
      true,
      'Boards tab must sync state.scope to all and restore Boards tab on Escape instead of stale asks'
    )
    assert.ok(ui.doc.getElementById('af-global-search'), 'returned Boards tab should render #af-global-search')

    // 2. fleet.focusScope('fleet') -> click Boards tab -> runGlobalSearch -> ← Back restores Boards tab, not stale 'fleet'
    ui.emit('fleet.focusScope', { scope: 'fleet', surface: 'sidebar' })
    assert.equal(isActiveTab(findTab('Fleet')), true)
    findTab('Boards')!.click()
    assert.equal(isActiveTab(findTab('Boards')), true)

    const sbSearch2 = ui.doc.getElementById('af-global-search')
    assert.ok(sbSearch2, 'expected #af-global-search on Boards tab')
    sbSearch2.value = 'needle2'
    sbSearch2.dispatchEvent('input')
    sbSearch2.dispatchEvent('keydown', { key: 'Enter', isComposing: false, keyCode: 13 })
    await flushMicrotasks()
    findButton('← Back')!.click()
    await flushMicrotasks()
    assert.equal(
      isActiveTab(findTab('Boards')),
      true,
      'Boards tab must sync state.scope to all and restore Boards tab on ← Back instead of stale fleet'
    )
    assert.ok(ui.doc.getElementById('af-global-search'), 'returned Boards tab should render #af-global-search')

    // 3. autoFollowWorkspace stays off on Asks/Fleet tabs and works after switching back to Now or Boards
    ui.emit('fleet.focusScope', { scope: 'asks', surface: 'sidebar' })
    emitAutoFollowUpdate()
    await flushMicrotasks()
    assert.equal(ui.doc.root.querySelector('.nav-name')?.textContent, 'Agent Fleet')
    assert.equal(isActiveTab(findTab('Asks')), true)

    findTab('Now')!.click()
    assert.equal(isActiveTab(findTab('Now')), true)
    emitAutoFollowUpdate()
    await flushMicrotasks()
    assert.equal(
      ui.doc.root.querySelector('.nav-name')?.textContent,
      'agent-board',
      'Now tab must sync state.scope to all so autoFollowWorkspace resumes'
    )

    // Exit zoom -> switch directly to Fleet tab (syncs state.scope = 'fleet') -> autoFollow must not hijack
    findButton('← All')!.click()
    await flushMicrotasks()
    findTab('Fleet')!.click()
    emitAutoFollowUpdate()
    await flushMicrotasks()
    assert.equal(ui.doc.root.querySelector('.nav-name')?.textContent, 'Agent Fleet')
    assert.equal(isActiveTab(findTab('Fleet')), true)

    // Switch to Boards tab (syncs state.scope = 'all') -> autoFollow resumes
    findTab('Boards')!.click()
    emitAutoFollowUpdate()
    await flushMicrotasks()
    assert.equal(
      ui.doc.root.querySelector('.nav-name')?.textContent,
      'agent-board',
      'Boards tab must sync state.scope to all so autoFollowWorkspace resumes'
    )

    // Exit zoom -> switch directly to Asks tab (syncs state.scope = 'asks') -> autoFollow must not hijack
    findButton('← All')!.click()
    await flushMicrotasks()
    findTab('Asks')!.click()
    emitAutoFollowUpdate()
    await flushMicrotasks()
    assert.equal(ui.doc.root.querySelector('.nav-name')?.textContent, 'Agent Fleet')
    assert.equal(isActiveTab(findTab('Asks')), true)
  } finally {
    ui.cleanup()
  }
})

test('onDocumentKeyDown focuses and selects #af-search-page-input on Search All view while respecting guards', async () => {
  const liveRun = {
    id: 'run-search-slash-1',
    board: 'agent-board',
    taskId: 'agent-board-206',
    title: 'work agent-board-206 Search slash shortcut task',
    kind: 'worker',
    origin: 'managed',
    runner: 'acp',
    device: 'dev-workstation',
    state: 'running',
    startedAt: '2026-12-30T10:00:00Z',
    updatedAt: '2026-12-30T10:01:00Z',
    cwd: null,
    attachHint: null,
    locks: []
  }

  const searchTask = {
    ...makeUiTask('agent-board-206', 'Search slash shortcut task', 'agent-board'),
    status: 'doing' as const
  }

  const dash = mountUiHarness('dashboard', (method, input) => {
    if (method === 'fleet.snapshot') {
      return makeUiSnapshot({
        snapshot: {
          ...makeUiSnapshot().snapshot,
          runs: [liveRun],
          activeTasks: [searchTask]
        }
      })
    }
    if (method === 'fleet.search') {
      return {
        query: String(input.query ?? ''),
        board: input.board ? String(input.board) : null,
        tasks: [searchTask],
        error: null
      } satisfies SearchResultPayload
    }
    if (method === 'fleet.taskDetail') {
      return makeUiTaskDetail(String(input.taskId), `Detail for ${String(input.taskId)}`)
    }
    if (method === 'fleet.runs') {
      return { runs: [liveRun], error: null } satisfies RunsListPayload
    }
    if (method === 'fleet.runLogs') {
      const runId = String(input.runId)
      return {
        runId,
        events: [
          {
            seq: 1,
            runId,
            kind: 'phase',
            at: '2026-12-30T10:01:00Z',
            summary: `Log event for ${runId}`,
            meta: {}
          }
        ],
        error: null
      } satisfies RunLogsPayload
    }
    return {}
  })

  try {
    await flushMicrotasks()

    const searchNav = dash.doc.root
      .querySelectorAll('.nav-item')
      .find((btn) => btn.textContent.includes('Search All'))
    assert.ok(searchNav, 'expected Search All nav item')
    searchNav.click()

    assert.equal(dash.doc.getElementById('af-global-search'), null, 'topbar #af-global-search should be hidden on Search All')
    const initialInput = dash.doc.getElementById('af-search-page-input')
    assert.ok(initialInput, 'expected #af-search-page-input on Search All view')

    // Populate search results so a Task Detail Drawer can be opened from Search All
    initialInput.value = 'slash'
    initialInput.dispatchEvent('input')
    initialInput.dispatchEvent('keydown', { key: 'Enter', isComposing: false, keyCode: 13 })
    await flushMicrotasks()

    const dispatchSlash = (overrides: Record<string, unknown> = {}) => {
      const input = dash.doc.getElementById('af-search-page-input')
      assert.ok(input, 'expected #af-search-page-input mounted on Search All view')
      let selected = false
      const origSelect = input.select.bind(input)
      input.select = () => {
        selected = true
        origSelect()
      }
      let prevented = false
      try {
        dash.doc.dispatchEvent('keydown', {
          key: '/',
          isComposing: false,
          keyCode: 191,
          preventDefault: () => {
            prevented = true
          },
          ...overrides
        })
      } finally {
        input.select = origSelect
      }
      return { input, prevented, selected }
    }

    // 1. No drawer open & not typing in a field (e.g. after clicking a tier filter pill): focuses & selects #af-search-page-input
    const findTierPill = (label: string) =>
      dash.doc.root
        .findAll((el) => el.tagName === 'BUTTON' && el.className.split(/\s+/).includes('filter-pill'))
        .find((el) => el.textContent.trim() === label)
    const activePill = findTierPill('Doing / Review / Blocked')
    assert.ok(activePill, 'expected tier filter pill button on Search All view')
    activePill.click()
    findTierPill('Doing / Review / Blocked')!.focus()

    const plain = dispatchSlash()
    assert.equal(plain.prevented, true, '/ on Search All should call preventDefault()')
    assert.equal(dash.doc.activeElement, plain.input, '/ on Search All should focus #af-search-page-input')
    assert.equal(plain.selected, true, '/ on Search All should select #af-search-page-input')

    // 2. Typing in #af-search-page-input or board <select>: isTypingInField() blocks /
    const whileInInput = dispatchSlash()
    assert.equal(whileInInput.prevented, false, '/ while focused in #af-search-page-input must not call preventDefault()')
    assert.equal(whileInInput.selected, false, '/ while focused in #af-search-page-input must not call select()')

    const boardSelect = dash.doc.root.findAll((el) => el.tagName === 'SELECT')[0]
    assert.ok(boardSelect, 'expected board dropdown <select> on Search All view')
    boardSelect.focus()
    const whileInSelect = dispatchSlash()
    assert.equal(whileInSelect.prevented, false, '/ while focused in board <select> must not call preventDefault()')
    assert.equal(dash.doc.activeElement, boardSelect, '/ while focused in board <select> must preserve focus')
    assert.equal(whileInSelect.selected, false)

    // 3. Modifier keys and IME composition remain guarded on Search All view
    for (const guard of [
      { label: 'metaKey', event: { metaKey: true } },
      { label: 'ctrlKey', event: { ctrlKey: true } },
      { label: 'altKey', event: { altKey: true } },
      { label: 'IME isComposing', event: { isComposing: true } },
      { label: 'IME keyCode 229', event: { keyCode: 229 } }
    ]) {
      dash.doc.activeElement = null
      const res = dispatchSlash(guard.event)
      assert.equal(res.prevented, false, `/ with ${guard.label} must not call preventDefault()`)
      assert.equal(dash.doc.activeElement, null, `/ with ${guard.label} must not focus #af-search-page-input`)
      assert.equal(res.selected, false, `/ with ${guard.label} must not select #af-search-page-input`)
    }

    // 4. Open Task Detail Drawer on Search All view: / is blocked
    const resultRow = dash.doc.root
      .findAll((el) => el.tagName === 'BUTTON' && el.className.split(/\s+/).includes('compact-row'))
      .find((el) => el.textContent.includes('agent-board-206'))
    assert.ok(resultRow, 'expected search result row for agent-board-206')
    resultRow.click()
    await flushMicrotasks()
    assert.ok(
      dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Detail for agent-board-206'),
      'expected Task Detail Drawer open on Search All view'
    )

    dash.doc.activeElement = null
    const withTaskDrawer = dispatchSlash()
    assert.equal(withTaskDrawer.prevented, false, '/ while Task Detail Drawer is open must not call preventDefault()')
    assert.equal(dash.doc.activeElement, null, '/ while Task Detail Drawer is open must not focus #af-search-page-input')
    assert.equal(withTaskDrawer.selected, false)

    // 5. Open stacked Run Log Drawer on Search All view: / is blocked
    const drawerRunRow = dash.doc.root
      .querySelector('.detail-overlay')!
      .findAll((el) => el.tagName === 'DIV' && el.className.includes('compact-row'))
      .find((el) => el.textContent.includes('Search slash shortcut task'))
    assert.ok(drawerRunRow, 'expected run row inside Task Detail Drawer')
    drawerRunRow.click()
    await flushMicrotasks()
    assert.ok(
      dash.doc.root.querySelector('.detail-overlay')!.textContent.includes('Log event for run-search-slash-1'),
      'expected Run Log Drawer open on top of Task Detail Drawer'
    )

    dash.doc.activeElement = null
    const withRunLogDrawer = dispatchSlash()
    assert.equal(withRunLogDrawer.prevented, false, '/ while Run Log Drawer is open must not call preventDefault()')
    assert.equal(dash.doc.activeElement, null, '/ while Run Log Drawer is open must not focus #af-search-page-input')
    assert.equal(withRunLogDrawer.selected, false)

    // 6. Close drawers via Escape: / focuses and selects #af-search-page-input again
    dash.doc.dispatchEvent('keydown', { key: 'Escape', isComposing: false, keyCode: 27 })
    dash.doc.dispatchEvent('keydown', { key: 'Escape', isComposing: false, keyCode: 27 })
    assert.equal(dash.doc.root.querySelector('.detail-overlay'), null)

    dash.doc.activeElement = null
    const afterClose = dispatchSlash()
    assert.equal(afterClose.prevented, true, '/ after closing drawers on Search All should call preventDefault()')
    assert.equal(dash.doc.activeElement, afterClose.input, '/ after closing drawers should focus #af-search-page-input')
    assert.equal(afterClose.selected, true, '/ after closing drawers should select #af-search-page-input')
  } finally {
    dash.cleanup()
  }
})

test('Sidebar Search preserves originating Boards/Now/Asks/Fleet tab on Back/Escape while Board Zoom ← All and focusScope(all) land on Now', async () => {
  let updatedAt = 1000
  const basePayload = makeUiSnapshot({
    updatedAt,
    autoFollowWorkspace: false,
    focusedBoard: 'agent-board'
  })
  const ui = mountUiHarness('sidebar', (method, input) => {
    if (method === 'fleet.snapshot') {
      return makeUiSnapshot({
        updatedAt,
        autoFollowWorkspace: false,
        focusedBoard: 'agent-board'
      })
    }
    if (method === 'fleet.boardDetail') {
      return {
        board: String(input.board),
        tasks: [makeUiTask('agent-board-7', 'Sidebar Search Tab Preservation Task')],
        iceboxTasks: [],
        recentDone: [],
        recentDropped: [],
        error: null
      } satisfies BoardDetailPayload
    }
    if (method === 'fleet.search') {
      return {
        query: String(input.query ?? ''),
        board: input.board ? String(input.board) : null,
        tasks: [makeUiTask('agent-board-7', 'Sidebar Search Tab Preservation Task')],
        error: null
      } satisfies SearchResultPayload
    }
    return {}
  })

  const findButton = (label: string) =>
    ui.doc.root
      .findAll((el) => el.tagName === 'BUTTON')
      .find((el) => el.textContent.trim() === label || el.textContent.includes(label))
  const findTab = (label: string) =>
    ui.doc.root.querySelectorAll('.sb-tab').find((el) => el.textContent.includes(label))
  const isActiveTab = (btn: MockElement | undefined) =>
    Boolean(btn && btn.className.split(/\s+/).includes('active'))
  const pressEscape = () => {
    ui.doc.activeElement = null
    ui.doc.dispatchEvent('keydown', { key: 'Escape', isComposing: false, keyCode: 27 })
  }

  try {
    await flushMicrotasks()

    // 1. Sidebar Boards tab -> #af-global-search -> re-search -> ← Back returns to Boards tab
    findTab('Boards')!.click()
    assert.equal(isActiveTab(findTab('Boards')), true)
    const sbSearch1 = ui.doc.getElementById('af-global-search')
    assert.ok(sbSearch1, 'expected #af-global-search on Boards tab')
    sbSearch1.value = 'first'
    sbSearch1.dispatchEvent('input')
    sbSearch1.dispatchEvent('keydown', { key: 'Enter', isComposing: false, keyCode: 13 })
    await flushMicrotasks()
    assert.equal(ui.doc.root.querySelector('.nav-name')?.textContent, 'Search')

    // Re-searching while already in Search must preserve prevSidebarTabBeforeSearch ('boards')
    const pageSearch = ui.doc.getElementById('af-search-page-input')
    assert.ok(pageSearch, 'expected #af-search-page-input in Sidebar Search')
    pageSearch.value = 'second'
    pageSearch.dispatchEvent('input')
    pageSearch.dispatchEvent('keydown', { key: 'Enter', isComposing: false, keyCode: 13 })
    await flushMicrotasks()
    ui.emit('fleet.focusScope', { scope: 'search', surface: 'sidebar' })

    findButton('← Back')!.click()
    await flushMicrotasks()
    assert.equal(ui.doc.root.querySelector('.nav-name')?.textContent, 'Agent Fleet')
    assert.equal(isActiveTab(findTab('Boards')), true, '← Back from Sidebar Search should return to Boards tab')
    assert.ok(ui.doc.getElementById('af-global-search'), 'Boards tab search input should be visible after ← Back')

    // 2. Sidebar Boards tab -> #af-global-search -> Escape returns to Boards tab
    const sbSearch2 = ui.doc.getElementById('af-global-search')!
    sbSearch2.value = 'third'
    sbSearch2.dispatchEvent('input')
    sbSearch2.dispatchEvent('keydown', { key: 'Enter', isComposing: false, keyCode: 13 })
    await flushMicrotasks()
    assert.equal(ui.doc.root.querySelector('.nav-name')?.textContent, 'Search')

    pressEscape()
    await flushMicrotasks()
    assert.equal(ui.doc.root.querySelector('.nav-name')?.textContent, 'Agent Fleet')
    assert.equal(isActiveTab(findTab('Boards')), true, 'Escape from Sidebar Search should return to Boards tab')
    assert.ok(ui.doc.getElementById('af-global-search'), 'Boards tab search input should be visible after Escape')

    // 3. Sidebar Boards tab -> focusScope('search') -> ← Back returns to Boards tab
    ui.emit('fleet.focusScope', { scope: 'search', surface: 'sidebar' })
    assert.equal(ui.doc.root.querySelector('.nav-name')?.textContent, 'Search')
    findButton('← Back')!.click()
    await flushMicrotasks()
    assert.equal(isActiveTab(findTab('Boards')), true, 'focusScope(search) from Boards tab should return to Boards tab')

    // 4. External fleet.focusScope({ scope: 'all' }) from Search still lands on Now tab
    ui.emit('fleet.focusScope', { scope: 'search', surface: 'sidebar' })
    assert.equal(ui.doc.root.querySelector('.nav-name')?.textContent, 'Search')
    ui.emit('fleet.focusScope', { scope: 'all', surface: 'sidebar' })
    await flushMicrotasks()
    assert.equal(ui.doc.root.querySelector('.nav-name')?.textContent, 'Agent Fleet')
    assert.equal(isActiveTab(findTab('Now')), true, 'external fleet.focusScope(all) should still land on Now tab')

    // 5. Now / Asks / Fleet tabs -> focusScope('search') -> Escape returns to originating tab
    for (const tabName of ['Now', 'Asks', 'Fleet'] as const) {
      findTab(tabName)!.click()
      await flushMicrotasks()
      assert.equal(isActiveTab(findTab(tabName)), true)
      ui.emit('fleet.focusScope', { scope: 'search', surface: 'sidebar' })
      assert.equal(ui.doc.root.querySelector('.nav-name')?.textContent, 'Search')
      pressEscape()
      await flushMicrotasks()
      assert.equal(ui.doc.root.querySelector('.nav-name')?.textContent, 'Agent Fleet')
      assert.equal(
        isActiveTab(findTab(tabName)),
        true,
        `Escape from Sidebar Search entered from ${tabName} should return to ${tabName} tab`
      )
    }

    // 6. Boards tab -> Board Zoom -> Search -> ← Back/Escape returns to Board Zoom, and ← All lands on Now
    findTab('Boards')!.click()
    assert.equal(isActiveTab(findTab('Boards')), true)
    const boardRow = ui.doc.root.querySelector('[data-board-slug="agent-board"]')
    assert.ok(boardRow, 'expected agent-board row on Boards tab')
    boardRow.click()
    await flushMicrotasks()
    assert.equal(ui.doc.root.querySelector('.nav-name')?.textContent, 'agent-board')

    const queueFilter = ui.doc.getElementById('af-queue-filter')
    assert.ok(queueFilter, 'expected #af-queue-filter in Sidebar Board Zoom')
    queueFilter.value = 'agent-board-7'
    queueFilter.dispatchEvent('input')
    queueFilter.dispatchEvent('keydown', { key: 'Enter', isComposing: false, keyCode: 13 })
    await flushMicrotasks()
    assert.equal(ui.doc.root.querySelector('.nav-name')?.textContent, 'Search')

    pressEscape()
    await flushMicrotasks()
    assert.equal(
      ui.doc.root.querySelector('.nav-name')?.textContent,
      'agent-board',
      'Escape from Sidebar Search entered from Board Zoom should return to Board Zoom'
    )

    findButton('← All')!.click()
    await flushMicrotasks()
    assert.equal(ui.doc.root.querySelector('.nav-name')?.textContent, 'Agent Fleet')
    assert.equal(isActiveTab(findTab('Now')), true, '← All from Board Zoom should still land on Now tab')

    // 7. Boards tab -> Board Zoom -> Search -> zoomed board removed from snapshot -> ← Back defaults to Now (not Boards)
    findTab('Boards')!.click()
    ui.doc.root.querySelector('[data-board-slug="agent-board"]')!.click()
    await flushMicrotasks()
    const queueFilter2 = ui.doc.getElementById('af-queue-filter')!
    queueFilter2.value = 'removed'
    queueFilter2.dispatchEvent('input')
    queueFilter2.dispatchEvent('keydown', { key: 'Enter', isComposing: false, keyCode: 13 })
    await flushMicrotasks()
    assert.equal(ui.doc.root.querySelector('.nav-name')?.textContent, 'Search')

    updatedAt += 1000
    ui.emit(
      'fleet.updated',
      makeUiSnapshot({
        updatedAt,
        autoFollowWorkspace: false,
        focusedBoard: null,
        snapshot: {
          ...basePayload.snapshot!,
          boards: []
        }
      })
    )
    await flushMicrotasks()

    findButton('← Back')!.click()
    await flushMicrotasks()
    assert.equal(ui.doc.root.querySelector('.nav-name')?.textContent, 'Agent Fleet')
    assert.equal(
      isActiveTab(findTab('Now')),
      true,
      '← Back after reconciled unknown board should default to Now tab, not stale Boards tab'
    )
  } finally {
    ui.cleanup()
  }
})

test('Sidebar applyIncomingData resets sidebarTab to now when reconciling a removed zoomed board from Asks, Fleet, or Boards', async () => {
  let updatedAt = 1000
  const openDashboardScopes: string[] = []
  const basePayload = makeUiSnapshot({
    updatedAt,
    autoFollowWorkspace: false,
    focusedBoard: 'agent-board'
  })

  const initialBoards = basePayload.snapshot!.boards
  const makeHealthySnapshot = (
    boards: typeof initialBoards,
    focusedBoard: string | null = boards[0]?.slug ?? null,
    autoFollowWorkspace = false
  ) => {
    updatedAt += 1000
    return makeUiSnapshot({
      updatedAt,
      autoFollowWorkspace,
      focusedBoard,
      snapshot: {
        ...basePayload.snapshot!,
        boards
      }
    })
  }

  const otherBoard = {
    ...initialBoards[0],
    slug: 'other-board',
    title: 'Other Board'
  }

  const ui = mountUiHarness('sidebar', (method, input) => {
    if (method === 'fleet.snapshot') {
      return makeUiSnapshot({
        updatedAt,
        autoFollowWorkspace: false,
        focusedBoard: 'agent-board'
      })
    }
    if (method === 'fleet.boardDetail') {
      const board = String(input.board)
      return {
        board,
        tasks: [makeUiTask(`${board}-1`, `Task on ${board}`, board)],
        iceboxTasks: [],
        recentDone: [],
        recentDropped: [],
        error: null
      } satisfies BoardDetailPayload
    }
    if (method === 'fleet.openDashboard') {
      openDashboardScopes.push(String(input.scope ?? ''))
      return { ok: true }
    }
    return {}
  })

  const findButton = (label: string) =>
    ui.doc.root
      .findAll((el) => el.tagName === 'BUTTON')
      .find((el) => el.textContent.trim() === label || el.textContent.includes(label))
  const findTab = (label: string) =>
    ui.doc.root.querySelectorAll('.sb-tab').find((el) => el.textContent.includes(label))
  const isActiveTab = (btn: MockElement | undefined) =>
    Boolean(btn && btn.className.split(/\s+/).includes('active'))

  try {
    await flushMicrotasks()

    const cases: Array<{
      tab: 'Asks' | 'Fleet' | 'Boards'
      enterZoom: () => void
    }> = [
      {
        tab: 'Asks',
        enterZoom: () => {
          const thisRepoBtn = findButton('This repo')
          assert.ok(thisRepoBtn, 'expected This repo button on Asks tab')
          thisRepoBtn.click()
        }
      },
      {
        tab: 'Fleet',
        enterZoom: () => {
          ui.emit('fleet.focusScope', { scope: 'agent-board', surface: 'sidebar' })
        }
      },
      {
        tab: 'Boards',
        enterZoom: () => {
          const boardRow = ui.doc.root.querySelector('[data-board-slug="agent-board"]')
          assert.ok(boardRow, 'expected agent-board row on Boards tab')
          boardRow.click()
        }
      }
    ]

    for (const c of cases) {
      // Ensure agent-board is present in the loaded snapshot before zooming
      ui.emit('fleet.updated', makeHealthySnapshot([...basePayload.snapshot!.boards, otherBoard], 'agent-board'))
      await flushMicrotasks()

      findTab(c.tab)!.click()
      await flushMicrotasks()
      assert.equal(isActiveTab(findTab(c.tab)), true, `expected ${c.tab} tab to be active before zoom`)

      c.enterZoom()
      await flushMicrotasks()
      assert.equal(
        ui.doc.root.querySelector('.nav-name')?.textContent,
        'agent-board',
        `expected Sidebar to zoom into agent-board from ${c.tab} tab`
      )

      // Healthy snapshot removes agent-board while leaving other-board
      ui.emit('fleet.updated', makeHealthySnapshot([otherBoard], 'other-board'))
      await flushMicrotasks()

      assert.equal(
        ui.doc.root.querySelector('.nav-name')?.textContent,
        'Agent Fleet',
        `expected removed board from ${c.tab} tab to reconcile header back to Agent Fleet`
      )
      assert.equal(
        isActiveTab(findTab('Now')),
        true,
        `expected removed board from ${c.tab} tab to reset sidebarTab to Now`
      )
      assert.equal(
        isActiveTab(findTab(c.tab)),
        false,
        `expected ${c.tab} tab not to remain active after reconciling removed board`
      )
      if (c.tab === 'Boards') {
        assert.equal(
          ui.doc.getElementById('af-global-search'),
          null,
          'Now tab after Boards reconciliation should not render Boards #af-global-search'
        )
      }

      // Verify state.scope === 'all' and state.sidebarTab === 'now' are synchronized:
      // 1) Opening Full dashboard uses scope 'all' (not stale 'asks'/'fleet')
      openDashboardScopes.length = 0
      findButton('⤢ Full')!.click()
      await flushMicrotasks()
      assert.deepEqual(
        openDashboardScopes,
        ['all'],
        `⤢ Full after ${c.tab} removed-board reconciliation must open scope 'all'`
      )

      // 2) Entering Search and clicking ← Back returns to Now tab (not stale Asks/Fleet/Boards)
      ui.emit('fleet.focusScope', { scope: 'search', surface: 'sidebar' })
      assert.equal(ui.doc.root.querySelector('.nav-name')?.textContent, 'Search')
      findButton('← Back')!.click()
      await flushMicrotasks()
      assert.equal(ui.doc.root.querySelector('.nav-name')?.textContent, 'Agent Fleet')
      assert.equal(
        isActiveTab(findTab('Now')),
        true,
        `← Back from Search after ${c.tab} removed-board reconciliation must land on Now tab`
      )

      // 3) Auto-follow from the reconciled Now tab follows other-board cleanly without hijacking Asks/Fleet
      ui.emit('fleet.updated', makeHealthySnapshot([otherBoard], 'other-board', true))
      await flushMicrotasks()
      assert.equal(
        ui.doc.root.querySelector('.nav-name')?.textContent,
        'other-board',
        `autoFollowWorkspace after ${c.tab} removed-board reconciliation should follow from Now tab`
      )
      findButton('← All')!.click()
      await flushMicrotasks()
      assert.equal(isActiveTab(findTab('Now')), true)
    }
  } finally {
    ui.cleanup()
  }
})
