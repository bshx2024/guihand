// Shared typed contract between src/panel.tsx and src/worker.ts.
export type ProviderId = 'apivale' | 'guihand-free' | 'deepseek' | 'openrouter' | 'ollama' | 'custom'

export type ProviderOption = {
  id: ProviderId
  name: string
  label: string
  requiresKey: boolean
  supportsAnthropic: boolean
  supportsAds?: boolean
  keysUrl: string
  walletUrl: string
  recommendedModels: string[]
}

export type GatewayViewState = {
  provider: ProviderId
  providerName: string
  providerLabel: string
  providers: ProviderOption[]
  openaiBaseUrl: string
  anthropicBaseUrl: string
  customOpenaiBaseUrl: string
  customAnthropicBaseUrl: string
  supportsAnthropic: boolean
  supportsAds?: boolean
  requiresKey: boolean
  hasApiKey: boolean
  maskedApiKey: string
  model: string
  recommendedModels: string[]
  availableModels: string[]
  keysUrl: string
  walletUrl: string
  injectOnLaunch: boolean
  syncedAgents: boolean
  hasBackup: boolean
  quotaExhausted: boolean
  isConfigured: boolean
}

export type SaveGatewayInput = {
  provider: ProviderId
  apiKey?: string
  clearApiKey?: boolean
  model?: string
  customOpenaiBaseUrl?: string
  customAnthropicBaseUrl?: string
  injectOnLaunch?: boolean
  verify?: boolean
}

export type GatewayActionResult = {
  ok: boolean
  message: string
  state: GatewayViewState
}

declare module 'orca' {
  interface PluginRequests {
    'gateway.get': { output: GatewayViewState }
    'gateway.save': { input: SaveGatewayInput; output: GatewayActionResult }
    'gateway.refreshModels': { output: GatewayActionResult }
    'gateway.syncAgents': { output: GatewayActionResult }
    'gateway.restoreAgents': { output: GatewayActionResult }
  }
  interface PluginPanelEvents {
    'gateway.changed': GatewayViewState
  }
}
