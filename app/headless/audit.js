// Local security audit log (hash-chained JSONL, owner-only permissions, size-rotated).
// Default: ~/.guihand/audit.log. GUIHAND_AUDIT=0 disables; GUIHAND_AUDIT=<path> relocates.
// Never stores typed/pasted text, prompts, page content, query strings or tokens.
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { ensurePrivateDir, assertNotSymlink, hardenWindowsAcl } = require("./fs-security");

const MAX_BYTES = 5 * 1024 * 1024;
const GENESIS_HASH = "0".repeat(64);
const REDACT_KEYS = new Set(["text", "prompt", "system", "confirm", "query"]);

function redactAuditText(value, max = 200) {
  let s = String(value || "")
    .replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{8,}|xox[baprs]-[A-Za-z0-9-]{8,})/giu, "[REDACTED]")
    .replace(/Bearer\s+\S+/giu, "Bearer [REDACTED]")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gu, "[REDACTED]")
    .replace(/(https?:\/\/[^\s?#]+)[?#][^\s"')]+/giu, "$1");
  return s.length > max ? s.slice(0, max) + "…" : s;
}

function redactUrl(url) {
  try {
    const u = new URL(String(url));
    if (u.protocol === "http:" || u.protocol === "https:") return `${u.origin}${u.pathname}`;
    return `${u.protocol}…`;
  } catch {
    return "<invalid-url>";
  }
}

function clip(value, max = 120) {
  const s = String(value);
  return s.length > max ? s.slice(0, max) + "…" : s;
}

function redactValue(key, value, parentAction) {
  if (value === null || value === undefined) return value;
  if (key === "url") return redactUrl(value);
  if (REDACT_KEYS.has(key)) {
    // Key chords and app aliases are not secret and are useful for forensics.
    if (key === "text" && (parentAction === "press" || parentAction === "open")) {
      return clip(value, 40);
    }
    if (key === "confirm") return value ? "<provided>" : value;
    return `<redacted:${String(value).length}>`;
  }
  if (key === "selector") {
    return clip(String(value).replace(/(=\s*["'])[^"']*(["'])/g, "$1<redacted>$2"), 120);
  }
  if (typeof value === "string") return clip(redactAuditText(value, 120), 120);
  if (Array.isArray(value)) return value.slice(0, 16).map((v) => redactValue("", v, parentAction));
  if (typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactValue(k, v, value.action);
    return out;
  }
  return value;
}

function redactArgs(args) {
  if (!args || typeof args !== "object") return {};
  return redactValue("", args, undefined);
}

function resolveAuditPath({ stateDir, env = process.env } = {}) {
  const v = env.GUIHAND_AUDIT;
  if (v === "0" || v === "false" || v === "off") return null;
  if (v && v !== "1" && v !== "true" && v !== "on") return v;
  return stateDir ? path.join(stateDir, "audit.log") : null;
}

function hashChainEntry(prevHash, payload) {
  return crypto
    .createHash("sha256")
    .update(`${prevHash}\n${JSON.stringify(payload)}`)
    .digest("hex");
}

function readLastHash(file) {
  try {
    assertNotSymlink(file);
    if (!fs.existsSync(file)) return GENESIS_HASH;
    const raw = fs.readFileSync(file, "utf8").trim();
    if (!raw) return GENESIS_HASH;
    const lastLine = raw.split(/\r?\n/).pop();
    const parsed = JSON.parse(lastLine);
    return typeof parsed?.hash === "string" && /^[0-9a-f]{64}$/.test(parsed.hash)
      ? parsed.hash
      : GENESIS_HASH;
  } catch {
    return GENESIS_HASH;
  }
}

function verifyAuditLog(file) {
  if (!file || !fs.existsSync(file)) {
    return { ok: true, count: 0, brokenAt: null, reason: null };
  }
  assertNotSymlink(file);
  const raw = fs.readFileSync(file, "utf8").trim();
  if (!raw) return { ok: true, count: 0, brokenAt: null, reason: null };
  const lines = raw.split(/\r?\n/);
  let expectedPrev = GENESIS_HASH;
  for (let i = 0; i < lines.length; i++) {
    let parsed;
    try {
      parsed = JSON.parse(lines[i]);
    } catch {
      return { ok: false, count: i, brokenAt: i + 1, reason: "invalid_json" };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, count: i, brokenAt: i + 1, reason: "invalid_entry" };
    }
    const { prevHash, hash, ...payload } = parsed;
    if (i > 0 && prevHash !== expectedPrev) {
      return { ok: false, count: i, brokenAt: i + 1, reason: "prev_hash_mismatch" };
    }
    const expectedHash = hashChainEntry(prevHash || GENESIS_HASH, payload);
    if (hash !== expectedHash) {
      return { ok: false, count: i, brokenAt: i + 1, reason: "hash_mismatch" };
    }
    expectedPrev = hash;
  }
  return { ok: true, count: lines.length, brokenAt: null, reason: null, headHash: expectedPrev };
}

function createAuditLog({ file, maxBytes = MAX_BYTES, now = () => new Date() } = {}) {
  if (!file) return { enabled: false, file: null, record() {} };
  let warned = false;
  let prevHash = null;
  let aclApplied = false;
  return {
    enabled: true,
    file,
    record(entry) {
      try {
        ensurePrivateDir(path.dirname(file));
        assertNotSymlink(file);
        if (prevHash === null) prevHash = readLastHash(file);
        try {
          if (fs.statSync(file).size >= maxBytes) {
            fs.rmSync(file + ".1", { force: true });
            fs.renameSync(file, file + ".1");
            aclApplied = false;
          }
        } catch {}
        const payload = { ts: now().toISOString(), ...entry };
        const hash = hashChainEntry(prevHash, payload);
        const line = JSON.stringify({ ...payload, prevHash, hash }) + "\n";
        const flags =
          fs.constants.O_WRONLY |
          fs.constants.O_CREAT |
          fs.constants.O_APPEND |
          (fs.constants.O_NOFOLLOW || 0);
        const fd = fs.openSync(file, flags, 0o600);
        try {
          fs.writeFileSync(fd, line, "utf8");
        } finally {
          fs.closeSync(fd);
        }
        if (!aclApplied) {
          hardenWindowsAcl(file, { isDir: false });
          aclApplied = true;
        }
        prevHash = hash;
      } catch (error) {
        if (!warned) {
          warned = true;
          process.stderr.write(`[guihand] audit log disabled: ${error.message}\n`);
        }
      }
    },
  };
}

module.exports = {
  GENESIS_HASH,
  redactArgs,
  redactUrl,
  redactAuditText,
  resolveAuditPath,
  verifyAuditLog,
  createAuditLog,
};
