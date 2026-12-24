// Zero-build GuiHand native sidebar panel for GuiHand (default) & third-party LLM gateways.
// Default language: English (auto-switching to Chinese for zh* locales), with a header toggle.
import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  Collapsible,
  Heading,
  Input,
  plugin,
  read,
  Row,
  Select,
  set,
  shell,
  Spinner,
  Stack,
  Switch,
  Text,
  type PanelContext
} from 'orca'
import type { GatewayViewState, ProviderId } from './protocol.ts'

type Lang = 'en' | 'zh'

function detectDefaultLang(): Lang {
  try {
    const raw =
      typeof navigator !== 'undefined' && typeof navigator.language === 'string'
        ? navigator.language
        : ''
    return /^zh/i.test(raw) ? 'zh' : 'en'
  } catch {
    return 'en'
  }
}

const PROVIDER_LABELS: Record<Lang, Partial<Record<ProviderId, string>>> = {
  en: {
    apivale: '⭐ GuiHand Gateway (Recommended)',
    'guihand-free': 'GuiHand Free (Ad-Supported)',
    deepseek: 'DeepSeek Official',
    openrouter: 'OpenRouter',
    ollama: 'Local Ollama (No API Key)',
    custom: 'Custom Endpoint (Base URL)'
  },
  zh: {
    apivale: '⭐ GuiHand 官方网关 (推荐)',
    'guihand-free': 'GuiHand 免费档 (含赞助卡片)',
    deepseek: 'DeepSeek 官方',
    openrouter: 'OpenRouter',
    ollama: '本地 Ollama (免密钥)',
    custom: '自定义接口 (Custom URL)'
  }
}

