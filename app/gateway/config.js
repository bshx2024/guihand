// Multi-provider AI gateway configuration & preset catalog (default: GuiHand).
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createSecretStore } = require("./keychain");
const { assertNotSymlink, writePrivateFileAtomic } = require("../headless/fs-security");

const GUIHAND_HOME_URL = "https://guihand.com";
const GUIHAND_KEYS_URL = "https://guihand.com/settings/apikeys";
const GUIHAND_WALLET_URL = "https://guihand.com/pricing";
const GUIHAND_FREE_DEFAULT_BASE_URL = "https://api.guihand.com";
// Backward-compatible aliases kept for internal callers/tests.
const APIVALE_KEYS_URL = GUIHAND_KEYS_URL;
const APIVALE_WALLET_URL = GUIHAND_WALLET_URL;
const APIVALE_PINNED_MODELS = [
  "deepseek-v4.1-flash",
  "glm-5.3-flash",
  "qwen3.8-max",
];
const GUIHAND_FREE_MODELS = [
  "deepseek-v4.1-flash",
  "glm-5.3-flash",
];

const PROVIDERS = {
  apivale: {
    id: "apivale",
    name: "GuiHand",
    label: "⭐ GuiHand Gateway (Recommended)",
    openaiBaseUrl: `${GUIHAND_FREE_DEFAULT_BASE_URL}/v1`,
    anthropicBaseUrl: GUIHAND_FREE_DEFAULT_BASE_URL,
    supportsAnthropic: true,
    requiresKey: true,
    supportsAds: false,
    keysUrl: GUIHAND_KEYS_URL,
    walletUrl: GUIHAND_WALLET_URL,
    defaultModel: "deepseek-v4.1-flash",
    recommendedModels: APIVALE_PINNED_MODELS,
  },
  "guihand-free": {
    id: "guihand-free",
    name: "GuiHand Free",
    label: "GuiHand Free (Ad-Supported)",
    openaiBaseUrl: `${GUIHAND_FREE_DEFAULT_BASE_URL}/v1`,
    anthropicBaseUrl: GUIHAND_FREE_DEFAULT_BASE_URL,
    supportsAnthropic: true,
    requiresKey: true,
    supportsAds: true,
    keysUrl: GUIHAND_HOME_URL,
    walletUrl: GUIHAND_WALLET_URL,
    defaultModel: "deepseek-v4.1-flash",
    recommendedModels: GUIHAND_FREE_MODELS,
  },
  deepseek: {
    id: "deepseek",
    name: "DeepSeek",
    label: "DeepSeek Official",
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
    label: "Local Ollama (No API Key)",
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
    label: "Custom Endpoint (Base URL)",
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

function isBlockedGatewayHost(hostname) {
  const h = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (!h) return true;
  if (h === "0.0.0.0" || h === "::") return true;
  // Block cloud metadata / link-local ranges (169.254.0.0/16, fe80::/10)
  if (/^169\.254\./.test(h)) return true;
  if (/^fe[89ab][0-9a-f]:/i.test(h)) return true;
  if (/^::ffff:169\.254\./i.test(h)) return true;
  // Block multicast (224.0.0.0/4, ff00::/8)
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (ipv4) {
    const a = Number(ipv4[1]);
    if (a >= 224 && a <= 239) return true;
  }
  if (/^ff[0-9a-f]{2}:/i.test(h)) return true;
  return false;
}

function isAllowedGatewayBaseUrl(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return false;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return false;
  }
  if (isBlockedGatewayHost(parsed.hostname)) return false;
  if (parsed.protocol === "https:") return true;
  if (parsed.protocol === "http:") {
    const h = parsed.hostname.toLowerCase();
    return h === "127.0.0.1" || h === "localhost" || h === "[::1]";
  }
  return false;
}

function normalizeOpenaiBaseUrl(raw) {
  const trimmed = String(raw || "").trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  return isAllowedGatewayBaseUrl(trimmed) ? trimmed : "";
}

// Claude Code / Anthropic SDK appends `/v1/messages` automatically.
// Strip trailing `/v1` if accidentally provided so requests never hit `/v1/v1/messages` (404).
function normalizeAnthropicBaseUrl(raw) {
  const trimmed = String(raw || "").trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  const stripped = trimmed.replace(/\/v1$/i, "");
  return isAllowedGatewayBaseUrl(stripped) ? stripped : "";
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

  const freeBaseOverride =
    providerId === "guihand-free" && env.GUIHAND_FREE_BASE_URL
      ? normalizeAnthropicBaseUrl(env.GUIHAND_FREE_BASE_URL)
      : "";
  const openaiBaseUrl =
    providerId === "custom"
      ? normalizeOpenaiBaseUrl(
          stored.customOpenaiBaseUrl ||
            stored.openaiBaseUrl ||
            env.GUIHAND_OPENAI_BASE_URL ||
            env.OPENSKY_OPENAI_BASE_URL ||
            APIVALE_DEFAULT_OPENAI_URL(),
        )
      : freeBaseOverride
        ? `${freeBaseOverride}/v1`
        : preset.openaiBaseUrl;

  const rawAnthropic =
    providerId === "custom"
      ? stored.customAnthropicBaseUrl ?? stored.anthropicBaseUrl ?? ""
      : freeBaseOverride || preset.anthropicBaseUrl;
  const anthropicBaseUrl = normalizeAnthropicBaseUrl(rawAnthropic);
  const supportsAnthropic = Boolean(anthropicBaseUrl);

  const envKey =
    (providerId === "apivale" ? env.APIVALE_API_KEY : "") ||
    (providerId === "guihand-free" ? env.GUIHAND_SESSION_TOKEN : "") ||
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
    supportsAds: Boolean(preset.supportsAds),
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

function providerSecretAccount(providerId) {
  const id = PROVIDERS[providerId] ? providerId : "apivale";
  return `api_key_${id}`;
}

function readRawGatewayJson(stateDir) {
  let file = gatewayConfigPath(stateDir);
  let isLegacy = false;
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
      if (fs.existsSync(legacyFile)) {
        file = legacyFile;
        isLegacy = true;
      }
    }
    if (!fs.existsSync(file)) return { data: {}, file, isLegacy };
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    const data =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? parsed
        : {};
    return { data, file, isLegacy };
  } catch {
    return { data: {}, file, isLegacy };
  }
}

