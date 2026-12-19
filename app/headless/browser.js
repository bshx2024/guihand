// Lightweight HTTP client for the local GuiHand Chrome bridge (default: http://127.0.0.1:3010).
// Probes and reuses an existing bridge server on port 3010 if running;
// otherwise lazy-starts the built-in zero-dependency WebSocket bridge on demand.
const {
  DEFAULT_EXTENSION_DIR,
  createBridgeServer,
} = require("./bridge-server");
const { loadOrCreateBridgeToken, loadOrCreateIpcSecret } = require("./bridge-auth");
const { connectIpc, defaultIpcPath } = require("../native/protocol");

// Transport selection: "auto" (Native Messaging first, token-protected
// WebSocket fallback), "native" (Native Messaging only) or "ws".
function resolveTransport(explicit, fetchImpl) {
  const raw = String(explicit || process.env.GUIHAND_TRANSPORT || "").toLowerCase();
  if (raw === "native" || raw === "ws" || raw === "auto") return raw;
  return fetchImpl === globalThis.fetch ? "auto" : "ws";
}

const DEFAULT_BRIDGE_URL = "http://127.0.0.1:3010";
const DEFAULT_TIMEOUT_MS = 35_000;
const BROWSER_ACTIONS = [
  "create_tab",
  "close_tab",
  "navigate",
  "wait",
  "click",
  "type",
  "scroll",
  "keypress",
];

function normalizeBaseUrl(url) {
  const raw = String(
    url ||
      process.env.GUIHAND_BRIDGE_URL ||
      process.env.COMLINK_BRIDGE_URL ||
      DEFAULT_BRIDGE_URL,
  ).trim();
  return raw.replace(/\/+$/, "");
}

function isLocalUrl(baseUrl) {
  try {
    const parsed = new URL(baseUrl);
    return (
      parsed.protocol === "http:" &&
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost")
    );
  } catch {
    return false;
  }
}

function isConnectionRefused(error) {
  const msg = error?.message || String(error || "");
  const causeCode = error?.cause?.code || error?.code || "";
  return (
    causeCode === "ECONNREFUSED" ||
    /fetch failed|ECONNREFUSED|ENOTFOUND|ECONNRESET/i.test(msg)
  );
}

function createBridgeSignal(signal, timeoutMs) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeoutSignal;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([signal, timeoutSignal]);
  }
  return signal;
}

function formatBridgeError(baseUrl, error, extensionDir = DEFAULT_EXTENSION_DIR) {
  const msg = error?.message || String(error || "Unknown error");
  if (error?.name === "AbortError" || /aborted/i.test(msg)) {
    return `Browser bridge request timed out or was cancelled (${baseUrl}).`;
  }
  if (isConnectionRefused(error)) {
    return `Browser bridge unreachable at ${baseUrl}. Ensure port 3010 is accessible and load the bundled Chrome extension from ${extensionDir} (or fall back to desktop_controls).`;
  }
  if (/浏览器插件未连接/.test(msg)) {
    return `${msg} (Bundled Chrome extension path: ${extensionDir} — load it via chrome://extensions/ -> Load unpacked)`;
  }
  return msg;
}

function sanitizeBrowserSteps(steps) {
  if (!Array.isArray(steps) || !steps.length || steps.length > 8) {
    throw Error("steps must be a non-empty array of 1–8 browser actions.");
  }
  return steps.map((step) => {
    if (!step || typeof step !== "object" || Array.isArray(step)) {
      throw Error("Each browser step must be an object.");
    }
    if (!BROWSER_ACTIONS.includes(step.action)) {
      throw Error(
        `Unsupported browser action "${step.action}". Allowed: ${BROWSER_ACTIONS.join(", ")}.`,
      );
    }
    if (step.action === "wait" && step.mode === "element" && !step.selector) {
      throw Error('Browser step "wait" with mode="element" requires selector.');
    }
    const clean = { action: step.action };
    if (step.tabId !== undefined) clean.tabId = step.tabId;
    if (step.url !== undefined) clean.url = step.url;
    if (step.selector !== undefined) clean.selector = step.selector;
    if (step.text !== undefined) clean.text = step.text;
    if (step.direction !== undefined) clean.direction = step.direction;
    if (step.amount !== undefined) clean.amount = step.amount;
    if (step.key !== undefined) clean.key = step.key;
    if (step.mode !== undefined) clean.mode = step.mode;
    if (step.timeout !== undefined) clean.timeout = step.timeout;
    if (step.humanLike !== undefined) clean.humanLike = Boolean(step.humanLike);
    return clean;
  });
}

