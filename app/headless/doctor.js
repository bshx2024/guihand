// Security self-check (--doctor), credential rotation (--rotate-tokens),
// and emergency revocation (--revoke-all) utilities for GuiHand v1.0.
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { defaultStateDir } = require("../gateway/config");
const { createSecretStore } = require("../gateway/keychain");
const { writePrivateFileAtomic, assertNotSymlink } = require("./fs-security");
const { loadPolicy } = require("./policy");
const { uninstallNativeHost } = require("../native/install");
const { inspectRuntime } = require("../runtime/runtime-check");

const LEGACY_TOKEN_FILE = "bridge-token";
const IPC_ID_FILE = "ipc-id";
const SECRETS_FILE = ".secrets.json";
const LAN_TLS_FILE = "cockpit-lan-tls.json";

function safeUnlink(filePath) {
  try {
    if (fs.existsSync(filePath)) {
      assertNotSymlink(filePath);
      fs.unlinkSync(filePath);
      return true;
    }
  } catch {}
  return false;
}

function runSecurityDoctor({
  stateDir = defaultStateDir(),
  env = process.env,
  platform = process.platform,
  secretStore,
} = {}) {
  const store = secretStore || createSecretStore({ stateDir });
  const findings = [];
  const ok = [];

  if (store.backend === "file-0600") {
    findings.push({
      level: "warn",
      code: "keychain_fallback",
      message: `Secrets use plaintext file-0600 backend (${path.join(stateDir, SECRETS_FILE)}). Avoid setting GUIHAND_STATE_DIR to a shared directory.`,
    });
  } else {
    ok.push(`Secret backend: ${store.backend}`);
  }

  if (fs.existsSync(path.join(stateDir, LEGACY_TOKEN_FILE))) {
    findings.push({
      level: "warn",
      code: "legacy_bridge_token",
      message: `Legacy plaintext bridge-token file still exists at ${path.join(stateDir, LEGACY_TOKEN_FILE)}. Run "guihand --rotate-tokens" to clean it up.`,
    });
  } else {
    ok.push("No legacy plaintext bridge-token file found.");
  }

  if (platform === "win32") {
    const ipcIdPath = path.join(stateDir, IPC_ID_FILE);
    if (!fs.existsSync(ipcIdPath)) {
      findings.push({
        level: "warn",
        code: "missing_ipc_id",
        message: `Random pipe suffix file missing (${ipcIdPath}). Run "guihand --rotate-tokens" or "--install-native-host" to generate it.`,
      });
    } else {
      ok.push("Randomized Windows Named Pipe ipc-id present.");
    }
  }

  let policy;
  try {
    policy = loadPolicy({ stateDir, env });
  } catch (err) {
    findings.push({
      level: "fail",
      code: "invalid_policy",
      message: err.message,
    });
    policy = null;
  }

  if (policy) {
    if (policy.source === "default") {
      findings.push({
        level: "info",
        code: "default_policy",
        message: `No policy.json found in ${stateDir}; consider adding allowDomains/confirmDomains/blockApps and confirmMode="strict" for production use.`,
      });
    } else {
      ok.push(`Loaded policy: ${policy.source} (confirmMode=${policy.confirmMode}, strictTaint=${policy.strictTaint}).`);
    }
    if (policy.confirm === "off") {
      findings.push({
        level: "fail",
        code: "confirm_off",
        message: "High-risk action confirmation is disabled (confirm=off). Enable confirmMode='strict' or 'sensitive'.",
      });
    }
  }

  if (env.GUIHAND_ALLOW_LAN === "1") {
    findings.push({
      level: "warn",
      code: "lan_enabled",
      message: "GUIHAND_ALLOW_LAN=1 is enabled; Cockpit can open a private-LAN listener if launched with --lan.",
    });
  } else {
    ok.push("Cockpit LAN remote is disabled by default.");
  }

  if (env.GUIHAND_ALLOW_MOBILE_CONFIRM === "1") {
    findings.push({
      level: "warn",
      code: "mobile_confirm_enabled",
      message: "GUIHAND_ALLOW_MOBILE_CONFIRM=1 allows mobile sessions to approve high-risk actions.",
    });
  }

  const runtime = inspectRuntime({ platform });
  if (!runtime.nodeOk) {
    findings.push({
      level: "fail",
      code: "node_version_unsupported",
      message: runtime.hint,
    });
  } else {
    ok.push(`Node runtime: ${runtime.nodeVersion} (${runtime.platform}-${runtime.arch})`);
  }
  if (!runtime.koffiOk) {
    findings.push({
      level: "warn",
      code: "koffi_unavailable",
      message: runtime.hint,
    });
  } else {
    ok.push(`Native addon koffi loaded${runtime.koffiVersion ? ` (v${runtime.koffiVersion})` : ""}.`);
  }

  return {
    ok: !findings.some((f) => f.level === "fail"),
    stateDir,
    backend: store.backend,
    runtime,
    checksPassed: ok,
    findings,
  };
}

function rotateLocalTokens({ stateDir = defaultStateDir(), secretStore } = {}) {
  const store = secretStore || createSecretStore({ stateDir });
  const newBridgeToken = crypto.randomBytes(32).toString("base64url");
  const newIpcSecret = crypto.randomBytes(32).toString("base64url");
  const newIpcId = crypto.randomBytes(16).toString("hex");

  store.set("bridge_token", newBridgeToken);
  store.set("ipc_secret", newIpcSecret);
  writePrivateFileAtomic(path.join(stateDir, IPC_ID_FILE), newIpcId + "\n");
  const removedLegacy = safeUnlink(path.join(stateDir, LEGACY_TOKEN_FILE));

  return {
    ok: true,
    backend: store.backend,
    rotated: ["bridge_token", "ipc_secret", "ipc_id"],
    removedLegacyTokenFile: removedLegacy,
    note: "Reload the GuiHand Chrome extension (and re-run --install-native-host if using a custom path) to reconnect.",
  };
}

function revokeAllLocalState({
  stateDir = defaultStateDir(),
  secretStore,
  uninstallHost = true,
  platform = process.platform,
} = {}) {
  const store = secretStore || createSecretStore({ stateDir });
  const removedSecrets = [];
  for (const acct of ["bridge_token", "ipc_secret"]) {
    try {
      store.delete(acct);
      removedSecrets.push(acct);
    } catch {}
  }
  const removedFiles = [];
  for (const name of [LEGACY_TOKEN_FILE, IPC_ID_FILE, SECRETS_FILE, LAN_TLS_FILE]) {
    const p = path.join(stateDir, name);
    if (safeUnlink(p)) removedFiles.push(p);
  }
  let hostRemoved = [];
  if (uninstallHost) {
    try {
      hostRemoved = uninstallNativeHost({ stateDir, platform }).removed || [];
    } catch {}
  }
  return {
    ok: true,
    removedSecrets,
    removedFiles,
    removedNativeHost: hostRemoved,
  };
}

module.exports = {
  runSecurityDoctor,
  rotateLocalTokens,
  revokeAllLocalState,
};