const I18N = {
  en: {
    langToggle: '中文',
    loading: 'Loading AI Model Gateway settings...',
    heading: 'AI Model Gateway',
    badgePending: 'Setup needed',
    badgeQuota: 'Low balance',
    badgeActive: (name: string) => `Active · ${name}`,
    recommendedTag: (model: string) => `⭐ ${model} (Recommended)`,
    switchedModel: (model: string) => `Switched active model to ${model}`,
    quotaTitle: 'Insufficient balance',
    quotaBody: (name: string) =>
      `Your ${name} account balance is low. Top up to resume requests immediately.`,
    topUpBtn: (name: string) => `Top up (${name})`,
    card1Title: '1. Choose Provider',
    card1DescApivale:
      'Recommended unified gateway: one gh_live_ key for OpenAI and native Claude Code protocols.',
    card1DescOther: 'Switch between mainstream providers or a custom compatible endpoint anytime.',
    providerLabel: 'AI Provider',
    getKeyBtn: (name: string, isApivale: boolean) =>
      isApivale ? 'Get GuiHand Key' : `Get ${name} Key`,
    walletBtn: 'Billing & Top Up',
    customOpenaiLabel: 'OpenAI-compatible Base URL',
    customOpenaiPlaceholder: 'e.g. https://api.guihand.com/v1',
    customAnthropicLabel: 'Anthropic native Base URL (optional, for Claude Code, no /v1)',
    customAnthropicPlaceholder: 'e.g. https://api.guihand.com',
    card2Title: '2. API Key & Model',
    apiKeyLabel: 'API Key',
    apiKeyPlaceholderSaved: (masked: string) => `Saved securely (${masked}), leave blank to keep`,
    apiKeyPlaceholderEmpty: 'Paste gh_live_... API key',
    modelLabel: 'Default Model',
    activateBtn: 'Activate & Verify Connection',
    verifyingBtn: 'Verifying connection...',
    advancedTitle: 'Advanced: Custom Model ID / Refresh Models',
    customModelLabel: 'Custom Model ID (overrides selection above when saved)',
    customModelPlaceholder: (model: string) => `e.g. ${model}`,
    refreshModelsBtn: 'Refresh /v1/models from gateway',
    compatTitle: 'Protocol compatibility notice',
    compatBody:
      'This provider does not enable the native Anthropic protocol required by Claude Code. Switch to GuiHand Gateway to drive Claude Code, Codex, OpenCode, and the Chrome extension with one key.',
    card3Title: '3. Connect GuiHand Agents',
    card3Desc:
      'Configure once to power GuiHand chat, the cross-model MCP tool (llm_chat), and desktop/browser workflows.',
    injectSwitch: 'Auto-inject on terminal launch (Codex / Claude / OpenCode)',
    syncBtn: 'Sync as GuiHand Default Engine',
    restoreBtn: 'Restore Previous Config',
    syncHint: (name: string) =>
      `Clicking "Sync as GuiHand Default Engine" backs up and updates local Codex, Claude Code, and OpenCode default configs. Any MCP client (including Antigravity and Bots) can also call ${name} models via llm_chat.`
  },
  zh: {
    langToggle: 'EN',
    loading: '正在加载 AI 模型网关配置...',
    heading: 'AI 模型网关',
    badgePending: '待激活',
    badgeQuota: '额度不足',
    badgeActive: (name: string) => `已激活 · ${name}`,
    recommendedTag: (model: string) => `⭐ ${model} (推荐)`,
    switchedModel: (model: string) => `已切换主力模型为 ${model}`,
    quotaTitle: '账户额度不足',
    quotaBody: (name: string) => `当前 ${name} 账户余额不足，充值后即可立即恢复调用。`,
    topUpBtn: (name: string) => `前往充值 (${name})`,
    card1Title: '1. 选择模型供应商',
    card1DescApivale: '官方推荐统一网关：单一 gh_live_ 密钥同时支持 OpenAI 与 Claude Code 原生协议。',
    card1DescOther: '可随时切换主流第三方接口或自定义网关。',
    providerLabel: 'AI 供应商',
    getKeyBtn: (name: string, isApivale: boolean) =>
      isApivale ? '获取 GuiHand 密钥' : `获取 ${name} 密钥`,
    walletBtn: '余额与充值',
    customOpenaiLabel: 'OpenAI 兼容 Base URL',
    customOpenaiPlaceholder: '例如 https://api.guihand.com/v1',
    customAnthropicLabel: 'Anthropic 原生 Base URL（选填，驱动 Claude Code，勿带 /v1）',
    customAnthropicPlaceholder: '例如 https://api.guihand.com',
    card2Title: '2. 填入密钥与选择模型',
    apiKeyLabel: 'API 密钥 (API Key)',
    apiKeyPlaceholderSaved: (masked: string) => `已加密保存 (${masked})，留空保持不变`,
    apiKeyPlaceholderEmpty: '粘贴 gh_live_... 密钥',
    modelLabel: '默认主力模型',
    activateBtn: '一键激活并验证连接',
    verifyingBtn: '正在验证连接...',
    advancedTitle: '高级：手动填写模型 ID / 刷新模型列表',
    customModelLabel: '自定义模型 ID（保存时覆盖上方选择）',
    customModelPlaceholder: (model: string) => `例如 ${model}`,
    refreshModelsBtn: '从网关刷新 /v1/models 列表',
    compatTitle: '跨协议兼容提示',
    compatBody:
      '当前供应商未开启 Anthropic 原生协议，无法直接驱动 Claude Code。切换至「GuiHand 官方网关」可用同一密钥跨协议驱动 Claude Code、Codex、OpenCode 与 Chrome 扩展。',
    card3Title: '3. 接管 GuiHand 智能体',
    card3Desc: '填一次密钥，同时打通 GuiHand 主对话、MCP 跨模型工具 (llm_chat) 与内置 Chrome 扩展。',
    injectSwitch: '终端启动自动注入 (Codex / Claude / OpenCode)',
    syncBtn: '同步为 GuiHand 默认引擎',
    restoreBtn: '恢复原默认配置',
    syncHint: (name: string) =>
      `点击「同步为 GuiHand 默认引擎」会自动备份并写入本机 Codex、Claude Code 与 OpenCode 的「系统默认」配置；在任意会话（含 Antigravity 与 Bot）中也可直接通过 MCP 工具 llm_chat 调用 ${name} 模型。`
  }
} as const

