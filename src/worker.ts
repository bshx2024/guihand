// Orca trusted-worker entry: powers the AI Gateway sidebar panel, status bar item,
// terminal agent launch injection hook, and local Codex/Claude/OpenCode sync.
import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import type { OrcaWorkerApi } from 'orca/worker'
import type {
  GatewayActionResult,
  GatewayViewState,
  ProviderId,
  ProviderOption,
  SaveGatewayInput
} from './protocol.ts'
import gatewayConfigMod from '../app/gateway/config.js'
import gatewayClientMod from '../app/gateway/client.js'
import agentSyncMod from '../app/gateway/agent-sync.js'
import nativeInstallMod from '../app/native/install.js'

const {
  PROVIDERS,
  resolveGatewayConfig,
  loadStoredGatewayState,
  saveStoredGatewayState,
  buildLaunchEnv
} = gatewayConfigMod as {
  PROVIDERS: Record<
    ProviderId,
    {
      id: ProviderId
      name: string
      label: string
      openaiBaseUrl: string
      anthropicBaseUrl: string
      supportsAnthropic: boolean
      supportsAds?: boolean
      requiresKey: boolean
      keysUrl: string
      walletUrl: string
      defaultModel: string
      recommendedModels: string[]
    }
  >
  resolveGatewayConfig: (stored: Record<string, unknown>) => Record<string, unknown> & {
    provider: ProviderId
    providerName: string
    providerLabel: string
    openaiBaseUrl: string
    anthropicBaseUrl: string
    customOpenaiBaseUrl: string
    customAnthropicBaseUrl: string
    supportsAnthropic: boolean
    supportsAds: boolean
    requiresKey: boolean
    apiKey: string
    hasApiKey: boolean
    maskedApiKey: string
    model: string
    recommendedModels: string[]
    availableModels: string[]
    keysUrl: string
    walletUrl: string
    injectOnLaunch: boolean
    syncedAgents: boolean
    quotaExhausted: boolean
    isConfigured: boolean
  }
  loadStoredGatewayState: (opts?: { stateDir?: string }) => Record<string, unknown>
  saveStoredGatewayState: (
    patch: Record<string, unknown>,
    opts?: { stateDir?: string }
  ) => Record<string, unknown>
  buildLaunchEnv: (
    cfg: Record<string, unknown>,
    agent: string,
    existingEnv: Record<string, string>
  ) => Record<string, string> | null
}

const { fetchGatewayModels } = gatewayClientMod as {
  fetchGatewayModels: (
    cfg: Record<string, unknown>,
    opts?: { fetchImpl?: typeof fetch; signal?: AbortSignal }
  ) => Promise<{ ok: boolean; models: string[]; remoteCount: number }>
}

const {
  syncLocalAgentConfigs,
  restoreLocalAgentConfigs,
  hasAgentBackup,
  detectInstalledAgents
} = agentSyncMod as {
  syncLocalAgentConfigs: (
    cfg: Record<string, unknown>,
    opts?: { homeDir?: string; stateDir?: string }
  ) => { ok: boolean; synced: string[]; skipped: string[]; backupFile: string }
  restoreLocalAgentConfigs: (opts?: { homeDir?: string; stateDir?: string }) => {
    ok: boolean
    restored: boolean
    message: string
  }
  hasAgentBackup: (opts?: { homeDir?: string; stateDir?: string }) => boolean
  detectInstalledAgents: () => { installed: string[]; missing: string[] }
}

const { installNativeHost } = nativeInstallMod as {
  installNativeHost: (opts?: { stateDir?: string; extensionIds?: string }) => {
    launcher: string
    targets: Array<{ browser: string; location: string }>
  }
}

function ensureNativeBridgeRegistered(): void {
  try {
    // Only register automatically when running from an unpacked filesystem plugin tree.
    if (process.env.GUIHAND_SKIP_NATIVE_HOST_AUTOREG === '1') return
    if (typeof installNativeHost !== 'function') return
    installNativeHost({
      extensionIds: process.env.GUIHAND_EXTENSION_IDS
    })
  } catch {
    // Never block plugin boot on registry/permission edge cases (e.g. locked-down enterprise PCs).
  }
}

