// ==========================================
// GuiHand Background Service Worker
// (CDP 物理级操控 + CDP 原生截屏缩放 + 标签组隔离并发底座)
// ==========================================

// 点击插件图标时打开侧边栏
if (chrome.sidePanel && typeof chrome.sidePanel.setPanelBehavior === 'function') {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true })
    .catch((err) => console.error('设置侧边栏行为失败:', err));
}

// --------------------------------------------------------------------------
// 1. CDP (Chrome DevTools Protocol) 物理级模拟点击与贝塞尔轨迹内核
// --------------------------------------------------------------------------

// 存储已挂载调试器的 Tab 缓存集合、并发挂载锁与空闲自动卸载定时器
const attachedTabs = new Set();
const cdpAttachPromises = new Map();
const cdpActiveOps = new Map();
const cdpIdleTimers = new Map();
const cdpFocusRefs = new Map();
const tabWaiters = new Map(); // tabId -> Set<{ onNetActivity?: () => void, onCancel?: (reason: string) => void }>
const CDP_IDLE_DETACH_MS = 18_000;
const CDP_DIAG_IDLE_DETACH_MS = 60_000;
const AX_SNAPSHOT_TTL_MS = 120_000;
const MAX_AX_NODES = 100;
const MAX_DIAG_ENTRIES = 50;
const MAX_INFLIGHT_REQS = 200;
const IDLE_NET_TYPES = new Set(['XHR', 'Fetch', 'Document', 'Script']);
const IDLE_STALE_REQ_MS = 5000;
const axSnapshots = new Map(); // tabId -> { snapshotId, origin, pathname, createdAt, nodes: Map }
const diagBuffers = new Map(); // tabId -> { origin, console: [], network: [], inFlight: Map, activeNetReqs: Map, enabled: Set }

const INVISIBLE_FORMAT_RE =
  /[\p{Cf}\u00ad\u034f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/gu;
const SENSITIVE_ATTR_RE =
  /pass(word|wd)?|pwd|passcode|card.?num|cc-?num|credit|cvv|cvc|security.?code|otp|one.?time|2fa|totp|ssn|密码|口令|卡号|验证码|安全码/i;

function stripInvisible(str) {
  return String(str || '').replace(INVISIBLE_FORMAT_RE, '');
}

function stripUrlQuery(rawUrl) {
  const s = stripInvisible(String(rawUrl || '')).slice(0, 400);
  if (!s) return '';
  try {
    const u = new URL(s);
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      return `${u.origin}${u.pathname}`.slice(0, 200);
    }
    return `${u.protocol}[redacted]`;
  } catch {
    return s.split(/[?#]/)[0].slice(0, 200);
  }
}

function redactDiagnosticText(raw) {
  // Slice BEFORE running regexes so malicious multi-KB logs cannot stall the SW.
  let s = stripInvisible(String(raw || '')).slice(0, 400);
  s = s.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]');
  s = s.replace(/\bsk-[A-Za-z0-9_-]{8,}/g, 'sk-[REDACTED]');
  s = s.replace(/\b(api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|passwd|secret|cookie|authorization)\s*[:=]\s*[^\s&;,)'"]+/gi, '$1=[REDACTED]');
  s = s.replace(/https?:\/\/[^\s?#'"<>]+\?[^\s#'"<>]+/gi, (m) => `${m.split('?')[0]}?[REDACTED]`);
  return s.replace(/\s+/g, ' ').trim().slice(0, 240);
}

function getDiagState(tabId, origin = '') {
  let state = diagBuffers.get(tabId);
  if (!state) {
    state = {
      origin: origin || '',
      console: [],
      network: [],
      inFlight: new Map(),
      activeNetReqs: new Map(),
      enabled: new Set(),
    };
    diagBuffers.set(tabId, state);
  } else if (origin && !state.origin) {
    state.origin = origin;
  }
  return state;
}

function registerTabWaiter(tabId, waiter) {
  let set = tabWaiters.get(tabId);
  if (!set) {
    set = new Set();
    tabWaiters.set(tabId, set);
  }
  set.add(waiter);
  return () => {
    const cur = tabWaiters.get(tabId);
    if (!cur) return;
    cur.delete(waiter);
    if (!cur.size) tabWaiters.delete(tabId);
  };
}

function notifyTabNetActivity(tabId) {
  const set = tabWaiters.get(tabId);
  if (!set) return;
  for (const w of set) {
    try { w.onNetActivity?.(); } catch {}
  }
}

function cancelTabWaiters(tabId, reason = 'cancelled') {
  const set = tabWaiters.get(tabId);
  if (!set) return;
  tabWaiters.delete(tabId);
  for (const w of set) {
    try { w.onCancel?.(reason); } catch {}
  }
}

function countActiveNetReqs(state, nowTs = Date.now()) {
  if (!state || !state.activeNetReqs || !state.activeNetReqs.size) return 0;
  for (const [id, meta] of state.activeNetReqs.entries()) {
    if (!meta || nowTs - meta.startTs > IDLE_STALE_REQ_MS) {
      state.activeNetReqs.delete(id);
    }
  }
  return state.activeNetReqs.size;
}

function pushDiagEntry(list, entry, keyFn, isHighPriority) {
  const key = keyFn(entry);
  for (let i = list.length - 1; i >= 0; i--) {
    if (keyFn(list[i]) === key) {
      list[i].count = (list[i].count || 1) + 1;
      list[i].ts = entry.ts;
      return;
    }
  }
  list.push(entry);
  if (list.length > MAX_DIAG_ENTRIES) {
    // Prefer evicting low-priority entries so root-cause errors survive noise storms.
    const dropIdx = list.findIndex((e) => !isHighPriority(e));
    list.splice(dropIdx >= 0 ? dropIdx : 0, 1);
  }
}

function formatConsoleArg(arg) {
  if (!arg || typeof arg !== 'object') return '';
  if (arg.type === 'string' || arg.type === 'number' || arg.type === 'boolean' || arg.type === 'bigint') {
    return String(arg.value ?? '');
  }
  if (arg.type === 'undefined') return 'undefined';
  if (arg.subtype === 'null') return 'null';
  // Do not recursively serialize object previews (avoids leaking secret object fields).
  if (arg.subtype === 'error' && typeof arg.description === 'string') {
    return arg.description.split(/\r?\n/)[0];
  }
  if (typeof arg.className === 'string' && arg.className) return `[${arg.className}]`;
  return `[${arg.type || 'object'}]`;
}

function formatTopFrame(stackTrace) {
  const frame = stackTrace?.callFrames?.[0];
  if (!frame) return '';
  const url = stripUrlQuery(frame.url || '');
  const line = typeof frame.lineNumber === 'number' ? frame.lineNumber + 1 : null;
  if (!url) return '';
  return line !== null ? `${url}:${line}` : url;
}

if (chrome.debugger && chrome.debugger.onEvent) {
  chrome.debugger.onEvent.addListener((source, method, params) => {
    const tabId = source?.tabId;
    if (tabId === undefined) return;
    const state = diagBuffers.get(tabId);
    if (!state || !state.enabled.size) return;
    const ts = Date.now();

    if (method === 'Runtime.consoleAPICalled' && state.enabled.has('Runtime')) {
      const level = String(params?.type || 'log').toLowerCase();
      if (!['error', 'warning', 'assert', 'log', 'info'].includes(level)) return;
      const joined = (Array.isArray(params?.args) ? params.args.slice(0, 6) : [])
        .map(formatConsoleArg)
        .filter(Boolean)
        .join(' ');
      const text = redactDiagnosticText(joined);
      if (!text) return;
      const entry = { ts, level, text };
      const loc = formatTopFrame(params?.stackTrace);
      if (loc) entry.source = loc;
      pushDiagEntry(
        state.console,
        entry,
        (e) => `${e.level}|${e.text}`,
        (e) => e.level === 'error' || e.level === 'assert' || e.level === 'warning',
      );
      return;
    }

    if (method === 'Runtime.exceptionThrown' && state.enabled.has('Runtime')) {
      const details = params?.exceptionDetails || {};
      const rawMsg =
        details.exception?.description?.split(/\r?\n/)[0] ||
        details.text ||
        'Uncaught exception';
      const entry = {
        ts,
        level: 'exception',
        text: redactDiagnosticText(rawMsg),
      };
      const loc = details.url ? stripUrlQuery(details.url) : formatTopFrame(details.stackTrace);
      if (loc) {
        const line = typeof details.lineNumber === 'number' ? details.lineNumber + 1 : null;
        entry.source = line !== null && !loc.includes(':', 8) ? `${loc}:${line}` : loc;
      }
      pushDiagEntry(state.console, entry, (e) => `${e.level}|${e.text}`, () => true);
      return;
    }

    const netDiagEnabled = state.enabled.has('Network');
    const netIdleEnabled = netDiagEnabled || state.enabled.has('NetworkIdle');

    if (method === 'Network.requestWillBeSent' && netIdleEnabled) {
      const reqId = params?.requestId;
      if (!reqId) return;
      const reqType = String(params?.type || 'Other').slice(0, 20);
      if (netDiagEnabled) {
        if (state.inFlight.size >= MAX_INFLIGHT_REQS) {
          const oldest = state.inFlight.keys().next().value;
          state.inFlight.delete(oldest);
        }
        state.inFlight.set(reqId, {
          method: String(params?.request?.method || 'GET').toUpperCase().slice(0, 12),
          startTs: ts,
        });
      }
      if (IDLE_NET_TYPES.has(reqType)) {
        if (state.activeNetReqs.size >= MAX_INFLIGHT_REQS) {
          const oldest = state.activeNetReqs.keys().next().value;
          state.activeNetReqs.delete(oldest);
        }
        state.activeNetReqs.set(reqId, { type: reqType, startTs: ts });
        notifyTabNetActivity(tabId);
      }
      return;
    }

    if (method === 'Network.responseReceived' && netDiagEnabled) {
      const reqId = params?.requestId;
      const meta = reqId ? state.inFlight.get(reqId) : null;
      if (reqId) state.inFlight.delete(reqId);
      const resp = params?.response || {};
      const status = Number(resp.status) || 0;
      const url = stripUrlQuery(resp.url || '');
      if (!url) return;
      const entry = {
        ts,
        method: meta?.method || 'GET',
        url,
        status,
        type: String(params?.type || 'Other').slice(0, 20),
      };
      if (meta?.startTs) entry.durationMs = Math.max(0, ts - meta.startTs);
      pushDiagEntry(
        state.network,
        entry,
        (e) => `${e.method}|${e.url}|${e.status}|${e.error || ''}`,
        (e) => e.status >= 400 || Boolean(e.error),
      );
      return;
    }

    if (method === 'Network.loadingFailed' && netIdleEnabled) {
      const reqId = params?.requestId;
      const meta = reqId ? state.inFlight.get(reqId) : null;
      if (reqId) {
        state.inFlight.delete(reqId);
        if (state.activeNetReqs.delete(reqId)) notifyTabNetActivity(tabId);
      }
      if (!netDiagEnabled || params?.canceled) return;
      const entry = {
        ts,
        method: meta?.method || 'GET',
        url: '(failed)',
        status: 0,
        type: String(params?.type || 'Other').slice(0, 20),
        error: redactDiagnosticText(params?.errorText || 'Network loading failed'),
      };
      if (meta?.startTs) entry.durationMs = Math.max(0, ts - meta.startTs);
      pushDiagEntry(
        state.network,
        entry,
        (e) => `${e.method}|${e.url}|${e.status}|${e.error || ''}`,
        () => true,
      );
      return;
    }

    if (method === 'Network.loadingFinished' && netIdleEnabled && params?.requestId) {
      state.inFlight.delete(params.requestId);
      if (state.activeNetReqs.delete(params.requestId)) {
        notifyTabNetActivity(tabId);
      }
    }
  });
}

function clearCdpState(tabId) {
  attachedTabs.delete(tabId);
  cdpAttachPromises.delete(tabId);
  cdpActiveOps.delete(tabId);
  cdpFocusRefs.delete(tabId);
  const timer = cdpIdleTimers.get(tabId);
  if (timer) {
    clearTimeout(timer);
    cdpIdleTimers.delete(tabId);
  }
  cancelTabWaiters(tabId, 'cdp_detached');
  axSnapshots.delete(tabId);
  diagBuffers.delete(tabId);
}

// 监听调试器被外部/浏览器断开事件，及时清理缓存避免后续命令静默失败
if (chrome.debugger && chrome.debugger.onDetach) {
  chrome.debugger.onDetach.addListener((source) => {
    if (source && source.tabId !== undefined) {
      clearCdpState(source.tabId);
    }
  });
}

async function attachCDP(tabId) {
  if (attachedTabs.has(tabId)) return;
  if (cdpAttachPromises.has(tabId)) return cdpAttachPromises.get(tabId);
  const p = new Promise((resolve, reject) => {
    chrome.debugger.attach({ tabId }, "1.3", () => {
      cdpAttachPromises.delete(tabId);
      if (chrome.runtime.lastError) {
        const msg = chrome.runtime.lastError.message || '';
        if (msg.includes('Already attached')) {
          attachedTabs.add(tabId);
          return resolve();
        }
        return reject(new Error(msg));
      }
      attachedTabs.add(tabId);
      resolve();
    });
  });
  cdpAttachPromises.set(tabId, p);
  return p;
}

async function acquireCdp(tabId) {
  const prevTimer = cdpIdleTimers.get(tabId);
  if (prevTimer) {
    clearTimeout(prevTimer);
    cdpIdleTimers.delete(tabId);
  }
  cdpActiveOps.set(tabId, (cdpActiveOps.get(tabId) || 0) + 1);
  try {
    await attachCDP(tabId);
  } catch (err) {
    releaseCdp(tabId);
    throw err;
  }
}

function releaseCdp(tabId) {
  const next = Math.max(0, (cdpActiveOps.get(tabId) || 0) - 1);
  if (next === 0) {
    cdpActiveOps.delete(tabId);
    const prevTimer = cdpIdleTimers.get(tabId);
    if (prevTimer) clearTimeout(prevTimer);
    const st = diagBuffers.get(tabId);
    const diagActive = Boolean(st?.enabled?.has('Runtime') || st?.enabled?.has('Network'));
    const delayMs = diagActive ? CDP_DIAG_IDLE_DETACH_MS : CDP_IDLE_DETACH_MS;
    const timer = setTimeout(() => {
      cdpIdleTimers.delete(tabId);
      if (!cdpActiveOps.get(tabId) && attachedTabs.has(tabId)) {
        detachCDP(tabId).catch(() => {});
      }
    }, delayMs);
    cdpIdleTimers.set(tabId, timer);
  } else {
    cdpActiveOps.set(tabId, next);
  }
}

async function withFocusEmulation(tabId, fn) {
  const count = cdpFocusRefs.get(tabId) || 0;
  cdpFocusRefs.set(tabId, count + 1);
  if (count === 0) {
    await sendCDPCommand(tabId, 'Emulation.setFocusEmulationEnabled', { enabled: true }, 1500);
  }
  try {
    return await fn();
  } finally {
    const next = Math.max(0, (cdpFocusRefs.get(tabId) || 0) - 1);
    if (next === 0) {
      cdpFocusRefs.delete(tabId);
      if (attachedTabs.has(tabId)) {
        await sendCDPCommand(tabId, 'Emulation.setFocusEmulationEnabled', { enabled: false }, 1000);
      }
    } else {
      cdpFocusRefs.set(tabId, next);
    }
  }
}

async function detachCDP(tabId) {
  const prevTimer = cdpIdleTimers.get(tabId);
  if (prevTimer) {
    clearTimeout(prevTimer);
    cdpIdleTimers.delete(tabId);
  }
  if (!attachedTabs.has(tabId)) return;
  return new Promise((resolve) => {
    chrome.debugger.detach({ tabId }, () => {
      attachedTabs.delete(tabId);
      resolve();
    });
  });
}

function sendCDPCommand(tabId, method, params = {}, timeoutMs = 2500) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      resolve({ timedOut: true });
    }, timeoutMs);
    chrome.debugger.sendCommand({ tabId }, method, params, (result) => {
      clearTimeout(timer);
      if (chrome.runtime.lastError) {
        const msg = chrome.runtime.lastError.message || '';
        if (msg.includes('not attached') || msg.includes('Detached')) {
          attachedTabs.delete(tabId);
        }
        return resolve({ error: msg });
      }
      resolve(result || {});
    });
  });
}