const APIVALE_RECOMMENDED_MODELS = new Set([
  'deepseek-v4.1-flash',
  'glm-5.3-flash',
  'qwen3.8-max'
])

const panelLang = atom<Lang>('gateway_panel_lang', detectDefaultLang())
const gatewayState = atom<GatewayViewState | null>(null)
const apiKeyDraft = atom('')
const customModelDraft = atom('gateway_custom_model_draft', '')
const customOpenaiDraft = atom('gateway_custom_openai_draft', '')
const customAnthropicDraft = atom('gateway_custom_anthropic_draft', '')
const busy = atom(false)
const feedback = atom<{ tone: 'success' | 'warning' | 'danger' | 'neutral'; text: string } | null>(
  null
)

function syncDraftsFromState(next: GatewayViewState): void {
  set(gatewayState, next)
  set(customOpenaiDraft, next.customOpenaiBaseUrl || '')
  set(customAnthropicDraft, next.customAnthropicBaseUrl || '')
}

function handleToggleLang(): void {
  const next: Lang = read(panelLang) === 'en' ? 'zh' : 'en'
  set(panelLang, next)
}

async function handleProviderChange(value: string): Promise<void> {
  const current = read(gatewayState)
  if (!current) return
  const provider = value as ProviderId
  set(busy, true)
  set(feedback, null)
  set(apiKeyDraft, '')
  set(customModelDraft, '')
  try {
    const res = await plugin.request('gateway.save', {
      provider,
      verify: false
    })
    syncDraftsFromState(res.state)
  } catch (err) {
    set(feedback, {
      tone: 'danger',
      text: err instanceof Error ? err.message : String(err)
    })
  } finally {
    set(busy, false)
  }
}

async function handleModelSelect(model: string): Promise<void> {
  const current = read(gatewayState)
  if (!current) return
  const tr = I18N[read(panelLang)]
  set(busy, true)
  try {
    const res = await plugin.request('gateway.save', {
      provider: current.provider,
      model,
      verify: false
    })
    syncDraftsFromState(res.state)
    set(feedback, { tone: 'success', text: tr.switchedModel(model) })
  } catch (err) {
    set(feedback, {
      tone: 'danger',
      text: err instanceof Error ? err.message : String(err)
    })
  } finally {
    set(busy, false)
  }
}

async function handleSaveAndVerify(): Promise<void> {
  const current = read(gatewayState)
  if (!current) return
  const manualModel = read(customModelDraft).trim()
  const chosenModel = manualModel || current.model
  const keyInput = read(apiKeyDraft).trim()

  set(busy, true)
  set(feedback, null)
  try {
    const payload: {
      provider: ProviderId
      apiKey?: string
      model?: string
      customOpenaiBaseUrl?: string
      customAnthropicBaseUrl?: string
      verify: boolean
    } = {
      provider: current.provider,
      model: chosenModel,
      verify: true
    }
    if (keyInput) payload.apiKey = keyInput
    if (current.provider === 'custom') {
      payload.customOpenaiBaseUrl = read(customOpenaiDraft).trim()
      payload.customAnthropicBaseUrl = read(customAnthropicDraft).trim()
    }
    const res = await plugin.request('gateway.save', payload)
    syncDraftsFromState(res.state)
    if (keyInput) set(apiKeyDraft, '')
    if (manualModel) set(customModelDraft, '')
    set(feedback, {
      tone: res.ok ? 'success' : 'warning',
      text: res.message
    })
  } catch (err) {
    set(feedback, {
      tone: 'danger',
      text: err instanceof Error ? err.message : String(err)
    })
  } finally {
    set(busy, false)
  }
}

async function handleRefreshModels(): Promise<void> {
  set(busy, true)
  set(feedback, null)
  try {
    const res = await plugin.request('gateway.refreshModels')
    syncDraftsFromState(res.state)
    set(feedback, {
      tone: res.ok ? 'success' : 'warning',
      text: res.message
    })
  } catch (err) {
    set(feedback, {
      tone: 'danger',
      text: err instanceof Error ? err.message : String(err)
    })
  } finally {
    set(busy, false)
  }
}

