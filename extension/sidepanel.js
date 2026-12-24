// ============================================================================
// GuiHand Sidepanel Controller
// Minimal local bridge connection monitor and pairing token manager.
// No third-party LLM keys or external requests are ever stored or sent here.
// Default language: English, auto-switching to Chinese for zh* browser locales,
// with a persisted EN / 中文 toggle in the header.
// ============================================================================

const BRIDGE_HTTP_URL = 'http://127.0.0.1:3010';
const BRIDGE_TOKEN_KEY = 'guihand_bridge_token';
const BRIDGE_AUTH_STATE_KEY = 'guihand_bridge_auth';
const NATIVE_STATE_KEY = 'guihand_native_state';
const LANG_KEY = 'guihand_lang';
const WEB_ORIGINS = ['http://*/*', 'https://*/*'];

const I18N = {
  en: {
    langToggle: '中文',
    langToggleTitle: '切换为中文界面',
    badgeTitle: 'Click to re-check and reconnect local bridge (127.0.0.1:3010)',
    checking: 'Checking',
    checkingDetail: 'Checking...',
    cardBridgeTitle: '🔗 Local Bridge Status & Pairing',
    cardBridgeSubtitle: 'Only local clients with the pairing token can control Chrome',
    statusLabel: 'Status: ',
    tokenPlaceholder: 'Paste token from npx guihand --pair-token',
    tokenPlaceholderPaired: 'Paired (paste a new token to replace)',
    tokenInputTitle: 'Local bridge pairing token',
    pairBtn: '🔑 Pair',
    pairBtnTitle: 'Save pairing token and reconnect',
    webAccessLabel: 'Web access: ',
    webAccessGranted: 'Granted (http/https)',
    webAccessDenied: 'Not granted (agents cannot read/control pages yet)',
    grantBtn: 'Grant web access',
    grantBtnTitle: 'Allow GuiHand to read and interact with http/https pages (revocable anytime)',
    revokeBtn: 'Revoke',
    revokeBtnTitle: 'After revoking, agents cannot read or operate web pages',
    guideTitle: '📖 Setup & Quick Start',
    guideSubtitle: 'Click "Copy" on any command to use it',
    nativeHeading: '⭐ Recommended: Native Messaging host (no token, one-time)',
    nativeSub: 'From the cloned repo root (or run guihand --install-native-host if installed globally):',
    nativeNote: 'Then click ↻ Reload on GuiHand in chrome://extensions. Once the badge shows Connected (Native), you can skip Steps 1–2 below.',
    step1Heading: 'Step 1 (Fallback): Get your local pairing token',
    step1LocalLabel: 'From the cloned repo root:',
    step2Heading: 'Step 2 (Fallback): Paste token to pair (one-time)',
    step2Note: 'Copy the printed token line, paste it into the input box above, and click 🔑 Pair. A green "Paired (Standby)" or "Connected" badge means you are ready.',
    step3Heading: 'Step 3: Try a prompt in your AI client',
    step3Sub: 'In GuiHand / Claude Code / Cursor / Codex connected to GuiHand MCP (no LLM API key needed here):',
    samplePrompt1: 'List my open Chrome tabs',
    samplePrompt2: 'Read the active Chrome tab content and summarize it',
    samplePrompt3: 'Open https://example.com in a background tab and extract page elements',
    cockpitHeading: '🎙️ Voice & Visual Cockpit (Optional)',
    cockpitSub: 'Pop out the hands-free voice mini window with instant barge-in & live screen/DOM aim highlight:',
    copyBtn: 'Copy',
    copiedBtn: 'Copied',
    feedbackInvalidFormat: '⚠️ Invalid token format. Please copy the full output from npx guihand --pair-token.',
    feedbackChecking: '⏳ Pairing token saved. Verifying connection...',
    feedbackConnected: '✅ Paired and connected! Agents can now control Chrome.',
    feedbackStandby: '✅ Paired! The bridge connects automatically on the first browser_* call.',
    feedbackMismatch: '❌ Token does not match the running bridge. Run node bin/guihand.js --pair-token again.',
    feedbackHandshake: '✅ Pairing token saved. Waiting for background handshake...',
    states: {
      native: { badge: 'Connected (Native)', detail: 'Native Messaging (no token, no open TCP port)', color: '#34d399', ok: true },
      nativeBusy: { badge: 'Native Busy', detail: 'Another Chrome profile owns the native channel; standing by', color: '#fbbf24' },
      connected: { badge: 'Connected', detail: '127.0.0.1:3010 (paired & ready for agents)', color: '#34d399', ok: true },
      standby: { badge: 'Paired (Standby)', detail: 'Token ready (auto-starts on the first browser_* call)', color: '#38bdf8', ok: true },
      waiting: { badge: 'Connecting', detail: '127.0.0.1:3010 (bridge online, reconnecting...)', color: '#fbbf24' },
      invalid: { badge: 'Invalid Token', detail: '127.0.0.1:3010 (token rejected, please re-paste)', color: '#f87171' },
      unpaired: { badge: 'Unpaired', detail: 'Paste your local pairing token below first', color: '#fbbf24' },
    },
  },
  zh: {
    langToggle: 'EN',
    langToggleTitle: 'Switch to English',
    badgeTitle: '点击立即重新检测并重连本地 Bridge (127.0.0.1:3010)',
    checking: '检测中',
    checkingDetail: '检测中...',
    cardBridgeTitle: '🔗 本地 Bridge 状态与配对',
    cardBridgeSubtitle: '仅持有配对令牌的本地客户端可操控浏览器',
    statusLabel: '状态：',
    tokenPlaceholder: '粘贴 npx guihand --pair-token 输出的令牌',
    tokenPlaceholderPaired: '已配对（粘贴新令牌可替换）',
    tokenInputTitle: '本地 Bridge 配对令牌',
    pairBtn: '🔑 配对',
    pairBtnTitle: '保存配对令牌并重连',
    webAccessLabel: '网页访问权限：',
    webAccessGranted: '已授予 (http/https)',
    webAccessDenied: '未授予 (Agent 暂不能读取/操作网页)',
    grantBtn: '授予网页访问权限',
    grantBtnTitle: '允许 GuiHand 读取和操作 http/https 网页 (可随时撤销)',
    revokeBtn: '撤销',
    revokeBtnTitle: '撤销后 Agent 将无法读取或操作网页',
    guideTitle: '📖 配对与使用步骤',
    guideSubtitle: '点击任意指令右侧「复制」即可直接使用',
    nativeHeading: '⭐ 推荐：安装原生通道（免配对、更安全，一次即可）',
    nativeSub: '本地克隆的源码根目录（或全局安装后用 guihand --install-native-host）：',
    nativeNote: '然后在 chrome://extensions 点 GuiHand 的 ↻ 重新加载，右上角显示「已连接(原生)」即成功，可跳过下方第 1–2 步。',
    step1Heading: '第 1 步（备选）：在终端获取本机配对令牌（三选一）',
    step1LocalLabel: '本地克隆的源码根目录：',
    step2Heading: '第 2 步（备选）：粘贴令牌完成配对（仅首次需要）',
    step2Note: '复制终端输出的最后一行令牌字符串，粘贴到上方输入框并点击 🔑 配对。右上角显示「已配对(待机)」或「已连接」即成功。',
    step3Heading: '第 3 步：在 AI 客户端发送指令验证',
    step3Sub: '回到已接入 GuiHand MCP 的 GuiHand / Claude Code / Cursor / Codex 对话框，直接发送（扩展侧无需填写大模型 API Key）：',
    samplePrompt1: '列出我当前打开的 Chrome 标签页',
    samplePrompt2: '读取当前 Chrome 标签页的正文内容并总结',
    samplePrompt3: '在后台新开标签页打开 https://example.com 并提取页面元素',
    cockpitHeading: '🎙️ 实时语音 / 视觉座舱（可选）',
    cockpitSub: '一键弹出免提语音悬浮小窗（支持开口即停打断 + 桌面/网页穿透瞄准框）：',
    copyBtn: '复制',
    copiedBtn: '已复制',
    feedbackInvalidFormat: '⚠️ 令牌格式不正确，请完整复制 npx guihand --pair-token 的输出。',
    feedbackChecking: '⏳ 配对令牌已保存，正在校验连接状态…',
    feedbackConnected: '✅ 配对并连接成功！现在可以在 Agent 中直接操控浏览器。',
    feedbackStandby: '✅ 配对已完成！当 Agent 首次调用 browser_* 时会自动唤醒连接。',
    feedbackMismatch: '❌ 配对令牌与当前 Bridge 不匹配，请运行 node bin/guihand.js --pair-token 重新获取。',
    feedbackHandshake: '✅ 配对令牌已保存，正在等待后台完成握手…',
    states: {
      native: { badge: '已连接(原生)', detail: '原生通道 Native Messaging（无需令牌，不占用网络端口）', color: '#34d399', ok: true },
      nativeBusy: { badge: '原生通道占用', detail: '另一个 Chrome 配置文件正在使用原生通道，本窗口待命接管', color: '#fbbf24' },
      connected: { badge: '已连接', detail: '127.0.0.1:3010（已配对连接，可由 Agent 操控）', color: '#34d399', ok: true },
      standby: { badge: '已配对(待机)', detail: '令牌已就绪（Agent 首次调用 browser_* 时自动启动并连接）', color: '#38bdf8', ok: true },
      waiting: { badge: '连接中', detail: '127.0.0.1:3010（Bridge 在线，扩展正在重连…）', color: '#fbbf24' },
      invalid: { badge: '令牌无效', detail: '127.0.0.1:3010（配对令牌无效，请重新粘贴）', color: '#f87171' },
      unpaired: { badge: '未配对', detail: '请先在下方粘贴本机配对令牌', color: '#fbbf24' },
    },
  },
};

