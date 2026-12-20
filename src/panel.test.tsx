import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel.tsx'
import type { GatewayViewState } from './protocol.ts'

function sampleState(overrides: Partial<GatewayViewState> = {}): GatewayViewState {
  return {
    provider: 'apivale',
    providerName: 'Apivale',
    providerLabel: '⭐ Apivale 官方聚合网关（推荐 · 免配直连全模型）',
    providers: [
      {
        id: 'apivale',
        name: 'Apivale',
        label: '⭐ Apivale 官方聚合网关（推荐 · 免配直连全模型）',
        requiresKey: true,
        supportsAnthropic: true,
        keysUrl: 'https://apivale.com/keys',
        walletUrl: 'https://apivale.com/wallet',
        recommendedModels: ['deepseek-v4.1-flash', 'glm-5.3-flash', 'qwen3.8-max']
      },
      {
        id: 'custom',
        name: 'Custom',
        label: '自定义兼容接口 (Custom Base URL)',
        requiresKey: true,
        supportsAnthropic: false,
        keysUrl: '',
        walletUrl: '',
        recommendedModels: []
      }
    ],
    openaiBaseUrl: 'https://apivale.com/v1',
    anthropicBaseUrl: 'https://apivale.com',
    customOpenaiBaseUrl: '',
    customAnthropicBaseUrl: '',
    supportsAnthropic: true,
    requiresKey: true,
    hasApiKey: false,
    maskedApiKey: '',
    model: 'deepseek-v4.1-flash',
    recommendedModels: ['deepseek-v4.1-flash', 'glm-5.3-flash', 'qwen3.8-max'],
    availableModels: ['deepseek-v4.1-flash', 'glm-5.3-flash', 'qwen3.8-max'],
    keysUrl: 'https://apivale.com/keys',
    walletUrl: 'https://apivale.com/wallet',
    injectOnLaunch: true,
    syncedAgents: false,
    hasBackup: false,
    quotaExhausted: false,
    isConfigured: false,
    ...overrides
  }
}

test('panel defaults to Apivale, opens /keys and /wallet links, and activates key in one step', async () => {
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
          message: '✅ Apivale 连接验证成功！',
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

  await view.press({ type: 'Button', text: /Get Apivale Key/ })
  await view.press({ type: 'Button', text: /Balance & Top Up/ })
  assert.deepEqual(host.callsOf('shell.openExternal'), [
    { url: 'https://apivale.com/keys' },
    { url: 'https://apivale.com/wallet' }
  ])

  await view.type({ label: 'API Key' }, 'sk-apivale-test-1234567890')
  await view.press({ text: /Activate & Verify Connection/ })
  await view.settled()

  assert.equal(
    view.find({ type: 'Badge' })?.text,
    'Active · Apivale',
    JSON.stringify({ calls: host.calls, summary: view.summary() })
  )

  // Toggle language to Chinese and verify badge updates immediately.
  await view.press({ type: 'Button', text: /^中文$/ })
  await view.settled()
  assert.equal(view.find({ type: 'Badge' })?.text, '已激活 · Apivale')

  assert.equal(view.refusals.length, 0)
  await view.unmount()
})