function generateSnapshotId() {
  const buf = new Uint8Array(6);
  crypto.getRandomValues(buf);
  return Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('');
}

function pageKeyOf(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ''));
    return { origin: u.origin, pathname: u.pathname };
  } catch {
    return null;
  }
}

const AX_INTERACTIVE_ROLES = new Set([
  'button', 'link', 'textbox', 'searchbox', 'combobox', 'listbox',
  'option', 'checkbox', 'radio', 'switch', 'tab', 'menuitem',
  'menuitemcheckbox', 'menuitemradio', 'slider', 'spinbutton', 'treeitem',
]);
const AX_SEMANTIC_ROLES = new Set(['heading', 'dialog', 'alertdialog']);

function axPropValue(node, propName) {
  if (!Array.isArray(node?.properties)) return undefined;
  const hit = node.properties.find((p) => p && p.name === propName);
  return hit?.value?.value;
}

function isSensitiveAxNode(node, cleanName) {
  if (axPropValue(node, 'protected') === true) return true;
  const inputType = String(axPropValue(node, 'inputType') || '').toLowerCase();
  if (inputType === 'password') return true;
  const autocomplete = String(axPropValue(node, 'autocomplete') || '').toLowerCase();
  if (/password|cc-|one-time-code/.test(autocomplete)) return true;
  return SENSITIVE_ATTR_RE.test(cleanName);
}

async function buildAxSnapshot(tabId, tabUrl) {
  const pageKey = pageKeyOf(tabUrl);
  if (!pageKey) {
    throw new Error('无法解析当前标签页 URL，已拒绝采集 AX 快照');
  }
  await acquireCdp(tabId);
  try {
    const res = await sendCDPCommand(
      tabId,
      'Accessibility.getFullAXTree',
      { depth: 12 },
      5000,
    );
    if (res?.timedOut || res?.error || !Array.isArray(res?.nodes)) {
      throw new Error(res?.error || (res?.timedOut ? 'AX snapshot timed out' : 'Empty AX tree'));
    }
    const candidates = [];
    for (const node of res.nodes) {
      if (!node || node.ignored || !node.backendDOMNodeId) continue;
      const role = String(node.role?.value || '').toLowerCase();
      const isInteractive = AX_INTERACTIVE_ROLES.has(role);
      const isSemantic = AX_SEMANTIC_ROLES.has(role);
      if (!isInteractive && !isSemantic) continue;
      const cleanName = stripInvisible(node.name?.value || '').replace(/\s+/g, ' ').trim().slice(0, 80);
      if (!cleanName && !isInteractive) continue;
      candidates.push({ node, role, isInteractive, cleanName });
    }
    const priorityOf = (item) => {
      if (item.role === 'textbox' || item.role === 'searchbox' || item.role === 'combobox') return 0;
      if (item.role === 'button' || item.role === 'checkbox' || item.role === 'radio' || item.role === 'switch') return 1;
      if (item.isInteractive) return 2;
      return 3;
    };
    candidates.sort((a, b) => priorityOf(a) - priorityOf(b));
    const snapshotId = generateSnapshotId();
    const nodeMap = new Map();
    const outNodes = [];
    const sliced = candidates.slice(0, MAX_AX_NODES);
    for (let i = 0; i < sliced.length; i++) {
      const { node, role, cleanName } = sliced[i];
      const uid = `n${i + 1}`;
      nodeMap.set(uid, {
        backendDOMNodeId: node.backendDOMNodeId,
        role,
        name: cleanName,
      });
      const entry = { uid, role };
      if (cleanName) entry.name = cleanName;
      const isInputLike =
        role === 'textbox' || role === 'searchbox' || role === 'combobox' || role === 'spinbutton';
      if (isInputLike && !isSensitiveAxNode(node, cleanName)) {
        const rawVal = node.value?.value;
        if (typeof rawVal === 'string' && rawVal.length > 0) {
          entry.value = stripInvisible(rawVal).slice(0, 80);
        }
      }
      if (axPropValue(node, 'focused') === true) entry.focused = true;
      if (axPropValue(node, 'disabled') === true) entry.disabled = true;
      const checked = axPropValue(node, 'checked');
      if (checked === 'true' || checked === true) entry.checked = true;
      outNodes.push(entry);
    }
    axSnapshots.set(tabId, {
      snapshotId,
      origin: pageKey.origin,
      pathname: pageKey.pathname,
      createdAt: Date.now(),
      nodes: nodeMap,
    });
    return {
      source: 'ax_tree',
      snapshotId,
      tabId,
      url: `${pageKey.origin}${pageKey.pathname}`,
      totalNodes: candidates.length,
      truncated: candidates.length > MAX_AX_NODES,
      nodes: outNodes,
    };
  } finally {
    releaseCdp(tabId);
  }
}

async function resolveAxNode(tabId, tabUrl, snapshotId, uid) {
  const snap = axSnapshots.get(tabId);
  if (!snap || snap.snapshotId !== snapshotId) {
    throw new Error('Stale or unknown snapshotId. Call browser_read(mode="snapshot") again.');
  }
  if (Date.now() - snap.createdAt > AX_SNAPSHOT_TTL_MS) {
    axSnapshots.delete(tabId);
    throw new Error('Snapshot expired. Call browser_read(mode="snapshot") again.');
  }
  const pageKey = pageKeyOf(tabUrl);
  if (!pageKey || pageKey.origin !== snap.origin || pageKey.pathname !== snap.pathname) {
    axSnapshots.delete(tabId);
    throw new Error('Page navigated since snapshot. Call browser_read(mode="snapshot") again.');
  }
  const entry = snap.nodes.get(uid);
  if (!entry) {
    throw new Error(`Unknown uid "${uid}" in snapshot "${snapshotId}". Call browser_read(mode="snapshot") again.`);
  }
  // TOCTOU secondary verification against live AX tree before acting.
  await acquireCdp(tabId);
  try {
    const verify = await sendCDPCommand(
      tabId,
      'Accessibility.getPartialAXTree',
      { backendNodeId: entry.backendDOMNodeId, fetchRelatives: false },
      3000,
    );
    if (verify?.timedOut || verify?.error || !Array.isArray(verify?.nodes) || !verify.nodes.length) {
      axSnapshots.delete(tabId);
      throw new Error('Target element is no longer available. Call browser_read(mode="snapshot") again.');
    }
    const live = verify.nodes[0];
    const liveRole = String(live.role?.value || '').toLowerCase();
    const liveName = stripInvisible(live.name?.value || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    if (live.ignored || liveRole !== entry.role || liveName !== entry.name) {
      axSnapshots.delete(tabId);
      throw new Error('Target element changed since snapshot. Call browser_read(mode="snapshot") again.');
    }
    return entry;
  } finally {
    releaseCdp(tabId);
  }
}

// 三阶贝塞尔曲线算法 + 随机微小抖动 (Jitter)
function generateBezierPath(startX, startY, endX, endY, steps = 25) {
  const points = [];
  const controlX = (startX + endX) / 2 + (Math.random() * 120 - 60);
  const controlY = (startY + endY) / 2 + (Math.random() * 120 - 60);

  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const x = Math.pow(1 - t, 2) * startX + 2 * (1 - t) * t * controlX + Math.pow(t, 2) * endX;
    const y = Math.pow(1 - t, 2) * startY + 2 * (1 - t) * t * controlY + Math.pow(t, 2) * endY;
    const jitterX = x + (Math.random() * 2 - 1);
    const jitterY = y + (Math.random() * 2 - 1);
    points.push({ x: Math.round(jitterX), y: Math.round(jitterY) });
  }
  return points;
}

// 辅助：校验 CDP 命令结果并在失败时抛出异常（携带 dispatched 标记防双发）
function assertCDPResult(res, context, dispatched = false) {
  if (res && (res.error || res.timedOut)) {
    const err = new Error(`CDP ${context} 失败: ${res.error || 'timeout'}`);
    err.dispatched = dispatched;
    throw err;
  }
}

const CDP_KEY_DEFS = {
  Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r', unmodifiedText: '\r' },
  Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 },
  Space: { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ', unmodifiedText: ' ' },
  Home: { key: 'Home', code: 'Home', windowsVirtualKeyCode: 36 },
  End: { key: 'End', code: 'End', windowsVirtualKeyCode: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', windowsVirtualKeyCode: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', windowsVirtualKeyCode: 34 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 },
};
const CDP_KEY_ALIASES = { esc: 'Escape', del: 'Delete', ' ': 'Space' };
const CONTROL_CHAR_RE = /[\p{Cc}\p{Cf}]/u;

function resolveCdpKeyDef(rawKey) {
  if (typeof rawKey !== 'string' || !rawKey.length) return null;
  if (CONTROL_CHAR_RE.test(rawKey)) return null;
  const normalized = rawKey === ' ' ? 'Space' : (CDP_KEY_ALIASES[rawKey.trim().toLowerCase()] || rawKey.trim());
  for (const name of Object.keys(CDP_KEY_DEFS)) {
    if (name.toLowerCase() === normalized.toLowerCase()) {
      return CDP_KEY_DEFS[name];
    }
  }
  if ([...normalized].length === 1) {
    const ch = normalized;
    const isAscii = ch.charCodeAt(0) >= 0x20 && ch.charCodeAt(0) <= 0x7e;
    let code = '';
    let vk = 0;
    if (isAscii) {
      if (/[a-zA-Z]/.test(ch)) {
        code = `Key${ch.toUpperCase()}`;
        vk = ch.toUpperCase().charCodeAt(0);
      } else if (/[0-9]/.test(ch)) {
        code = `Digit${ch}`;
        vk = ch.charCodeAt(0);
      } else {
        vk = ch.charCodeAt(0);
      }
    }
    return { key: ch, ...(code ? { code } : {}), ...(vk ? { windowsVirtualKeyCode: vk } : {}), text: ch, unmodifiedText: ch, isChar: true };
  }
  return null;
}

async function cdpDispatchKeyRaw(tabId, def, stateRef) {
  const downParams = {
    type: 'rawKeyDown',
    key: def.key,
    ...(def.code ? { code: def.code } : {}),
    ...(def.windowsVirtualKeyCode ? { windowsVirtualKeyCode: def.windowsVirtualKeyCode, nativeVirtualKeyCode: def.windowsVirtualKeyCode } : {}),
  };
  stateRef.dispatched = true;
  const downRes = await sendCDPCommand(tabId, 'Input.dispatchKeyEvent', downParams, 2500);
  assertCDPResult(downRes, 'rawKeyDown', true);
  if (def.text) {
    const charRes = await sendCDPCommand(
      tabId,
      'Input.dispatchKeyEvent',
      { type: 'char', key: def.key, text: def.text, unmodifiedText: def.unmodifiedText || def.text },
      2500,
    );
    assertCDPResult(charRes, 'char', true);
  }
  const upParams = {
    type: 'keyUp',
    key: def.key,
    ...(def.code ? { code: def.code } : {}),
    ...(def.windowsVirtualKeyCode ? { windowsVirtualKeyCode: def.windowsVirtualKeyCode, nativeVirtualKeyCode: def.windowsVirtualKeyCode } : {}),
  };
  const upRes = await sendCDPCommand(tabId, 'Input.dispatchKeyEvent', upParams, 2500);
  assertCDPResult(upRes, 'keyUp', true);
}

async function cdpDispatchKey(tabId, rawKey) {
  const def = resolveCdpKeyDef(rawKey);
  if (!def) {
    const err = new Error(`不支持或不安全的按键: ${String(rawKey).slice(0, 32)} (已拦截组合键/控制字符)`);
    err.dispatched = false;
    err.blockedKey = true;
    throw err;
  }
  const stateRef = { dispatched: false };
  await acquireCdp(tabId);
  try {
    return await withFocusEmulation(tabId, async () => {
      if (def.isChar && def.key.charCodeAt(0) > 0x7e) {
        stateRef.dispatched = true;
        const insRes = await sendCDPCommand(tabId, 'Input.insertText', { text: def.key }, 2500);
        assertCDPResult(insRes, 'insertText', true);
      } else {
        await cdpDispatchKeyRaw(tabId, def, stateRef);
      }
      return { success: true, isTrusted: true, key: def.key, dispatched: true };
    });
  } catch (err) {
    if (err.dispatched === undefined) err.dispatched = stateRef.dispatched;
    throw err;
  } finally {
    releaseCdp(tabId);
  }
}