let currentLang = 'en';
let lastBridgeState = null;

function $(id) {
  return document.getElementById(id);
}

function t(key) {
  return I18N[currentLang]?.[key] ?? I18N.en[key] ?? '';
}

function detectDefaultLang() {
  let raw = '';
  try {
    raw = (typeof chrome !== 'undefined' && chrome.i18n?.getUILanguage?.()) || '';
  } catch {}
  if (!raw && typeof navigator !== 'undefined') raw = navigator.language || '';
  return /^zh/i.test(raw) ? 'zh' : 'en';
}

async function loadLang() {
  try {
    const stored = await chrome.storage.local.get(LANG_KEY);
    if (stored[LANG_KEY] === 'en' || stored[LANG_KEY] === 'zh') return stored[LANG_KEY];
  } catch {}
  return detectDefaultLang();
}

function applyTranslations() {
  document.documentElement.lang = currentLang === 'zh' ? 'zh-CN' : 'en';
  const toggleBtn = $('btn-lang-toggle');
  if (toggleBtn) {
    toggleBtn.textContent = t('langToggle');
    toggleBtn.title = t('langToggleTitle');
  }
  document.querySelectorAll('[data-i18n]').forEach((el) => {
    const key = el.getAttribute('data-i18n');
    if (key) el.textContent = t(key);
  });
  document.querySelectorAll('[data-i18n-title]').forEach((el) => {
    const key = el.getAttribute('data-i18n-title');
    if (key) el.title = t(key);
  });
  document.querySelectorAll('[data-i18n-copy]').forEach((el) => {
    const key = el.getAttribute('data-i18n-copy');
    if (key) el.setAttribute('data-copy', t(key));
  });
  getBridgeToken().then((token) => {
    const input = $('bridge-token-input');
    if (input) {
      input.placeholder = token ? t('tokenPlaceholderPaired') : t('tokenPlaceholder');
    }
  });
  if (lastBridgeState) renderBridgeState(lastBridgeState);
  renderWebAccess();
}