function writeRawGatewayJson(stateDir, payload) {
  assertNotSymlink(gatewayConfigPath(stateDir));
  writePrivateFileAtomic(gatewayConfigPath(stateDir), JSON.stringify(payload, null, 2));
}

function loadStoredGatewayState({
  stateDir = defaultStateDir(),
  secretStore,
} = {}) {
  const store = secretStore || createSecretStore({ stateDir });
  const { data, isLegacy } = readRawGatewayJson(stateDir);
  const providerId = PROVIDERS[data.provider] ? data.provider : "apivale";
  const account = providerSecretAccount(providerId);

  // Transparently migrate any legacy plaintext apiKey out of gateway.json into OS Keychain.
  if (Object.prototype.hasOwnProperty.call(data, "apiKey")) {
    const legacyKey = typeof data.apiKey === "string" ? data.apiKey.trim() : "";
    if (legacyKey) {
      store.set(account, legacyKey);
    }
    const scrubbed = { ...data };
    delete scrubbed.apiKey;
    scrubbed.keyBackend = store.backend;
    if (!isLegacy) {
      try {
        writeRawGatewayJson(stateDir, scrubbed);
      } catch {}
    }
    const resolvedKey = store.get(account) || legacyKey;
    return resolvedKey ? { ...scrubbed, apiKey: resolvedKey } : scrubbed;
  }

  const secret = store.get(account);
  return secret ? { ...data, apiKey: secret } : { ...data };
}

function saveStoredGatewayState(
  patch = {},
  { stateDir = defaultStateDir(), secretStore } = {},
) {
  const store = secretStore || createSecretStore({ stateDir });
  const { data: currentRaw } = readRawGatewayJson(stateDir);
  const cleanCurrent = { ...currentRaw };
  delete cleanCurrent.apiKey;

  const nextProvider = PROVIDERS[patch.provider ?? cleanCurrent.provider]
    ? patch.provider ?? cleanCurrent.provider
    : "apivale";
  const account = providerSecretAccount(nextProvider);

  const cleanPatch = { ...patch };
  if (Object.prototype.hasOwnProperty.call(cleanPatch, "apiKey")) {
    const trimmed = String(cleanPatch.apiKey ?? "").trim();
    if (trimmed) store.set(account, trimmed);
    else store.delete(account);
    delete cleanPatch.apiKey;
  }

  const diskNext = {
    ...cleanCurrent,
    ...cleanPatch,
    keyBackend: store.backend,
    updatedAt: Date.now(),
  };
  delete diskNext.apiKey;
  writeRawGatewayJson(stateDir, diskNext);

  const activeKey = store.get(account) || "";
  return activeKey ? { ...diskNext, apiKey: activeKey } : diskNext;
}

function loadGatewayConfig({
  stateDir = defaultStateDir(),
  env = process.env,
  secretStore,
} = {}) {
  const stored = loadStoredGatewayState({ stateDir, secretStore });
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
  GUIHAND_HOME_URL,
  GUIHAND_KEYS_URL,
  GUIHAND_WALLET_URL,
  GUIHAND_FREE_DEFAULT_BASE_URL,
  GUIHAND_FREE_MODELS,
  PROVIDERS,
  defaultStateDir,
  gatewayConfigPath,
  normalizeOpenaiBaseUrl,
  normalizeAnthropicBaseUrl,
  isAllowedGatewayBaseUrl,
  maskApiKey,
  resolveGatewayConfig,
  loadStoredGatewayState,
  saveStoredGatewayState,
  loadGatewayConfig,
  buildLaunchEnv,
};
