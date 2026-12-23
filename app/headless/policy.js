// Local safety policy: URL / app scope rules and high-risk action detection.
//
// Policy file: ~/.guihand/policy.json (override with GUIHAND_POLICY=<path>).
// {
//   "confirm": "sensitive",            // "sensitive" (default) | "off"
//   "browser": {
//     "allowDomains": [],              // non-empty => only these domains (and subdomains)
//     "blockDomains": [],              // always refused
//     "confirmDomains": []             // any action on these domains needs confirmation
//   },
//   "desktop": {
//     "allowApps": [],                 // non-empty => desktop_act must lock window= to one of these
//     "blockApps": []                  // refused for focus/launch/open/window
//   },
//   "limits": {
//     "maxActions": 0,                 // 0 = unlimited; >0 caps mutating tool calls per session
//     "maxActionsPerMinute": 60        // 0 = unlimited; >0 caps mutating tool calls per rolling 60s
//   }
// }
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const ALLOWED_URL_SCHEMES = new Set(["http:", "https:"]);
const SENSITIVE_FIELD_RE =
  /pass(word|wd)?|pwd|passcode|card.?num|cc-?num|credit|cvv|cvc|security.?code|secret|api[ _-]?key|private[ _-]?key|access[ _-]?token|auth[ _-]?token|refresh[ _-]?token|client[ _-]?secret|\bbearer\b|otp|one.?time|2fa|totp|ssn|\bpin\b|\bsk-[a-z0-9_-]{8,}|\bgh[pousr]_[a-z0-9]{8,}|\bxox[baprs]-|密码|口令|密钥|私钥|卡号|验证码|安全码|身份证|助记词|恢复码/i;
const PASSWORD_MANAGER_RE =
  /1password|bitwarden|keepass|lastpass|dashlane|enpass|nordpass|roboform|keychain|credential|keeper|proton ?pass|authy|yubico|veracrypt|logonui|credentialuibroker/i;
const HIGH_RISK_WORDS_RE =
  /\b(pay|payment|checkout|purchase|buy now|place order|transfer|withdraw|delete|remove account|destroy|wipe|format|uninstall|send|submit order|confirm order)\b|付款|支付|结算|购买|下单|转账|提现|删除|注销|清空|卸载|格式化|发送|确认订单/i;
const DANGEROUS_CHORDS = new Set([
  "alt+f4",
  "shift+delete",
  "shift+del",
  "ctrl+shift+delete",
  "ctrl+shift+del",
  "ctrl+alt+delete",
  "ctrl+alt+del",
  "win+r",
  "meta+r",
  "win+l",
  "cmd+q",
  "cmd+option+esc",
  "cmd+backspace",
  "cmd+delete",
]);
const DANGEROUS_APPS_RE =
  /^(cmd|cmd\.exe|powershell|powershell_ise|pwsh|terminal|windows ?terminal|wt|conhost|wsl|regedit|bash|zsh|sh|mshta|wscript|cscript|rundll32|regsvr32|certutil|bitsadmin|msiexec|schtasks|psexec|python3?|node|osascript)$/i;