// Purge any legacy Web Copilot keys left in localStorage from older versions.
function purgeLegacyPlaintextKeys() {
  try {
    localStorage.removeItem('ai_api_key');
    localStorage.removeItem('ai_base_url');
    localStorage.removeItem('ai_model_name');
    localStorage.removeItem('guihand_ai_preset');
  } catch {}
}

function renderVersion() {
  const el = $('extension-version');
  if (!el) return;
  try {
    const v = chrome.runtime.getManifest()?.version;
    if (v) el.textContent = `GuiHand v${v}`;
  } catch {}
}

function showFeedback(text, color = 'var(--text-normal)') {
  const el = $('pairing-feedback');
  if (!el) return;
  el.textContent = text;
  el.style.color = color;
  el.style.display = text ? 'block' : 'none';
}

async function getBridgeToken() {
  try {
    const stored = await chrome.storage.local.get(BRIDGE_TOKEN_KEY);
    return String(stored[BRIDGE_TOKEN_KEY] || '').trim();
  } catch {
    return '';
  }
}

function renderBridgeState(state) {
  lastBridgeState = state;
  const badge = $('connection-badge');
  const badgeText = badge ? badge.querySelector('.badge-text') : null;
  const detail = $('bridge-status-detail');
  const states = I18N[currentLang]?.states || I18N.en.states;
  const v = states[state] || states.unpaired;
  if (badge) {
    badge.classList.toggle('badge-connected', Boolean(v.ok));
    badge.classList.toggle('badge-disconnected', !v.ok);
  }
  if (badgeText) badgeText.textContent = v.badge;
  if (detail) {
    detail.textContent = v.detail;
    detail.style.color = v.color;
  }
  return state;
}

