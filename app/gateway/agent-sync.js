// Reversible local agent config synchronization (Codex, Claude Code, OpenCode)
// with automatic first-time backup and one-click restore.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { defaultStateDir } = require("./config");

function targetConfigPaths(homeDir = os.homedir()) {
  return {
    codexConfig: path.join(homeDir, ".codex", "config.toml"),
    codexAuth: path.join(homeDir, ".codex", "auth.json"),
    claudeSettings: path.join(homeDir, ".claude", "settings.json"),
    opencodeConfig: path.join(homeDir, ".config", "opencode", "opencode.json"),
  };
}

function backupManifestPath(stateDir = defaultStateDir()) {
  return path.join(stateDir, "backups", "agent-configs-backup.json");
}

function ensureBackup(pathsMap, stateDir) {
  const manifestFile = backupManifestPath(stateDir);
  if (fs.existsSync(manifestFile)) return manifestFile;

  const entries = {};
  for (const [key, filePath] of Object.entries(pathsMap)) {
    if (fs.existsSync(filePath)) {
      entries[key] = {
        path: filePath,
        existed: true,
        content: fs.readFileSync(filePath, "utf8"),
      };
    } else {
      entries[key] = {
        path: filePath,
        existed: false,
        content: null,
      };
    }
  }

  fs.mkdirSync(path.dirname(manifestFile), { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    manifestFile,
    JSON.stringify({ createdAt: Date.now(), entries }, null, 2),
    { encoding: "utf8", mode: 0o600 },
  );
  return manifestFile;
}

function writeSafeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { encoding: "utf8", mode: 0o600 });
}

