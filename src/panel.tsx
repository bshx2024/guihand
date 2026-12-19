// Zero-build Orca native sidebar panel for Apivale (default) & third-party LLM gateways.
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

const APIVALE_MODEL_LABELS: Record<string, string> = {
  'deepseek-v4.1-flash': '⭐ deepseek-v4.1-flash (推荐)',
  'glm-5.3-flash': '⭐ glm-5.3-flash (推荐)',
  'qwen3.8-max': '⭐ qwen3.8-max (推荐)'
}

const gatewayState = atom<GatewayViewState | null>(null)
const apiKeyDraft = atom('gateway_api_key_draft', '')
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
  set(busy, true)
  try {
    const res = await plugin.request('gateway.save', {
      provider: current.provider,
      model,
      verify: false
    })
    syncDraftsFromState(res.state)
    set(feedback, { tone: 'success', text: `已切换主力模型为 ${model}` })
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
  const state = read(gatewayState)
  const isBusy = read(busy)
  const notice = read(feedback)

  if (!state) {
    return (
      <Stack gap="md">
        <Row gap="sm" align="center">
          <Spinner label="正在加载 AI 模型网关配置" />
          <Text muted size="sm">
            正在加载 AI 模型网关配置...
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
    ? '待激活'
    : state.quotaExhausted
      ? '额度不足'
      : `已激活 · ${state.providerName}`

  const providerOptions = state.providers.map((p) => ({
    value: p.id,
    label: p.label
  }))

  const modelOptions = state.availableModels.map((m) => ({
    value: m,
    label: isApivale && APIVALE_MODEL_LABELS[m] ? APIVALE_MODEL_LABELS[m] : m
  }))

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading level={2}>AI 模型网关</Heading>
        <Badge tone={badgeTone}>{badgeText}</Badge>
      </Row>

      {state.quotaExhausted && (
        <Callout tone="warning" icon="warning" title="账户额度不足">
          <Stack gap="xs">
            <Text size="xs">
              当前 {state.providerName} 账户余额不足，充值后即可立即恢复调用。
            </Text>
            {Boolean(state.walletUrl) && (
              <Button
                size="xs"
                tone="warning"
                icon="open-external"
                onPress={() => void shell.openExternal(state.walletUrl)}
              >
                前往充值 ({state.providerName})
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
        title="1. 选择模型供应商"
        description={
          isApivale
            ? '官方推荐聚合网关：单一密钥同时支持 OpenAI 与 Claude Code 原生协议。'
            : '可随时切换主流第三方接口或自定义网关。'
        }
      >
        <Stack gap="sm">
          <Select
            label="AI 供应商"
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
                  {isApivale ? '获取 Apivale 密钥' : `获取 ${state.providerName} 密钥`}
                </Button>
              )}
              {Boolean(state.walletUrl) && (
                <Button
                  variant="outline"
                  size="sm"
                  icon="open-external"
                  onPress={() => void shell.openExternal(state.walletUrl)}
                >
                  余额与充值
                </Button>
              )}
            </Row>
          )}

          {isCustom && (
            <Stack gap="sm">
              <Input
                label="OpenAI 兼容 Base URL"
                placeholder="例如 https://apivale.com/v1"
                value={read(customOpenaiDraft)}
                disabled={isBusy}
                onChange={(v) => set(customOpenaiDraft, v)}
              />
              <Input
                label="Anthropic 原生 Base URL（选填，驱动 Claude Code，勿带 /v1）"
                placeholder="例如 https://apivale.com"
                value={read(customAnthropicDraft)}
                disabled={isBusy}
                onChange={(v) => set(customAnthropicDraft, v)}
              />
            </Stack>
          )}
        </Stack>
      </Card>

      <Card title="2. 填入密钥与选择模型">
        <Stack gap="sm">
          {state.requiresKey && (
            <Input
              type="password"
              label="API 密钥 (API Key)"
              placeholder={
                state.hasApiKey
                  ? `已加密保存 (${state.maskedApiKey})，留空保持不变`
                  : '粘贴 sk-... 密钥'
              }
              value={read(apiKeyDraft)}
              disabled={isBusy}
              onChange={(v) => set(apiKeyDraft, v)}
              onSubmit={handleSaveAndVerify}
            />
          )}

          <Select
            label="默认主力模型"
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
            {isBusy ? '正在验证连接...' : '一键激活并验证连接'}
          </Button>

          <Collapsible title="高级：手动填写模型 ID / 刷新模型列表">
            <Stack gap="xs">
              <Input
                label="自定义模型 ID（保存时覆盖上方选择）"
                placeholder={`例如 ${state.model}`}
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
                从网关刷新 /v1/models 列表
              </Button>
            </Stack>
          </Collapsible>
        </Stack>
      </Card>

      {!state.supportsAnthropic && (
        <Callout tone="neutral" icon="info" title="跨协议兼容提示">
          <Text size="xs">
            当前供应商未开启 Anthropic 原生协议，无法直接驱动 Claude Code。切换至「Apivale
            官方聚合网关」可用同一密钥跨协议驱动 Claude Code、Codex、OpenCode 与 Chrome 扩展。
          </Text>
        </Callout>
      )}

      <Card
        title="3. 接管 Orca 智能体"
        description="填一次密钥，同时打通 Orca 主对话、MCP 跨模型工具 (llm_chat) 与内置 Chrome 扩展。"
      >
        <Stack gap="sm">
          <Switch
            label="终端启动自动注入 (Codex / Claude / OpenCode)"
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
              同步为 Orca 默认引擎
            </Button>
            {state.hasBackup && (
              <Button
                variant="ghost"
                size="sm"
                icon="refresh"
                disabled={isBusy}
                onPress={handleRestoreAgents}
              >
                恢复原默认配置
              </Button>
            )}
          </Row>

          <Text muted size="xs">
            点击「同步为 Orca 默认引擎」会自动备份并写入本机 Codex、Claude Code 与 OpenCode
            的「系统默认」配置；在任意会话（含 Antigravity 与 Bot）中也可直接通过 MCP 工具
            llm_chat 调用 {state.providerName} 模型。
          </Text>
        </Stack>
      </Card>
    </Stack>
  )
}