// CDP 物理点击管道 (isTrusted === true; fast 默认路径 < 60ms, humanLike 开启贝塞尔轨迹)
async function cdpPhysicalClick(tabId, targetX, targetY, { humanLike = false } = {}) {
  const stateRef = { dispatched: false };
  await acquireCdp(tabId);
  try {
    return await withFocusEmulation(tabId, async () => {
      if (humanLike) {
        const startPos = { x: Math.floor(Math.random() * 300 + 100), y: Math.floor(Math.random() * 300 + 100) };
        const path = generateBezierPath(startPos.x, startPos.y, targetX, targetY, 20 + Math.floor(Math.random() * 10));
        for (const pt of path) {
          const moveRes = await sendCDPCommand(tabId, 'Input.dispatchMouseEvent', {
            type: 'mouseMoved',
            x: pt.x,
            y: pt.y,
            button: 'none',
          });
          assertCDPResult(moveRes, 'mouseMoved', false);
          await new Promise((r) => setTimeout(r, Math.floor(Math.random() * 8 + 6)));
        }
      } else {
        const moveRes = await sendCDPCommand(tabId, 'Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: targetX,
          y: targetY,
          button: 'none',
        });
        assertCDPResult(moveRes, 'mouseMoved', false);
      }

      // Mark dispatched right before mousePressed so callers NEVER double-click via fallback.
      stateRef.dispatched = true;
      const downRes = await sendCDPCommand(tabId, 'Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x: targetX,
        y: targetY,
        button: 'left',
        clickCount: 1,
      });
      assertCDPResult(downRes, 'mousePressed', true);

      const dwellMs = humanLike ? Math.floor(Math.random() * 60 + 65) : 25;
      await new Promise((r) => setTimeout(r, dwellMs));

      const upRes = await sendCDPCommand(tabId, 'Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x: targetX,
        y: targetY,
        button: 'left',
        clickCount: 1,
      });
      assertCDPResult(upRes, 'mouseReleased', true);

      return { success: true, isTrusted: true, x: targetX, y: targetY, dispatched: true };
    });
  } catch (err) {
    if (err.dispatched === undefined) err.dispatched = stateRef.dispatched;
    throw err;
  } finally {
    releaseCdp(tabId);
  }
}

// CDP 模拟物理滚动 (mouseWheel)
async function cdpPhysicalScroll(tabId, deltaY = 300) {
  await acquireCdp(tabId);
  try {
    const steps = 4 + Math.floor(Math.random() * 3);
    const chunkY = Math.floor(deltaY / steps);
    for (let i = 0; i < steps; i++) {
      await sendCDPCommand(tabId, 'Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        x: 300,
        y: 300,
        deltaX: 0,
        deltaY: chunkY,
      });
      await new Promise((r) => setTimeout(r, Math.floor(Math.random() * 150 + 200)));
    }
  } finally {
    releaseCdp(tabId);
  }
}

// CDP 原生文本输入（兼容富文本/contenteditable/IME/CJK/Emoji 与换行符）
async function cdpPhysicalType(tabId, text, { humanLike = false } = {}) {
  const fullText = String(text ?? '').replace(/\r\n/g, '\n');
  const stateRef = { dispatched: false };
  await acquireCdp(tabId);
  try {
    return await withFocusEmulation(tabId, async () => {
      const lines = fullText.split('\n');
      for (let li = 0; li < lines.length; li++) {
        const segment = lines[li];
        if (segment.length > 0) {
          const isPureAscii = /^[\x20-\x7e]+$/.test(segment);
          if (humanLike && isPureAscii && segment.length <= 60) {
            for (let i = 0; i < segment.length; i++) {
              const def = resolveCdpKeyDef(segment[i]);
              if (def) {
                await cdpDispatchKeyRaw(tabId, def, stateRef);
              } else {
                stateRef.dispatched = true;
                const insRes = await sendCDPCommand(tabId, 'Input.insertText', { text: segment[i] }, 2500);
                assertCDPResult(insRes, 'insertText', true);
              }
              await new Promise((r) => setTimeout(r, Math.floor(Math.random() * 25 + 20)));
            }
          } else {
            const chunkSize = humanLike ? 25 : 400;
            for (let i = 0; i < segment.length; i += chunkSize) {
              const chunk = segment.slice(i, i + chunkSize);
              stateRef.dispatched = true;
              const insRes = await sendCDPCommand(tabId, 'Input.insertText', { text: chunk }, 2500);
              assertCDPResult(insRes, 'insertText', true);
              if (humanLike && i + chunkSize < segment.length) {
                await new Promise((r) => setTimeout(r, Math.floor(Math.random() * 40 + 30)));
              }
            }
          }
        }
        if (li < lines.length - 1) {
          await cdpDispatchKeyRaw(tabId, CDP_KEY_DEFS.Enter, stateRef);
        }
      }
      return { success: true, isTrusted: true, dispatched: stateRef.dispatched };
    });
  } catch (err) {
    if (err.dispatched === undefined) err.dispatched = stateRef.dispatched;
    throw err;
  } finally {
    releaseCdp(tabId);
  }
}

// --------------------------------------------------------------------------
// 2. CDP 原生截屏缩放求解算法 (借鉴自 browser-hands)
// --------------------------------------------------------------------------
const MAX_EDGE = 1568; // 长边上限
const TILE = 28; // 切块边长
const MAX_TILES = 1568; // 块数上限

const fits = (w, h) => w <= MAX_EDGE && h <= MAX_EDGE && Math.ceil(w / TILE) * Math.ceil(h / TILE) <= MAX_TILES;
const scaledH = (w2, w, h) => Math.max(1, Math.round((w2 * h) / w));

function targetSize(w, h) {
  if (fits(w, h)) return [w, h];
  if (h > w) {
    const [a, b] = targetSize(h, w);
    return [b, a];
  }
  let lo = 1;
  let hi = Math.min(w, MAX_EDGE);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(mid, scaledH(mid, w, h))) lo = mid;
    else hi = mid - 1;
  }
  return [lo, scaledH(lo, w, h)];
}

const clampScale = (s) => (typeof s === 'number' && Number.isFinite(s) && s >= 0.1 && s <= 1 ? s : 1);

// 原生通过 CDP DevTools 协议获取按比例由浏览器内核硬件加速缩放的截图，完全免除页面注入 canvas 重新编码导致的 CPU 飙升与内存占用
async function cdpCaptureScaledScreenshot(tabId, options = {}) {
  const { scale = 1, quality = 80, format = 'jpeg' } = options;
  await acquireCdp(tabId);
  try {
    // 1. 获取目标视口真实尺寸与设备像素比
    const r = await sendCDPCommand(tabId, 'Runtime.evaluate', {
      expression: '({ width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio || 1, x: window.scrollX || 0, y: window.scrollY || 0 })',
      returnByValue: true
    });
    const v = r?.result?.value;
    const vpWidth = Number(v?.width) || 1280;
    const vpHeight = Number(v?.height) || 800;
    const dpr = Number(v?.dpr) > 0 ? Number(v.dpr) : 1;

    const physW = Math.round(vpWidth * dpr);
    const physH = Math.round(vpHeight * dpr);

    // 2. 求解最佳适配目标尺寸，限制在合理 Token 消耗和像素边长以内
    const [frameWidth] = targetSize(physW, physH);
    const s = clampScale(scale);
    const wantW = Math.max(1, Math.round(frameWidth * s));
    const wantH = Math.max(1, Math.round((physH * Math.min(1, frameWidth / physW)) * s));

    // 缩放系数直接传递给 DevTools Protocol clip.scale
    const clipScale = Math.min(1, wantW / (vpWidth * dpr));

    const params = {
      format: format === 'png' ? 'png' : 'jpeg',
      captureBeyondViewport: false,
      fromSurface: true,
      clip: {
        x: Number(v?.x) || 0,
        y: Number(v?.y) || 0,
        width: vpWidth,
        height: vpHeight,
        scale: clipScale
      }
    };
    if (params.format === 'jpeg') {
      params.quality = quality;
    }

    const shot = await sendCDPCommand(tabId, 'Page.captureScreenshot', params);
    if (!shot || !shot.data) {
      throw new Error('CDP 未返回任何截图数据');
    }

    return {
      dataUrl: `data:image/${params.format};base64,${shot.data}`,
      base64: shot.data,
      format: params.format,
      width: wantW,
      height: wantH,
      viewport: { width: vpWidth, height: vpHeight, dpr }
    };
  } finally {
    releaseCdp(tabId);
  }
}

// --------------------------------------------------------------------------
// 3. Chrome 标签组（Tab Groups）多任务隔离池 (工业级多任务并发底座)
// --------------------------------------------------------------------------
const SESSION_GROUP_COLORS = ['cyan', 'blue', 'green', 'purple', 'orange', 'yellow', 'pink', 'red'];
let groupColorIdx = 0;
// 多任务实例池: Map<sessionId, { sessionId, groupId, tabId, windowId, taskName, color, status }>
const isolatedTabSessions = new Map();

async function getOrCreateIsolatedGroup(initialUrl = 'about:blank', sessionId = null, taskName = 'Auto-Pilot') {
  const sid = sessionId || `task_${Date.now()}`;

  // 1. 若已有该 session 的专属记录且标签页仍然存活
  if (isolatedTabSessions.has(sid)) {
    const sess = isolatedTabSessions.get(sid);
    try {
      const tab = await chrome.tabs.get(sess.tabId);
      if (tab) {
        return { ...sess, tab };
      }
    } catch (e) {
      isolatedTabSessions.delete(sid);
    }
  }

  // 2. 新建后台专属隔离标签 (active: false，绝不抢占用户当前视窗与焦点！)
  const newTab = await chrome.tabs.create({
    url: initialUrl,
    active: false
  });

  const assignedColor = SESSION_GROUP_COLORS[groupColorIdx++ % SESSION_GROUP_COLORS.length];
  const newSession = {
    sessionId: sid,
    tabId: newTab.id,
    windowId: newTab.windowId,
    groupId: null,
    taskName: taskName,
    color: assignedColor,
    status: 'ready'
  };

  registerTabWatchdog(newTab.id);

  // 3. 专属彩色标签组绑定与重命名
  if (chrome.tabs.group) {
    try {
      const groupId = await chrome.tabs.group({
        tabIds: [newTab.id],
        createProperties: { windowId: newTab.windowId }
      });
      newSession.groupId = groupId;
      if (chrome.tabGroups && chrome.tabGroups.update) {
        await chrome.tabGroups.update(groupId, {
          title: `🤖 [${taskName}] [就绪]`,
          color: assignedColor,
          collapsed: false
        });
      }
    } catch (err) {
      console.warn('[GuiHand] 创建 Tab Group 失败 (降级为独立标签页运行):', err);
    }
  }

  isolatedTabSessions.set(sid, newSession);
  return { ...newSession, tab: newTab };
}

async function updateIsolatedGroupStatus(statusText, color = null, sessionId = null) {
  const sid = sessionId || Array.from(isolatedTabSessions.keys())[0];
  if (!sid || !isolatedTabSessions.has(sid)) return;

  const sess = isolatedTabSessions.get(sid);
  if (sess && sess.groupId && chrome.tabGroups && chrome.tabGroups.update) {
    try {
      await chrome.tabGroups.update(sess.groupId, {
        title: `🤖 [${sess.taskName || 'Auto-Pilot'}] [${statusText}]`,
        color: color || sess.color || 'cyan'
      });
    } catch (e) {}
  }
}

// --------------------------------------------------------------------------
// 3.1 Per-Tab 看门狗 (45 秒硬超时) 与标签页生命周期回收
// --------------------------------------------------------------------------
const tabWatchdogs = new Map();
const TAB_WATCHDOG_TIMEOUT_MS = 45000; // 45 秒硬超时看门狗

function registerTabWatchdog(tabId) {
  clearTabWatchdog(tabId);
  const timer = setTimeout(async () => {
    console.warn(`[GuiHand Watchdog] ⚠️ 标签页 #${tabId} 超过 45 秒未收到完成信号，触发硬超时自动回收！`);
    try {
      if (attachedTabs.has(tabId)) {
        await detachCDP(tabId);
      }
      await chrome.tabs.remove(tabId);
    } catch (e) {
    } finally {
      tabWatchdogs.delete(tabId);
    }
  }, TAB_WATCHDOG_TIMEOUT_MS);

  tabWatchdogs.set(tabId, {
    timer,
    createdAt: Date.now(),
    lastActiveAt: Date.now()
  });
}

function refreshTabWatchdog(tabId) {
  if (tabId && tabWatchdogs.has(tabId)) {
    const entry = tabWatchdogs.get(tabId);
    clearTimeout(entry.timer);
    entry.lastActiveAt = Date.now();
    entry.timer = setTimeout(async () => {
      console.warn(`[GuiHand Watchdog] ⚠️ 标签页 #${tabId} 超过 45 秒无新操作信号，触发硬超时自动回收！`);
      try {
        if (attachedTabs.has(tabId)) {
          await detachCDP(tabId);
        }
        await chrome.tabs.remove(tabId);
      } catch (e) {}
      tabWatchdogs.delete(tabId);
    }, TAB_WATCHDOG_TIMEOUT_MS);
  }
}

function clearTabWatchdog(tabId) {
  if (tabId && tabWatchdogs.has(tabId)) {
    clearTimeout(tabWatchdogs.get(tabId).timer);
    tabWatchdogs.delete(tabId);
  }
}

// 标签被关闭时的自愈保护与清理
chrome.tabs.onRemoved.addListener((closedTabId) => {
  clearTabWatchdog(closedTabId);
  clearCdpState(closedTabId);
  for (const [sid, sess] of isolatedTabSessions.entries()) {
    if (sess.tabId === closedTabId) {
      isolatedTabSessions.delete(sid);
      break;
    }
  }
});

