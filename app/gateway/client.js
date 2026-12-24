// OpenAI-compatible HTTP client for Apivale, GuiHand Free BFF & third-party LLM gateways.
const crypto = require("node:crypto");
const { version: packageVersion } = require("../../package.json");
const {
  APIVALE_KEYS_URL,
  APIVALE_WALLET_URL,
} = require("./config");

const DEFAULT_LLM_TIMEOUT_MS = 60_000;

function createRequestId() {
  return `req_${crypto.randomBytes(12).toString("hex")}`;
}

function createGatewaySignal(signal, timeoutMs) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeoutSignal;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([signal, timeoutSignal]);
  }
  return signal;
}

function buildAuthHeaders(config, requestId = createRequestId()) {
  const headers = {
    Accept: "application/json",
    "Content-Type": "application/json",
    "X-Request-Id": requestId,
  };
  if (config.provider === "guihand-free") {
    headers["X-Guihand-Client"] = `guihand-desktop/${packageVersion}`;
  }
  if (config.apiKey) {
    headers.Authorization = `Bearer ${config.apiKey}`;
  }
  return headers;
}

function classifyGatewayFailure(config, status, rawMessage = "", code = "", requestId = "") {
  const msg = String(rawMessage || "").trim();
  const lower = `${msg} ${code}`.toLowerCase();
  const isApivale = config.provider === "apivale";
  const isFree = config.provider === "guihand-free";
  const keysUrl = config.keysUrl || APIVALE_KEYS_URL;
  const walletUrl = config.walletUrl || APIVALE_WALLET_URL;
  const trace = requestId ? ` [req=${requestId}]` : "";

  if (isFree && lower.includes("ad_lease_required")) {
    return Object.assign(
      Error(`⚠️ 免费档需要保持输入框上方赞助卡片可见以续期，或一键切换至 Apivale 无广告付费模式 (${walletUrl})。${trace}`),
      { statusCode: status || 402, quotaExhausted: true, errorCode: "ad_lease_required", requestId },
    );
  }

  if (isFree && (lower.includes("daily_budget_exhausted") || lower.includes("user_daily_cap_reached"))) {
    return Object.assign(
      Error(`⚠️ 今日免费广告额度已用完，请切换至 Apivale 按量付费继续使用 (${walletUrl})。${trace}`),
      { statusCode: status || 402, quotaExhausted: true, errorCode: code || "daily_budget_exhausted", requestId },
    );
  }

  if (status === 429) {
    return Object.assign(
      Error(`⚠️ 请求过于频繁 (HTTP 429)，请稍后重试，或切换至 Apivale 付费模式 (${walletUrl})。${trace}`),
      { statusCode: 429, rateLimited: true, errorCode: code || "rate_limit_exceeded", requestId },
    );
  }

  const isQuota =
    status === 402 ||
    /insufficient_quota|quota|balance|credit|余额|额度不足|欠费/.test(lower);

  if (isQuota) {
    const friendly = isApivale
      ? `⚠️ Apivale 账户额度不足，请前往 ${walletUrl} 充值后继续使用。${trace}`
      : `⚠️ 当前供应商 (${config.providerName}) 额度不足${walletUrl ? `（充值地址：${walletUrl}）` : ""}，或切换至默认推荐的 Apivale 网关 (${APIVALE_WALLET_URL})。${trace}`;
    return Object.assign(Error(friendly), {
      statusCode: status || 402,
      quotaExhausted: true,
      errorCode: code || "quota_exhausted",
      requestId,
    });
  }

  if (status === 401 || status === 403) {
    const friendly = isApivale
      ? `⚠️ Apivale API 密钥无效或未激活。请在右侧边栏「AI 模型网关」重新粘贴密钥，或访问 ${keysUrl} 获取密钥。${trace}`
      : `⚠️ 当前供应商 (${config.providerName}) API 密钥无效或未授权 (HTTP ${status})。请检查密钥，或切换至 Apivale 聚合网关 (${APIVALE_KEYS_URL})。${trace}`;
    return Object.assign(Error(friendly), {
      statusCode: status,
      authFailed: true,
      errorCode: code || "auth_failed",
      requestId,
    });
  }

  return Object.assign(
    Error(
      msg
        ? `${config.providerName} 网关请求失败 (HTTP ${status || "ERR"}): ${msg}${trace}`
        : `${config.providerName} 网关请求失败 (HTTP ${status || "ERR"})。${trace}`,
    ),
    { statusCode: status || 500, errorCode: code || "gateway_error", requestId },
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

  const requestId = createRequestId();
  let response;
  try {
    response = await fetchImpl(`${config.openaiBaseUrl}/models`, {
      method: "GET",
      headers: buildAuthHeaders(config, requestId),
      redirect: "error",
      signal: createGatewaySignal(signal, timeoutMs),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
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
      response.headers?.get?.("x-request-id") || errObj.requestId || requestId,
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

  const requestId = createRequestId();
  let response;
  try {
    response = await fetchImpl(`${config.openaiBaseUrl}/chat/completions`, {
      method: "POST",
      headers: buildAuthHeaders(config, requestId),
      body: JSON.stringify(body),
      redirect: "error",
      signal: createGatewaySignal(signal, timeoutMs),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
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
      response.headers?.get?.("x-request-id") || errObj.requestId || requestId,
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

function buildMessages({ prompt, messages, system, imageDataUrl }) {
  const out = [];
  if (system && String(system).trim()) {
    out.push({ role: "system", content: String(system).trim() });
  }
  if (Array.isArray(messages) && messages.length > 0) {
    for (const m of messages) {
      if (m && typeof m.role === "string" && m.content !== undefined) {
        out.push({ role: m.role, content: m.content });
      }
    }
    return out;
  }
  const textPrompt = String(prompt || "").trim();
  if (!textPrompt) {
    throw Error("prompt must be a non-empty string.");
  }
  if (imageDataUrl) {
    out.push({
      role: "user",
      content: [
        { type: "text", text: textPrompt },
        { type: "image_url", image_url: { url: imageDataUrl } },
      ],
    });
  } else {
    out.push({ role: "user", content: textPrompt });
  }
  return out;
}

function validateGatewayReady(config, modelOverride) {
  if (!config.openaiBaseUrl) {
    throw Error("尚未配置有效的模型网关 Base URL，请在右侧边栏「AI 模型网关」中完成设置。");
  }
  if (config.requiresKey && !config.apiKey) {
    const keysUrl = config.keysUrl || APIVALE_KEYS_URL;
    throw Error(
      `尚未配置 ${config.providerName} API 密钥。请在 Orca 右侧边栏打开「AI 模型网关」填入密钥（获取地址：${keysUrl}）。`,
    );
  }
  const chosenModel = String(modelOverride || config.model || "").trim();
  if (!chosenModel) {
    throw Error("未指定模型名称 (model)。");
  }
  return chosenModel;
}

async function streamGatewayChat(
  config,
  {
    prompt,
    messages,
    system,
    model,
    imageDataUrl,
    temperature,
    maxTokens,
    onDelta,
    onLine,
    fetchImpl = globalThis.fetch,
    timeoutMs = DEFAULT_LLM_TIMEOUT_MS,
    signal,
  } = {},
) {
  const chosenModel = validateGatewayReady(config, model);
  const builtMessages = buildMessages({ prompt, messages, system, imageDataUrl });

  const body = {
    model: chosenModel,
    messages: builtMessages,
    stream: true,
  };
  if (typeof temperature === "number" && Number.isFinite(temperature)) {
    body.temperature = temperature;
  }
  if (Number.isInteger(maxTokens) && maxTokens > 0) {
    body.max_tokens = maxTokens;
  }

  const requestId = createRequestId();
  const headers = {
    ...buildAuthHeaders(config, requestId),
    Accept: "text/event-stream, application/json",
  };

  let response;
  try {
    response = await fetchImpl(`${config.openaiBaseUrl}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      redirect: "error",
      signal: createGatewaySignal(signal, timeoutMs),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw Error(
      `模型网关请求网络异常 (${config.openaiBaseUrl}): ${error?.message || String(error)}`,
    );
  }

  if (!response.ok) {
    let payload = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    const errObj = payload?.error || {};
    throw classifyGatewayFailure(
      config,
      response.status,
      errObj.message || payload?.message || "",
      errObj.code || errObj.type || "",
      response.headers?.get?.("x-request-id") || errObj.requestId || requestId,
    );
  }

  const contentType = String(
    response.headers?.get?.("content-type") || "",
  ).toLowerCase();

  let fullText = "";
  let lineBuffer = "";
  let stoppedEarly = false;

  const flushLines = async (forceFinal = false) => {
    let nl;
    while (!stoppedEarly && (nl = lineBuffer.indexOf("\n")) >= 0) {
      const rawLine = lineBuffer.slice(0, nl).trim();
      lineBuffer = lineBuffer.slice(nl + 1);
      if (!rawLine) continue;
      if (signal?.aborted) throw signal.reason || Error("Cancelled");
      if (onLine) {
        const cont = await onLine(rawLine);
        if (cont === false) {
          stoppedEarly = true;
          return;
        }
      }
    }
    if (forceFinal && !stoppedEarly) {
      const tail = lineBuffer.trim();
      lineBuffer = "";
      if (tail && onLine) {
        if (signal?.aborted) throw signal.reason || Error("Cancelled");
        const cont = await onLine(tail);
        if (cont === false) stoppedEarly = true;
      }
    }
  };

  if (contentType.includes("application/json") || !response.body?.getReader) {
    const payload = await response.json();
    const choice = Array.isArray(payload?.choices) ? payload.choices[0] : null;
    const rawContent = choice?.message?.content;
    const text = Array.isArray(rawContent)
      ? rawContent
          .map((part) => (typeof part?.text === "string" ? part.text : ""))
          .join("")
      : String(rawContent ?? "");
    fullText = text;
    lineBuffer = text;
    if (text && onDelta) onDelta(text);
    await flushLines(true);
    return {
      provider: config.provider,
      model: payload?.model || chosenModel,
      text: fullText,
      stoppedEarly,
    };
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let sseBuffer = "";
  let resolvedModel = chosenModel;

  try {
    for (;;) {
      if (signal?.aborted) throw signal.reason || Error("Cancelled");
      const { value, done } = await reader.read();
      if (done) break;
      sseBuffer += decoder.decode(value, { stream: true });
      let sep;
      while ((sep = sseBuffer.indexOf("\n")) >= 0) {
        const rawEventLine = sseBuffer.slice(0, sep).replace(/\r$/, "");
        sseBuffer = sseBuffer.slice(sep + 1);
        if (!rawEventLine.startsWith("data:")) continue;
        const dataStr = rawEventLine.slice(5).trim();
        if (!dataStr) continue;
        if (dataStr === "[DONE]") {
          await flushLines(true);
          return {
            provider: config.provider,
            model: resolvedModel,
            text: fullText,
            stoppedEarly,
          };
        }
        let parsed;
        try {
          parsed = JSON.parse(dataStr);
        } catch {
          continue;
        }
        if (typeof parsed?.model === "string" && parsed.model) {
          resolvedModel = parsed.model;
        }
        const deltaRaw = parsed?.choices?.[0]?.delta?.content;
        const delta = Array.isArray(deltaRaw)
          ? deltaRaw
              .map((p) => (typeof p?.text === "string" ? p.text : ""))
              .join("")
          : typeof deltaRaw === "string"
            ? deltaRaw
            : "";
        if (!delta) continue;
        fullText += delta;
        if (fullText.length > 1024 * 1024) {
          throw Error("模型网关流式响应超过 1 MB 上限，已中止。");
        }
        lineBuffer += delta;
        onDelta?.(delta);
        await flushLines(false);
        if (stoppedEarly) {
          await reader.cancel().catch(() => {});
          return {
            provider: config.provider,
            model: resolvedModel,
            text: fullText,
            stoppedEarly: true,
          };
        }
      }
    }
    sseBuffer += decoder.decode();
    await flushLines(true);
  } finally {
    reader.releaseLock?.();
  }

  return {
    provider: config.provider,
    model: resolvedModel,
    text: fullText,
    stoppedEarly,
  };
}

async function transcribeGatewayAudio(
  config,
  {
    audioBuffer,
    mimeType = "audio/webm",
    filename = "speech.webm",
    language,
    model,
    fetchImpl = globalThis.fetch,
    timeoutMs = 25_000,
    signal,
  } = {},
) {
  if (!config.openaiBaseUrl) {
    throw Error("尚未配置有效的模型网关 Base URL。");
  }
  if (config.requiresKey && !config.apiKey) {
    const keysUrl = config.keysUrl || APIVALE_KEYS_URL;
    throw Error(
      `尚未配置 ${config.providerName} API 密钥（获取地址：${keysUrl}）。`,
    );
  }
  if (!Buffer.isBuffer(audioBuffer) || audioBuffer.length === 0) {
    throw Error("audioBuffer must be a non-empty Buffer.");
  }
  if (audioBuffer.length > 25 * 1024 * 1024) {
    throw Error("audioBuffer exceeds 25 MB upload limit.");
  }
  const safeMime =
    /^audio\/[a-z0-9.+-]+$/i.test(String(mimeType || "").trim())
      ? String(mimeType).trim()
      : "audio/webm";
  const rawName = String(filename || "speech.webm").split(/[\\/]/).pop() || "speech.webm";
  const safeName = rawName.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64) || "speech.webm";

  const resolvedFilename =
    filename !== "speech.webm"
      ? safeName
      : safeMime.includes("mp4") || safeMime.includes("m4a") || safeMime.includes("aac")
        ? "speech.m4a"
        : safeMime.includes("wav")
          ? "speech.wav"
          : safeMime.includes("ogg")
            ? "speech.ogg"
            : "speech.webm";
  const sttModel =
    String(model || process.env.GUIHAND_STT_MODEL || "whisper-1").trim();
  const form = new FormData();
  form.append("file", new Blob([audioBuffer], { type: safeMime }), resolvedFilename);
  form.append("model", sttModel);
  form.append("response_format", "json");
  if (typeof language === "string" && /^[A-Za-z-]{2,12}$/.test(language.trim())) {
    form.append("language", language.trim());
  }

  const headers = { Accept: "application/json" };
  if (config.apiKey) {
    headers.Authorization = `Bearer ${config.apiKey}`;
  }

  let response;
  try {
    response = await fetchImpl(
      `${config.openaiBaseUrl}/audio/transcriptions`,
      {
        method: "POST",
        headers,
        body: form,
        redirect: "error",
        signal: createGatewaySignal(signal, timeoutMs),
      },
    );
  } catch (error) {
    if (signal?.aborted) throw error;
    throw Error(
      `语音转写请求异常 (${config.openaiBaseUrl}): ${error?.message || String(error)}`,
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
    const msg = String(errObj.message || payload?.message || "").trim();
    if (
      response.status === 404 ||
      response.status === 405 ||
      response.status === 501 ||
      /audio|transcription|whisper|not supported|unknown endpoint/i.test(msg)
    ) {
      const altHint =
        config.provider === "apivale"
          ? "已自动切换浏览器语音或底部文字输入。"
          : "已自动切换浏览器语音或底部文字输入（也可切换至支持 Whisper 的网关）。";
      throw Object.assign(
        Error(
          `当前网关 (${config.providerName}) 暂未开启 /audio/transcriptions 语音转写端点，${altHint}`,
        ),
        { statusCode: response.status, unsupportedStt: true },
      );
    }
    throw classifyGatewayFailure(
      config,
      response.status,
      msg,
      errObj.code || errObj.type || "",
    );
  }

  return {
    ok: true,
    model: sttModel,
    text: String(payload?.text || "").trim(),
  };
}

module.exports = {
  DEFAULT_LLM_TIMEOUT_MS,
  classifyGatewayFailure,
  fetchGatewayModels,
  runGatewayChat,
  streamGatewayChat,
  transcribeGatewayAudio,
};
