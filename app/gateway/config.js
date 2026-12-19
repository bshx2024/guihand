// Multi-provider AI gateway configuration & preset catalog (default: Apivale).
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const APIVALE_KEYS_URL = "https://apivale.com/keys";
const APIVALE_WALLET_URL = "https://apivale.com/wallet";
const APIVALE_PINNED_MODELS = [
  "deepseek-v4.1-flash",
  "glm-5.3-flash",
  "qwen3.8-max",
];

const PROVIDERS = {
  apivale: {
    id: "apivale",
    name: "Apivale",
    label: "⭐ Apivale 聚合网关 (推荐)",
    openaiBaseUrl: "https://apivale.com/v1",
    anthropicBaseUrl: "https://apivale.com",
    supportsAnthropic: true,
    requiresKey: true,
    keysUrl: APIVALE_KEYS_URL,
    walletUrl: APIVALE_WALLET_URL,
    defaultModel: "deepseek-v4.1-flash",
    recommendedModels: APIVALE_PINNED_MODELS,
  },
  deepseek: {
    id: "deepseek",
    name: "DeepSeek",
    label: "DeepSeek 官方",
    openaiBaseUrl: "https://api.deepseek.com/v1",
    anthropicBaseUrl: "https://api.deepseek.com/anthropic",
    supportsAnthropic: true,
    requiresKey: true,
    keysUrl: "https://platform.deepseek.com/api_keys",
    walletUrl: "https://platform.deepseek.com/top_up",
    defaultModel: "deepseek-chat",
    recommendedModels: ["deepseek-chat", "deepseek-reasoner"],
  },
  openrouter: {
    id: "openrouter",
    name: "OpenRouter",
    label: "OpenRouter",
    openaiBaseUrl: "https://openrouter.ai/api/v1",
    anthropicBaseUrl: "",
    supportsAnthropic: false,
    requiresKey: true,
    keysUrl: "https://openrouter.ai/keys",
    walletUrl: "https://openrouter.ai/credits",
    defaultModel: "anthropic/claude-sonnet-4",
    recommendedModels: [
      "anthropic/claude-sonnet-4",
      "deepseek/deepseek-r1",
      "openai/gpt-4.1",
    ],
  },
  ollama: {
    id: "ollama",
    name: "Ollama",
    label: "本地 Ollama (免密钥)",
    openaiBaseUrl: "http://127.0.0.1:11434/v1",
    anthropicBaseUrl: "",
    supportsAnthropic: false,
    requiresKey: false,
    keysUrl: "",
    walletUrl: "",
    defaultModel: "qwen2.5-coder:7b",
    recommendedModels: ["qwen2.5-coder:7b", "deepseek-r1:8b"],
  },
  custom: {
    id: "custom",
    name: "Custom",
    label: "自定义接口 (Custom URL)",
    openaiBaseUrl: "",
    anthropicBaseUrl: "",
    supportsAnthropic: false,
    requiresKey: true,
    keysUrl: "",
    walletUrl: "",
    defaultModel: "",
    recommendedModels: [],
  },
};

function defaultStateDir(homeDir = os.homedir()) {
  return (
    process.env.GUIHAND_STATE_DIR ||
    process.env.OPENSKY_STATE_DIR ||
    path.join(homeDir, ".guihand")
  );
}

function gatewayConfigPath(stateDir = defaultStateDir()) {
  return path.join(stateDir, "gateway.json");
}

function normalizeOpenaiBaseUrl(raw) {
  const trimmed = String(raw || "").trim().replace(/\/+$/, "");
  return trimmed;
}

// Claude Code / Anthropic SDK appends `/v1/messages` automatically.
// Strip trailing `/v1` if accidentally provided so requests never hit `/v1/v1/messages` (404).
function normalizeAnthropicBaseUrl(raw) {
  const trimmed = String(raw || "").trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  return trimmed.replace(/\/v1$/i, "");
}

function maskApiKey(key) {
  const s = String(key || "").trim();
  if (!s) return "";
  if (s.length <= 8) return "****";
  return `${s.slice(0, 5)}***${s.slice(-4)}`;
}

