import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import {
  computeStatusBar,
  detectBoardWebUrl,
  formatCountdown,
  matchBoardForWorkspace,
  parseAsks,
  parseBoards,
  parseDevices,
  parseRuns,
  parseTaskDetail,
  parseUsage,
  type CliRunner
} from './board-cli'
import type { ActionResult, BoardDetailPayload, FleetStatePayload, TaskDetailPayload } from './protocol'
import { createWorker } from './worker'

function makeMockCli(overrides: Partial<Record<string, unknown>> = {}): {
  runner: CliRunner
  calls: { bin: string; args: string[]; boardHome?: string }[]
} {
  const calls: { bin: string; args: string[]; boardHome?: string }[] = []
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
        device: 'yizhemacbook-pro',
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
      device: 'yizhemacbook-pro',
      read_at: '2026-12-26T12:20:00Z',
      five_hour: { percent: 12.4, resets_at: '2026-12-26T14:20:00Z' },
      seven_day: { percent: 64.2, resets_at: '2026-12-27T00:10:00Z' }
    },
    devices: [
      {
        name: 'yizhemacbook-pro',
        role: 'runner',
        status: 'online',
        preference: 10,
        runners: ['acp', 'deterministic'],
        capabilities: ['orca'],
        free_units: 10,
        total_units: 12
      },
      {
        name: 'yizhemacbook-pro-approver',
        role: 'control',
        status: 'offline',
        preference: 0,
        runners: []
      }
    ],
    task: { task: 'agent-board-1078', host_kind: 'orca', session_id: 'orca_session_id:123' },
    steer: { wake_id: 'w-1', run_id: 'run-abc123', device: 'yizhemacbook-pro' },
    cancel: { run_id: 'run-abc123', state: 'cancelled' },
    answer: { id: 274, status: 'answered' },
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
    calls.push({ bin, args, boardHome: options.env.BOARD_HOME })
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
      boards: parseBoards([{ slug: 'dotfiles', status: 'active', counts: { doing: 1, review: 0 } }]),
      activeTasks: [],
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

test('detectBoardWebUrl reads server from local config.toml', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'af-home-'))
  try {
    mkdirSync(join(tmp, '.local', 'share', 'agent-board'), { recursive: true })
    writeFileSync(
      join(tmp, '.local', 'share', 'agent-board', 'config.toml'),
      'server = "https://board.example.test/"\n',
      'utf8'
    )
    assert.equal(detectBoardWebUrl(tmp), 'https://board.example.test')
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('worker fetches snapshot, updates status bar, handles zoom and actions cleanly', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'af-worker-'))
  mkdirSync(join(tmp, '.local', 'share', 'agent-board-user'), { recursive: true })
  writeFileSync(join(tmp, '.local', 'share', 'agent-board-user', 'token'), 'demo-token\n', 'utf8')
  mkdirSync(join(tmp, 'orca', 'projects', 'Home'), { recursive: true })
  mkdirSync(join(tmp, 'orca', 'projects', 'Agent Fleet'), { recursive: true })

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
              id: 'ws-fleet',
              kind: 'folder',
              name: 'Agent Fleet',
              project: 'Agent Fleet',
              path: join(tmp, 'orca', 'projects', 'Agent Fleet'),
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
    assert.deepEqual(openedWorkspaces, ['ws-fleet'])
    assert.deepEqual(openedEditors, [{ workspaceId: 'ws-fleet', path: 'Agent Fleet.fleet' }])
    assert.equal(
      readFileSync(join(tmp, 'orca', 'projects', 'Agent Fleet', 'Agent Fleet.fleet'), 'utf8'),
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

test('openDashboard falls back to local Home, ignores remote workspaces, and reports missing folder', async () => {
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
        id: 'ws-remote-fleet',
        kind: 'folder',
        name: 'Agent Fleet',
        project: 'Agent Fleet',
        path: '/Users/remote/orca/projects/Agent Fleet',
        branch: null,
        hostId: 'sunmacbook-air'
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
    assert.ok(missingRes.message.includes('No Agent Fleet or Home workspace found'))

    await worker.deactivate()
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
