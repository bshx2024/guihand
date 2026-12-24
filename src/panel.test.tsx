import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel.tsx'
import type { GatewayViewState } from './protocol.ts'

function sampleState(overrides: Partial<GatewayViewState> = {}): GatewayViewState {
  return {
    provider: 'apivale',
    providerName: 'GuiHand',
    providerLabel: '⭐ GuiHand Gateway (Recommended)',
    providers: [
      {
        id: 'apivale',
        name: 'GuiHand',
        label: '⭐ GuiHand Gateway (Recommended)',
        requiresKey: true,
        supportsAnthropic: true,
        keysUrl: 'https://guihand.com/settings/apikeys',
        walletUrl: 'https://guihand.com/pricing',
        recommendedModels: ['deepseek-v4.1-flash', 'glm-5.3-flash', 'qwen3.8-max']
      },
      {
        id: 'custom',
        name: 'Custom',
        label: 'Custom Endpoint (Base URL)',
        requiresKey: true,
        supportsAnthropic: false,
        keysUrl: '',
        walletUrl: '',
        recommendedModels: []
      }
    ],
    openaiBaseUrl: 'https://api.guihand.com/v1',
    anthropicBaseUrl: 'https://api.guihand.com',
    customOpenaiBaseUrl: '',
    customAnthropicBaseUrl: '',
    supportsAnthropic: true,
    requiresKey: true,
    hasApiKey: false,
    maskedApiKey: '',
    model: 'deepseek-v4.1-flash',
    recommendedModels: ['deepseek-v4.1-flash', 'glm-5.3-flash', 'qwen3.8-max'],
    availableModels: ['deepseek-v4.1-flash', 'glm-5.3-flash', 'qwen3.8-max'],
    keysUrl: 'https://guihand.com/settings/apikeys',
    walletUrl: 'https://guihand.com/pricing',
    injectOnLaunch: true,
    syncedAgents: false,
    hasBackup: false,
    quotaExhausted: false,
    isConfigured: false,
    ...overrides
  }
}

test('panel defaults to GuiHand, opens API keys and billing links, and activates key in one step', async () => {
  let current = sampleState()
  const host = mockHost({
    results: {
      'shell.openExternal': { opened: true }
    },
    requests: {
      'gateway.get': () => current,
      'gateway.save': (input) => {
        current = sampleState({
          provider: input.provider,
          hasApiKey: Boolean(input.apiKey) || current.hasApiKey,
          maskedApiKey: input.apiKey ? 'sk-ap***7890' : current.maskedApiKey,
          isConfigured: Boolean(input.apiKey) || current.isConfigured,
          model: input.model || current.model
        })
        return {
          ok: true,
          message: '✅ Connected to GuiHand!',
          state: current
        }
      }
    }
  })

  const view = await mount(panel, { host })
  assert.equal(view.errors.length, 0)
  assert.equal(view.warnings.length, 0)

  // Switch to English if host locale defaulted to Chinese (e.g. zh-CN machines).
  if (view.find({ type: 'Button', text: /^EN$/ })) {
    await view.press({ type: 'Button', text: /^EN$/ })
    await view.settled()
  }

  // Base URL input is hidden when Apivale preset is selected.
  assert.equal(view.find({ label: 'OpenAI-compatible Base URL' }), null)

  await view.press({ type: 'Button', text: /Get GuiHand Key/ })
  await view.press({ type: 'Button', text: /Billing & Top Up/ })
  assert.deepEqual(host.callsOf('shell.openExternal'), [
    { url: 'https://guihand.com/settings/apikeys' },
    { url: 'https://guihand.com/pricing' }
  ])

  await view.type({ label: 'API Key' }, 'gh_live_test_1234567890')
  await view.press({ text: /Activate & Verify Connection/ })
  await view.settled()

  assert.equal(
    view.find({ type: 'Badge' })?.text,
    'Active · GuiHand',
    JSON.stringify({ calls: host.calls, summary: view.summary() })
  )

  // Toggle language to Chinese and verify badge updates immediately.
  await view.press({ type: 'Button', text: /^中文$/ })
  await view.settled()
  assert.equal(view.find({ type: 'Badge' })?.text, '已激活 · GuiHand')

  assert.equal(view.refusals.length, 0)
  await view.unmount()
})