async function checkBridgeHealth() {
  try {
    const stored = await chrome.storage.local.get(NATIVE_STATE_KEY);
    const native = stored[NATIVE_STATE_KEY];
    if (native && native.state === 'connected') return renderBridgeState('native');
    if (native && native.state === 'busy') return renderBridgeState('nativeBusy');
  } catch {}
  const token = await getBridgeToken();
  try {
    const health = await fetch(`${BRIDGE_HTTP_URL}/health`, {
      signal: AbortSignal.timeout(2500),
    });
    if (!health.ok) throw new Error(`HTTP ${health.status}`);
  } catch {
    return renderBridgeState(token ? 'standby' : 'unpaired');
  }
  if (!token) {
    return renderBridgeState('unpaired');
  }
  // Never transmit the bearer token over HTTP during the 5s health poll;
  // rely on the Service Worker's mutually authenticated WS v2 handshake state.
  try {
    const storedAuth = await chrome.storage.local.get(BRIDGE_AUTH_STATE_KEY);
    const authState = storedAuth[BRIDGE_AUTH_STATE_KEY];
    if (authState === 'ok') {
      return renderBridgeState('connected');
    }
    if (authState === 'invalid') {
      return renderBridgeState('invalid');
    }
    renderBridgeState('waiting');
    try {
      chrome.runtime.sendMessage({ type: 'GUIHAND_RECONNECT_BRIDGE' });
    } catch {}
    return 'waiting';
  } catch {
    return renderBridgeState(token ? 'standby' : 'unpaired');
  }
}