const INVISIBLE_FORMAT_RE =
  /[\p{Cf}\u00ad\u034f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/gu;

function normalizeForRiskMatch(text) {
  return String(text || "")
    .normalize("NFKC")
    .replace(INVISIBLE_FORMAT_RE, "");
}

function isSensitiveWindow(win) {
  if (!win || typeof win !== "object") return false;
  return (
    PASSWORD_MANAGER_RE.test(normalizeForRiskMatch(win.process)) ||
    SENSITIVE_FIELD_RE.test(normalizeForRiskMatch(win.title))
  );
}

const DEFAULT_MAX_ACTIONS_PER_MINUTE = 60;

function nonNegInt(value, fallback = 0) {
  if (value === undefined || value === null || value === "") return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.trunc(n);
}

function defaultPolicy() {
  return {
    confirm: "sensitive",
    confirmMode: "sensitive",
    strictTaint: false,
    browser: { allowDomains: [], blockDomains: [], confirmDomains: [] },
    desktop: { allowApps: [], blockApps: [] },
    limits: { maxActions: 0, maxActionsPerMinute: DEFAULT_MAX_ACTIONS_PER_MINUTE },
    source: "default",
  };
}

function strList(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((v) => typeof v === "string")
    .map((v) => v.trim().toLowerCase())
    .filter(Boolean);
}

function normalizePolicy(raw, source = "inline") {
  const base = defaultPolicy();
  if (!raw || typeof raw !== "object") return base;
  const browser = raw.browser && typeof raw.browser === "object" ? raw.browser : {};
  const desktop = raw.desktop && typeof raw.desktop === "object" ? raw.desktop : {};
  const limits = raw.limits && typeof raw.limits === "object" ? raw.limits : {};
  const confirmMode = raw.confirmMode === "strict" ? "strict" : "sensitive";
  return {
    confirm: confirmMode === "strict" ? "sensitive" : raw.confirm === "off" ? "off" : "sensitive",
    confirmMode,
    strictTaint: Boolean(raw.strictTaint === true || confirmMode === "strict"),
    browser: {
      allowDomains: strList(browser.allowDomains),
      blockDomains: strList(browser.blockDomains),
      confirmDomains: strList(browser.confirmDomains),
    },
    desktop: {
      allowApps: strList(desktop.allowApps),
      blockApps: strList(desktop.blockApps),
    },
    limits: {
      maxActions: nonNegInt(limits.maxActions, 0),
      maxActionsPerMinute: nonNegInt(limits.maxActionsPerMinute, DEFAULT_MAX_ACTIONS_PER_MINUTE),
    },
    source,
  };
}

function loadPolicy({ stateDir, env = process.env } = {}) {
  const file =
    env.GUIHAND_POLICY ||
    (stateDir ? path.join(stateDir, "policy.json") : null);
  let policy = defaultPolicy();
  if (file) {
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8"));
      policy = normalizePolicy(raw, file);
    } catch (error) {
      if (error.code !== "ENOENT") {
        // A broken policy must fail closed rather than silently allowing everything.
        throw Error(`Invalid GuiHand policy file ${file}: ${error.message}`);
      }
    }
  }
  if (env.GUIHAND_CONFIRM === "off" && policy.confirmMode !== "strict") policy.confirm = "off";
  if (env.GUIHAND_CONFIRM_MODE === "strict") {
    policy.confirmMode = "strict";
    policy.confirm = "sensitive";
    policy.strictTaint = true;
  }
  if (env.GUIHAND_STRICT_TAINT === "1" || env.GUIHAND_STRICT_TAINT === "true") {
    policy.strictTaint = true;
  }
  if (env.GUIHAND_MAX_ACTIONS !== undefined && env.GUIHAND_MAX_ACTIONS !== "") {
    policy.limits.maxActions = nonNegInt(env.GUIHAND_MAX_ACTIONS, policy.limits.maxActions);
  }
  if (env.GUIHAND_MAX_ACTIONS_PER_MINUTE !== undefined && env.GUIHAND_MAX_ACTIONS_PER_MINUTE !== "") {
    policy.limits.maxActionsPerMinute = nonNegInt(
      env.GUIHAND_MAX_ACTIONS_PER_MINUTE,
      policy.limits.maxActionsPerMinute,
    );
  }
  return policy;
}

function domainMatches(host, pattern) {
  const h = String(host || "").toLowerCase().replace(/\.$/, "");
  const p = String(pattern || "").toLowerCase().replace(/^\*\./, "").replace(/\.$/, "");
  if (!h || !p) return false;
  return h === p || h.endsWith("." + p);
}

function parseUrl(url) {
  try {
    return new URL(String(url));
  } catch {
    return null;
  }
}

// Returns { allowed, reason, confirm } for a URL the agent wants to open or act on.
function checkUrl(policy, url, { allowEmpty = true } = {}) {
  if (url === "about:blank") {
    return { allowed: true };
  }
  if (url === undefined || url === null || url === "") {
    if (allowEmpty) return { allowed: true };
    return { allowed: false, reason: "Tab URL is empty or unreadable; cannot verify against GuiHand policy." };
  }
  const parsed = parseUrl(url);
  if (!parsed) return { allowed: false, reason: `Invalid URL "${url}".` };
  if (!ALLOWED_URL_SCHEMES.has(parsed.protocol)) {
    return {
      allowed: false,
      reason: `URL scheme "${parsed.protocol}" is not allowed (only http/https).`,
    };
  }
  const host = parsed.hostname;
  const { allowDomains, blockDomains, confirmDomains } = policy.browser;
  if (blockDomains.some((d) => domainMatches(host, d))) {
    return { allowed: false, reason: `Domain "${host}" is blocked by GuiHand policy.` };
  }
  if (allowDomains.length && !allowDomains.some((d) => domainMatches(host, d))) {
    return {
      allowed: false,
      reason: `Domain "${host}" is not in the GuiHand policy allowDomains list.`,
    };
  }
  if (confirmDomains.some((d) => domainMatches(host, d))) {
    return { allowed: true, confirm: `acting on protected domain "${host}"` };
  }
  return { allowed: true };
}

function appMatches(name, pattern, { strict = false } = {}) {
  const n = String(name || "").trim().toLowerCase();
  const p = String(pattern || "").trim().toLowerCase();
  if (!n || !p) return false;
  if (n === p) return true;
  const base = n.split(/[\\/]/).pop() || n;
  const stem = base.replace(/\.exe$/i, "");
  if (base === p || stem === p) return true;
  if (strict) return false;
  return n.includes(p);
}

