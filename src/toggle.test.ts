import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { CliRunner } from './board-cli'
import type { ActionResult } from './protocol'
import { createWorker } from './worker'

const emptyCli: CliRunner = async () => ({ stdout: '[]', stderr: '' })

test('agent-fleet.openDashboard and fleet.toggleDashboard toggle between previous workspace and Agent Fleet with debounce', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'af-toggle-'))
  mkdirSync(join(tmp, 'orca', 'projects', 'Home'), { recursive: true })

  try {
    let clock = 1000
    let activeWorkspaceId = 'ws-ab'
    const openedWorkspaces: string[] = []
    const openedEditors: { workspaceId: string; path: string }[] = []
    const ranCommands: string[] = []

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
        id: 'ws-other',
        kind: 'worktree' as const,
        name: 'feat',
        project: 'orca-plugins',
        path: '/Users/demo/Developer/orca-plugins',
        branch: 'feat',
        hostId: 'local'
      }
    ]

    const host = mockHost({
      results: {
        'workspace.readContext': () => ({
          workspaceId: activeWorkspaceId,
          branch: 'main',
          displayName: activeWorkspaceId,
          terminals: []
        }),
        'workspace.list': () => ({ workspaces, truncated: false }),
        'workspace.open': (params: { workspaceId: string }) => {
          activeWorkspaceId = params.workspaceId
          openedWorkspaces.push(params.workspaceId)
          return { opened: true }
        },
        'editor.open': (params: { workspaceId: string; path: string }) => {
          openedEditors.push(params)
          return { opened: true }
        },
        'commands.run': (params: { action: string }) => {
          ranCommands.push(params.action)
          return { ran: true }
        },
        'statusBar.update': { ok: true }
      }
    })

    const worker = await mountWorker(
      { default: createWorker({ runner: emptyCli, home: tmp, disableTimer: true, now: () => clock }) },
      { host }
    )

    // 1. From ws-ab, Ctrl+Space opens Home / Agent Fleet.fleet
    const openMsg = await worker.command('agent-fleet.openDashboard')
    assert.equal(openMsg, 'Opened Agent Fleet Dashboard')
    assert.equal(activeWorkspaceId, 'ws-home')
    assert.deepEqual(openedWorkspaces, ['ws-home'])
    assert.deepEqual(openedEditors, [{ workspaceId: 'ws-home', path: 'Agent Fleet.fleet' }])

    // 2. Immediate duplicate event from iframe within debounce window is ignored
    clock += 100
    const debounced = (await worker.request('fleet.toggleDashboard', {})) as ActionResult
    assert.equal(debounced.ok, true)
    assert.equal(activeWorkspaceId, 'ws-home')
    assert.deepEqual(openedWorkspaces, ['ws-home'])

    // 2b. Transient empty workspace.list during refresh while on Home must not clobber remembered ws-ab
    const origList = workspaces.slice()
    workspaces.length = 0
    await worker.request('fleet.refresh', {})
    workspaces.push(...origList)

    // 3. Pressing Ctrl+Space again (from iframe) after debounce returns to ws-ab
    clock += 500
    const backRes = (await worker.request('fleet.toggleDashboard', {})) as ActionResult
    assert.equal(backRes.ok, true)
    assert.equal(backRes.message, 'Returned to previous workspace')
    assert.equal(activeWorkspaceId, 'ws-ab')
    assert.deepEqual(openedWorkspaces, ['ws-home', 'ws-ab'])

    // 4. Switching manually to ws-other, then clicking sidebar openDashboard, then Ctrl+Space returns to ws-other
    activeWorkspaceId = 'ws-other'
    clock += 500
    const manualOpen = (await worker.request('fleet.openDashboard', {})) as ActionResult
    assert.equal(manualOpen.ok, true)
    assert.equal(activeWorkspaceId, 'ws-home')

    clock += 500
    const backToOther = await worker.command('agent-fleet.openDashboard')
    assert.equal(backToOther, 'Returned to previous workspace')
    assert.equal(activeWorkspaceId, 'ws-other')
    assert.deepEqual(ranCommands, [])

    // 5. openQuota always opens dashboard even if already on Home
    activeWorkspaceId = 'ws-home'
    clock += 500
    const quotaMsg = await worker.command('agent-fleet.openQuota')
    assert.equal(quotaMsg, 'Opened Agent Fleet Dashboard')
    assert.equal(activeWorkspaceId, 'ws-home')
    assert.deepEqual(worker.refusals, [])

    await worker.deactivate()
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('toggleDashboard restores previous workspace from storage or falls back to worktree.history.back', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'af-toggle-fallback-'))
  mkdirSync(join(tmp, 'orca', 'projects', 'Home'), { recursive: true })

  try {
    let clock = 2000
    let activeWorkspaceId = 'ws-home'
    const openedWorkspaces: string[] = []
    const ranCommands: string[] = []
    let workspaces = [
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
        id: 'ws-saved',
        kind: 'worktree' as const,
        name: 'main',
        project: 'saved-repo',
        path: '/Users/demo/Developer/saved-repo',
        branch: 'main',
        hostId: 'local'
      }
    ]

    const host = mockHost({
      storage: { lastNonFleetWorkspaceId: 'ws-saved' },
      results: {
        'workspace.readContext': () => ({
          workspaceId: activeWorkspaceId,
          branch: 'main',
          displayName: activeWorkspaceId,
          terminals: []
        }),
        'workspace.list': () => ({ workspaces, truncated: false }),
        'workspace.open': (params: { workspaceId: string }) => {
          activeWorkspaceId = params.workspaceId
          openedWorkspaces.push(params.workspaceId)
          return { opened: true }
        },
        'commands.run': (params: { action: string }) => {
          ranCommands.push(params.action)
          return { ran: true }
        },
        'statusBar.update': { ok: true }
      }
    })

    const worker = await mountWorker(
      { default: createWorker({ runner: emptyCli, home: tmp, disableTimer: true, now: () => clock }) },
      { host }
    )

    // Restores ws-saved from persisted storage even after worker restart
    const res1 = (await worker.request('fleet.toggleDashboard', {})) as ActionResult
    assert.equal(res1.ok, true)
    assert.equal(activeWorkspaceId, 'ws-saved')
    assert.deepEqual(openedWorkspaces, ['ws-saved'])

    // If remembered workspace no longer exists, falls back to worktree.history.back
    activeWorkspaceId = 'ws-home'
    workspaces = [workspaces[0]]
    clock += 500
    const res2 = (await worker.request('fleet.toggleDashboard', {})) as ActionResult
    assert.equal(res2.ok, true)
    assert.deepEqual(ranCommands, ['worktree.history.back'])
    assert.deepEqual(worker.refusals, [])

    await worker.deactivate()
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