// 导航变更时立即作废旧的 AX 快照；跨源导航时清空诊断缓冲（同源刷新保留）
if (chrome.tabs && chrome.tabs.onUpdated) {
  chrome.tabs.onUpdated.addListener((updatedTabId, changeInfo) => {
    if (changeInfo && changeInfo.url) {
      axSnapshots.delete(updatedTabId);
      const state = diagBuffers.get(updatedTabId);
      if (state) {
        const nextKey = pageKeyOf(changeInfo.url);
        if (!nextKey || (state.origin && nextKey.origin !== state.origin)) {
          state.console = [];
          state.network = [];
          state.inFlight.clear();
          state.activeNetReqs.clear();
          state.origin = nextKey ? nextKey.origin : '';
          notifyTabNetActivity(updatedTabId);
        }
      }
    }
  });
}

// 若任务标签弹出了子页面 (弹窗/新窗口)，自动吸纳进对应任务的专属隔离组
chrome.tabs.onCreated.addListener(async (tab) => {
  if (tab.openerTabId) {
    for (const [sid, sess] of isolatedTabSessions.entries()) {
      if (sess.tabId === tab.openerTabId && sess.groupId) {
        try {
          if (chrome.tabs.group) {
            await chrome.tabs.group({ tabIds: [tab.id], groupId: sess.groupId });
          }
        } catch (e) {}
        break;
      }
    }
  }
});

