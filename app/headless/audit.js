// Local security audit log (JSONL, owner-only permissions, size-rotated).
// Default: ~/.guihand/audit.log. GUIHAND_AUDIT=0 disables; GUIHAND_AUDIT=<path> relocates.
// Never stores typed/pasted text, prompts, page content, query strings or tokens.
const fs = require("node:fs");
const path = require("node:path");

const MAX_BYTES = 5 * 1024 * 1024;
const REDACT_KEYS = new Set(["text", "prompt", "system", "confirm"]);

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
  if (typeof value === "string") return clip(value);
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

function createAuditLog({ file, maxBytes = MAX_BYTES, now = () => new Date() } = {}) {
  if (!file) return { enabled: false, file: null, record() {} };
  let warned = false;
  return {
    enabled: true,
    file,
    record(entry) {
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        try {
          if (fs.statSync(file).size >= maxBytes) {
            fs.rmSync(file + ".1", { force: true });
            fs.renameSync(file, file + ".1");
          }
        } catch {}
        const line = JSON.stringify({ ts: now().toISOString(), ...entry }) + "\n";
        fs.appendFileSync(file, line, { mode: 0o600 });
      } catch (error) {
        if (!warned) {
          warned = true;
          process.stderr.write(`[guihand] audit log disabled: ${error.message}\n`);
        }
      }
    },
  };
}

module.exports = { redactArgs, redactUrl, resolveAuditPath, createAuditLog };