async function handleToggleInject(checked: boolean): Promise<void> {
  const current = read(gatewayState)
  if (!current) return
  set(busy, true)
  try {
    const res = await plugin.request('gateway.save', {
      provider: current.provider,
      injectOnLaunch: checked,
      verify: false
    })
    syncDraftsFromState(res.state)
  } finally {
    set(busy, false)
  }
}

async function handleSyncAgents(): Promise<void> {
  set(busy, true)
  set(feedback, null)
  try {
    const res = await plugin.request('gateway.syncAgents')
    syncDraftsFromState(res.state)
    set(feedback, {
      tone: res.ok ? 'success' : 'warning',
      text: res.message
    })
  } catch (err) {
    set(feedback, {
      tone: 'danger',
      text: err instanceof Error ? err.message : String(err)
    })
  } finally {
    set(busy, false)
  }
}

async function handleRestoreAgents(): Promise<void> {
  set(busy, true)
  set(feedback, null)
  try {
    const res = await plugin.request('gateway.restoreAgents')
    syncDraftsFromState(res.state)
    set(feedback, {
      tone: res.ok ? 'neutral' : 'warning',
      text: res.message
    })
  } catch (err) {
    set(feedback, {
      tone: 'danger',
      text: err instanceof Error ? err.message : String(err)
    })
  } finally {
    set(busy, false)
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('gateway.changed', (next) => {
      syncDraftsFromState(next)
    })
  )
  void plugin.request('gateway.get').then((initial) => {
    syncDraftsFromState(initial)
  })
}