function checkApp(policy, name) {
  const { allowApps, blockApps } = policy.desktop;
  if (blockApps.some((p) => appMatches(name, p))) {
    return { allowed: false, reason: `App "${name}" is blocked by GuiHand policy.` };
  }
  if (allowApps.length && !allowApps.some((p) => appMatches(name, p, { strict: true }))) {
    return {
      allowed: false,
      reason: `App "${name}" is not in the GuiHand policy allowApps list.`,
    };
  }
  return { allowed: true };
}

function needsDomainChecks(policy) {
  const b = policy.browser;
  return b.allowDomains.length > 0 || b.blockDomains.length > 0 || b.confirmDomains.length > 0;
}

const MODIFIER_ORDER = { ctrl: 0, alt: 1, shift: 2, win: 3, cmd: 4 };

function normalizeChord(text) {
  const parts = normalizeForRiskMatch(text)
    .toLowerCase()
    .replace(/\s+/g, "")
    .split("+")
    .filter(Boolean)
    .map((p) => {
      if (p === "control") return "ctrl";
      if (p === "command") return "cmd";
      if (p === "windows" || p === "super" || p === "meta") return "win";
      if (p === "option") return "alt";
      return p;
    });
  if (parts.length <= 1) return parts[0] || "";
  const key = parts[parts.length - 1];
  const mods = [...new Set(parts.slice(0, -1))].sort(
    (a, b) => (MODIFIER_ORDER[a] ?? 99) - (MODIFIER_ORDER[b] ?? 99) || a.localeCompare(b),
  );
  return [...mods, key].join("+");
}

const CANONICAL_DANGEROUS_CHORDS = new Set(
  [...DANGEROUS_CHORDS].map((chord) => normalizeChord(chord)),
);

const BROWSER_DANGEROUS_CHORDS = new Set([
  "ctrl+w",
  "ctrl+q",
  "ctrl+l",
  "ctrl+n",
  "ctrl+t",
  "ctrl+shift+i",
  "ctrl+shift+j",
  "ctrl+shift+c",
  "cmd+w",
  "cmd+l",
  "cmd+n",
  "cmd+t",
  "cmd+option+i",
  "cmd+option+j",
  "f12",
]);

function isDangerousBrowserKey(key) {
  const norm = normalizeChord(key);
  if (!norm) return false;
  return CANONICAL_DANGEROUS_CHORDS.has(norm) || BROWSER_DANGEROUS_CHORDS.has(norm);
}

// Risk reasons (strings) for a list of sanitized browser steps.
function browserStepRisks(steps) {
  const reasons = [];
  for (const step of steps) {
    const sel = String(step.selector || "");
    const selNorm = normalizeForRiskMatch(sel);
    if (step.action === "type" && SENSITIVE_FIELD_RE.test(selNorm)) {
      reasons.push(`typing into a sensitive field (${sel.slice(0, 80)})`);
    }
    if (step.action === "click") {
      const label = `${sel} ${step.text || ""}`;
      if (HIGH_RISK_WORDS_RE.test(normalizeForRiskMatch(label))) {
        reasons.push(`clicking a high-risk control (${label.trim().slice(0, 80)})`);
      }
    }
    if (step.action === "keypress") {
      const key = String(step.key || "");
      if (isDangerousBrowserKey(key)) {
        reasons.push(`pressing dangerous browser shortcut "${key}"`);
      } else if (normalizeChord(key) === "enter") {
        const label = `${sel} ${step.text || ""}`;
        const labelNorm = normalizeForRiskMatch(label);
        if (HIGH_RISK_WORDS_RE.test(labelNorm) || SENSITIVE_FIELD_RE.test(labelNorm)) {
          reasons.push(`pressing Enter on a high-risk/sensitive control (${label.trim().slice(0, 80)})`);
        }
      }
    }
  }
  return reasons;
}

function desktopStepRisks(steps) {
  const reasons = [];
  for (const step of steps) {
    if (step.action === "press" && CANONICAL_DANGEROUS_CHORDS.has(normalizeChord(step.text))) {
      reasons.push(`pressing dangerous key chord "${step.text}"`);
    }
    if (step.action === "open" && isDangerousAppName(step.text)) {
      reasons.push(`opening a shell/system tool "${step.text}"`);
    }
  }
  return reasons;
}

function controlRisk(name) {
  return HIGH_RISK_WORDS_RE.test(normalizeForRiskMatch(name))
    ? `activating high-risk control "${String(name).slice(0, 80)}"`
    : null;
}

