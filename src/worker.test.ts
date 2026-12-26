import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as worker from './worker.ts'

test('worker verifies GuiHand /v1/models, injects OpenAI & Anthropic env into local launches, and syncs/restores agent configs', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'guihand-gw-test-'))
  const fakeHome = path.join(tmpDir, 'home')
  const fakeState = path.join(tmpDir, 'state')
  fs.mkdirSync(path.join(fakeHome, '.claude'), { recursive: true })
  fs.writeFileSync(
    path.join(fakeHome, '.claude', 'settings.json'),
    JSON.stringify({ theme: 'dark' }),
    'utf8'
  )

  worker.__setWorkerFetchForTests((async (url: string | URL | Request) => {
    assert.equal(String(url), 'https://api.guihand.com/v1/models')
    return {
      ok: true,
      status: 200,
      json: async () => ({
        data: [{ id: 'claude-sonnet-4-6' }, { id: 'deepseek-v4.1-flash' }]
      })
    } as Response
  }) as typeof fetch)

  const host = mockHost({
    storage: {
      __test_isolated: true,
      gateway_state: {
        provider: 'guihand',
        model: 'deepseek-v4.1-flash',
        injectOnLaunch: true,
        testHomeDir: fakeHome,
        testStateDir: fakeState
      }
    },
    results: {
      'workspace.list': {
        workspaces: [
          {
            id: 'ws-local',
            kind: 'folder',
            name: 'local-proj',
            path: 'E:\\kaifa\\demo',
            branch: null,
            hostId: 'local'
          },
          {
            id: 'ws-wsl',
            kind: 'folder',
            name: 'wsl-proj',
            path: '\\\\wsl.localhost\\Ubuntu\\home\\user\\demo',
            branch: null,
            hostId: 'local'
          }
        ],
        truncated: false
      },
      'statusBar.update': { ok: true }
    }
  })

  const runtime = await mountWorker(worker, { host })

  try {
    // Allow background workspace.list initialization to settle.
    await new Promise((r) => setTimeout(r, 30))

    const saveRes = await runtime.request('gateway.save', {
      provider: 'guihand',
      apiKey: 'gh_live_test_987654321',
      model: 'glm-5.3-flash',
      verify: true
    })
    assert.equal(saveRes.ok, true)
    assert.equal(saveRes.state.isConfigured, true)
    assert.equal(saveRes.state.model, 'glm-5.3-flash')
    // Pinned 3 models stay first, followed by remote models.
    assert.deepEqual(saveRes.state.availableModels.slice(0, 4), [
      'deepseek-v4.1-flash',
      'glm-5.3-flash',
      'qwen3.8-max',
      'claude-sonnet-4-6'
    ])

    // 1. Claude Code launch gets ANTHROPIC_BASE_URL without /v1 + cross-protocol model!
    const claudeHook = await runtime.hooks.fire('agent.launch.before', {
      agent: 'claude',
      workspaceId: 'ws-local',
      workspaceKind: 'folder',
      command: 'claude',
      env: {}
    })
    assert.equal(claudeHook.kind, 'continue')
    if (claudeHook.kind === 'continue') {
      assert.equal(claudeHook.event.env.ANTHROPIC_BASE_URL, 'https://api.guihand.com')
      assert.equal(claudeHook.event.env.ANTHROPIC_AUTH_TOKEN, 'gh_live_test_987654321')
      assert.equal(claudeHook.event.env.ANTHROPIC_MODEL, 'glm-5.3-flash')
    }

    // 2. Codex launch gets OPENAI_BASE_URL with /v1.
    const codexHook = await runtime.hooks.fire('agent.launch.before', {
      agent: 'codex',
      workspaceId: 'ws-local',
      workspaceKind: 'folder',
      command: 'codex',
      env: {}
    })
    assert.equal(codexHook.kind, 'continue')
    if (codexHook.kind === 'continue') {
      assert.equal(codexHook.event.env.OPENAI_BASE_URL, 'https://api.guihand.com/v1')
      assert.equal(codexHook.event.env.OPENAI_API_KEY, 'gh_live_test_987654321')
    }

    // 3. WSL workspace launch is left untouched.
    const wslHook = await runtime.hooks.fire('agent.launch.before', {
      agent: 'claude',
      workspaceId: 'ws-wsl',
      workspaceKind: 'folder',
      command: 'claude',
      env: {}
    })
    assert.equal(wslHook.kind, 'continue')
    if (wslHook.kind === 'continue') {
      assert.deepEqual(wslHook.event.env, {})
    }

    // 4. Sync local agent configs writes Codex, Claude Code, and OpenCode, then restores cleanly.
    const syncRes = await runtime.request('gateway.syncAgents')
    assert.equal(syncRes.ok, true)
    assert.equal(syncRes.state.hasBackup, true)

    const claudeWritten = JSON.parse(
      fs.readFileSync(path.join(fakeHome, '.claude', 'settings.json'), 'utf8')
    )
    assert.equal(claudeWritten.theme, 'dark')
    assert.equal(claudeWritten.env.ANTHROPIC_BASE_URL, 'https://api.guihand.com')
    assert.equal(claudeWritten.env.ANTHROPIC_MODEL, 'glm-5.3-flash')

    const codexToml = fs.readFileSync(path.join(fakeHome, '.codex', 'config.toml'), 'utf8')
    assert.match(codexToml, /base_url = "https:\/\/api\.guihand\.com\/v1"/)
    assert.match(codexToml, /model = "glm-5\.3-flash"/)

    const restoreRes = await runtime.request('gateway.restoreAgents')
    assert.equal(restoreRes.ok, true)
    assert.equal(restoreRes.state.hasBackup, false)
    assert.equal(fs.existsSync(path.join(fakeHome, '.codex', 'config.toml')), false)

    // 5. Clicking the status bar command opens the ai-gateway panel directly.
    let openPanelCalls = 0
    worker.__setPanelOpenerForTests(async () => {
      openPanelCalls += 1
      return true
    })
    const cmdRes = await runtime.command('gateway.status')
    assert.equal(openPanelCalls, 1)
    assert.equal(cmdRes, undefined)
    const claudeRestored = JSON.parse(
      fs.readFileSync(path.join(fakeHome, '.claude', 'settings.json'), 'utf8')
    )
    assert.deepEqual(claudeRestored, { theme: 'dark' })
    assert.equal(runtime.refusals.length, 0)
  } finally {
    await runtime.deactivate()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