function initBridgePairing() {
  const input = $('bridge-token-input');
  const btnSave = $('btn-save-bridge-token');
  if (!input || !btnSave) return;

  getBridgeToken().then((token) => {
    input.placeholder = token ? t('tokenPlaceholderPaired') : t('tokenPlaceholder');
  });

  const submitToken = async () => {
    const value = input.value.trim();
    if (!/^[A-Za-z0-9_-]{32,128}$/.test(value)) {
      showFeedback(t('feedbackInvalidFormat'), '#fbbf24');
      return;
    }
    await chrome.storage.local.set({
      [BRIDGE_TOKEN_KEY]: value,
      [BRIDGE_AUTH_STATE_KEY]: '',
    });
    input.value = '';
    input.placeholder = t('tokenPlaceholderPaired');
    showFeedback(t('feedbackChecking'), '#38bdf8');
    try {
      chrome.runtime.sendMessage({ type: 'GUIHAND_RECONNECT_BRIDGE' });
    } catch {}
    setTimeout(async () => {
      const state = await checkBridgeHealth();
      if (state === 'connected') {
        showFeedback(t('feedbackConnected'), '#34d399');
      } else if (state === 'standby') {
        showFeedback(t('feedbackStandby'), '#34d399');
      } else if (state === 'invalid') {
        showFeedback(t('feedbackMismatch'), '#f87171');
      } else {
        showFeedback(t('feedbackHandshake'), '#38bdf8');
      }
    }, 1200);
  };

  btnSave.addEventListener('click', submitToken);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submitToken();
    }
  });
}

function initCopyButtons() {
  const buttons = document.querySelectorAll('.btn-copy[data-copy]');
  buttons.forEach((btn) => {
    btn.addEventListener('click', async () => {
      const text = btn.getAttribute('data-copy') || '';
      if (!text) return;
      try {
        await navigator.clipboard.writeText(text);
        btn.textContent = t('copiedBtn');
        btn.style.color = '#34d399';
        setTimeout(() => {
          btn.textContent = t('copyBtn');
          btn.style.color = 'var(--text-main)';
        }, 1200);
      } catch {}
    });
  });
}

async function renderWebAccess() {
  const status = $('web-access-status');
  const grant = $('btn-web-access');
  const revoke = $('btn-web-revoke');
  if (!status || !grant || !revoke) return;
  let granted = false;
  try {
    granted = await chrome.permissions.contains({ origins: WEB_ORIGINS });
  } catch {}
  status.textContent = granted ? t('webAccessGranted') : t('webAccessDenied');
  status.style.color = granted ? 'var(--success, #34d399)' : 'var(--warning, #fbbf24)';
  grant.style.display = granted ? 'none' : '';
  revoke.style.display = granted ? '' : 'none';
}

function initWebAccess() {
  const grant = $('btn-web-access');
  const revoke = $('btn-web-revoke');
  // permissions.request must run directly inside the user gesture.
  grant?.addEventListener('click', () => {
    chrome.permissions.request({ origins: WEB_ORIGINS }).then(renderWebAccess, renderWebAccess);
  });
  revoke?.addEventListener('click', () => {
    chrome.permissions.remove({ origins: WEB_ORIGINS }).then(renderWebAccess, renderWebAccess);
  });
  chrome.permissions.onAdded?.addListener(renderWebAccess);
  chrome.permissions.onRemoved?.addListener(renderWebAccess);
  renderWebAccess();
}

function initLangToggle() {
  const btn = $('btn-lang-toggle');
  if (!btn) return;
  btn.addEventListener('click', async () => {
    currentLang = currentLang === 'en' ? 'zh' : 'en';
    try {
      await chrome.storage.local.set({ [LANG_KEY]: currentLang });
    } catch {}
    applyTranslations();
  });
}

document.addEventListener('DOMContentLoaded', async () => {
  purgeLegacyPlaintextKeys();
  currentLang = await loadLang();
  renderVersion();
  initLangToggle();
  applyTranslations();
  initBridgePairing();
  initCopyButtons();
  initWebAccess();

  const badge = $('connection-badge');
  if (badge) {
    badge.addEventListener('click', () => {
      try {
        chrome.runtime.sendMessage({ type: 'GUIHAND_RECONNECT_BRIDGE' });
      } catch {}
      checkBridgeHealth();
    });
  }

  await checkBridgeHealth();
  setInterval(checkBridgeHealth, 5000);
});