function extractExecutableToken(raw) {
  const s = normalizeForRiskMatch(raw).trim();
  if (!s) return "";
  if (s.startsWith('"')) {
    const end = s.indexOf('"', 1);
    return end > 1 ? s.slice(1, end) : s.slice(1);
  }
  if (s.startsWith("'")) {
    const end = s.indexOf("'", 1);
    return end > 1 ? s.slice(1, end) : s.slice(1);
  }
  return s.split(/\s+/)[0] || "";
}

function isDangerousAppName(name) {
  const s = normalizeForRiskMatch(name).trim();
  if (!s) return false;
  const token = extractExecutableToken(s);
  const base = token.split(/[\\/]/).pop() || token;
  const stem = base.replace(/\.exe$/i, "");
  return (
    DANGEROUS_APPS_RE.test(s) ||
    DANGEROUS_APPS_RE.test(base) ||
    DANGEROUS_APPS_RE.test(stem)
  );
}

function appLaunchRisk(query) {
  return isDangerousAppName(query)
    ? `launching a shell/system tool "${query}"`
    : null;
}

function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  const keys = Object.keys(value).sort();
  return (
    "{" +
    keys
      .filter((k) => value[k] !== undefined)
      .map((k) => JSON.stringify(k) + ":" + canonicalJson(value[k]))
      .join(",") +
    "}"
  );
}

// Single-use confirmation tokens bound to the exact tool call.
function createConfirmations({
  ttlMs = 5 * 60_000,
  maxPending = 256,
  now = () => Date.now(),
} = {}) {
  const tokens = new Map();
  const fingerprint = (tool, params) => {
    const { confirm: _ignored, ...rest } = params || {};
    return crypto
      .createHash("sha256")
      .update(tool + "\0" + canonicalJson(rest))
      .digest("hex");
  };
  const prune = () => {
    const t = now();
    for (const [k, v] of tokens) if (v.expires <= t) tokens.delete(k);
    while (tokens.size >= maxPending) {
      const oldest = tokens.keys().next().value;
      if (oldest === undefined) break;
      tokens.delete(oldest);
    }
  };
  return {
    issue(tool, params) {
      prune();
      const token = crypto.randomBytes(16).toString("hex");
      tokens.set(token, { fp: fingerprint(tool, params), expires: now() + ttlMs });
      return token;
    },
    consume(tool, params, token) {
      prune();
      if (typeof token !== "string" || !tokens.has(token)) return false;
      const entry = tokens.get(token);
      tokens.delete(token);
      return entry.fp === fingerprint(tool, params);
    },
  };
}

// Per-session action budget & rolling-window rate guard against runaway loops.
function createActionBudget(
  limits = {},
  { windowMs = 60_000, now = () => Date.now() } = {},
) {
  const maxActions = nonNegInt(limits.maxActions, 0);
  const maxActionsPerMinute = nonNegInt(limits.maxActionsPerMinute, 0);
  let total = 0;
  const recent = [];
  const prune = (t) => {
    const cutoff = t - windowMs;
    while (recent.length && recent[0] <= cutoff) recent.shift();
  };
  return {
    enabled: maxActions > 0 || maxActionsPerMinute > 0,
    check() {
      const t = now();
      prune(t);
      if (maxActions > 0 && total >= maxActions) {
        return {
          allowed: false,
          reason: `Session action budget reached (${total}/${maxActions}). Increase limits.maxActions in ~/.guihand/policy.json or restart the session.`,
        };
      }
      if (maxActionsPerMinute > 0 && recent.length >= maxActionsPerMinute) {
        return {
          allowed: false,
          reason: `Action rate limit reached (${recent.length}/${maxActionsPerMinute} per minute). Pause before retrying or adjust limits.maxActionsPerMinute in ~/.guihand/policy.json.`,
        };
      }
      return { allowed: true };
    },
    consume() {
      const t = now();
      prune(t);
      total++;
      recent.push(t);
    },
    stats() {
      prune(now());
      return {
        used: total,
        recentPerMinute: recent.length,
        maxActions,
        maxActionsPerMinute,
      };
    },
  };
}

module.exports = {
  defaultPolicy,
  normalizePolicy,
  loadPolicy,
  domainMatches,
  checkUrl,
  checkApp,
  needsDomainChecks,
  browserStepRisks,
  isDangerousBrowserKey,
  desktopStepRisks,
  controlRisk,
  isDangerousAppName,
  appLaunchRisk,
  createConfirmations,
  createActionBudget,
  DEFAULT_MAX_ACTIONS_PER_MINUTE,
  SENSITIVE_FIELD_RE,
  PASSWORD_MANAGER_RE,
  DANGEROUS_APPS_RE,
  HIGH_RISK_WORDS_RE,
  INVISIBLE_FORMAT_RE,
  isSensitiveWindow,
};