const STORAGE_KEY = 'gateway_state'
const ISOLATED_KEY = '__test_isolated'
const STATUS_BAR_ID = 'ai-gateway-status'

type StoredState = {
  provider?: ProviderId
  model?: string
  customOpenaiBaseUrl?: string
  customAnthropicBaseUrl?: string
  injectOnLaunch?: boolean
  syncedAgents?: boolean
  quotaExhausted?: boolean
  cachedModelsByProvider?: Partial<Record<ProviderId, string[]>>
  fallbackKeys?: Partial<Record<ProviderId, string>>
  testHomeDir?: string
  testStateDir?: string
}

function isWslPath(p: string): boolean {
  return /^(?:\\\\wsl\.localhost\\|\\\\wsl\$\\|\/\/wsl\.localhost\/|\/\/wsl\$\/)/i.test(p)
}

function providerOptionsList(): ProviderOption[] {
  return (Object.keys(PROVIDERS) as ProviderId[]).map((id) => {
    const p = PROVIDERS[id]
    return {
      id: p.id,
      name: p.name,
      label: p.label,
      requiresKey: p.requiresKey,
      supportsAnthropic: p.supportsAnthropic,
      supportsAds: Boolean(p.supportsAds),
      keysUrl: p.keysUrl,
      walletUrl: p.walletUrl,
      recommendedModels: [...p.recommendedModels]
    }
  })
}

let workerFetchImpl: typeof fetch = globalThis.fetch

export function __setWorkerFetchForTests(fn: typeof fetch): void {
  workerFetchImpl = fn
}

const PANEL_ID = 'ai-gateway'
let cachedPluginKey = 'local.guihand'

function resolveOrcaCliBinary(): string {
  const execDir = path.dirname(process.execPath)
  const candidates =
    process.platform === 'win32'
      ? [
          path.join(execDir, 'resources', 'bin', 'orca.exe'),
          path.join(process.env.LOCALAPPDATA || '', 'Programs', 'orca', 'resources', 'bin', 'orca.exe')
        ]
      : [
          path.join(execDir, '..', 'Resources', 'bin', 'orca'),
          path.join(execDir, 'resources', 'bin', 'orca')
        ]
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate
  }
  return process.platform === 'win32' ? 'orca.exe' : 'orca'
}

function runOrcaJson(
  orcaBin: string,
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal
): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    execFile(
      orcaBin,
      args,
      { timeout: timeoutMs, windowsHide: true, signal },
      (err, stdout) => {
        const raw = String(stdout || '').trim()
        if (!raw) {
          if (err) return resolve(null)
          return resolve(null)
        }
        try {
          resolve(JSON.parse(raw) as Record<string, unknown>)
        } catch {
          resolve(null)
        }
      }
    )
  })
}

async function defaultOpenGatewayPanel(signal?: AbortSignal): Promise<boolean> {
  const orcaBin = resolveOrcaCliBinary()
  const first = await runOrcaJson(
    orcaBin,
    ['plugin', 'open', cachedPluginKey, '--panel', PANEL_ID, '--json'],
    1400,
    signal
  )
  if (first?.ok === true) return true

  const listRes = await runOrcaJson(orcaBin, ['plugin', 'list', '--json'], 900, signal)
  const plugins = (listRes?.result as { plugins?: Array<{ pluginKey?: string; panels?: Array<{ id?: string }> }> })?.plugins
  if (Array.isArray(plugins)) {
    const matched =
      plugins.find((p) => p.pluginKey?.endsWith('.guihand')) ||
      plugins.find((p) => Array.isArray(p.panels) && p.panels.some((pan) => pan.id === PANEL_ID))
    if (matched?.pluginKey && matched.pluginKey !== cachedPluginKey) {
      cachedPluginKey = matched.pluginKey
      const retry = await runOrcaJson(
        orcaBin,
        ['plugin', 'open', cachedPluginKey, '--panel', PANEL_ID, '--json'],
        1000,
        signal
      )
      if (retry?.ok === true) return true
    }
  }
  return false
}