function readJsonOrEmpty(filePath) {
  try {
    if (!fs.existsSync(filePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed
      : {};
  } catch {
    return {};
  }
}

function sanitizeProviderTomlKey(providerId) {
  const cleaned = String(providerId || "apivale")
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "_");
  return cleaned || "apivale";
}

function sanitizeTomlBasicString(value, fallback = "") {
  const cleaned = String(value ?? fallback)
    .replace(/[\r\n\0-\x1f\x7f]/g, "")
    .replace(/[\\"]/g, "")
    .trim();
  return cleaned || fallback;
}

function buildCodexToml(config) {
  const pKey = sanitizeProviderTomlKey(config.provider);
  const pName = sanitizeTomlBasicString(config.providerName, "Apivale");
  const model = sanitizeTomlBasicString(config.model, "deepseek-v4.1-flash");
  const baseUrl = sanitizeTomlBasicString(
    config.openaiBaseUrl,
    "https://apivale.com/v1",
  );
  return [
    "# Managed by GuiHand AI Gateway (original backed up automatically)",
    `model = "${model}"`,
    `model_provider = "${pKey}"`,
    "",
    `[model_providers.${pKey}]`,
    `name = "${pName}"`,
    `base_url = "${baseUrl}"`,
    `env_key = "OPENAI_API_KEY"`,
    `wire_api = "responses"`,
    "",
  ].join("\n");
}

function syncLocalAgentConfigs(
  config,
  { homeDir = os.homedir(), stateDir = defaultStateDir(homeDir) } = {},
) {
  if (!config || !config.isConfigured) {
    throw Error("请先填写有效的 API 密钥后再同步到 Orca 智能体。");
  }

  const pathsMap = targetConfigPaths(homeDir);
  const backupFile = ensureBackup(pathsMap, stateDir);
  const effectiveKey =
    config.apiKey || (config.provider === "ollama" ? "ollama" : "");
  const synced = [];
  const skipped = [];

  // 1. Codex (~/.codex/config.toml & ~/.codex/auth.json)
  if (config.openaiBaseUrl) {
    writeSafeFile(pathsMap.codexConfig, buildCodexToml(config));
    const authJson = readJsonOrEmpty(pathsMap.codexAuth);
    authJson.OPENAI_API_KEY = effectiveKey;
    writeSafeFile(pathsMap.codexAuth, JSON.stringify(authJson, null, 2) + "\n");
    synced.push("Codex");
  }

  // 2. Claude Code (~/.claude/settings.json) — requires Anthropic /v1/messages support
  if (config.supportsAnthropic && config.anthropicBaseUrl) {
    const claudeJson = readJsonOrEmpty(pathsMap.claudeSettings);
    const nextEnv =
      claudeJson.env && typeof claudeJson.env === "object"
        ? { ...claudeJson.env }
        : {};
    nextEnv.ANTHROPIC_BASE_URL = config.anthropicBaseUrl;
    nextEnv.ANTHROPIC_AUTH_TOKEN = effectiveKey;
    delete nextEnv.ANTHROPIC_API_KEY;
    if (config.model) {
      nextEnv.ANTHROPIC_MODEL = config.model;
      nextEnv.ANTHROPIC_SMALL_FAST_MODEL = config.model;
    }
    claudeJson.env = nextEnv;
    writeSafeFile(
      pathsMap.claudeSettings,
      JSON.stringify(claudeJson, null, 2) + "\n",
    );
    synced.push("Claude Code");
  } else {
    skipped.push("Claude Code (当前供应商未配置 Anthropic 原生协议)");
  }

  // 3. OpenCode (~/.config/opencode/opencode.json)
  if (config.openaiBaseUrl) {
    const opencodeJson = readJsonOrEmpty(pathsMap.opencodeConfig);
    const pKey = sanitizeProviderTomlKey(config.provider);
    const modelsMap = {};
    const candidates = new Set([
      config.model,
      ...(config.recommendedModels || []),
    ]);
    for (const m of candidates) {
      if (m) modelsMap[m] = { name: m };
    }
    if (!opencodeJson.$schema) {
      opencodeJson.$schema = "https://opencode.ai/config.json";
    }
    opencodeJson.model = `${pKey}/${config.model}`;
    opencodeJson.provider =
      opencodeJson.provider && typeof opencodeJson.provider === "object"
        ? { ...opencodeJson.provider }
        : {};
    opencodeJson.provider[pKey] = {
      npm: "@ai-sdk/openai-compatible",
      name: config.providerName || "Apivale",
      options: {
        baseURL: config.openaiBaseUrl,
        apiKey: effectiveKey,
      },
      models: modelsMap,
    };
    writeSafeFile(
      pathsMap.opencodeConfig,
      JSON.stringify(opencodeJson, null, 2) + "\n",
    );
    synced.push("OpenCode");
  }

  return {
    ok: true,
    synced,
    skipped,
    backupFile,
  };
}

function restoreLocalAgentConfigs({
  homeDir = os.homedir(),
  stateDir = defaultStateDir(homeDir),
} = {}) {
  const manifestFile = backupManifestPath(stateDir);
  if (!fs.existsSync(manifestFile)) {
    return { ok: true, restored: false, message: "未找到历史备份，无需恢复。" };
  }
  const parsed = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
  const entries = parsed?.entries || {};
  for (const item of Object.values(entries)) {
    if (!item || !item.path) continue;
    if (item.existed && typeof item.content === "string") {
      writeSafeFile(item.path, item.content);
    } else if (!item.existed && fs.existsSync(item.path)) {
      fs.unlinkSync(item.path);
    }
  }
  fs.unlinkSync(manifestFile);
  return { ok: true, restored: true, message: "已恢复原有 Codex / Claude / OpenCode 默认配置。" };
}

function hasAgentBackup({
  homeDir = os.homedir(),
  stateDir = defaultStateDir(homeDir),
} = {}) {
  return fs.existsSync(backupManifestPath(stateDir));
}

module.exports = {
  targetConfigPaths,
  backupManifestPath,
  buildCodexToml,
  syncLocalAgentConfigs,
  restoreLocalAgentConfigs,
  hasAgentBackup,
};