function mapStepToExtensionAction(step) {
  const { action, ...rest } = step;
  if (action === "wait") {
    const useElement =
      rest.mode === "element" || (!rest.mode && Boolean(rest.selector));
    if (useElement) {
      if (!rest.selector) {
        throw Error('Browser action "wait" in element mode requires selector.');
      }
      const data = { selector: rest.selector };
      if (rest.timeout !== undefined) data.timeout = rest.timeout;
      if (rest.tabId !== undefined) data.tabId = rest.tabId;
      return { actionName: "waitForElement", data };
    }
    const data = {};
    if (rest.timeout !== undefined) data.timeout = rest.timeout;
    if (rest.tabId !== undefined) data.tabId = rest.tabId;
    return { actionName: "waitForLoad", data };
  }
  if (action === "type") {
    return {
      actionName: "type",
      data: {
        ...rest,
        humanLike: Boolean(rest.humanLike),
      },
    };
  }
  return { actionName: action, data: rest };
}

function shouldDefaultAutoStart(baseUrl, fetchImpl) {
  const envFlag = String(
    process.env.GUIHAND_AUTOSTART ?? process.env.COMLINK_AUTOSTART ?? "",
  ).toLowerCase();
  if (envFlag === "0" || envFlag === "false") return false;
  if (fetchImpl !== globalThis.fetch) return false;
  return isLocalUrl(baseUrl);
}

