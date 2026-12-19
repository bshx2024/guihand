// ============================================================================
// GuiHand Sidepanel Controller
// Lightweight bridge status monitor, gateway config sync, and Web Copilot chat.
// ============================================================================

const BRIDGE_HTTP_URL = 'http://127.0.0.1:3010';
const DEFAULT_GATEWAY_URL = 'https://apivale.com/v1';
const DEFAULT_GATEWAY_MODEL = 'deepseek-v4.1-flash';

const PRESETS = {
  apivale: { baseUrl: 'https://apivale.com/v1', model: 'deepseek-v4.1-flash' },
  deepseek: { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  openai: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  openrouter: { baseUrl: 'https://openrouter.ai/api/v1', model: 'openai/gpt-4o-mini' },
  ollama: { baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b' },
  custom: { baseUrl: '', model: '' }
};

let chatHistory = [];
let isSendingChat = false;

function $(id) {
  return document.getElementById(id);
}

function getGatewayConfig() {
  return {
    preset: localStorage.getItem('guihand_ai_preset') || 'apivale',
    baseUrl: (localStorage.getItem('ai_base_url') || DEFAULT_GATEWAY_URL).trim().replace(/\/+$/, ''),
    apiKey: (localStorage.getItem('ai_api_key') || '').trim(),
    model: (localStorage.getItem('ai_model_name') || DEFAULT_GATEWAY_MODEL).trim()
  };
}

function saveGatewayConfig({ preset, baseUrl, apiKey, model }) {
  if (preset) localStorage.setItem('guihand_ai_preset', preset);
  if (baseUrl !== undefined) localStorage.setItem('ai_base_url', baseUrl.trim().replace(/\/+$/, ''));
  if (apiKey !== undefined) localStorage.setItem('ai_api_key', apiKey.trim());
  if (model !== undefined) localStorage.setItem('ai_model_name', model.trim());
  renderGatewaySummary();
}

function renderGatewaySummary() {
  const cfg = getGatewayConfig();
  const el = $('gateway-model-detail');
  if (!el) return;
  if (!cfg.apiKey && cfg.preset !== 'ollama') {
    el.textContent = `${cfg.model} (未填密钥)`;
    el.style.color = '#fbbf24';
  } else {
    el.textContent = cfg.model || '未配置';
    el.style.color = '#00f2fe';
  }
}

async function checkBridgeHealth() {
  const badge = $('connection-badge');
  const badgeText = badge ? badge.querySelector('.badge-text') : null;
  const detail = $('bridge-status-detail');

  try {
    const res = await fetch(`${BRIDGE_HTTP_URL}/health`, {
      method: 'GET',
      signal: AbortSignal.timeout(2500)
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    if (badge) {
      badge.classList.remove('badge-disconnected');
      badge.classList.add('badge-connected');
    }
    if (badgeText) badgeText.textContent = '已连接';
    if (detail) {
      detail.textContent = '127.0.0.1:3010 (在线)';
      detail.style.color = '#34d399';
    }
    return true;
  } catch {
    if (badge) {
      badge.classList.remove('badge-connected');
      badge.classList.add('badge-disconnected');
    }
    if (badgeText) badgeText.textContent = '未连接';
    if (detail) {
      detail.textContent = '127.0.0.1:3010 (离线)';
      detail.style.color = '#f87171';
    }
    return false;
  }
}

async function syncGatewayFromBridge(silent = true) {
  try {
    const res = await fetch(`${BRIDGE_HTTP_URL}/api/codex-config`, {
      method: 'GET',
      signal: AbortSignal.timeout(2500)
    });
    if (!res.ok) return false;
    const data = await res.json();
    if (data && (data.baseUrl || data.model || data.apiKey)) {
      saveGatewayConfig({
        preset: data.provider && PRESETS[data.provider] ? data.provider : 'custom',
        baseUrl: data.baseUrl || DEFAULT_GATEWAY_URL,
        apiKey: data.apiKey || '',
        model: data.model || DEFAULT_GATEWAY_MODEL
      });
      if (!silent) {
        appendMessage('system', `✅ 已从本地 Bridge 同步网关配置 (${data.model || DEFAULT_GATEWAY_MODEL})。`);
      }
      return true;
    }
  } catch {
    if (!silent) {
      appendMessage('system', '⚠️ 无法连接到本地 Bridge (127.0.0.1:3010) 同步配置。');
    }
  }
  return false;
}

function buildCompletionsEndpoint(baseUrl) {
  const clean = (baseUrl || DEFAULT_GATEWAY_URL).trim().replace(/\/+$/, '');
  if (clean.endsWith('/chat/completions')) return clean;
  if (clean.endsWith('/v1')) return `${clean}/chat/completions`;
  return `${clean}/v1/chat/completions`;
}

function appendMessage(role, text) {
  const container = $('chat-messages');
  if (!container) return;
  const div = document.createElement('div');
  div.className = `msg msg-${role}`;
  div.textContent = text;
  container.appendChild(div);
  container.scrollTop = container.scrollHeight;
  return div;
}

async function getActiveTabContext() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.id) return null;
    if (tab.url && (tab.url.startsWith('chrome://') || tab.url.startsWith('edge://') || tab.url.startsWith('about:'))) {
      return { title: tab.title || '', url: tab.url, content: '' };
    }
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => ({
        title: document.title,
        url: window.location.href,
        content: document.body ? document.body.innerText.slice(0, 8000) : ''
      })
    });
    return results && results[0] ? results[0].result : null;
  } catch {
    return null;
  }
}

