// OpenAI-compatible HTTP client for Apivale & third-party LLM gateways.
const {
  APIVALE_KEYS_URL,
  APIVALE_WALLET_URL,
} = require("./config");

const DEFAULT_LLM_TIMEOUT_MS = 60_000;

function createGatewaySignal(signal, timeoutMs) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeoutSignal;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([signal, timeoutSignal]);
  }
  return signal;
}

function buildAuthHeaders(config) {
  const headers = {
    Accept: "application/json",
    "Content-Type": "application/json",
  };
  if (config.apiKey) {
    headers.Authorization = `Bearer ${config.apiKey}`;
  }
  return headers;
}

function classifyGatewayFailure(config, status, rawMessage = "", code = "") {
  const msg = String(rawMessage || "").trim();
  const lower = `${msg} ${code}`.toLowerCase();
  const isApivale = config.provider === "apivale";
  const keysUrl = config.keysUrl || APIVALE_KEYS_URL;
  const walletUrl = config.walletUrl || APIVALE_WALLET_URL;

  const isQuota =
    status === 402 ||
    /insufficient_quota|quota|balance|credit|余额|额度不足|欠费/.test(lower);

  if (isQuota) {
    const friendly = isApivale
      ? `⚠️ Apivale 账户额度不足，请前往 ${walletUrl} 充值后继续使用。`
      : `⚠️ 当前供应商 (${config.providerName}) 额度不足${walletUrl ? `（充值地址：${walletUrl}）` : ""}，或切换至默认推荐的 Apivale 网关 (${APIVALE_WALLET_URL})。`;
    return Object.assign(Error(friendly), {
      statusCode: status || 402,
      quotaExhausted: true,
    });
  }

  if (status === 401 || status === 403) {
    const friendly = isApivale
      ? `⚠️ Apivale API 密钥无效或未激活。请在右侧边栏「AI 模型网关」重新粘贴密钥，或访问 ${keysUrl} 获取密钥。`
      : `⚠️ 当前供应商 (${config.providerName}) API 密钥无效或未授权 (HTTP ${status})。请检查密钥，或切换至 Apivale 聚合网关 (${APIVALE_KEYS_URL})。`;
    return Object.assign(Error(friendly), {
      statusCode: status,
      authFailed: true,
    });
  }

  return Object.assign(
    Error(
      msg
        ? `${config.providerName} 网关请求失败 (HTTP ${status || "ERR"}): ${msg}`
        : `${config.providerName} 网关请求失败 (HTTP ${status || "ERR"})。`,
    ),
    { statusCode: status || 500 },
  );
}

async function fetchGatewayModels(
  config,
  { fetchImpl = globalThis.fetch, timeoutMs = 15_000, signal } = {},
) {
  if (!config.openaiBaseUrl) {
    throw Error("请先填写有效的 OpenAI 兼容 Base URL。");
  }
  if (config.requiresKey && !config.apiKey) {
    const keysUrl = config.keysUrl || APIVALE_KEYS_URL;
    throw Error(
      config.provider === "apivale"
        ? `请先填入 Apivale API 密钥（可前往 ${keysUrl} 获取）。`
        : "请先填入当前供应商的 API Key。",
    );
  }

  let response;
  try {
    response = await fetchImpl(`${config.openaiBaseUrl}/models`, {
      method: "GET",
      headers: buildAuthHeaders(config),
      signal: createGatewaySignal(signal, timeoutMs),
    });
  } catch (error) {
    throw Error(
      `无法连接模型网关 (${config.openaiBaseUrl}): ${error?.message || String(error)}`,
    );
  }

  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }

  if (!response.ok) {
    const errObj = payload?.error || {};
    throw classifyGatewayFailure(
      config,
      response.status,
      errObj.message || payload?.message || "",
      errObj.code || errObj.type || "",
    );
  }

  const remoteList = Array.isArray(payload?.data)
    ? payload.data
        .map((item) => (typeof item?.id === "string" ? item.id.trim() : ""))
        .filter(Boolean)
    : [];

  // Keep pinned recommended models at the very top for zero-friction selection.
  const ordered = [];
  const seen = new Set();
  for (const m of [...(config.recommendedModels || []), ...remoteList]) {
    if (m && !seen.has(m)) {
      seen.add(m);
      ordered.push(m);
    }
  }

  return {
    ok: true,
    models: ordered,
    remoteCount: remoteList.length,
  };
}

async function runGatewayChat(
  config,
  {
    prompt,
    system,
    model,
    imageDataUrl,
    temperature,
    maxTokens,
    fetchImpl = globalThis.fetch,
    timeoutMs = DEFAULT_LLM_TIMEOUT_MS,
    signal,
  } = {},
) {
  if (!config.openaiBaseUrl) {
    throw Error("尚未配置有效的模型网关 Base URL，请在右侧边栏「AI 模型网关」中完成设置。");
  }
  if (config.requiresKey && !config.apiKey) {
    const keysUrl = config.keysUrl || APIVALE_KEYS_URL;
    throw Error(
      `尚未配置 ${config.providerName} API 密钥。请在 Orca 右侧边栏打开「AI 模型网关」填入密钥（获取地址：${keysUrl}）。`,
    );
  }
  const textPrompt = String(prompt || "").trim();
  if (!textPrompt) {
    throw Error("prompt must be a non-empty string.");
  }

  const chosenModel = String(model || config.model || "").trim();
  if (!chosenModel) {
    throw Error("未指定模型名称 (model)。");
  }

  const messages = [];
  if (system && String(system).trim()) {
    messages.push({ role: "system", content: String(system).trim() });
  }
  if (imageDataUrl) {
    messages.push({
      role: "user",
      content: [
        { type: "text", text: textPrompt },
        { type: "image_url", image_url: { url: imageDataUrl } },
      ],
    });
  } else {
    messages.push({ role: "user", content: textPrompt });
  }

  const body = {
    model: chosenModel,
    messages,
    stream: false,
  };
  if (typeof temperature === "number" && Number.isFinite(temperature)) {
    body.temperature = temperature;
  }
  if (Number.isInteger(maxTokens) && maxTokens > 0) {
    body.max_tokens = maxTokens;
  }

  let response;
  try {
    response = await fetchImpl(`${config.openaiBaseUrl}/chat/completions`, {
      method: "POST",
      headers: buildAuthHeaders(config),
      body: JSON.stringify(body),
      signal: createGatewaySignal(signal, timeoutMs),
    });
  } catch (error) {
    throw Error(
      `模型网关请求网络异常 (${config.openaiBaseUrl}): ${error?.message || String(error)}`,
    );
  }

  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }

  if (!response.ok) {
    const errObj = payload?.error || {};
    throw classifyGatewayFailure(
      config,
      response.status,
      errObj.message || payload?.message || "",
      errObj.code || errObj.type || "",
    );
  }

  const choice = Array.isArray(payload?.choices) ? payload.choices[0] : null;
  const rawContent = choice?.message?.content;
  const contentText = Array.isArray(rawContent)
    ? rawContent
        .map((part) => (typeof part?.text === "string" ? part.text : ""))
        .join("")
    : String(rawContent ?? "");

  return {
    provider: config.provider,
    model: payload?.model || chosenModel,
    text: contentText,
    usage: payload?.usage || null,
  };
}

module.exports = {
  DEFAULT_LLM_TIMEOUT_MS,
  classifyGatewayFailure,
  fetchGatewayModels,
  runGatewayChat,
};