// --------------------------------------------------------------------------
// 4. 消息通信与指令分发管道
// --------------------------------------------------------------------------
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !message.type) return false;
  // 仅接受本扩展自身扩展页（非 content script / 网页标签）发出的内部消息
  if (sender.id !== chrome.runtime.id || sender.tab) return false;

  // 4.0 侧边栏请求立即重连本地 Bridge
  if (message.type === 'GUIHAND_RECONNECT_BRIDGE') {
    connectNativeHost();
    connectBridgeWebSocket();
    sendResponse({ success: true });
    return false;
  }

  // 4.1 CDP 物理点击
  if (message.type === 'CDP_PHYSICAL_CLICK') {
    (async () => {
      try {
        let tabId = message.tabId;
        if (!tabId) {
          const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
          if (!tab) throw new Error('未找到活跃标签页。');
          tabId = tab.id;
        }
        const res = await cdpPhysicalClick(tabId, message.x, message.y);
        sendResponse({ success: true, data: res });
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }

  // 4.2 CDP 模拟物理滚动
  if (message.type === 'CDP_PHYSICAL_SCROLL') {
    (async () => {
      try {
        let tabId = message.tabId;
        if (!tabId) {
          const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
          if (!tab) throw new Error('未找到活跃标签页。');
          tabId = tab.id;
        }
        await cdpPhysicalScroll(tabId, message.deltaY || 300);
        sendResponse({ success: true });
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }

  // 4.2.1 CDP 物理按键与原生打字
  if (message.type === 'CDP_PHYSICAL_TYPE') {
    (async () => {
      try {
        let tabId = message.tabId;
        if (!tabId) {
          const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
          if (!tab) throw new Error('未找到活跃标签页。');
          tabId = tab.id;
        }
        await cdpPhysicalType(tabId, message.text || '');
        sendResponse({ success: true });
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }

  // 4.3 CDP 文字定位点击
  if (message.type === 'CDP_CLICK_BY_TEXT') {
    (async () => {
      try {
        let tabId = message.tabId;
        if (!tabId) {
          const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
          if (!tab) throw new Error('未找到活跃标签页。');
          tabId = tab.id;
        }

        const [{ result: coords }] = await chrome.scripting.executeScript({
          target: { tabId: tabId },
          func: (searchText) => {
            const els = Array.from(document.querySelectorAll('*'));
            const target = els.find(el => {
              const text = (el.innerText || '').trim();
              return text.toLowerCase() === searchText.trim().toLowerCase() || text.includes(searchText);
            });
            if (!target) return null;
            target.scrollIntoView({ block: 'center', behavior: 'smooth' });
            const rect = target.getBoundingClientRect();
            return {
              x: Math.round(rect.left + rect.width / 2),
              y: Math.round(rect.top + rect.height / 2),
              text: target.innerText.trim()
            };
          },
          args: [message.text]
        });

        if (!coords) {
          sendResponse({ success: false, error: `未在页面中找到文本为 "${message.text}" 的元素` });
          return;
        }

        await new Promise(r => setTimeout(r, 400));
        const cdpRes = await cdpPhysicalClick(tabId, coords.x, coords.y);
        sendResponse({ success: true, data: { ...cdpRes, text: coords.text } });
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }

  // 4.4 🌟 CDP 原生截屏缩放接口 (学习自 browser-hands)
  if (message.type === 'CDP_CAPTURE_SCREENSHOT') {
    (async () => {
      try {
        let tabId = message.tabId;
        if (!tabId) {
          const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
          if (!tab) throw new Error('未找到活跃标签页。');
          tabId = tab.id;
        }
        const shotResult = await cdpCaptureScaledScreenshot(tabId, message.options || {});
        sendResponse({ success: true, data: shotResult });
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }

  // 4.5 🌟 Auto-Pilot 专属隔离标签组管理接口 (支持多任务实例池与专属标签页)
  if (message.type === 'GUIHAND_GET_GROUP') {
    (async () => {
      try {
        const session = await getOrCreateIsolatedGroup(
          message.url || 'about:blank',
          message.sessionId || null,
          message.taskName || 'Auto-Pilot'
        );
        sendResponse({ success: true, data: session });
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }

  if (message.type === 'GUIHAND_SET_STATUS') {
    (async () => {
      try {
        await updateIsolatedGroupStatus(message.statusText, message.color, message.sessionId);
        sendResponse({ success: true });
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }

  // 4.5.1 🌟 人类主动聚焦查看指定任务专属标签页 (绝不自动偷切焦点)
  if (message.type === 'GUIHAND_FOCUS_TAB') {
    (async () => {
      try {
        let targetTabId = message.tabId;
        if (!targetTabId && message.sessionId && isolatedTabSessions.has(message.sessionId)) {
          targetTabId = isolatedTabSessions.get(message.sessionId).tabId;
        }
        if (!targetTabId && isolatedTabSessions.size > 0) {
          const first = isolatedTabSessions.values().next().value;
          if (first) targetTabId = first.tabId;
        }
        if (targetTabId) {
          await chrome.tabs.update(targetTabId, { active: true });
          const t = await chrome.tabs.get(targetTabId).catch(() => null);
          if (t && t.windowId) {
            await chrome.windows.update(t.windowId, { focused: true }).catch(() => {});
          }
        }
        sendResponse({ success: true, tabId: targetTabId });
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }

  // 4.6 网址临时渲染截图 (已升级优先使用标签组隔离与 CDP 原生硬件缩放)
  if (message.type === 'CAPTURE_URL_SCREENSHOT') {
    (async () => {
      try {
        const targetUrl = message.url;
        if (!targetUrl) throw new Error('缺少目标网址 URL');

        // 在标签组中打开或创建临时 Tab
        const tempTab = await chrome.tabs.create({ url: targetUrl, active: false });

        // 等待网页完全加载
        await new Promise((resolve) => {
          const listener = (tabId, changeInfo) => {
            if (tabId === tempTab.id && changeInfo.status === 'complete') {
              chrome.tabs.onUpdated.removeListener(listener);
              resolve();
            }
          };
          chrome.tabs.onUpdated.addListener(listener);
          setTimeout(resolve, 8000); // 8秒超时保护
        });

        // 缓冲确保动效/字体渲染完整
        await new Promise(r => setTimeout(r, 1200));

        // 尝试通过 CDP 原生缩放截屏
        let dataUrl;
        try {
          const cdpShot = await cdpCaptureScaledScreenshot(tempTab.id, { quality: 80, scale: 0.8 });
          dataUrl = cdpShot.dataUrl;
        } catch (cdpErr) {
          // 降级使用 captureVisibleTab
          await chrome.tabs.update(tempTab.id, { active: true });
          await new Promise(r => setTimeout(r, 300));
          dataUrl = await new Promise((resolve, reject) => {
            chrome.tabs.captureVisibleTab(tempTab.windowId, { format: 'jpeg', quality: 80 }, (res) => {
              if (chrome.runtime.lastError || !res) return reject(new Error('截图失败'));
              resolve(res);
            });
          });
        }

        // 清理临时 Tab
        await chrome.tabs.remove(tempTab.id).catch(() => {});

        sendResponse({ success: true, dataUrl });
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }
});

// --------------------------------------------------------------------------
// 5. 辅助函数：TabId 智能解析与页面加载等待 (无侵入、不抢焦点)
// --------------------------------------------------------------------------
async function resolveTabId(providedTabId) {
  if (providedTabId !== undefined && providedTabId !== null) {
    const num = typeof providedTabId === 'string' ? parseInt(providedTabId, 10) : providedTabId;
    if (!isNaN(num)) {
      return num;
    }
  }
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab && tab.id) {
    return tab.id;
  }
  throw new Error('未提供有效 tabId 且当前无活跃标签页');
}

const MIN_TAB_LOAD_TIMEOUT_MS = 100;
const MAX_TAB_LOAD_TIMEOUT_MS = 30000;

function clampActionTimeout(timeoutMs, fallbackMs = 15000) {
  const n = Number(timeoutMs);
  if (!Number.isFinite(n) || n <= 0) return fallbackMs;
  const ms = Math.trunc(n);
  if (ms < MIN_TAB_LOAD_TIMEOUT_MS) return MIN_TAB_LOAD_TIMEOUT_MS;
  if (ms > MAX_TAB_LOAD_TIMEOUT_MS) return MAX_TAB_LOAD_TIMEOUT_MS;
  return ms;
}

async function waitForTabCondition(tabId, { mode, selector, text, timeoutMs = 10000 }) {
  const safeTimeout = clampActionTimeout(timeoutMs, 10000);
  const start = Date.now();
  const deadline = start + safeTimeout;

  const runOnce = async (remainingMs) => {
    const res = await chrome.scripting.executeScript({
      target: { tabId },
      args: [mode, selector || '', text || '', remainingMs],
      func: (m, sel, needle, limitMs) =>
        new Promise((resolve) => {
          const isVisible = (el) => {
            if (!el) return false;
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) return false;
            const st = window.getComputedStyle(el);
            return st.display !== 'none' && st.visibility !== 'hidden' && st.opacity !== '0';
          };
          const check = () => {
            if (m === 'element') {
              try {
                const list = document.querySelectorAll(sel);
                for (let i = 0; i < list.length; i++) {
                  if (isVisible(list[i])) return true;
                }
              } catch {
                return false;
              }
              return false;
            }
            if (m === 'text') {
              if (!document.body || !needle) return false;
              const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
              let node;
              while ((node = walker.nextNode())) {
                if (node.nodeValue && node.nodeValue.includes(needle) && isVisible(node.parentElement)) {
                  return true;
                }
              }
              return false;
            }
            return false;
          };
          if (check()) return resolve({ found: true, immediate: true });
          let done = false;
          const finish = (found) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            observer.disconnect();
            resolve({ found });
          };
          const observer = new MutationObserver(() => {
            if (check()) finish(true);
          });
          const root = document.documentElement || document.body;
          if (!root) return resolve({ found: false });
          observer.observe(root, {
            childList: true,
            subtree: true,
            characterData: m === 'text',
            attributes: true,
            attributeFilter: ['class', 'style', 'hidden', 'disabled', 'aria-hidden'],
          });
          const timer = setTimeout(() => finish(false), Math.max(50, limitMs));
        }),
    });
    return res && res[0] ? res[0].result : { found: false };
  };

  let navRetried = false;
  while (Date.now() < deadline) {
    const remaining = Math.max(50, deadline - Date.now());
    try {
      const outcome = await runOnce(remaining);
      if (outcome && outcome.found) {
        return { success: true, found: true, via: 'mutation_observer', elapsed: Date.now() - start, tabId };
      }
      break;
    } catch (err) {
      // Page navigation can tear down the injected context; wait for load once and re-arm.
      if (!navRetried && Date.now() + 100 < deadline) {
        navRetried = true;
        await waitForTabLoaded(tabId, Math.max(100, deadline - Date.now()));
        continue;
      }
      throw new Error(`等待${mode === 'text' ? '文本' : `元素 [${selector}]`}失败: ${err?.message || 'context destroyed'}`);
    }
  }
  throw new Error(`等待${mode === 'text' ? '文本' : `元素 [${selector}]`}超时 (${safeTimeout}ms)`);
}

async function waitForDomStable(tabId, { quietMs = 500, timeoutMs = 10000 }) {
  const safeTimeout = clampActionTimeout(timeoutMs, 10000);
  const start = Date.now();
  const res = await chrome.scripting.executeScript({
    target: { tabId },
    args: [quietMs, safeTimeout],
    func: (qMs, limitMs) =>
      new Promise((resolve) => {
        let done = false;
        let quietTimer = null;
        const finish = (idle) => {
          if (done) return;
          done = true;
          clearTimeout(maxTimer);
          clearTimeout(quietTimer);
          observer.disconnect();
          resolve({ idle });
        };
        const arm = () => {
          clearTimeout(quietTimer);
          if (document.readyState === 'complete') {
            quietTimer = setTimeout(() => finish(true), qMs);
          }
        };
        const observer = new MutationObserver(() => arm());
        const root = document.documentElement || document.body;
        if (root) {
          observer.observe(root, { childList: true, subtree: true, attributes: true, characterData: true });
        }
        if (document.readyState !== 'complete') {
          window.addEventListener('load', arm, { once: true });
        }
        arm();
        const maxTimer = setTimeout(() => finish(false), Math.max(qMs, limitMs));
      }),
  });
  const outcome = res && res[0] ? res[0].result : { idle: false };
  return {
    success: true,
    idle: Boolean(outcome?.idle),
    timeout: !outcome?.idle,
    via: 'dom_stable_fallback',
    elapsed: Date.now() - start,
    tabId,
  };
}

async function waitForTabIdle(tabId, timeoutMs = 10000, quietMs = 500) {
  const safeTimeout = clampActionTimeout(timeoutMs, 10000);
  const start = Date.now();
  let acquired = false;
  let addedIdleFlag = false;
  let state = null;
  try {
    await acquireCdp(tabId);
    acquired = true;
    const tab = await chrome.tabs.get(tabId);
    const pageKey = pageKeyOf(tab?.pendingUrl || tab?.url || '');
    state = getDiagState(tabId, pageKey ? pageKey.origin : '');
    if (!state.enabled.has('Network') && !state.enabled.has('NetworkIdle')) {
      const enableRes = await sendCDPCommand(tabId, 'Network.enable', {}, 2500);
      if (enableRes?.timedOut || enableRes?.error) {
        throw new Error(enableRes?.error || 'Network.enable timed out');
      }
      state.enabled.add('NetworkIdle');
      addedIdleFlag = true;
    }
    const idleResult = await new Promise((resolve) => {
      let done = false;
      let quietTimer = null;
      let staleTimer = null;
      let maxTimer = null;
      let unregister = () => {};
      const finish = (payload) => {
        if (done) return;
        done = true;
        clearTimeout(quietTimer);
        clearTimeout(staleTimer);
        clearTimeout(maxTimer);
        unregister();
        resolve(payload);
      };
      const scheduleQuietCheck = () => {
        clearTimeout(quietTimer);
        clearTimeout(staleTimer);
        const activeCount = countActiveNetReqs(state);
        if (activeCount === 0) {
          quietTimer = setTimeout(() => {
            if (countActiveNetReqs(state) === 0) {
              finish({ idle: true, timeout: false });
            } else {
              scheduleQuietCheck();
            }
          }, quietMs);
        } else {
          // Single-shot wake-up when oldest active request crosses IDLE_STALE_REQ_MS.
          let oldestTs = Date.now();
          for (const meta of state.activeNetReqs.values()) {
            if (meta && meta.startTs < oldestTs) oldestTs = meta.startTs;
          }
          const waitMs = Math.max(50, IDLE_STALE_REQ_MS - (Date.now() - oldestTs) + 25);
          staleTimer = setTimeout(scheduleQuietCheck, waitMs);
        }
      };
      unregister = registerTabWaiter(tabId, {
        onNetActivity: scheduleQuietCheck,
        onCancel: (reason) => finish({ idle: false, timeout: false, cancelled: true, reason }),
      });
      maxTimer = setTimeout(() => finish({ idle: false, timeout: true }), safeTimeout);
      scheduleQuietCheck();
    });
    if (idleResult.cancelled) {
      return await waitForDomStable(tabId, { quietMs, timeoutMs: Math.max(100, safeTimeout - (Date.now() - start)) });
    }
    return {
      success: true,
      idle: Boolean(idleResult.idle),
      timeout: Boolean(idleResult.timeout),
      via: 'cdp_network_idle',
      elapsed: Date.now() - start,
      tabId,
    };
  } catch {
    return await waitForDomStable(tabId, { quietMs, timeoutMs: Math.max(100, safeTimeout - (Date.now() - start)) });
  } finally {
    if (addedIdleFlag && state) {
      state.enabled.delete('NetworkIdle');
      if (!state.enabled.has('Network')) {
        state.activeNetReqs.clear();
      }
    }
    if (acquired) releaseCdp(tabId);
  }
}

function waitForTabLoaded(tabId, timeoutMs = 25000) {
  const clamped = clampActionTimeout(timeoutMs, 25000);
  const safeTimeoutMs = clamped <= MAX_TAB_LOAD_TIMEOUT_MS ? clamped : MAX_TAB_LOAD_TIMEOUT_MS;
  return new Promise((resolve) => {
    let finished = false;
    const start = Date.now();

    const cleanup = () => {
      finished = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
    };

    const timer = setTimeout(() => {
      if (!finished) {
        cleanup();
        resolve({ loaded: false, timeout: true, elapsed: Date.now() - start });
      }
    }, safeTimeoutMs);

    const listener = (updatedTabId, changeInfo) => {
      if (updatedTabId === tabId && changeInfo.status === 'complete') {
        if (!finished) {
          const elapsed = Date.now() - start;
          cleanup();
          resolve({ loaded: true, timeout: false, elapsed });
        }
      }
    };

    chrome.tabs.onUpdated.addListener(listener);

    chrome.tabs.get(tabId).then(t => {
      if (t && t.status === 'complete' && !finished) {
        const elapsed = Date.now() - start;
        cleanup();
        resolve({ loaded: true, timeout: false, elapsed });
      }
    }).catch(() => {});
  });
}

// --------------------------------------------------------------------------
// 5.9 远程指令安全护栏 (纵深防御：即使本地 Bridge 被滥用也无法越权)
//   - 只允许白名单内的动作名
//   - 只允许 http/https/about:blank，拒绝 chrome://、扩展页、file://、javascript: 等
//   - 网页访问权限需用户在侧边栏显式授予 (optional_host_permissions)
// --------------------------------------------------------------------------
const WEB_ORIGINS = ['http://*/*', 'https://*/*'];
const REMOTE_ACTIONS = new Set([
  'open_sidepanel', 'create_tab', 'close_tab', 'navigate', 'click', 'type',
  'screenshot', 'getElements', 'getAxSnapshot', 'getDiagnostics', 'scroll', 'keypress', 'waitForElement',
  'waitForText', 'waitForIdle', 'waitForLoad', 'getActiveTab', 'getTabContent', 'listTabs', 'cleanup_context',
  'keep_video_playing', 'highlight', 'clear_highlight',
]);
const NO_TAB_ACTIONS = new Set(['open_sidepanel', 'listTabs', 'cleanup_context', 'create_tab']);
const PROTECTED_HOSTS = ['chromewebstore.google.com', 'chrome.google.com'];

function isSafeWebUrl(url, { allowEmpty = true } = {}) {
  if (url === 'about:blank') return true;
  if (!url) return allowEmpty;
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    return !PROTECTED_HOSTS.some((h) => u.hostname === h || u.hostname.endsWith('.' + h));
  } catch {
    return false;
  }
}

async function hasWebAccess() {
  try {
    return await chrome.permissions.contains({ origins: WEB_ORIGINS });
  } catch {
    return false;
  }
}

async function guardRemoteAction(action, data = {}) {
  if (!REMOTE_ACTIONS.has(action)) {
    throw new Error(`GuiHand 扩展拒绝未授权的远程动作: ${action}`);
  }
  if ((action === 'navigate' || action === 'create_tab') && data.url && !isSafeWebUrl(data.url)) {
    throw new Error('GuiHand 扩展仅允许打开 http/https 网页 (已拒绝 chrome://、扩展页、file://、javascript: 等)');
  }
  if (action === 'open_sidepanel') return;
  if (!(await hasWebAccess())) {
    throw new Error('GuiHand 尚未获得网页访问权限：请打开 GuiHand 侧边栏点击「授予网页访问权限」后重试');
  }
  if (action === 'listTabs') return;
  if (NO_TAB_ACTIONS.has(action)) return;
  const tabId = await resolveTabId(data.tabId);
  const tab = await chrome.tabs.get(tabId);
  const url = tab.pendingUrl || tab.url || '';
  if (!isSafeWebUrl(url, { allowEmpty: false })) {
    throw new Error(`GuiHand 扩展拒绝操作受保护或无法验证 URL 的页面 (${url.split('?')[0].slice(0, 80)})`);
  }
}

async function handleRemoteAction(action, data = {}) {
  await guardRemoteAction(action, data);
  return handleBackgroundAction(action, data);
}

// --------------------------------------------------------------------------
// 6. 统一底层标签页独立动作处理器 (彻底解耦全局 Active Tab，支持纯后台运行)
// --------------------------------------------------------------------------
async function handleBackgroundAction(action, data = {}) {
  // 6.0 唤起/打开 GuiHand 侧边栏界面
  if (action === 'open_sidepanel') {
    let sidepanelOpened = false;
    let targetWindowId = null;
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tab) targetWindowId = tab.windowId;
      if (targetWindowId && chrome.sidePanel && chrome.sidePanel.open) {
        await chrome.sidePanel.open({ windowId: targetWindowId });
        sidepanelOpened = true;
      }
    } catch (e) {
      console.warn('[GuiHand] chrome.sidePanel.open 需要用户手势，降级以全功能页面打开:', e.message);
    }

    if (!sidepanelOpened) {
      const sidepanelUrl = chrome.runtime.getURL('sidepanel.html');
      const newTab = await chrome.tabs.create({ url: sidepanelUrl, active: true });
      return { success: true, mode: 'tab', tabId: newTab.id, url: sidepanelUrl };
    }
    return { success: true, mode: 'native_sidepanel', windowId: targetWindowId };
  }

  // 6.1 静默创建后台隔离标签页 (active: false)
  if (action === 'create_tab') {
    const { url = 'about:blank' } = data;
    const newTab = await chrome.tabs.create({ url, active: false });
    registerTabWatchdog(newTab.id);
    let safeUrl = 'about:blank';
    try {
      const parsed = new URL(String(url));
      safeUrl = parsed.origin !== 'null' ? `${parsed.origin}${parsed.pathname}` : String(url).split(/[?#]/)[0];
    } catch {
      safeUrl = String(url || '').split(/[?#]/)[0];
    }
    const logSafeUrl = String(safeUrl).replace(/[\r\n\p{Cc}]/gu, '');
    console.log(`[GuiHand Background] 静默创建后台隔离标签页 #${Number(newTab.id)} (URL: ${logSafeUrl})`);
    return { success: true, tabId: newTab.id };
  }

  // 6.2 安全销毁指定标签页
  if (action === 'close_tab') {
    const targetTabId = data.tabId;
    if (!targetTabId) throw new Error('缺少 tabId 参数');
    clearTabWatchdog(targetTabId);
    if (attachedTabs.has(targetTabId)) {
      await detachCDP(targetTabId).catch(() => {});
    }
    await chrome.tabs.remove(targetTabId).catch(() => {});
    const numericTabId = Number(targetTabId);
    console.log(`[GuiHand Background] 已安全销毁标签页 #${Number.isInteger(numericTabId) ? numericTabId : 'invalid'}`);
    return { success: true, tabId: targetTabId };
  }

  // 6.3 页面导航 (若提供 tabId 则坚决不切前台，保持后台运行)
  if (action === 'navigate') {
    const { url, tabId } = data;
    if (!url) throw new Error('缺少 url 参数');
    if (tabId) {
      refreshTabWatchdog(tabId);
      await chrome.tabs.update(tabId, { url });
      const loadRes = await waitForTabLoaded(tabId, data.timeout || 25000);
      return { success: true, tabId, url, ...loadRes };
    } else {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tab && tab.id) {
        await chrome.tabs.update(tab.id, { url });
        const loadRes = await waitForTabLoaded(tab.id, data.timeout || 25000);
        return { success: true, tabId: tab.id, url, ...loadRes };
      } else {
        const newTab = await chrome.tabs.create({ url, active: true });
        const loadRes = await waitForTabLoaded(newTab.id, data.timeout || 25000);
        return { success: true, tabId: newTab.id, url, ...loadRes };
      }
    }
  }

  // 6.4 模拟真实点击 (支持 uid+snapshotId 二次校验、遮挡检测、dispatched 防双发，优先 CDP 物理点击)
  if (action === 'click') {
    const targetTabId = await resolveTabId(data.tabId);
    refreshTabWatchdog(targetTabId);
    const { selector, text, uid, snapshotId, humanLike = false } = data;
    if (uid) {
      if (!snapshotId) throw new Error('使用 uid 点击时必须提供 snapshotId');
      const tab = await chrome.tabs.get(targetTabId);
      const entry = await resolveAxNode(targetTabId, tab.pendingUrl || tab.url || '', snapshotId, uid);
      await acquireCdp(targetTabId);
      try {
        await sendCDPCommand(targetTabId, 'DOM.scrollIntoViewIfNeeded', { backendNodeId: entry.backendDOMNodeId }, 2500);
        const boxRes = await sendCDPCommand(targetTabId, 'DOM.getBoxModel', { backendNodeId: entry.backendDOMNodeId }, 2500);
        const contentQuad = boxRes?.model?.content;
        const resolved = await sendCDPCommand(targetTabId, 'DOM.resolveNode', { backendNodeId: entry.backendDOMNodeId }, 2500);
        const objectId = resolved?.object?.objectId;
        if (Array.isArray(contentQuad) && contentQuad.length >= 8) {
          const x = Math.round((contentQuad[0] + contentQuad[2] + contentQuad[4] + contentQuad[6]) / 4);
          const y = Math.round((contentQuad[1] + contentQuad[3] + contentQuad[5] + contentQuad[7]) / 4);
          // Hit-test occlusion check before firing a trusted mousePressed.
          if (objectId) {
            const occRes = await sendCDPCommand(
              targetTabId,
              'Runtime.callFunctionOn',
              {
                objectId,
                arguments: [{ value: x }, { value: y }],
                functionDeclaration: 'function(px, py){ const hit = document.elementFromPoint(px, py); if (!hit || hit === this || this.contains(hit)) return { occluded: false }; return { occluded: true, by: hit.tagName ? hit.tagName.toLowerCase() : "overlay" }; }',
                returnByValue: true,
              },
              2000,
            );
            if (occRes?.result?.value?.occluded) {
              throw new Error(`Target occluded by <${occRes.result.value.by}>. Dismiss overlay or re-snapshot.`);
            }
          }
          try {
            const cdpRes = await cdpPhysicalClick(targetTabId, x, y, { humanLike: Boolean(humanLike) });
            if (cdpRes && cdpRes.success) return { success: true, tabId: targetTabId, via: 'cdp_ax_uid', isTrusted: true };
          } catch (cdpErr) {
            if (cdpErr?.dispatched) {
              throw new Error(`Click partially dispatched via CDP (${cdpErr.message}); refused synthetic fallback to prevent double-click.`);
            }
          }
        }
        if (!objectId) throw new Error('无法解析目标节点。请重新调用 browser_read(mode="snapshot")。');
        const clickRes = await sendCDPCommand(
          targetTabId,
          'Runtime.callFunctionOn',
          { objectId, functionDeclaration: 'function(){ this.scrollIntoView({ block: "center", behavior: "instant" }); this.click(); return true; }', returnByValue: true },
          2500,
        );
        if (clickRes?.error) throw new Error(clickRes.error);
        return { success: true, tabId: targetTabId, via: 'dom_ax_uid' };
      } finally {
        releaseCdp(targetTabId);
      }
    }
    if (!selector && !text) throw new Error('缺少 selector 或 text 参数');

    let clickSuccess = false;
    let cdpVia = 'dom_fallback';
    try {
      const [{ result: coords }] = await chrome.scripting.executeScript({
        target: { tabId: targetTabId },
        func: (sel, txt) => {
          let el = sel ? document.querySelector(sel) : null;
          if (!el && txt) {
            const candidates = Array.from(document.querySelectorAll('button, a, div, span, p, li, label, [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="option"]')).filter(node => {
              if (node.offsetHeight <= 0 || node.offsetWidth <= 0) return false;
              return (node.innerText || node.textContent || '').trim() === txt.trim();
            });
            el = candidates[candidates.length - 1] || null;
          }
          if (!el) return null;
          el.scrollIntoView({ block: 'center', behavior: 'instant' });
          const rect = el.getBoundingClientRect();
          const x = Math.round(rect.left + rect.width / 2);
          const y = Math.round(rect.top + rect.height / 2);
          const hit = document.elementFromPoint(x, y);
          if (hit && hit !== el && !el.contains(hit)) {
            return { occluded: true, by: hit.tagName ? hit.tagName.toLowerCase() : 'overlay' };
          }
          return { x, y, occluded: false };
        },
        args: [selector || null, text || null]
      });
      if (coords?.occluded) {
        throw Object.assign(
          new Error(`Target occluded by <${coords.by}>. Dismiss overlay or re-snapshot.`),
          { occluded: true },
        );
      }
      if (coords) {
        const cdpRes = await cdpPhysicalClick(targetTabId, coords.x, coords.y, { humanLike: Boolean(humanLike) });
        if (cdpRes && cdpRes.success) {
          clickSuccess = true;
          cdpVia = 'cdp_input';
        }
      }
    } catch (e) {
      if (e?.occluded) throw e;
      if (e?.dispatched) {
        throw new Error(`Click partially dispatched via CDP (${e.message}); refused synthetic fallback to prevent double-click.`);
      }
    }

    if (!clickSuccess) {
      await chrome.scripting.executeScript({
        target: { tabId: targetTabId },
        func: (sel, txt) => {
          let el = sel ? document.querySelector(sel) : null;
          if (!el && txt) {
            const candidates = Array.from(document.querySelectorAll('button, a, div, span, p, li, label, [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="option"]')).filter(node => {
              if (node.offsetHeight <= 0 || node.offsetWidth <= 0) return false;
              return (node.innerText || node.textContent || '').trim() === txt.trim();
            });
            el = candidates[candidates.length - 1] || null;
          }
          if (!el) throw new Error('未找到元素: ' + (sel || txt));
          el.scrollIntoView({ block: 'center', behavior: 'instant' });
          el.click();
          return true;
        },
        args: [selector || null, text || null]
      });
    }
    return { success: true, tabId: targetTabId, via: cdpVia, ...(cdpVia === 'cdp_input' ? { isTrusted: true } : {}) };
  }

  // 6.5 模拟真实输入 (优先 CDP Input.insertText/dispatchKeyEvent 兼容富文本/IME，敏感字段免回读)
  if (action === 'type') {
    const targetTabId = await resolveTabId(data.tabId);
    refreshTabWatchdog(targetTabId);
    const { selector, text, uid, snapshotId, humanLike = false } = data;
    const expectedText = text || '';
    if (uid) {
      if (!snapshotId) throw new Error('使用 uid 输入时必须提供 snapshotId');
      const tab = await chrome.tabs.get(targetTabId);
      const entry = await resolveAxNode(targetTabId, tab.pendingUrl || tab.url || '', snapshotId, uid);
      await acquireCdp(targetTabId);
      try {
        await sendCDPCommand(targetTabId, 'DOM.scrollIntoViewIfNeeded', { backendNodeId: entry.backendDOMNodeId }, 2500);
        const focusRes = await sendCDPCommand(targetTabId, 'DOM.focus', { backendNodeId: entry.backendDOMNodeId }, 2500);
        if (focusRes?.error) throw new Error(focusRes.error);
        try {
          await cdpPhysicalType(targetTabId, expectedText, { humanLike: Boolean(humanLike) });
          return { success: true, tabId: targetTabId, isCdp: true, isTrusted: true, via: 'cdp_ax_uid' };
        } catch (cdpErr) {
          if (cdpErr?.dispatched) {
            throw new Error(`Type partially dispatched via CDP (${cdpErr.message}); refused fallback to avoid duplicate input.`);
          }
        }
        const resolved = await sendCDPCommand(targetTabId, 'DOM.resolveNode', { backendNodeId: entry.backendDOMNodeId }, 2500);
        const objectId = resolved?.object?.objectId;
        if (!objectId) throw new Error('无法解析输入节点。请重新调用 browser_read(mode="snapshot")。');
        const setRes = await sendCDPCommand(
          targetTabId,
          'Runtime.callFunctionOn',
          {
            objectId,
            arguments: [{ value: expectedText }],
            functionDeclaration: 'function(val){ this.focus(); if(this.isContentEditable){ this.textContent = val; } else { const proto = this.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set; if(setter) setter.call(this, val); else this.value = val; } this.dispatchEvent(new InputEvent("input", { bubbles: true, cancelable: true, inputType: "insertText", data: val })); this.dispatchEvent(new Event("change", { bubbles: true })); return true; }',
            returnByValue: true,
          },
          2500,
        );
        if (setRes?.error) throw new Error(setRes.error);
        return { success: true, tabId: targetTabId, isCdp: false, via: 'dom_ax_uid' };
      } finally {
        releaseCdp(targetTabId);
      }
    }
    if (!selector) throw new Error('缺少 selector 参数');

    const [{ result: prep }] = await chrome.scripting.executeScript({
      target: { tabId: targetTabId },
      func: (sel, clearFirst) => {
        const el = document.querySelector(sel);
        if (!el) throw new Error('未找到输入框: ' + sel);
        el.scrollIntoView({ block: 'center', behavior: 'instant' });
        el.focus();
        const tp = (el.getAttribute('type') || '').toLowerCase();
        const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
        const meta = `${el.name || ''} ${el.id || ''} ${el.getAttribute('aria-label') || ''} ${el.placeholder || ''}`;
        const sensitive =
          tp === 'password' ||
          /password|cc-|one-time-code/.test(ac) ||
          /pass(word|wd)?|pwd|passcode|card.?num|cc-?num|credit|cvv|cvc|security.?code|otp|one.?time|2fa|totp|ssn|密码|口令|卡号|验证码|安全码/i.test(meta);
        if (clearFirst) {
          if (el.isContentEditable) {
            try {
              const range = document.createRange();
              range.selectNodeContents(el);
              const selection = window.getSelection();
              selection.removeAllRanges();
              selection.addRange(range);
              document.execCommand('delete', false);
            } catch {
              el.textContent = '';
            }
          } else if ('value' in el && el.value) {
            const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            const nativeSetter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
            if (nativeSetter) nativeSetter.call(el, '');
            else el.value = '';
            el.dispatchEvent(new Event('input', { bubbles: true }));
          }
        }
        return { sensitive, isContentEditable: Boolean(el.isContentEditable) };
      },
      args: [selector, Boolean(humanLike)]
    });

    let typedByCdp = false;
    try {
      await cdpPhysicalType(targetTabId, expectedText, { humanLike: Boolean(humanLike) });
      if (prep?.sensitive || prep?.isContentEditable) {
        // Never read back sensitive input values; rich-text editors may normalize whitespace/markup.
        typedByCdp = true;
      } else {
        const verifyRes = await chrome.scripting.executeScript({
          target: { tabId: targetTabId },
          func: (sel) => {
            const el = document.querySelector(sel);
            if (!el) return null;
            return 'value' in el ? String(el.value ?? '') : (el.innerText || el.textContent || '');
          },
          args: [selector]
        });
        const actualVal = verifyRes && verifyRes[0] ? verifyRes[0].result : null;
        typedByCdp = actualVal === expectedText || (actualVal !== null && actualVal.endsWith(expectedText));
      }
    } catch (e) {
      if (e?.dispatched) {
        throw new Error(`Type partially dispatched via CDP (${e.message}); refused fallback to avoid duplicate input.`);
      }
    }

    if (!typedByCdp) {
      await chrome.scripting.executeScript({
        target: { tabId: targetTabId },
        func: (sel, val) => {
          const el = document.querySelector(sel);
          if (!el) throw new Error('未找到输入框: ' + sel);
          el.focus();
          if (el.isContentEditable) {
            el.textContent = val;
          } else {
            const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            const nativeSetter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
            if (nativeSetter) {
              nativeSetter.call(el, val);
            } else {
              el.value = val;
            }
          }
          el.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true, inputType: 'insertText', data: val }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        },
        args: [selector, expectedText]
      });
    }
    return {
      success: true,
      tabId: targetTabId,
      isCdp: typedByCdp,
      via: typedByCdp ? 'cdp_input' : 'dom_fallback',
      ...(typedByCdp ? { isTrusted: true } : {}),
    };
  }

  // 6.6 CDP 原生硬件加速截屏 (原生支持后台 Tab，免去前台激活)
  if (action === 'screenshot') {
    const targetTabId = await resolveTabId(data.tabId);
    refreshTabWatchdog(targetTabId);
    try {
      const shotResult = await cdpCaptureScaledScreenshot(targetTabId, data.options || { quality: 80, scale: 0.8 });
      return { dataUrl: shotResult.dataUrl, width: shotResult.width, height: shotResult.height, isNativeCdp: true, tabId: targetTabId };
    } catch (e) {
      // Fail closed on background tabs: never capture an unrelated active tab via captureVisibleTab(null).
      const targetTab = await chrome.tabs.get(targetTabId);
      const targetUrl = targetTab.pendingUrl || targetTab.url || '';
      if (!targetTab.active || !isSafeWebUrl(targetUrl, { allowEmpty: false })) {
        throw new Error('CDP 截屏失败且目标标签页非当前受允许的活动页，已拒绝回退截屏以防泄露其他标签页。');
      }
      return new Promise((resolve, reject) => {
        chrome.tabs.captureVisibleTab(targetTab.windowId, { format: 'jpeg', quality: 80 }, (dataUrl) => {
          if (chrome.runtime.lastError || !dataUrl) {
            return reject(new Error(chrome.runtime.lastError ? chrome.runtime.lastError.message : '截图返回为空'));
          }
          resolve({ dataUrl, tabId: targetTabId });
        });
      });
    }
  }

  // 6.7 提取页面交互元素 (在指定后台 Tab 中执行：表单/按钮优先 + 自动选择器兜底 + 零空字段)
  if (action === 'getElements') {
    const targetTabId = await resolveTabId(data.tabId);
    refreshTabWatchdog(targetTabId);
    const results = await chrome.scripting.executeScript({
      target: { tabId: targetTabId },
      func: () => {
        const esc = (s) => (window.CSS && typeof CSS.escape === 'function' ? CSS.escape(s) : String(s).replace(/["\\]/g, '\\$&'));
        const attrSel = (tag, attr, val) => `${tag}[${attr}=${JSON.stringify(val)}]`;
        const isUnique = (sel) => {
          try { return document.querySelectorAll(sel).length === 1; } catch { return false; }
        };
        const buildSelector = (el, tag) => {
          if (el.id) return `#${esc(el.id)}`;
          if (el.name) {
            const byName = attrSel(tag, 'name', el.name);
            if (isUnique(byName)) return byName;
          }
          const aria = (el.getAttribute('aria-label') || '').trim();
          if (aria && aria.length <= 48) {
            const byAria = attrSel(tag, 'aria-label', aria);
            if (isUnique(byAria)) return byAria;
          }
          const ph = (el.getAttribute('placeholder') || '').trim();
          if (ph && ph.length <= 48) {
            const byPh = attrSel(tag, 'placeholder', ph);
            if (isUnique(byPh)) return byPh;
          }
          const tp = (el.getAttribute('type') || '').trim();
          if (tp && (tag === 'input' || tag === 'button')) {
            const byType = attrSel(tag, 'type', tp);
            if (isUnique(byType)) return byType;
          }
          return el.name ? attrSel(tag, 'name', el.name) : null;
        };
        const priorityOf = (el) => {
          const tag = el.tagName.toLowerCase();
          if (tag === 'input' || tag === 'textarea' || tag === 'select') return 0;
          if (tag === 'button' || el.getAttribute('role') === 'button') return 1;
          return 2;
        };
        const visible = Array.from(document.querySelectorAll('input, textarea, select, button, [role="button"], a'))
          .filter(el => el.offsetHeight > 0 && el.offsetWidth > 0);
        visible.sort((a, b) => priorityOf(a) - priorityOf(b));
        return visible.slice(0, 80).map(el => {
          const tag = el.tagName.toLowerCase();
          const entry = { tag };
          if (el.id) entry.id = el.id;
          if (el.name) entry.name = el.name;
          const sel = buildSelector(el, tag);
          if (sel) entry.selector = sel;
          const label = (el.innerText || el.getAttribute('aria-label') || el.placeholder || '').replace(/\s+/g, ' ').trim().slice(0, 60);
          if (label) entry.text = label;
          const tp = (el.getAttribute('type') || '').toLowerCase();
          const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
          const meta = `${el.name || ''} ${el.id || ''} ${el.getAttribute('aria-label') || ''} ${el.placeholder || ''}`;
          const isSensitive =
            tp === 'password' ||
            /password|cc-|one-time-code/.test(ac) ||
            /pass(word|wd)?|pwd|passcode|card.?num|cc-?num|credit|cvv|cvc|security.?code|otp|one.?time|2fa|totp|ssn|密码|口令|卡号|验证码|安全码/i.test(meta);
          if (!isSensitive && 'value' in el && typeof el.value === 'string' && el.value.length > 0) {
            entry.value = el.value.slice(0, 80);
          }
          return entry;
        });
      }
    });
    return results && results[0] ? results[0].result : [];
  }

  // 6.7b 提取 CDP 无障碍树快照 + 稳定 uid / snapshotId (DevTools 占用时优雅降级 dom_fallback)
  if (action === 'getAxSnapshot') {
    const targetTabId = await resolveTabId(data.tabId);
    refreshTabWatchdog(targetTabId);
    const tab = await chrome.tabs.get(targetTabId);
    const tabUrl = tab.pendingUrl || tab.url || '';
    if (!isSafeWebUrl(tabUrl, { allowEmpty: false })) {
      throw new Error(`Cannot inspect restricted browser page (${tabUrl.split('?')[0].slice(0, 80)})`);
    }
    try {
      return await buildAxSnapshot(targetTabId, tabUrl);
    } catch (cdpErr) {
      const elements = await handleBackgroundAction('getElements', { tabId: targetTabId });
      const pageKey = pageKeyOf(tabUrl);
      return {
        source: 'dom_fallback',
        tabId: targetTabId,
        url: pageKey ? `${pageKey.origin}${pageKey.pathname}` : '',
        fallbackReason: String(cdpErr?.message || 'CDP unavailable').slice(0, 120),
        nodes: Array.isArray(elements) ? elements : [],
      };
    }
  }

  // 6.7c 被动只读 Console / Network 诊断（双层脱敏 + 跨源隔离 + 绝不采集 Body/Auth 头）
  if (action === 'getDiagnostics') {
    const kind = data.kind === 'network' ? 'network' : 'console';
    const targetTabId = await resolveTabId(data.tabId);
    refreshTabWatchdog(targetTabId);
    const tab = await chrome.tabs.get(targetTabId);
    const tabUrl = tab.pendingUrl || tab.url || '';
    if (!isSafeWebUrl(tabUrl, { allowEmpty: false })) {
      throw new Error(`Cannot inspect restricted browser page (${stripUrlQuery(tabUrl)})`);
    }
    const pageKey = pageKeyOf(tabUrl);
    const domain = kind === 'network' ? 'Network' : 'Runtime';
    try {
      await acquireCdp(targetTabId);
      const state = getDiagState(targetTabId, pageKey ? pageKey.origin : '');
      let enabledNow = false;
      try {
        if (!state.enabled.has(domain)) {
          const enableRes = await sendCDPCommand(targetTabId, `${domain}.enable`, {}, 3000);
          if (enableRes?.timedOut || enableRes?.error) {
            throw new Error(enableRes?.error || `${domain}.enable timed out`);
          }
          state.enabled.add(domain);
          enabledNow = true;
        }
        const entries = (kind === 'network' ? state.network : state.console).slice(-MAX_DIAG_ENTRIES);
        return {
          source: 'cdp',
          kind,
          tabId: targetTabId,
          url: pageKey ? `${pageKey.origin}${pageKey.pathname}` : '',
          enabledNow,
          ...(enabledNow
            ? { note: 'Capture started now; reload or trigger the action to record new events.' }
            : {}),
          entries,
        };
      } finally {
        releaseCdp(targetTabId);
      }
    } catch (cdpErr) {
      return {
        source: 'unavailable',
        kind,
        tabId: targetTabId,
        reason: redactDiagnosticText(cdpErr?.message || 'CDP unavailable').slice(0, 120),
        entries: [],
      };
    }
  }

  // 6.8 模拟物理滚动
  if (action === 'scroll') {
    const targetTabId = await resolveTabId(data.tabId);
    refreshTabWatchdog(targetTabId);
    const { direction, amount = 400 } = data;
    const deltaY = direction === 'up' ? -amount : amount;
    try {
      await cdpPhysicalScroll(targetTabId, deltaY);
    } catch (e) {
      await chrome.scripting.executeScript({
        target: { tabId: targetTabId },
        func: (dy) => { window.scrollBy({ top: dy, behavior: 'smooth' }); },
        args: [deltaY]
      });
    }
    return { success: true, tabId: targetTabId };
  }

  // 6.9 键盘按键模拟 (严格白名单 + 优先 CDP 真实按键 + dispatched 防双发)
  if (action === 'keypress') {
    const targetTabId = await resolveTabId(data.tabId);
    refreshTabWatchdog(targetTabId);
    const { key, selector, uid, snapshotId } = data;
    const def = resolveCdpKeyDef(key);
    if (!def) {
      throw new Error(`不支持或不安全的按键: ${String(key || '').slice(0, 32)} (已拦截组合键/控制字符)`);
    }
    if (uid) {
      if (!snapshotId) throw new Error('使用 uid 按键时必须提供 snapshotId');
      const tab = await chrome.tabs.get(targetTabId);
      const entry = await resolveAxNode(targetTabId, tab.pendingUrl || tab.url || '', snapshotId, uid);
      await acquireCdp(targetTabId);
      try {
        await sendCDPCommand(targetTabId, 'DOM.scrollIntoViewIfNeeded', { backendNodeId: entry.backendDOMNodeId }, 2500);
        const focusRes = await sendCDPCommand(targetTabId, 'DOM.focus', { backendNodeId: entry.backendDOMNodeId }, 2500);
        if (focusRes?.error) throw new Error(focusRes.error);
      } finally {
        releaseCdp(targetTabId);
      }
    } else if (selector) {
      await chrome.scripting.executeScript({
        target: { tabId: targetTabId },
        func: (sel) => {
          const target = document.querySelector(sel);
          if (!target) throw new Error('未找到按键目标元素');
          if (typeof target.focus === 'function') target.focus();
        },
        args: [selector],
      });
    }
    try {
      const cdpRes = await cdpDispatchKey(targetTabId, def.key);
      return { success: true, tabId: targetTabId, via: 'cdp_input', isTrusted: true, key: cdpRes.key };
    } catch (cdpErr) {
      if (cdpErr?.blockedKey) throw cdpErr;
      if (cdpErr?.dispatched) {
        throw new Error(`Keypress partially dispatched via CDP (${cdpErr.message}); refused synthetic fallback.`);
      }
    }
    await chrome.scripting.executeScript({
      target: { tabId: targetTabId },
      func: (k, vk, codeName, sel) => {
        const target = sel ? document.querySelector(sel) : document.activeElement || document.body;
        if (!target) throw new Error('未找到按键目标元素');
        if (typeof target.focus === 'function') target.focus();
        const init = {
          key: k,
          code: codeName || k,
          keyCode: vk || 0,
          which: vk || 0,
          bubbles: true,
          cancelable: true,
        };
        target.dispatchEvent(new KeyboardEvent('keydown', init));
        if (k === 'Enter' || (typeof k === 'string' && k.length === 1)) {
          target.dispatchEvent(new KeyboardEvent('keypress', init));
        }
        target.dispatchEvent(new KeyboardEvent('keyup', init));
      },
      args: [def.key, def.windowsVirtualKeyCode || 0, def.code || def.key, selector || null],
    });
    return { success: true, tabId: targetTabId, via: 'dom_fallback', key: def.key };
  }

  // 6.10 事件驱动等待特定可见元素出现 (MutationObserver + 导航自愈，零 400ms 轮询)
  if (action === 'waitForElement') {
    const targetTabId = await resolveTabId(data.tabId);
    refreshTabWatchdog(targetTabId);
    const { selector, timeout = 10000 } = data;
    if (!selector) throw new Error('waitForElement 缺少 selector 参数');
    return await waitForTabCondition(targetTabId, { mode: 'element', selector, timeoutMs: timeout });
  }

  // 6.10b 事件驱动等待特定可见文本出现 (仅返回布尔状态，不回传页面正文)
  if (action === 'waitForText') {
    const targetTabId = await resolveTabId(data.tabId);
    refreshTabWatchdog(targetTabId);
    const { text, timeout = 10000 } = data;
    if (typeof text !== 'string' || !text.trim()) throw new Error('waitForText 缺少 text 参数');
    return await waitForTabCondition(targetTabId, { mode: 'text', text: text.trim().slice(0, 200), timeoutMs: timeout });
  }

  // 6.10c 事件驱动等待网络/DOM 空闲 (CDP activeNetReqs 安静窗口 + DevTools 冲突降级 DOM 稳定)
  if (action === 'waitForIdle') {
    const targetTabId = await resolveTabId(data.tabId);
    refreshTabWatchdog(targetTabId);
    return await waitForTabIdle(targetTabId, data.timeout || 10000, 500);
  }

  // 6.11 等待页面加载完成
  if (action === 'waitForLoad') {
    const targetTabId = await resolveTabId(data.tabId);
    refreshTabWatchdog(targetTabId);
    const res = await waitForTabLoaded(targetTabId, data.timeout || 15000);
    return { success: true, tabId: targetTabId, ...res };
  }

  // 6.12 提取页面正文 Markdown 内容
  if (action === 'getActiveTab' || action === 'getTabContent') {
    const targetTabId = await resolveTabId(data.tabId);
    refreshTabWatchdog(targetTabId);
    const results = await chrome.scripting.executeScript({
      target: { tabId: targetTabId },
      func: () => ({
        title: document.title,
        url: window.location.href,
        content: document.body ? document.body.innerText : ''
      })
    });
    return results && results[0] ? results[0].result : { title: '', url: '', content: '' };
  }

  // 6.13 列出所有标签页
  if (action === 'listTabs') {
    const tabs = await chrome.tabs.query({});
    return tabs.map(t => ({ id: t.id, title: t.title, url: t.url, groupId: t.groupId, active: t.active }));
  }

  // 6.13.5 网页内瞄准高亮覆盖层 (鼠标完全穿透 + 自动 TTL 消亡看门狗，绝不残留)
  if (action === 'highlight') {
    const targetTabId = await resolveTabId(data.tabId);
    refreshTabWatchdog(targetTabId);
    const selector = typeof data.selector === 'string' ? data.selector.slice(0, 300) : '';
    const text = typeof data.text === 'string' ? data.text.slice(0, 120) : '';
    const label = typeof data.label === 'string' ? data.label.slice(0, 80) : '';
    const tone = data.tone === 'warn' || data.tone === 'ok' ? data.tone : 'target';
    const ttlMs = Math.min(8000, Math.max(250, Number(data.ttlMs) || 1800));
    const results = await chrome.scripting.executeScript({
      target: { tabId: targetTabId },
      args: [selector, text, label, tone, ttlMs],
      func: (sel, needle, badgeLabel, toneKind, ttl) => {
        const prev = document.getElementById('__guihand_cockpit_aim__');
        if (prev) prev.remove();
        if (window.__guihandCockpitAimTimer) {
          clearTimeout(window.__guihandCockpitAimTimer);
        }
        let el = null;
        if (sel) {
          try { el = document.querySelector(sel); } catch {}
        }
        if (!el && needle) {
          const low = needle.trim().toLowerCase();
          const candidates = Array.from(
            document.querySelectorAll('button, a, input, textarea, select, [role="button"], label, span')
          );
          el = candidates.find((node) => {
            const r = node.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) return false;
            const txt = (node.innerText || node.value || node.getAttribute('aria-label') || '').trim().toLowerCase();
            return txt === low || (low.length >= 2 && txt.includes(low));
          }) || null;
        }
        if (!el) return { success: true, found: false };

        let rect = el.getBoundingClientRect();
        if (rect.top < 0 || rect.bottom > window.innerHeight) {
          try { el.scrollIntoView({ block: 'center', behavior: 'instant' }); } catch {}
          rect = el.getBoundingClientRect();
        }
        const color =
          toneKind === 'warn' ? '#fbbf24' : toneKind === 'ok' ? '#34d399' : '#38bdf8';
        const root = document.createElement('div');
        root.id = '__guihand_cockpit_aim__';
        const pad = 5;
        Object.assign(root.style, {
          position: 'fixed',
          left: `${Math.max(0, Math.round(rect.left - pad))}px`,
          top: `${Math.max(0, Math.round(rect.top - pad))}px`,
          width: `${Math.max(12, Math.round(rect.width + pad * 2))}px`,
          height: `${Math.max(12, Math.round(rect.height + pad * 2))}px`,
          border: `2.5px solid ${color}`,
          borderRadius: '8px',
          boxShadow: `0 0 0 2px rgba(15,23,42,0.85), 0 0 18px ${color}66`,
          pointerEvents: 'none',
          zIndex: '2147483647',
          boxSizing: 'border-box',
        });
        if (badgeLabel) {
          const pill = document.createElement('div');
          pill.textContent = badgeLabel;
          Object.assign(pill.style, {
            position: 'absolute',
            left: '-2px',
            top: rect.top > 30 ? '-27px' : `${Math.round(rect.height + pad * 2 + 4)}px`,
            background: 'rgba(15, 23, 42, 0.94)',
            color,
            border: `1.5px solid ${color}`,
            borderRadius: '6px',
            padding: '2px 8px',
            fontSize: '12px',
            fontWeight: '600',
            fontFamily: 'system-ui, -apple-system, sans-serif',
            whiteSpace: 'nowrap',
            pointerEvents: 'none',
          });
          root.appendChild(pill);
        }
        (document.documentElement || document.body).appendChild(root);
        window.__guihandCockpitAimTimer = setTimeout(() => {
          root.remove();
        }, ttl);
        return {
          success: true,
          found: true,
          rect: {
            x: Math.round(rect.left),
            y: Math.round(rect.top),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          },
        };
      },
    });
    return results && results[0] ? results[0].result : { success: true, found: false };
  }

  if (action === 'clear_highlight') {
    const targetTabId = await resolveTabId(data.tabId);
    await chrome.scripting.executeScript({
      target: { tabId: targetTabId },
      func: () => {
        const prev = document.getElementById('__guihand_cockpit_aim__');
        if (prev) prev.remove();
        if (window.__guihandCockpitAimTimer) clearTimeout(window.__guihandCockpitAimTimer);
        return { success: true };
      },
    }).catch(() => {});
    return { success: true };
  }

  // 6.14 内存自愈与全局上下文清理
  if (action === 'cleanup_context') {
    let closedCount = 0;
    for (const [tId] of tabWatchdogs) {
      try {
        if (attachedTabs.has(tId)) await detachCDP(tId).catch(() => {});
        await chrome.tabs.remove(tId);
        closedCount++;
      } catch (e) {}
    }
    tabWatchdogs.clear();
    console.log(`[GuiHand Background] 上下文清理完成，共回收 ${closedCount} 个后台任务标签页。`);
    return { success: true, closedCount };
  }

  // 6.14.5 视频防暂停检测与自动恢复播放 (支持指定 tabId)
  if (action === 'keep_video_playing') {
    const targetTabId = await resolveTabId(data.tabId);
    refreshTabWatchdog(targetTabId);
    const results = await chrome.scripting.executeScript({
      target: { tabId: targetTabId },
      func: async () => {
        const video = document.querySelector('video');
        let modalFound = false;
        let clickedConfirm = false;
        let clickedPlay = false;

        // 1. 检测并关闭“检测到您已离开”等弹窗
        const allEls = Array.from(document.querySelectorAll('button, a, div, span'));
        const hasLeaveWarning = (document.body.innerText || '').includes('检测到您已离开');
        if (hasLeaveWarning) {
          modalFound = true;
          const confirmBtns = allEls.filter(el =>
            el.offsetHeight > 0 && el.offsetWidth > 0 && (el.innerText || '').trim() === '确定'
          );
          const confirmBtn = confirmBtns[confirmBtns.length - 1];
          if (confirmBtn) {
            confirmBtn.click();
            clickedConfirm = true;
          }
        }

        // 2. 如果视频处于暂停且未播放完毕，尝试恢复播放
        let playError = null;
        if (video && video.paused && !video.ended) {
          try {
            await video.play();
            clickedPlay = true;
          } catch (err) {
            playError = err.message;
            // 若因未静音被浏览器拦截，静音后重试
            try {
              video.muted = true;
              await video.play();
              clickedPlay = true;
            } catch (err2) {
              playError = err2.message;
            }
          }
          if (video.paused) {
            const playBtns = allEls.filter(el =>
              el.offsetHeight > 0 && el.offsetWidth > 0 && (el.innerText || '').trim() === '播放'
            );
            const playBtn = playBtns[playBtns.length - 1];
            if (playBtn) {
              playBtn.click();
              clickedPlay = true;
            }
          }
        }

        return {
          hasVideo: !!video,
          paused: video ? video.paused : null,
          ended: video ? video.ended : null,
          currentTime: video ? Math.round(video.currentTime) : null,
          duration: video ? Math.round(video.duration || 0) : null,
          visibilityState: document.visibilityState,
          hidden: document.hidden,
          hasFocus: document.hasFocus(),
          modalFound,
          clickedConfirm,
          clickedPlay,
          playError
        };
      }
    });
    return results && results[0] ? results[0].result : null;
  }

  throw new Error(`[Background] 未知操作指令: ${action}`);
}

// --------------------------------------------------------------------------
// 7. Service Worker 通信长连接下沉 (独立于 Sidepanel，支持 7x24h 纯后台自动化)
//    Protocol v2: 双向 HMAC-SHA256 挑战应答，令牌永不以明文经 WebSocket 传输。
// --------------------------------------------------------------------------
const SERVER_URLS = ['ws://127.0.0.1:3010'];
const BRIDGE_TOKEN_KEY = 'guihand_bridge_token';
const BRIDGE_AUTH_STATE_KEY = 'guihand_bridge_auth';
const NATIVE_EVER_CONNECTED_KEY = 'guihand_native_ever_connected';
let bgWs = null;
let bgCandidateIdx = 0;
let bgReconnectTimer = null;
let bgHeartbeatTimer = null;
let bgAuthed = false;
let bgExpectedServerProof = null;

async function computeWsHmacHex(secret, label, serverNonce, clientNonce) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(String(secret)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign(
    'HMAC',
    key,
    enc.encode(`${label}|${serverNonce}|${clientNonce}`),
  );
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function randomHex32() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function timingSafeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function getBridgeToken() {
  try {
    const stored = await chrome.storage.local.get(BRIDGE_TOKEN_KEY);
    return String(stored[BRIDGE_TOKEN_KEY] || '').trim();
  } catch {
    return '';
  }
}

function setBridgeAuthState(state) {
  try {
    chrome.storage.local.set({ [BRIDGE_AUTH_STATE_KEY]: state });
  } catch {}
}

// 配对令牌变化时立即用新令牌重连
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes[BRIDGE_TOKEN_KEY]) return;
  try {
    if (bgWs) bgWs.close();
  } catch {}
  bgWs = null;
  bgAuthed = false;
  bgExpectedServerProof = null;
  connectBridgeWebSocket();
});

async function connectBridgeWebSocket({ allowDowngrade = false } = {}) {
  // 原生通道已建立时不再连接 127.0.0.1:3010，避免端口抢占者接收指令
  if (nativeActive) return;
  if (!allowDowngrade) {
    try {
      const flag = await chrome.storage.local.get(NATIVE_EVER_CONNECTED_KEY);
      if (flag && flag[NATIVE_EVER_CONNECTED_KEY] === true) {
        // Once Native Messaging succeeded, refuse silent downgrade to WS.
        return;
      }
    } catch {}
  }
  if (bgWs && (bgWs.readyState === WebSocket.OPEN || bgWs.readyState === WebSocket.CONNECTING)) {
    return;
  }
  const token = await getBridgeToken();
  // Re-check nativeActive after await to prevent startup/reconnect races.
  if (nativeActive) return;
  if (!token) {
    // 未配对：不连接本地 Bridge，等待用户在侧边栏粘贴配对令牌
    setBridgeAuthState('missing');
    startBgReconnect();
    return;
  }
  if (bgWs && (bgWs.readyState === WebSocket.OPEN || bgWs.readyState === WebSocket.CONNECTING)) {
    return;
  }
  const url = SERVER_URLS[bgCandidateIdx % SERVER_URLS.length];
  try {
    const ws = new WebSocket(url);
    bgWs = ws;
    bgAuthed = false;
    bgExpectedServerProof = null;

    ws.onopen = () => {
      if (bgWs !== ws) return;
      console.log(`[GuiHand Background] 已连接本地 Bridge，等待服务端挑战: ${url}`);
      if (bgReconnectTimer) {
        clearInterval(bgReconnectTimer);
        bgReconnectTimer = null;
      }
      if (bgHeartbeatTimer) clearInterval(bgHeartbeatTimer);
      // 10s 心跳保活，防止 MV3 Service Worker 意外休眠
      bgHeartbeatTimer = setInterval(() => {
        if (ws && ws.readyState === WebSocket.OPEN && bgAuthed) {
          ws.send(JSON.stringify({ type: 'ping' }));
        }
      }, 10000);
    };

    ws.onmessage = async (event) => {
      try {
        if (bgWs !== ws) return;
        const payload = JSON.parse(event.data);
        if (!payload || typeof payload !== 'object') return;
        if (!bgAuthed && payload.type === 'challenge' && payload.v === 2 && typeof payload.nonce === 'string' && payload.nonce.length >= 32) {
          const clientNonce = randomHex32();
          const clientProof = await computeWsHmacHex(token, 'guihand-ws-client', payload.nonce, clientNonce);
          bgExpectedServerProof = await computeWsHmacHex(token, 'guihand-ws-server', payload.nonce, clientNonce);
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'auth', v: 2, role: 'background', nonce: clientNonce, proof: clientProof }));
          }
          return;
        }
        if (payload.type === 'auth_ok') {
          if (payload.v === 2 && bgExpectedServerProof && timingSafeEqualHex(payload.proof, bgExpectedServerProof)) {
            bgAuthed = true;
            bgExpectedServerProof = null;
            setBridgeAuthState('ok');
          } else {
            bgAuthed = false;
            bgExpectedServerProof = null;
            setBridgeAuthState('invalid');
            try { ws.close(); } catch {}
          }
          return;
        }
        if (payload.type === 'auth_error') {
          bgAuthed = false;
          bgExpectedServerProof = null;
          setBridgeAuthState('invalid');
          console.warn('[GuiHand Background] 配对令牌无效或协议不匹配:', payload.error || '');
          try { ws.close(); } catch {}
          return;
        }
        // 仅在双向 HMAC 认证成功后执行 Bridge 下发的指令
        if (!bgAuthed) return;
        const { id, action, data, tabId, sessionId } = payload;
        if (!action) return;

        const mergedData = { ...(data || {}) };
        if (tabId !== undefined && mergedData.tabId === undefined) mergedData.tabId = tabId;
        if (sessionId !== undefined && mergedData.sessionId === undefined) mergedData.sessionId = sessionId;

        try {
          const res = await handleRemoteAction(action, mergedData);
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ id, type: 'response', data: res }));
          }
        } catch (actErr) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ id, type: 'response', error: actErr.message }));
          }
        }
      } catch (err) {
        console.error('[GuiHand Background] 处理 Bridge 消息异常:', err);
      }
    };

    ws.onclose = () => {
      if (bgWs === ws) {
        bgAuthed = false;
        bgExpectedServerProof = null;
      }
      if (bgHeartbeatTimer) clearInterval(bgHeartbeatTimer);
      startBgReconnect();
    };

    ws.onerror = () => {
      if (bgWs === ws) {
        bgAuthed = false;
        bgExpectedServerProof = null;
      }
      if (bgHeartbeatTimer) clearInterval(bgHeartbeatTimer);
      startBgReconnect();
    };
  } catch (e) {
    startBgReconnect();
  }
}

function startBgReconnect() {
  if (bgReconnectTimer || nativeActive) return;
  bgReconnectTimer = setInterval(() => {
    if (nativeActive) {
      clearInterval(bgReconnectTimer);
      bgReconnectTimer = null;
      return;
    }
    if (!bgWs || bgWs.readyState === WebSocket.CLOSED) {
      bgCandidateIdx++;
      connectBridgeWebSocket();
    }
  }, 4000);
}

// --------------------------------------------------------------------------
// 8. Native Messaging 原生通道 (推荐)：由 Chrome 拉起本机 Host，
//    仅清单 allowed_origins 中的扩展 ID 可连接，无需配对令牌、不占用 TCP 端口。
// --------------------------------------------------------------------------
const NATIVE_HOST_NAME = 'com.guihand.bridge';
const NATIVE_STATE_KEY = 'guihand_native_state';
let nativePort = null;
let nativeActive = false;
let nativeRetryTimer = null;

function setNativeState(state) {
  try {
    chrome.storage.local.set({ [NATIVE_STATE_KEY]: { ...state, at: Date.now() } });
  } catch {}
}

function scheduleNativeRetry(ms) {
  if (nativeRetryTimer) clearTimeout(nativeRetryTimer);
  nativeRetryTimer = setTimeout(() => {
    nativeRetryTimer = null;
    connectNativeHost();
  }, ms);
}

function connectNativeHost() {
  if (nativePort) return;
  let port;
  try {
    port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
  } catch (e) {
    setNativeState({ state: 'missing', error: String(e && e.message || e) });
    scheduleNativeRetry(60000);
    return;
  }
  nativePort = port;

  port.onMessage.addListener(async (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'host_status') {
      nativeActive = true;
      setNativeState({ state: msg.listening ? 'connected' : 'busy', clients: msg.clients || 0, error: msg.error || '' });
      if (msg.listening) {
        try { chrome.storage.local.set({ [NATIVE_EVER_CONNECTED_KEY]: true }); } catch {}
      }
      // 原生通道可用：关闭 WebSocket 兜底连接
      if (bgReconnectTimer) {
        clearInterval(bgReconnectTimer);
        bgReconnectTimer = null;
      }
      if (bgWs) {
        try { bgWs.close(); } catch {}
        bgWs = null;
        bgAuthed = false;
        bgExpectedServerProof = null;
      }
      return;
    }
    if (msg.type === 'pong' || !msg.action) return;

    const { id, action, data, tabId, sessionId } = msg;
    const mergedData = { ...(data || {}) };
    if (tabId !== undefined && mergedData.tabId === undefined) mergedData.tabId = tabId;
    if (sessionId !== undefined && mergedData.sessionId === undefined) mergedData.sessionId = sessionId;
    let reply;
    try {
      const res = await handleRemoteAction(action, mergedData);
      reply = { id, type: 'response', data: res };
    } catch (actErr) {
      reply = { id, type: 'response', error: actErr.message };
    }
    try {
      port.postMessage(reply);
    } catch (e) {
      console.error('[GuiHand Background] 原生通道回传失败:', e);
    }
  });

  port.onDisconnect.addListener(() => {
    const err = chrome.runtime.lastError ? chrome.runtime.lastError.message : '';
    const wasActive = nativeActive;
    nativePort = null;
    nativeActive = false;
    const missing = /not found|forbidden|not allowed/i.test(err || '');
    setNativeState({ state: missing ? 'missing' : 'error', error: err || 'disconnected' });
    // Only fall back to WebSocket if native host is definitively missing (never on transient disconnect).
    if (missing) {
      connectBridgeWebSocket();
    }
    scheduleNativeRetry(missing ? 60000 : wasActive ? 2000 : 10000);
  });

  try {
    port.postMessage({ type: 'hello', version: chrome.runtime.getManifest().version });
  } catch {}
}

// 扩展撤回网页访问权限时立即断开所有活跃 CDP 调试器并清理诊断缓存
if (chrome.permissions && chrome.permissions.onRemoved) {
  chrome.permissions.onRemoved.addListener((removed) => {
    const origins = Array.isArray(removed?.origins) ? removed.origins : [];
    if (!origins.some((o) => WEB_ORIGINS.includes(o))) return;
    for (const tabId of [...attachedTabs]) {
      try {
        chrome.debugger.detach({ tabId }, () => {
          void chrome.runtime.lastError;
        });
      } catch {}
      clearCdpState(tabId);
    }
    axSnapshots.clear();
    diagBuffers.clear();
    for (const tabId of [...tabWaiters.keys()]) {
      cancelTabWaiters(tabId, 'permission_revoked');
    }
  });
}

// 扩展初始化：优先原生通道；仅当确认未安装 Native Host 时才按需回退 WS。
try {
  connectNativeHost();
} catch (e) {}
