// OpenAI-compatible HTTP client for GuiHand Gateway, GuiHand Free BFF & third-party LLM providers.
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
      Error(`Free tier requires keeping the sponsor card above the composer visible, or upgrade to ad-free GuiHand credits (${walletUrl}).${trace}`),
      { statusCode: status || 402, quotaExhausted: true, errorCode: "ad_lease_required", requestId },
    );
  }

  if (isFree && (lower.includes("daily_budget_exhausted") || lower.includes("user_daily_cap_reached"))) {
    return Object.assign(
      Error(`Today's free ad-supported allowance has been reached. Upgrade to GuiHand pay-as-you-go credits to continue (${walletUrl}).${trace}`),
      { statusCode: status || 402, quotaExhausted: true, errorCode: code || "daily_budget_exhausted", requestId },
    );
  }

  if (status === 429) {
    return Object.assign(
      Error(`Rate limit exceeded (HTTP 429). Please retry shortly or upgrade to GuiHand paid credits (${walletUrl}).${trace}`),
      { statusCode: 429, rateLimited: true, errorCode: code || "rate_limit_exceeded", requestId },
    );
  }

  const isQuota =
    status === 402 ||
    /insufficient_quota|quota|balance|credit|余额|额度不足|欠费/.test(lower);

  if (isQuota) {
    const friendly = isApivale
      ? `Insufficient GuiHand credit balance. Top up at ${walletUrl} to resume immediately.${trace}`
      : `Insufficient balance for ${config.providerName}${walletUrl ? ` (top up: ${walletUrl})` : ""}, or switch to GuiHand Gateway (${APIVALE_WALLET_URL}).${trace}`;
    return Object.assign(Error(friendly), {
      statusCode: status || 402,
      quotaExhausted: true,
      errorCode: code || "quota_exhausted",
      requestId,
    });
  }

  if (status === 401 || status === 403) {
    const friendly = isApivale
      ? `Invalid or inactive GuiHand API key. Update it in AI Model Gateway or create a key at ${keysUrl}.${trace}`
      : `Invalid or unauthorized API key for ${config.providerName} (HTTP ${status}). Check your key or switch to GuiHand Gateway (${APIVALE_KEYS_URL}).${trace}`;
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
        ? `${config.providerName} gateway request failed (HTTP ${status || "ERR"}): ${msg}${trace}`
        : `${config.providerName} gateway request failed (HTTP ${status || "ERR"}).${trace}`,
    ),
    { statusCode: status || 500, errorCode: code || "gateway_error", requestId },
  );
}

async function fetchGatewayModels(
  config,
  { fetchImpl = globalThis.fetch, timeoutMs = 15_000, signal } = {},
) {
  if (!config.openaiBaseUrl) {
    throw Error("Please configure a valid OpenAI-compatible Base URL first.");
  }
  if (config.requiresKey && !config.apiKey) {
    const keysUrl = config.keysUrl || APIVALE_KEYS_URL;
    throw Error(
      config.provider === "apivale"
        ? `Please enter your GuiHand API key first (${keysUrl}).`
        : "Please enter an API key for the selected provider first.",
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
      `Unable to reach model gateway (${config.openaiBaseUrl}): ${error?.message || String(error)}`,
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
    throw Error("No valid model gateway Base URL configured. Set it up in AI Model Gateway.");
  }
  if (config.requiresKey && !config.apiKey) {
    const keysUrl = config.keysUrl || APIVALE_KEYS_URL;
    throw Error(
      `${config.providerName} API key is not configured. Open AI Model Gateway in the sidebar to add your key (${keysUrl}).`,
    );
  }
  const textPrompt = String(prompt || "").trim();
  if (!textPrompt) {
    throw Error("prompt must be a non-empty string.");
  }

  const chosenModel = String(model || config.model || "").trim();
  if (!chosenModel) {
    throw Error("No model name specified.");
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
      `Model gateway network error (${config.openaiBaseUrl}): ${error?.message || String(error)}`,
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
    throw Error("No valid model gateway Base URL configured. Set it up in AI Model Gateway.");
  }
  if (config.requiresKey && !config.apiKey) {
    const keysUrl = config.keysUrl || APIVALE_KEYS_URL;
    throw Error(
      `${config.providerName} API key is not configured. Open AI Model Gateway in the sidebar to add your key (${keysUrl}).`,
    );
  }
  const chosenModel = String(modelOverride || config.model || "").trim();
  if (!chosenModel) {
    throw Error("No model name specified.");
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
      `Model gateway network error (${config.openaiBaseUrl}): ${error?.message || String(error)}`,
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
          throw Error("Model gateway streaming response exceeded 1 MB limit and was aborted.");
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
    throw Error("No valid model gateway Base URL configured.");
  }
  if (config.requiresKey && !config.apiKey) {
    const keysUrl = config.keysUrl || APIVALE_KEYS_URL;
    throw Error(
      `${config.providerName} API key is not configured (${keysUrl}).`,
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
      `Audio transcription request failed (${config.openaiBaseUrl}): ${error?.message || String(error)}`,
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
          ? "Falling back to browser speech recognition or text input."
          : "Falling back to browser speech recognition or text input (or switch to a Whisper-enabled gateway).";
      throw Object.assign(
        Error(
          `Gateway (${config.providerName}) does not expose /audio/transcriptions. ${altHint}`,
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