function createBrowserBridge({
  baseUrl,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  extensionDir = DEFAULT_EXTENSION_DIR,
  autoStart,
  createServer = createBridgeServer,
  serverOptions = {},
  token,
  transport,
  ipcPath,
  ipcSecret,
} = {}) {
  let activeRoot = normalizeBaseUrl(baseUrl);
  const mode = resolveTransport(transport, fetchImpl);
  const nativePath = ipcPath || defaultIpcPath();
  let nativeClient = null;
  let nativeConnecting = null;
  let cachedIpcSecret = typeof ipcSecret === "string" && ipcSecret ? ipcSecret : null;

  function getIpcSecret() {
    if (!cachedIpcSecret) cachedIpcSecret = loadOrCreateIpcSecret();
    return cachedIpcSecret;
  }

  // Returns an authenticated native-host client, or null when unavailable
  // (in "auto" mode). Secrets are only loaded once a peer actually answers.
  async function getNativeClient() {
    if (mode === "ws") return null;
    if (nativeClient && nativeClient.isOpen) return nativeClient;
    if (!nativeConnecting) {
      nativeConnecting = connectIpc({ ipcPath: nativePath, getSecret: getIpcSecret })
        .then((client) => {
          nativeClient = client;
          client.onClose(() => {
            if (nativeClient === client) nativeClient = null;
          });
          return client;
        })
        .finally(() => {
          nativeConnecting = null;
        });
    }
    try {
      return await nativeConnecting;
    } catch (error) {
      if (mode === "native") {
        throw Error(
          `GuiHand native host unavailable (${error.message}). Run "guihand --install-native-host", ` +
            "reload the GuiHand extension in chrome://extensions, and keep Chrome open.",
        );
      }
      return null;
    }
  }

  const canAutoStart =
    typeof autoStart === "boolean"
      ? autoStart
      : shouldDefaultAutoStart(activeRoot, fetchImpl);

  let embeddedServer = null;
  let startPromise = null;
  let cachedToken = typeof token === "string" && token ? token : null;

  function getToken() {
    if (!cachedToken) cachedToken = loadOrCreateBridgeToken();
    return cachedToken;
  }

  function withAuth(options) {
    // Never leak the pairing token to a non-loopback host.
    if (!isLocalUrl(activeRoot)) {
      throw Error(
        `GuiHand bridge URL must be http://127.0.0.1 or http://localhost (got ${activeRoot}).`,
      );
    }
    return {
      ...options,
      headers: { ...(options.headers || {}), Authorization: `Bearer ${getToken()}` },
    };
  }

  async function ensureEmbeddedServer() {
    if (embeddedServer) return embeddedServer;
    if (startPromise) return startPromise;

    startPromise = (async () => {
      const parsed = new URL(activeRoot);
      const host =
        parsed.hostname === "localhost" ? "127.0.0.1" : parsed.hostname;
      const port = parsed.port ? Number(parsed.port) : 3010;
      const instance = createServer({
        host,
        port,
        extensionDir,
        token: getToken(),
        ...serverOptions,
      });
      try {
        const started = await instance.start();
        embeddedServer = instance;
        activeRoot = started.baseUrl;
        return instance;
      } catch (error) {
        if (error && error.code === "EADDRINUSE") {
          // Another process bound the port concurrently; reuse it cleanly.
          return null;
        }
        throw error;
      } finally {
        startPromise = null;
      }
    })();

    return startPromise;
  }

  async function requestJson(pathName, options = {}, signal) {
    if (typeof fetchImpl !== "function") {
      throw Error("Global fetch is unavailable in this Node runtime.");
    }

    let response;
    const authed = withAuth(options);
    try {
      response = await fetchImpl(`${activeRoot}${pathName}`, {
        ...authed,
        signal: createBridgeSignal(signal, timeoutMs),
      });
    } catch (firstError) {
      if (canAutoStart && isConnectionRefused(firstError) && !signal?.aborted) {
        try {
          await ensureEmbeddedServer();
          response = await fetchImpl(`${activeRoot}${pathName}`, {
            ...authed,
            signal: createBridgeSignal(signal, timeoutMs),
          });
        } catch (retryError) {
          throw Error(formatBridgeError(activeRoot, retryError, extensionDir));
        }
      } else {
        throw Error(formatBridgeError(activeRoot, firstError, extensionDir));
      }
    }

    let payload;
    try {
      payload = await response.json();
    } catch {
      throw Error(
        `Browser bridge returned non-JSON response (HTTP ${response.status}).`,
      );
    }

    if (!response.ok) {
      throw Error(
        formatBridgeError(
          activeRoot,
          Error(
            payload?.error || `Browser bridge error (HTTP ${response.status}).`,
          ),
          extensionDir,
        ),
      );
    }
    return payload;
  }

  async function status(signal) {
    const native = await getNativeClient();
    if (native) {
      const res = await native.request({ action: "__status" }, { timeoutMs: 5000, signal });
      return {
        ...res,
        extensionPath: extensionDir,
        connections: { total: 1, hasPrimary: true, primaryRole: "native" },
      };
    }
    const res = await requestJson("/api/status", { method: "GET" }, signal);
    return {
      mode: res.mode || "external",
      extensionPath: res.extensionPath || extensionDir,
      ...res,
    };
  }

  async function action(actionName, data = {}, signal) {
    const cleanData = data && typeof data === "object" ? { ...data } : {};
    const body = { action: actionName, data: cleanData };
    if (cleanData.tabId !== undefined) body.tabId = cleanData.tabId;

    const native = await getNativeClient();
    if (native) {
      const result = await native.request(
        { ...body, timeoutMs: Math.max(timeoutMs - 1000, 1000) },
        { timeoutMs, signal },
      );
      if (result && result.success === false) {
        throw Error(result.error || `Browser action "${actionName}" failed.`);
      }
      return result;
    }

    const payload = await requestJson(
      "/api/action",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
      signal,
    );
    const result = payload?.data;
    if (result && result.success === false) {
      throw Error(result.error || `Browser action "${actionName}" failed.`);
    }
    return result;
  }

  async function close() {
    if (nativeClient) {
      nativeClient.close();
      nativeClient = null;
    }
    const srv = embeddedServer;
    embeddedServer = null;
    if (srv) await srv.close();
  }

  return {
    get baseUrl() {
      return activeRoot;
    },
    extensionDir,
    get transport() {
      return mode;
    },
    status,
    action,
    close,
  };
}

module.exports = {
  DEFAULT_BRIDGE_URL,
  DEFAULT_EXTENSION_DIR,
  BROWSER_ACTIONS,
  normalizeBaseUrl,
  sanitizeBrowserSteps,
  mapStepToExtensionAction,
  createBrowserBridge,
};