export default function Panel() {
  const lang = read(panelLang)
  const tr = I18N[lang]
  const state = read(gatewayState)
  const isBusy = read(busy)
  const notice = read(feedback)

  if (!state) {
    return (
      <Stack gap="md">
        <Row gap="sm" align="center">
          <Spinner label={tr.loading} />
          <Text muted size="sm">
            {tr.loading}
          </Text>
        </Row>
      </Stack>
    )
  }

  const isApivale = state.provider === 'apivale'
  const isCustom = state.provider === 'custom'

  const badgeTone = !state.isConfigured
    ? 'warning'
    : state.quotaExhausted
      ? 'warning'
      : 'success'
  const badgeText = !state.isConfigured
    ? tr.badgePending
    : state.quotaExhausted
      ? tr.badgeQuota
      : tr.badgeActive(state.providerName)

  const providerOptions = state.providers.map((p) => ({
    value: p.id,
    label: PROVIDER_LABELS[lang][p.id] || p.label || p.name
  }))

  const modelOptions = state.availableModels.map((m) => ({
    value: m,
    label: isApivale && APIVALE_RECOMMENDED_MODELS.has(m) ? tr.recommendedTag(m) : m
  }))

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading level={2}>{tr.heading}</Heading>
        <Row gap="xs" align="center">
          <Button variant="ghost" size="xs" onPress={handleToggleLang}>
            {tr.langToggle}
          </Button>
          <Badge tone={badgeTone}>{badgeText}</Badge>
        </Row>
      </Row>

      {state.quotaExhausted && (
        <Callout tone="warning" icon="warning" title={tr.quotaTitle}>
          <Stack gap="xs">
            <Text size="xs">{tr.quotaBody(state.providerName)}</Text>
            {Boolean(state.walletUrl) && (
              <Button
                size="xs"
                tone="warning"
                icon="open-external"
                onPress={() => void shell.openExternal(state.walletUrl)}
              >
                {tr.topUpBtn(state.providerName)}
              </Button>
            )}
          </Stack>
        </Callout>
      )}

      {notice && (
        <Callout tone={notice.tone} icon={notice.tone === 'success' ? 'check' : 'info'}>
          <Text size="xs">{notice.text}</Text>
        </Callout>
      )}

      <Card
        title={tr.card1Title}
        description={isApivale ? tr.card1DescApivale : tr.card1DescOther}
      >
        <Stack gap="sm">
          <Select
            label={tr.providerLabel}
            value={state.provider}
            options={providerOptions}
            disabled={isBusy}
            onChange={handleProviderChange}
          />

          {Boolean(state.keysUrl || state.walletUrl) && (
            <Row gap="xs" wrap>
              {Boolean(state.keysUrl) && (
                <Button
                  variant={state.hasApiKey ? 'outline' : 'solid'}
                  tone="accent"
                  size="sm"
                  icon="open-external"
                  onPress={() => void shell.openExternal(state.keysUrl)}
                >
                  {tr.getKeyBtn(state.providerName, isApivale)}
                </Button>
              )}
              {Boolean(state.walletUrl) && (
                <Button
                  variant="outline"
                  size="sm"
                  icon="open-external"
                  onPress={() => void shell.openExternal(state.walletUrl)}
                >
                  {tr.walletBtn}
                </Button>
              )}
            </Row>
          )}

          {isCustom && (
            <Stack gap="sm">
              <Input
                label={tr.customOpenaiLabel}
                placeholder={tr.customOpenaiPlaceholder}
                value={read(customOpenaiDraft)}
                disabled={isBusy}
                onChange={(v) => set(customOpenaiDraft, v)}
              />
              <Input
                label={tr.customAnthropicLabel}
                placeholder={tr.customAnthropicPlaceholder}
                value={read(customAnthropicDraft)}
                disabled={isBusy}
                onChange={(v) => set(customAnthropicDraft, v)}
              />
            </Stack>
          )}
        </Stack>
      </Card>

      <Card title={tr.card2Title}>
        <Stack gap="sm">
          {state.requiresKey && (
            <Input
              type="password"
              label={tr.apiKeyLabel}
              placeholder={
                state.hasApiKey
                  ? tr.apiKeyPlaceholderSaved(state.maskedApiKey)
                  : tr.apiKeyPlaceholderEmpty
              }
              value={read(apiKeyDraft)}
              disabled={isBusy}
              onChange={(v) => set(apiKeyDraft, v)}
              onSubmit={handleSaveAndVerify}
            />
          )}

          <Select
            label={tr.modelLabel}
            value={state.model}
            options={modelOptions}
            disabled={isBusy}
            onChange={handleModelSelect}
          />

          <Button
            variant="solid"
            tone="accent"
            icon="zap"
            disabled={isBusy}
            onPress={handleSaveAndVerify}
          >
            {isBusy ? tr.verifyingBtn : tr.activateBtn}
          </Button>

          <Collapsible title={tr.advancedTitle}>
            <Stack gap="xs">
              <Input
                label={tr.customModelLabel}
                placeholder={tr.customModelPlaceholder(state.model)}
                value={read(customModelDraft)}
                disabled={isBusy}
                onChange={(v) => set(customModelDraft, v)}
              />
              <Button
                variant="ghost"
                size="sm"
                icon="refresh"
                disabled={isBusy}
                onPress={handleRefreshModels}
              >
                {tr.refreshModelsBtn}
              </Button>
            </Stack>
          </Collapsible>
        </Stack>
      </Card>

      {!state.supportsAnthropic && (
        <Callout tone="neutral" icon="info" title={tr.compatTitle}>
          <Text size="xs">{tr.compatBody}</Text>
        </Callout>
      )}

      <Card title={tr.card3Title} description={tr.card3Desc}>
        <Stack gap="sm">
          <Switch
            label={tr.injectSwitch}
            checked={state.injectOnLaunch}
            disabled={isBusy}
            onChange={handleToggleInject}
          />

          <Row gap="xs" wrap>
            <Button
              variant="outline"
              size="sm"
              icon="rocket"
              disabled={isBusy || !state.isConfigured}
              onPress={handleSyncAgents}
            >
              {tr.syncBtn}
            </Button>
            {state.hasBackup && (
              <Button
                variant="ghost"
                size="sm"
                icon="refresh"
                disabled={isBusy}
                onPress={handleRestoreAgents}
              >
                {tr.restoreBtn}
              </Button>
            )}
          </Row>

          <Text muted size="xs">
            {tr.syncHint(state.providerName)}
          </Text>
        </Stack>
      </Card>
    </Stack>
  )
}