async function sendChatMessage() {
  if (isSendingChat) return;
  const input = $('chat-input');
  const question = input ? input.value.trim() : '';
  if (!question) return;

  const cfg = getGatewayConfig();
  if (!cfg.apiKey && cfg.preset !== 'ollama') {
    appendMessage('system', '⚠️ 请先点击右上角「⚙️ 网关配置」填入 API Key，或点击「🔄 同步」从本地 Bridge 获取。');
    return;
  }

  input.value = '';
  appendMessage('user', question);

  const useContext = $('chk-use-context') ? $('chk-use-context').checked : false;
  let systemPrompt = 'You are GuiHand Web Copilot, a helpful and concise AI assistant inside Chrome sidepanel.';
  if (useContext) {
    const tabCtx = await getActiveTabContext();
    if (tabCtx && (tabCtx.content || tabCtx.url)) {
      systemPrompt += `\n\nActive Page Context:\nTitle: ${tabCtx.title}\nURL: ${tabCtx.url}\nContent:\n${tabCtx.content}`;
    }
  }

  chatHistory.push({ role: 'user', content: question });
  if (chatHistory.length > 16) chatHistory = chatHistory.slice(-16);

  const pendingEl = appendMessage('assistant', '思考中...');
  isSendingChat = true;

  try {
    const headers = { 'Content-Type': 'application/json' };
    if (cfg.apiKey) headers['Authorization'] = `Bearer ${cfg.apiKey}`;

    const resp = await fetch(buildCompletionsEndpoint(cfg.baseUrl), {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: cfg.model || DEFAULT_GATEWAY_MODEL,
        messages: [{ role: 'system', content: systemPrompt }, ...chatHistory],
        stream: false
      })
    });

    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      throw new Error(`HTTP ${resp.status} ${errText.slice(0, 200)}`);
    }

    const data = await resp.json();
    const reply = data?.choices?.[0]?.message?.content?.trim() || '（未返回内容）';
    pendingEl.textContent = reply;
    chatHistory.push({ role: 'assistant', content: reply });
  } catch (err) {
    pendingEl.textContent = `❌ 请求失败: ${err.message}`;
  } finally {
    isSendingChat = false;
  }
}

