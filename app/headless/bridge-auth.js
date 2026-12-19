// Local bridge access control: pairing token, Host allow-list (anti DNS
// rebinding) and Origin allow-list (blocks arbitrary web pages).
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { defaultStateDir } = require("../gateway/config");
const { createSecretStore } = require("../gateway/keychain");
const { EXTENSION_ID } = require("../native/protocol");

const TOKEN_FILE = "bridge-token";
const BRIDGE_TOKEN_ACCOUNT = "bridge_token";
const IPC_SECRET_ACCOUNT = "ipc_secret";
const TOKEN_RE = /^[A-Za-z0-9_-]{32,128}$/;

function bridgeTokenPath(stateDir = defaultStateDir()) {
  return path.join(stateDir, TOKEN_FILE);
}

function readLegacyTokenFile(stateDir) {
  try {
    const value = fs.readFileSync(bridgeTokenPath(stateDir), "utf8").trim();
    return TOKEN_RE.test(value) ? value : null;
  } catch {
    return null;
  }
}

function readBridgeToken(stateDir = defaultStateDir(), { secretStore } = {}) {
  const store = secretStore || createSecretStore({ stateDir });
  const stored = store.get(BRIDGE_TOKEN_ACCOUNT);
  if (stored && TOKEN_RE.test(stored.trim())) return stored.trim();
  return readLegacyTokenFile(stateDir);
}

function loadOrCreateSecret(account, envName, stateDir = defaultStateDir(), { secretStore, legacyFile = false } = {}) {
  const envVal = envName ? String(process.env[envName] || "").trim() : "";
  if (TOKEN_RE.test(envVal)) return envVal;

  const store = secretStore || createSecretStore({ stateDir });
  const existing = store.get(account);
  if (existing && TOKEN_RE.test(existing.trim())) {
    if (legacyFile && store.backend !== "file-0600") {
      try {
        fs.unlinkSync(bridgeTokenPath(stateDir));
      } catch {}
    }
    return existing.trim();
  }

  if (legacyFile) {
    const fromDisk = readLegacyTokenFile(stateDir);
    if (fromDisk) {
      store.set(account, fromDisk);
      if (store.backend !== "file-0600") {
        try {
          fs.unlinkSync(bridgeTokenPath(stateDir));
        } catch {}
      }
      return fromDisk;
    }
  }

  const generated = crypto.randomBytes(32).toString("base64url");
  store.set(account, generated);
  return generated;
}

// Returns the persistent pairing token, stored in OS Keychain when available.
function loadOrCreateBridgeToken(stateDir = defaultStateDir(), options = {}) {
  return loadOrCreateSecret(BRIDGE_TOKEN_ACCOUNT, "GUIHAND_BRIDGE_TOKEN", stateDir, {
    ...options,
    legacyFile: true,
  });
}

// Returns the per-user IPC secret shared between the MCP server and the
// Chrome-spawned Native Messaging host over Named Pipe / Unix Domain Socket.
function loadOrCreateIpcSecret(stateDir = defaultStateDir(), options = {}) {
  return loadOrCreateSecret(IPC_SECRET_ACCOUNT, "GUIHAND_IPC_SECRET", stateDir, options);
}

function tokensEqual(expected, provided) {
  if (typeof expected !== "string" || typeof provided !== "string") return false;
  const a = crypto.createHash("sha256").update(expected).digest();
  const b = crypto.createHash("sha256").update(provided).digest();
  return crypto.timingSafeEqual(a, b) && expected.length === provided.length;
}

function bearerToken(req) {
  const header = req.headers?.authorization;
  if (typeof header !== "string") return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match ? match[1] : null;
}

// Only loopback host names bound to our own port are accepted. Anything else
// (e.g. attacker.example resolving to 127.0.0.1) is a DNS-rebinding attempt.
function isAllowedHost(hostHeader, port) {
  if (typeof hostHeader !== "string" || !hostHeader) return false;
  const value = hostHeader.trim().toLowerCase();
  const allowed = new Set([
    `127.0.0.1:${port}`,
    `localhost:${port}`,
    `[::1]:${port}`,
  ]);
  if (Number(port) === 80) {
    allowed.add("127.0.0.1");
    allowed.add("localhost");
    allowed.add("[::1]");
  }
  return allowed.has(value);
}

// The official extension ID (pinned via manifest "key") is always allowed;
// GUIHAND_EXTENSION_IDS adds extra IDs (e.g. forks or Web Store builds).
function allowedExtensionIds() {
  const extra = String(process.env.GUIHAND_EXTENSION_IDS || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return [EXTENSION_ID, ...extra];
}

// Returns "none" (non-browser local client), "extension" (allowed Chrome
// extension) or "forbidden" (any web page or unknown extension).
function classifyOrigin(origin) {
  if (origin === undefined || origin === null || origin === "") return "none";
  const match = /^chrome-extension:\/\/([a-p]{32})$/i.exec(String(origin).trim());
  if (!match) return "forbidden";
  const ids = allowedExtensionIds();
  if (!ids.includes(match[1].toLowerCase())) return "forbidden";
  return "extension";
}

module.exports = {
  bridgeTokenPath,
  readBridgeToken,
  loadOrCreateBridgeToken,
  loadOrCreateIpcSecret,
  tokensEqual,
  bearerToken,
  isAllowedHost,
  classifyOrigin,
};
