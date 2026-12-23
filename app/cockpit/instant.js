// Safe whole-utterance instant command grammar & stop-word detector for Cockpit.
// Guarantees:
// - Strictly whole-utterance matching (no substring false positives).
// - Anti-tasky & negation guards so compound/negated phrases always fall back to the LLM.
// - Foreground browser context gating for browser-only shortcuts.
// - Execution still goes 100% through GuiHand's MCP tools + policy.json + audit.log.
const { LocalCommands, programs, folders } = require("../commands");

const BROWSER_PROCESS_RE =
  /^(?:chrome|msedge|edge|firefox|brave|arc|opera|chromium|vivaldi)(?:\.exe)?$/i;

const POLITE_LEAD_RE =
  /^(?:(?:请|麻烦|帮我|劳驾|嘿|嗨|喂|小手|guihand|hey|hi|ok|okay|please|could\s+you|can\s+you)[\s,，、]*)+/i;
const POLITE_TRAIL_RE =
  /(?:[\s,，、]*(?:吧|啊|呀|一下|谢谢|多谢|please|thanks|thank\s+you))+$/i;

const NEGATION_RE =
  /^(?:别|不要|不用|先别|切勿|千万别|暂不|不许|不能)|(?:^|\s)(?:don'?t|do\s+not|never)(?:\s|$)/i;

const TASKY_RE =
  /然后|接着|并且|以及|同时|顺便|如果|的话|之后|之前|因为|所以|但是|不过|并(?=[保关删发提交输点选打查])|[,;!?，；！？]|\b(?:and|then|into|onto|with|for|from|about|after|before|until|so|that|which|if|but)\b/i;

const STOP_PHRASES = new Set([
  // Chinese
  "停",
  "停止",
  "停下",
  "停下来",
  "别动",
  "暂停",
  "取消",
  "算了",
  "中止",
  "终止",
  "停止执行",
  "别执行了",
  "不要执行",
  // English
  "stop",
  "stop it",
  "stop now",
  "stop that",
  "cancel",
  "cancel that",
  "cancel it",
  "abort",
  "halt",
  "freeze",
  "never mind",
  "nevermind",
]);

function normalizeUtterance(raw) {
  let s = String(raw || "")
    .normalize("NFD")
    .replace(/\p{Mn}+/gu, "")
    .replace(/[’']/g, "'")
    .toLowerCase()
    .trim();
  // Strip outer punctuation, keep internal apostrophes/hyphens for English words.
  s = s.replace(/^[。！？，、；：,.!?;:\s]+|[。！？，、；：,.!?;:\s]+$/g, "");
  s = s.replace(/\s+/g, " ");
  return s;
}

function stripPolite(normalized) {
  let s = normalized;
  s = s.replace(POLITE_LEAD_RE, "").trim();
  s = s.replace(POLITE_TRAIL_RE, "").trim();
  s = s.replace(/^[。！？，、；：,.!?;:\s]+|[。！？，、；：,.!?;:\s]+$/g, "");
  return s.trim();
}

function isStopUtterance(raw) {
  const base = normalizeUtterance(raw);
  if (!base) return false;
  const cleaned = stripPolite(base).replace(/[,，、。！？.!?]+/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return false;
  if (STOP_PHRASES.has(cleaned)) return true;
  // Repeated stop word like "停 停" or "stop stop"
  const compactZh = cleaned.replace(/\s+/g, "");
  if (/^(?:停){2,3}$/.test(compactZh)) return true;
  const parts = cleaned.split(" ");
  if (parts.length >= 2 && parts.length <= 3 && parts.every((p) => p === parts[0])) {
    return STOP_PHRASES.has(parts[0]);
  }
  return false;
}

function isBrowserProcess(processName) {
  if (!processName) return false;
  return BROWSER_PROCESS_RE.test(String(processName).trim());
}

const BUILTIN_APP_MAP = {
  记事本: "notepad",
  notepad: "notepad",
  计算器: "calculator",
  calculator: "calculator",
  calc: "calculator",
  浏览器: "chrome",
  chrome: "chrome",
  "google chrome": "chrome",
  browser: "browser",
  文件管理器: "files",
  资源管理器: "files",
  files: "files",
  explorer: "files",
  设置: "settings",
  系统设置: "settings",
  settings: "settings",
};

const NUM_ZH = {
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
  十: 10,
};

function parseSmallCount(raw) {
  if (!raw) return null;
  const t = String(raw).trim();
  if (Object.hasOwn(NUM_ZH, t)) return NUM_ZH[t];
  const n = Number(t);
  if (Number.isInteger(n) && n >= 1 && n <= 10) return n;
  return null;
}

const REPEAT_WINDOW_MS = 15_000;
const SCROLL_NOTCH_DY = 240;

function matchInstantCommand(
  raw,
  {
    foregroundProcess = "",
    isBrowserActive = undefined,
    lastScroll = null,
    now = Date.now(),
    platform = process.platform,
  } = {},
) {
  const rawStr = String(raw || "").trim();
  if (!rawStr || rawStr.length > 48) return null;
  if (isStopUtterance(rawStr)) {
    return { kind: "stop", label: "停止执行" };
  }

  const normalized = normalizeUtterance(rawStr);
  if (!normalized) return null;
  if (NEGATION_RE.test(normalized) || TASKY_RE.test(rawStr)) return null;

  const s = stripPolite(normalized);
  if (!s || NEGATION_RE.test(s) || TASKY_RE.test(s)) return null;

  const browserOn =
    isBrowserActive !== undefined
      ? Boolean(isBrowserActive)
      : isBrowserProcess(foregroundProcess);
  const mod = platform === "darwin" ? "cmd" : "ctrl";

  // 1. Repeat last scroll within 15s (or next page default)
  if (/^(?:再来一次|继续|再滑一点|再滚动一点|再往下|继续往下|again|a little more|one more)$/.test(s)) {
    if (lastScroll && now - lastScroll.at <= REPEAT_WINDOW_MS) {
      return {
        kind: "desktop_act",
        label: "继续滚动",
        steps: [{ action: "scroll", dy: lastScroll.dy }],
        scrollDy: lastScroll.dy,
      };
    }
    if (/^(?:再往下|继续往下)$/.test(s)) {
      const dy = SCROLL_NOTCH_DY * 2;
      return {
        kind: "desktop_act",
        label: "向下滚动",
        steps: [{ action: "scroll", dy }],
        scrollDy: dy,
      };
    }
    return null;
  }
  if (/^(?:再往上|继续往上)$/.test(s)) {
    const dy = -SCROLL_NOTCH_DY * 2;
    return {
      kind: "desktop_act",
      label: "向上滚动",
      steps: [{ action: "scroll", dy }],
      scrollDy: dy,
    };
  }
  if (/^(?:再翻一页|再来一页|another page|one more page)$/.test(s)) {
    const key =
      lastScroll && now - lastScroll.at <= REPEAT_WINDOW_MS && lastScroll.dy < 0
        ? "pageup"
        : "pagedown";
    return {
      kind: "desktop_act",
      label: key === "pageup" ? "向上翻页" : "向下翻页",
      steps: [{ action: "press", text: key }],
      scrollDy: key === "pageup" ? -600 : 600,
    };
  }

  // 2. Page scroll (safe universal keys across desktop & browsers)
  if (/^(?:下一页|翻页|下翻页|下翻一页|往下翻页|往下翻一页|向下翻页|向下翻一页|page\s+down)$/.test(s)) {
    return {
      kind: "desktop_act",
      label: "向下翻页",
      steps: [{ action: "press", text: "pagedown" }],
      scrollDy: 600,
    };
  }
  if (/^(?:上一页|上翻页|上翻一页|往上翻页|往上翻一页|向上翻页|向上翻一页|page\s+up)$/.test(s)) {
    return {
      kind: "desktop_act",
      label: "向上翻页",
      steps: [{ action: "press", text: "pageup" }],
      scrollDy: -600,
    };
  }

  // 3. Directional wheel scroll
  const zhScroll =
    /^(?:往|向)?([上下])(?:滑|划|滚|滚动)(?:(\d{1,2}|[一二两三四五六七八九十])(?:次|下|格|行)|一点|一点点|一些|很多)?$/.exec(
      s,
    );
  if (zhScroll) {
    const dir = zhScroll[1] === "上" ? -1 : 1;
    const count = parseSmallCount(zhScroll[2]);
    let mult = 2;
    if (count !== null) mult = count;
    else if (/一点/.test(s)) mult = 1;
    else if (/很多/.test(s)) mult = 5;
    const dy = dir * Math.min(2000, mult * SCROLL_NOTCH_DY);
    return {
      kind: "desktop_act",
      label: dir < 0 ? "向上滚动" : "向下滚动",
      steps: [{ action: "scroll", dy }],
      scrollDy: dy,
    };
  }
  const enScroll = /^scroll\s+(up|down)(?:\s+(?:by\s+)?(\d{1,2})(?:\s+(?:times|notches|steps|lines))?)?$/.exec(s);
  if (enScroll) {
    const dir = enScroll[1] === "up" ? -1 : 1;
    const mult = enScroll[2] ? Math.min(10, Number(enScroll[2])) : 2;
    const dy = dir * Math.min(2000, mult * SCROLL_NOTCH_DY);
    return {
      kind: "desktop_act",
      label: dir < 0 ? "Scroll up" : "Scroll down",
      steps: [{ action: "scroll", dy }],
      scrollDy: dy,
    };
  }

  // 4. Browser-only safe shortcuts (strictly gated on browser foreground!)
  if (browserOn) {
    if (/^(?:刷新|刷新页面|刷新网页|重新加载|重新载入|reload|refresh|reload page|refresh page)$/.test(s)) {
      return {
        kind: "desktop_act",
        label: "刷新页面",
        steps: [{ action: "press", text: `${mod}+r` }],
      };
    }
    if (/^(?:返回|后退|退回|go\s+back|back)$/.test(s)) {
      return {
        kind: "desktop_act",
        label: "页面后退",
        steps: [{ action: "press", text: platform === "darwin" ? "cmd+[" : "alt+left" }],
      };
    }
    if (/^(?:前进|go\s+forward)$/.test(s)) {
      return {
        kind: "desktop_act",
        label: "页面前进",
        steps: [{ action: "press", text: platform === "darwin" ? "cmd+]" : "alt+right" }],
      };
    }
    if (/^(?:新建标签|新建标签页|新开标签|新开标签页|new\s+tab)$/.test(s)) {
      return {
        kind: "desktop_act",
        label: "新建标签页",
        steps: [{ action: "press", text: `${mod}+t` }],
      };
    }
    if (/^(?:下一个标签|下一个标签页|切换下一个标签|切换下个标签|下个标签页?|next\s+tab)$/.test(s)) {
      return {
        kind: "desktop_act",
        label: "下一个标签页",
        steps: [{ action: "press", text: "ctrl+tab" }],
      };
    }
    if (/^(?:上一个标签|上一个标签页|切换上一个标签|切换上个标签|上个标签页?|prev(?:ious)?\s+tab)$/.test(s)) {
      return {
        kind: "desktop_act",
        label: "上一个标签页",
        steps: [{ action: "press", text: "ctrl+shift+tab" }],
      };
    }
    if (/^(?:页内查找|查找本页|页面查找|打开查找|打开查找栏|find|find\s+on\s+page|open\s+find\s+bar)$/.test(s)) {
      return {
        kind: "desktop_act",
        label: "页内查找",
        steps: [{ action: "press", text: `${mod}+f` }],
      };
    }
  }

  // 5. Universal safe reversible shortcuts
  if (/^(?:放大|放大一点|zoom\s+in)$/.test(s)) {
    return {
      kind: "desktop_act",
      label: "放大",
      steps: [{ action: "press", text: `${mod}+=` }],
    };
  }
  if (/^(?:缩小|缩小一点|zoom\s+out)$/.test(s)) {
    return {
      kind: "desktop_act",
      label: "缩小",
      steps: [{ action: "press", text: `${mod}+-` }],
    };
  }
  if (/^(?:撤销|撤回|撤回一步|撤销一步|undo)$/.test(s)) {
    return {
      kind: "desktop_act",
      label: "撤销",
      steps: [{ action: "press", text: `${mod}+z` }],
    };
  }

  // 6. Open built-in safe apps (focus existing first -> launch if absent)
  const zhOpen = /^(?:打开|开启|启动)(.+?)(?:应用|程序|软件)?$/.exec(s);
  if (zhOpen) {
    const appKey = zhOpen[1].trim().toLowerCase();
    if (Object.hasOwn(BUILTIN_APP_MAP, appKey)) {
      const target = BUILTIN_APP_MAP[appKey];
      return {
        kind: "launch_app",
        label: `打开 ${target}`,
        query: target,
      };
    }
  }
  const enOpen = /^open\s+(?:the\s+|my\s+)?([a-z ]+?)(?:\s+app)?$/.exec(s);
  if (enOpen) {
    const appKey = enOpen[1].trim().toLowerCase();
    const mapped = BUILTIN_APP_MAP[appKey];
    if (mapped) {
      return { kind: "launch_app", label: `Open ${mapped}`, query: mapped };
    }
    if (Object.hasOwn(programs, appKey) || folders.includes(appKey)) {
      return { kind: "launch_app", label: `Open ${appKey}`, query: appKey };
    }
  }

  // 7. Reuse GuiHand's existing LocalCommands strictly for safe, reversible navigation keys.
  const SAFE_INSTANT_KEYS = new Set([
    "up",
    "down",
    "left",
    "right",
    "pageup",
    "pagedown",
    "home",
    "end",
    "space",
    "escape",
  ]);
  const lc = new LocalCommands();
  const fallback = lc.match(rawStr, "zh");
  if (
    fallback &&
    fallback.action === "press" &&
    SAFE_INSTANT_KEYS.has(String(fallback.text || "").toLowerCase())
  ) {
    return {
      kind: "desktop_act",
      label: `按键 ${fallback.text}`,
      steps: [fallback],
    };
  }

  return null;
}

module.exports = {
  isStopUtterance,
  isBrowserProcess,
  matchInstantCommand,
};