function initAiSettingsModal() {
  const modal = $('modal-ai-settings');
  const btnOpen = $('btn-open-ai-settings');
  const btnClose = $('btn-close-ai-settings');
  const presetSel = $('ai-preset-select');
  const baseUrlInput = $('ai-base-url');
  const apiKeyInput = $('ai-api-key');
  const modelInput = $('ai-model-name');
  const btnToggleKey = $('btn-toggle-key-visibility');
  const btnTest = $('btn-test-ai-connection');
  const btnSave = $('btn-save-ai-settings');
  const testResult = $('ai-test-result');

  if (btnOpen && modal) {
    btnOpen.addEventListener('click', () => {
      const cfg = getGatewayConfig();
      if (presetSel) presetSel.value = PRESETS[cfg.preset] ? cfg.preset : 'custom';
      if (baseUrlInput) baseUrlInput.value = cfg.baseUrl;
      if (apiKeyInput) apiKeyInput.value = cfg.apiKey;
      if (modelInput) modelInput.value = cfg.model;
      if (testResult) testResult.style.display = 'none';
      modal.classList.remove('hidden');
    });
  }

  if (btnClose && modal) {
    btnClose.addEventListener('click', () => modal.classList.add('hidden'));
  }

  if (presetSel) {
    presetSel.addEventListener('change', () => {
      const p = PRESETS[presetSel.value];
      if (p && p.baseUrl) {
        if (baseUrlInput) baseUrlInput.value = p.baseUrl;
        if (modelInput) modelInput.value = p.model;
      }
    });
  }

  if (btnToggleKey && apiKeyInput) {
    btnToggleKey.addEventListener('click', () => {
      apiKeyInput.type = apiKeyInput.type === 'password' ? 'text' : 'password';
    });
  }

  if (btnSave && modal) {
    btnSave.addEventListener('click', () => {
      saveGatewayConfig({
        preset: presetSel ? presetSel.value : 'custom',
        baseUrl: baseUrlInput ? baseUrlInput.value : DEFAULT_GATEWAY_URL,
        apiKey: apiKeyInput ? apiKeyInput.value : '',
        model: modelInput ? modelInput.value : DEFAULT_GATEWAY_MODEL
      });
      modal.classList.add('hidden');
    });
  }

  if (btnTest && testResult) {
    btnTest.addEventListener('click', async () => {
      testResult.style.display = 'block';
      testResult.style.color = 'var(--text-muted)';
      testResult.textContent = '正在测试连通性...';

      const baseUrl = (baseUrlInput ? baseUrlInput.value : DEFAULT_GATEWAY_URL).trim().replace(/\/+$/, '');
      const apiKey = (apiKeyInput ? apiKeyInput.value : '').trim();
      const model = (modelInput ? modelInput.value : DEFAULT_GATEWAY_MODEL).trim();

      try {
        const headers = { 'Content-Type': 'application/json' };
        if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
        const resp = await fetch(buildCompletionsEndpoint(baseUrl), {
          method: 'POST',
          headers,
          body: JSON.stringify({
            model,
            messages: [{ role: 'user', content: 'ping' }],
            max_tokens: 5
          }),
          signal: AbortSignal.timeout(10000)
        });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        testResult.style.color = '#34d399';
        testResult.textContent = '✅ 连接成功！模型响应正常。';
      } catch (err) {
        testResult.style.color = '#f87171';
        testResult.textContent = `❌ 连接失败: ${err.message}`;
      }
    });
  }
}

document.addEventListener('DOMContentLoaded', async () => {
  initAiSettingsModal();
  renderGatewaySummary();

  const badge = $('connection-badge');
  if (badge) {
    badge.addEventListener('click', async () => {
      const ok = await checkBridgeHealth();
      if (ok) await syncGatewayFromBridge(true);
    });
  }

  const btnSync = $('btn-sync-gateway');
  if (btnSync) {
    btnSync.addEventListener('click', () => syncGatewayFromBridge(false));
  }

  const btnSend = $('btn-send-chat');
  const chatInput = $('chat-input');
  const btnClear = $('btn-clear-chat');

  if (btnSend) btnSend.addEventListener('click', sendChatMessage);
  if (chatInput) {
    chatInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendChatMessage();
      }
    });
  }
  if (btnClear) {
    btnClear.addEventListener('click', () => {
      chatHistory = [];
      const box = $('chat-messages');
      if (box) {
        box.innerHTML = '<div class="msg msg-system">💬 对话已清空。</div>';
      }
    });
  }

  const online = await checkBridgeHealth();
  if (online) {
    await syncGatewayFromBridge(true);
  }
  setInterval(checkBridgeHealth, 10000);
});