function resolveGatewayConfig(stored = {}, env = process.env) {
  const providerId = PROVIDERS[stored.provider] ? stored.provider : "apivale";
  const preset = PROVIDERS[providerId];

  const openaiBaseUrl =
    providerId === "custom"
      ? normalizeOpenaiBaseUrl(
          stored.customOpenaiBaseUrl ||
            stored.openaiBaseUrl ||
            env.GUIHAND_OPENAI_BASE_URL ||
            env.OPENSKY_OPENAI_BASE_URL ||
            APIVALE_DEFAULT_OPENAI_URL(),
        )
      : preset.openaiBaseUrl;

  const rawAnthropic =
    providerId === "custom"
      ? stored.customAnthropicBaseUrl ?? stored.anthropicBaseUrl ?? ""
      : preset.anthropicBaseUrl;
  const anthropicBaseUrl = normalizeAnthropicBaseUrl(rawAnthropic);
  const supportsAnthropic = Boolean(anthropicBaseUrl);

  const envKey =
    (providerId === "apivale" ? env.APIVALE_API_KEY : "") ||
    env.GUIHAND_API_KEY ||
    env.OPENSKY_API_KEY ||
    "";
  const apiKey = String(stored.apiKey ?? envKey ?? "").trim();

  const model =
    String(stored.model || "").trim() ||
    preset.defaultModel ||
    APIVALE_PINNED_MODELS[0];

  const injectOnLaunch =
    typeof stored.injectOnLaunch === "boolean" ? stored.injectOnLaunch : true;

  const cachedModels = Array.isArray(stored.cachedModels)
    ? stored.cachedModels.filter((m) => typeof m === "string" && m.trim())
    : [];

  const mergedModels = [];
  const seen = new Set();
  for (const m of [...preset.recommendedModels, model, ...cachedModels]) {
    if (m && !seen.has(m)) {
      seen.add(m);
      mergedModels.push(m);
    }
  }

  const isConfigured = preset.requiresKey ? Boolean(apiKey) : Boolean(openaiBaseUrl);

  return {
    provider: providerId,
    providerName: preset.name,
    providerLabel: preset.label,
    openaiBaseUrl,
    anthropicBaseUrl,
    supportsAnthropic,
    requiresKey: preset.requiresKey,
    apiKey,
    hasApiKey: Boolean(apiKey),
    maskedApiKey: maskApiKey(apiKey),
    model,
    recommendedModels: [...preset.recommendedModels],
    availableModels: mergedModels,
    keysUrl: preset.keysUrl || APIVALE_KEYS_URL,
    walletUrl: preset.walletUrl || APIVALE_WALLET_URL,
    injectOnLaunch,
    syncedAgents: Boolean(stored.syncedAgents),
    quotaExhausted: Boolean(stored.quotaExhausted),
    customOpenaiBaseUrl: normalizeOpenaiBaseUrl(stored.customOpenaiBaseUrl || ""),
    customAnthropicBaseUrl: normalizeAnthropicBaseUrl(
      stored.customAnthropicBaseUrl || "",
    ),
    isConfigured,
  };
}

function APIVALE_DEFAULT_OPENAI_URL() {
  return PROVIDERS.apivale.openaiBaseUrl;
}

function loadStoredGatewayState({ stateDir = defaultStateDir() } = {}) {
  let file = gatewayConfigPath(stateDir);
  try {
    if (
      !fs.existsSync(file) &&
      !process.env.GUIHAND_STATE_DIR &&
      !process.env.OPENSKY_STATE_DIR &&
      stateDir === path.join(os.homedir(), ".guihand")
    ) {
      const legacyFile = path.join(
        os.homedir(),
        ".opensky-desktop",
        "gateway.json",
      );
      if (fs.existsSync(legacyFile)) file = legacyFile;
    }
    if (!fs.existsSync(file)) return {};
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed
      : {};
  } catch {
    return {};
  }
}

function saveStoredGatewayState(patch = {}, { stateDir = defaultStateDir() } = {}) {
  const current = loadStoredGatewayState({ stateDir });
  const next = { ...current, ...patch, updatedAt: Date.now() };
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const file = gatewayConfigPath(stateDir);
  fs.writeFileSync(file, JSON.stringify(next, null, 2), {
    encoding: "utf8",
    mode: 0o600,
  });
  return next;
}

function loadGatewayConfig({ stateDir = defaultStateDir(), env = process.env } = {}) {
  const stored = loadStoredGatewayState({ stateDir });
  return resolveGatewayConfig(stored, env);
}

function buildLaunchEnv(config, agentName = "", existingEnv = {}) {
  if (!config || !config.injectOnLaunch || !config.isConfigured) return null;
  const agent = String(agentName || "").toLowerCase();
  const additions = {};

  const effectiveKey =
    config.apiKey || (config.provider === "ollama" ? "ollama" : "");

  if (agent === "claude") {
    if (!config.supportsAnthropic || !config.anthropicBaseUrl) return null;
    if (!existingEnv.ANTHROPIC_BASE_URL) {
      additions.ANTHROPIC_BASE_URL = config.anthropicBaseUrl;
    }
    if (effectiveKey && !existingEnv.ANTHROPIC_AUTH_TOKEN && !existingEnv.ANTHROPIC_API_KEY) {
      additions.ANTHROPIC_AUTH_TOKEN = effectiveKey;
    }
    if (config.model && !existingEnv.ANTHROPIC_MODEL) {
      additions.ANTHROPIC_MODEL = config.model;
    }
    if (config.model && !existingEnv.ANTHROPIC_SMALL_FAST_MODEL) {
      additions.ANTHROPIC_SMALL_FAST_MODEL = config.model;
    }
  } else if (
    agent === "codex" ||
    agent === "opencode" ||
    agent === "opencode2"
  ) {
    if (!config.openaiBaseUrl) return null;
    if (!existingEnv.OPENAI_BASE_URL) {
      additions.OPENAI_BASE_URL = config.openaiBaseUrl;
    }
    if (effectiveKey && !existingEnv.OPENAI_API_KEY) {
      additions.OPENAI_API_KEY = effectiveKey;
    }
  } else {
    return null;
  }

  return Object.keys(additions).length > 0 ? additions : null;
}

module.exports = {
  APIVALE_KEYS_URL,
  APIVALE_WALLET_URL,
  APIVALE_PINNED_MODELS,
  PROVIDERS,
  defaultStateDir,
  gatewayConfigPath,
  normalizeOpenaiBaseUrl,
  normalizeAnthropicBaseUrl,
  maskApiKey,
  resolveGatewayConfig,
  loadStoredGatewayState,
  saveStoredGatewayState,
  loadGatewayConfig,
  buildLaunchEnv,
};
