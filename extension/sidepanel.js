// ============================================================================
// GuiHand Sidepanel Controller
// Minimal local bridge connection monitor and pairing token manager.
// No third-party LLM keys or external requests are ever stored or sent here.
// ============================================================================

const BRIDGE_HTTP_URL = 'http://127.0.0.1:3010';
const BRIDGE_TOKEN_KEY = 'guihand_bridge_token';
const BRIDGE_AUTH_STATE_KEY = 'guihand_bridge_auth';
const NATIVE_STATE_KEY = 'guihand_native_state';

function $(id) {
  return document.getElementById(id);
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
  const badge = $('connection-badge');
  const badgeText = badge ? badge.querySelector('.badge-text') : null;
  const detail = $('bridge-status-detail');
  const views = {
    native: {
      badge: '已连接(原生)',
      detail: '原生通道 Native Messaging（无需令牌，不占用网络端口）',
      color: '#34d399',
      ok: true
    },
    nativeBusy: {
      badge: '原生通道占用',
      detail: '另一个 Chrome 配置文件正在使用原生通道，本窗口待命接管',
      color: '#fbbf24'
    },
    connected: {
      badge: '已连接',
      detail: '127.0.0.1:3010（已配对连接，可由 Agent 操控）',
      color: '#34d399',
      ok: true
    },
    standby: {
      badge: '已配对(待机)',
      detail: '令牌已就绪（Agent 首次调用 browser_* 时自动启动并连接）',
      color: '#38bdf8',
      ok: true
    },
    waiting: {
      badge: '连接中',
      detail: '127.0.0.1:3010（Bridge 在线，扩展正在重连…）',
      color: '#fbbf24'
    },
    invalid: {
      badge: '令牌无效',
      detail: '127.0.0.1:3010（配对令牌无效，请重新粘贴）',
      color: '#f87171'
    },
    unpaired: {
      badge: '未配对',
      detail: '请先在下方粘贴本机配对令牌',
      color: '#fbbf24'
    }
  };
  const v = views[state] || views.unpaired;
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
      signal: AbortSignal.timeout(2500)
    });
    if (!health.ok) throw new Error(`HTTP ${health.status}`);
  } catch {
    return renderBridgeState(token ? 'standby' : 'unpaired');
  }
  if (!token) {
    return renderBridgeState('unpaired');
  }
  try {
    const res = await fetch(`${BRIDGE_HTTP_URL}/api/status`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(2500)
    });
    if (res.status === 401) {
      return renderBridgeState('invalid');
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (data?.connections?.hasPrimary) {
      return renderBridgeState('connected');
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
    input.placeholder = token
      ? '已配对（粘贴新令牌可替换）'
      : '粘贴 npx guihand --pair-token 输出的令牌';
  });

  const submitToken = async () => {
    const value = input.value.trim();
    if (!/^[A-Za-z0-9_-]{32,128}$/.test(value)) {
      showFeedback('⚠️ 令牌格式不正确，请完整复制 npx guihand --pair-token 的输出。', '#fbbf24');
      return;
    }
    await chrome.storage.local.set({
      [BRIDGE_TOKEN_KEY]: value,
      [BRIDGE_AUTH_STATE_KEY]: ''
    });
    input.value = '';
    input.placeholder = '已配对（粘贴新令牌可替换）';
    showFeedback('⏳ 配对令牌已保存，正在校验连接状态…', '#38bdf8');
    try {
      chrome.runtime.sendMessage({ type: 'GUIHAND_RECONNECT_BRIDGE' });
    } catch {}
    setTimeout(async () => {
      const state = await checkBridgeHealth();
      if (state === 'connected') {
        showFeedback('✅ 配对并连接成功！现在可以在 Agent 中直接操控浏览器。', '#34d399');
      } else if (state === 'standby') {
        showFeedback('✅ 配对已完成！当 Agent 首次调用 browser_* 时会自动唤醒连接。', '#34d399');
      } else if (state === 'invalid') {
        showFeedback('❌ 配对令牌与当前 Bridge 不匹配，请运行 node bin/guihand.js --pair-token 重新获取。', '#f87171');
      } else {
        showFeedback('✅ 配对令牌已保存，正在等待后台完成握手…', '#38bdf8');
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
        const prev = btn.textContent;
        btn.textContent = '已复制';
        btn.style.color = '#34d399';
        setTimeout(() => {
          btn.textContent = prev;
          btn.style.color = 'var(--text-main)';
        }, 1200);
      } catch {}
    });
  });
}

const WEB_ORIGINS = ['http://*/*', 'https://*/*'];

async function renderWebAccess() {
  const status = $('web-access-status');
  const grant = $('btn-web-access');
  const revoke = $('btn-web-revoke');
  if (!status || !grant || !revoke) return;
  let granted = false;
  try {
    granted = await chrome.permissions.contains({ origins: WEB_ORIGINS });
  } catch {}
  status.textContent = granted ? '已授予 (http/https)' : '未授予 (Agent 暂不能读取/操作网页)';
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

document.addEventListener('DOMContentLoaded', async () => {
  purgeLegacyPlaintextKeys();
  renderVersion();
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