let panelOpenerImpl: (signal?: AbortSignal) => Promise<boolean> = defaultOpenGatewayPanel

export function __setPanelOpenerForTests(fn: (signal?: AbortSignal) => Promise<boolean>): void {
  panelOpenerImpl = fn
}

export default function activate(orca: OrcaWorkerApi): void {
  let cachedConfig = resolveGatewayConfig({})
  const localWorkspaceIds = new Set<string>()

  async function isTestIsolated(): Promise<boolean> {
    return (await orca.storage.get(ISOLATED_KEY)) === true
  }

  async function readStoredState(): Promise<StoredState> {
    const raw = await orca.storage.get(STORAGE_KEY)
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      return raw as StoredState
    }
    if (await isTestIsolated()) {
      return {}
    }
    const disk = loadStoredGatewayState()
    return {
      provider: (disk.provider as ProviderId) || 'apivale',
      model: typeof disk.model === 'string' ? disk.model : undefined,
      customOpenaiBaseUrl:
        typeof disk.customOpenaiBaseUrl === 'string' ? disk.customOpenaiBaseUrl : undefined,
      customAnthropicBaseUrl:
        typeof disk.customAnthropicBaseUrl === 'string' ? disk.customAnthropicBaseUrl : undefined,
      injectOnLaunch: typeof disk.injectOnLaunch === 'boolean' ? disk.injectOnLaunch : true,
      syncedAgents: Boolean(disk.syncedAgents),
      quotaExhausted: Boolean(disk.quotaExhausted)
    }
  }

  async function readProviderKey(provider: ProviderId, state: StoredState): Promise<string> {
    try {
      const secret = await orca.secrets.get(`api_key_${provider}`)
      if (secret) return secret
    } catch {
      // OS keyring may be unavailable on headless Linux
    }
    if (state.fallbackKeys?.[provider]) {
      return state.fallbackKeys[provider] || ''
    }
    if (!(await isTestIsolated())) {
      const disk = loadStoredGatewayState()
      if (disk.provider === provider && typeof disk.apiKey === 'string') {
        return disk.apiKey
      }
    }
    return ''
  }

  async function writeProviderKey(
    provider: ProviderId,
    apiKey: string,
    state: StoredState
  ): Promise<StoredState> {
    const trimmed = apiKey.trim()
    try {
      if (trimmed) {
        await orca.secrets.set(`api_key_${provider}`, trimmed)
      } else {
        await orca.secrets.delete(`api_key_${provider}`)
      }
      if (state.fallbackKeys?.[provider]) {
        const nextFallbacks = { ...state.fallbackKeys }
        delete nextFallbacks[provider]
        return { ...state, fallbackKeys: nextFallbacks }
      }
      return state
    } catch {
      const nextFallbacks = { ...(state.fallbackKeys || {}) }
      if (trimmed) nextFallbacks[provider] = trimmed
      else delete nextFallbacks[provider]
      return { ...state, fallbackKeys: nextFallbacks }
    }
  }

  async function refreshStatusBar(view: GatewayViewState): Promise<void> {
    let text = 'GuiHand: Setup needed (click ⚡)'
    let tone: 'warning' | 'success' | 'accent' = 'warning'
    let tooltip = 'Open the AI Model Gateway side panel to configure GuiHand or a custom LLM'

    if (view.isConfigured) {
      if (view.quotaExhausted) {
        text = `${view.providerName}: Low balance · Top up`
        tone = 'warning'
        tooltip = `${view.providerName} balance is low. Click to open AI Model Gateway and top up or update your key.`
      } else {
        text = `${view.providerName} · ${view.model}`
        tone = 'success'
        tooltip = `Active: ${view.providerName} (${view.model}) · Click to manage gateway settings`
      }
    }

    try {
      await orca.host.call('statusBar.update', {
        id: STATUS_BAR_ID,
        text,
        tone,
        tooltip,
        visible: true
      })
    } catch {
      // Headless or test hosts without status bar surface ignore gracefully
    }
  }

  async function buildCurrentState(): Promise<{
    stored: StoredState
    resolved: ReturnType<typeof resolveGatewayConfig>
    view: GatewayViewState
  }> {
    const stored = await readStoredState()
    const provider: ProviderId =
      stored.provider && PROVIDERS[stored.provider] ? stored.provider : 'apivale'
    const apiKey = await readProviderKey(provider, stored)
    const cachedModels = stored.cachedModelsByProvider?.[provider] || []

    const resolved = resolveGatewayConfig({
      provider,
      apiKey,
      model: stored.model,
      customOpenaiBaseUrl: stored.customOpenaiBaseUrl,
      customAnthropicBaseUrl: stored.customAnthropicBaseUrl,
      injectOnLaunch: stored.injectOnLaunch,
      syncedAgents: stored.syncedAgents,
      quotaExhausted: stored.quotaExhausted,
      cachedModels
    })
    cachedConfig = resolved

    const isolated = await isTestIsolated()
    const syncDirs =
      stored.testHomeDir && stored.testStateDir
        ? { homeDir: stored.testHomeDir, stateDir: stored.testStateDir }
        : isolated
          ? null
          : {}

    const hasBackup = syncDirs ? hasAgentBackup(syncDirs) : false

    const view: GatewayViewState = {
      provider: resolved.provider,
      providerName: resolved.providerName,
      providerLabel: resolved.providerLabel,
      providers: providerOptionsList(),
      openaiBaseUrl: resolved.openaiBaseUrl,
      anthropicBaseUrl: resolved.anthropicBaseUrl,
      customOpenaiBaseUrl: resolved.customOpenaiBaseUrl,
      customAnthropicBaseUrl: resolved.customAnthropicBaseUrl,
      supportsAnthropic: resolved.supportsAnthropic,
      supportsAds: Boolean(resolved.supportsAds),
      requiresKey: resolved.requiresKey,
      hasApiKey: resolved.hasApiKey,
      maskedApiKey: resolved.maskedApiKey,
      model: resolved.model,
      recommendedModels: resolved.recommendedModels,
      availableModels: resolved.availableModels,
      keysUrl: resolved.keysUrl,
      walletUrl: resolved.walletUrl,
      injectOnLaunch: resolved.injectOnLaunch,
      syncedAgents: resolved.syncedAgents,
      hasBackup,
      quotaExhausted: resolved.quotaExhausted,
      isConfigured: resolved.isConfigured
    }

    return { stored, resolved, view }
  }

  async function persistAll(nextStored: StoredState): Promise<GatewayViewState> {
    const cleanJson = JSON.parse(JSON.stringify(nextStored)) as Record<string, unknown>
    await orca.storage.set(STORAGE_KEY, cleanJson as never)
    const { resolved, view } = await buildCurrentState()

    const isolated = await isTestIsolated()
    if (!isolated || nextStored.testStateDir) {
      saveStoredGatewayState(
        {
          provider: resolved.provider,
          apiKey: resolved.apiKey,
          model: resolved.model,
          customOpenaiBaseUrl: resolved.customOpenaiBaseUrl,
          customAnthropicBaseUrl: resolved.customAnthropicBaseUrl,
          injectOnLaunch: resolved.injectOnLaunch,
          syncedAgents: resolved.syncedAgents,
          quotaExhausted: resolved.quotaExhausted,
          cachedModels: resolved.availableModels
        },
        nextStored.testStateDir ? { stateDir: nextStored.testStateDir } : undefined
      )
    }

    await refreshStatusBar(view)
    orca.panels.post('gateway.changed', view)
    return view
  }

  async function refreshWorkspaces(): Promise<void> {
    try {
      const res = await orca.host.call('workspace.list')
      localWorkspaceIds.clear()
      for (const ws of res.workspaces) {
        if ((ws.hostId === 'local' || ws.hostId === null) && !isWslPath(ws.path)) {
          localWorkspaceIds.add(ws.id)
        }
      }
    } catch {
      // Ignore when workspace:read is not seeded in unit tests
    }
  }

  // Register workspace lifecycle listeners to keep synchronous hook cache current.
  orca.events.on('workspace.created', (payload) => {
    if (!isWslPath(payload.path)) {
      localWorkspaceIds.add(payload.workspaceId)
    }
  })

  orca.events.on('workspace.removed', (payload) => {
    localWorkspaceIds.delete(payload.workspaceId)
  })

  // Synchronous agent.launch.before hook: injects Apivale / selected gateway env into local terminal launches.
  orca.hooks.on('agent.launch.before', (event, next) => {
    if (!event.workspaceId || !localWorkspaceIds.has(event.workspaceId)) {
      return undefined
    }
    const additions = buildLaunchEnv(cachedConfig, event.agent, event.env)
    if (!additions) return undefined
    return next({
      ...event,
      env: {
        ...event.env,
        ...additions
      }
    })
  })

  orca.commands.register('gateway.status', async (_args, { signal }) => {
    const opened = await panelOpenerImpl(signal)
    if (opened) return undefined
    const { view } = await buildCurrentState()
    if (!view.isConfigured) {
      return 'AI Model Gateway is not configured yet. Open the AI Model Gateway side panel (⚡) to add your GuiHand API key.'
    }
    return `Active gateway: ${view.providerName} · Default model: ${view.model} (${view.openaiBaseUrl})`
  })

  orca.panels.handle('gateway.get', async () => {
    const { view } = await buildCurrentState()
    await refreshStatusBar(view)
    return view
  })

  orca.panels.handle('gateway.save', async (input: SaveGatewayInput, { signal }): Promise<GatewayActionResult> => {
    let state = await readStoredState()
    const provider: ProviderId =
      input.provider && PROVIDERS[input.provider] ? input.provider : 'apivale'
    const providerChanged = state.provider && state.provider !== provider

    if (input.clearApiKey) {
      state = await writeProviderKey(provider, '', state)
    } else if (typeof input.apiKey === 'string' && input.apiKey.trim()) {
      state = await writeProviderKey(provider, input.apiKey.trim(), state)
    }

    const nextModel =
      typeof input.model === 'string' && input.model.trim()
        ? input.model.trim()
        : providerChanged
          ? PROVIDERS[provider].defaultModel
          : state.model || PROVIDERS[provider].defaultModel

    const nextState: StoredState = {
      ...state,
      provider,
      model: nextModel,
      customOpenaiBaseUrl:
        input.customOpenaiBaseUrl !== undefined
          ? input.customOpenaiBaseUrl
          : state.customOpenaiBaseUrl,
      customAnthropicBaseUrl:
        input.customAnthropicBaseUrl !== undefined
          ? input.customAnthropicBaseUrl
          : state.customAnthropicBaseUrl,
      injectOnLaunch:
        typeof input.injectOnLaunch === 'boolean' ? input.injectOnLaunch : (state.injectOnLaunch ?? true),
      quotaExhausted: false
    }

    if (input.verify) {
      const apiKey = await readProviderKey(provider, nextState)
      const candidate = resolveGatewayConfig({
        ...nextState,
        apiKey,
        cachedModels: nextState.cachedModelsByProvider?.[provider] || []
      })
      try {
        const res = await fetchGatewayModels(candidate, {
          fetchImpl: workerFetchImpl,
          signal
        })
        nextState.cachedModelsByProvider = {
          ...(nextState.cachedModelsByProvider || {}),
          [provider]: res.models
        }
        const savedView = await persistAll(nextState)
        return {
          ok: true,
          message: `✅ Connected to ${savedView.providerName}! Loaded ${res.models.length} models. Default model: ${savedView.model}`,
          state: savedView
        }
      } catch (err) {
        const quotaExhausted = Boolean((err as { quotaExhausted?: boolean })?.quotaExhausted)
        nextState.quotaExhausted = quotaExhausted
        const savedView = await persistAll(nextState)
        return {
          ok: false,
          message: err instanceof Error ? err.message : String(err),
          state: savedView
        }
      }
    }

    const savedView = await persistAll(nextState)
    return {
      ok: true,
      message: `Saved ${savedView.providerName} configuration (default model: ${savedView.model}).`,
      state: savedView
    }
  })

  orca.panels.handle('gateway.refreshModels', async (_input, { signal }): Promise<GatewayActionResult> => {
    const { stored, resolved } = await buildCurrentState()
    try {
      const res = await fetchGatewayModels(resolved, {
        fetchImpl: workerFetchImpl,
        signal
      })
      const nextState: StoredState = {
        ...stored,
        quotaExhausted: false,
        cachedModelsByProvider: {
          ...(stored.cachedModelsByProvider || {}),
          [resolved.provider]: res.models
        }
      }
      const view = await persistAll(nextState)
      return {
        ok: true,
        message: `✅ Refreshed model list (${res.models.length} models available).`,
        state: view
      }
    } catch (err) {
      const quotaExhausted = Boolean((err as { quotaExhausted?: boolean })?.quotaExhausted)
      const view = await persistAll({ ...stored, quotaExhausted })
      return {
        ok: false,
        message: err instanceof Error ? err.message : String(err),
        state: view
      }
    }
  })

  orca.panels.handle('gateway.syncAgents', async (): Promise<GatewayActionResult> => {
    const { stored, resolved, view } = await buildCurrentState()
    if (!resolved.isConfigured) {
      return {
        ok: false,
        message:
          resolved.provider === 'apivale'
            ? `Please enter your GuiHand API key and activate first (${resolved.keysUrl}).`
            : 'Please enter a valid API key before syncing.',
        state: view
      }
    }
    try {
      const opts =
        stored.testHomeDir && stored.testStateDir
          ? { homeDir: stored.testHomeDir, stateDir: stored.testStateDir }
          : undefined
      const syncRes = syncLocalAgentConfigs(resolved, opts)
      const nextView = await persistAll({ ...stored, syncedAgents: true })
      const skippedNote =
        syncRes.skipped.length > 0 ? ` (skipped: ${syncRes.skipped.join(', ')})` : ''
      const detectedNote = (() => {
        if (stored.testHomeDir && stored.testStateDir) return ''
        const { installed } = detectInstalledAgents()
        if (installed.length === 0) {
          return ' ⚠️ No local Codex / Claude Code / OpenCode CLI detected. Install one in GuiHand Settings → Agents before starting a chat.'
        }
        return ` (detected local agents: ${installed.join(' / ')})`
      })()
      return {
        ok: true,
        message: `✅ Synced ${resolved.providerName} (${resolved.model}) to ${syncRes.synced.join(' / ')} default configs. Original configs backed up automatically${skippedNote}.${detectedNote}`,
        state: nextView
      }
    } catch (err) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : String(err),
        state: view
      }
    }
  })

  orca.panels.handle('gateway.restoreAgents', async (): Promise<GatewayActionResult> => {
    const { stored, view } = await buildCurrentState()
    try {
      const opts =
        stored.testHomeDir && stored.testStateDir
          ? { homeDir: stored.testHomeDir, stateDir: stored.testStateDir }
          : undefined
      const res = restoreLocalAgentConfigs(opts)
      const nextView = await persistAll({ ...stored, syncedAgents: false })
      return {
        ok: true,
        message: res.message,
        state: nextView
      }
    } catch (err) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : String(err),
        state: view
      }
    }
  })

  // Initialize cached state, native messaging bridge & status bar in the background on worker boot.
  void (async () => {
    if (!(await isTestIsolated())) {
      ensureNativeBridgeRegistered()
    }
    await refreshWorkspaces()
    const { view } = await buildCurrentState()
    await refreshStatusBar(view)
  })()
}
