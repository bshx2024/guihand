// Zero-dependency local HTTP + RFC 6455 WebSocket bridge server compatible with
// the bundled Chrome extension (extension/background.js & sidepanel.js).
const http = require("node:http");
const crypto = require("node:crypto");
const path = require("node:path");
const {
  loadOrCreateBridgeToken,
  tokensEqual,
  bearerToken,
  isAllowedHost,
  classifyOrigin,
} = require("./bridge-auth");

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_WS_PAYLOAD_BYTES = 32 * 1024 * 1024; // 32 MB for full-tab base64 screenshots
const MAX_WS_PREAUTH_BYTES = 4 * 1024; // 4 KB before authentication handshake completes
const MAX_WS_CLIENTS = 16;
const MAX_HTTP_BODY_BYTES = 16 * 1024 * 1024;
const DEFAULT_BRIDGE_HOST = "127.0.0.1";
const DEFAULT_BRIDGE_PORT = 3010;
const DEFAULT_EXTENSION_DIR = path.resolve(__dirname, "../../extension");
const WS_AUTH_TIMEOUT_MS = 5000;
const MIN_ACTION_TIMEOUT_MS = 100;
const MAX_ACTION_TIMEOUT_MS = 120_000;
const MAX_CONNECT_WAIT_MS = 30_000;

function sanitizeClientErrorMessage(raw, fallback = "Extension reported an error.") {
  if (typeof raw !== "string") return fallback;
  const firstLine = raw.split(/\r?\n/u)[0].trim();
  if (!firstLine) return fallback;
  return firstLine.length > 500 ? `${firstLine.slice(0, 497)}...` : firstLine;
}

function createSemaphore(max) {
  let active = 0;
  const queue = [];
  return {
    get activeCount() {
      return active;
    },
    get queueLength() {
      return queue.length;
    },
    acquire() {
      return new Promise((resolve) => {
        const release = () => {
          active = Math.max(0, active - 1);
          const next = queue.shift();
          if (next) next();
        };
        if (active < max) {
          active++;
          resolve(release);
        } else {
          queue.push(() => {
            active++;
            resolve(release);
          });
        }
      });
    },
  };
}

function encodeWsFrame(opcode, payloadBuffer = Buffer.alloc(0)) {
  const payload = Buffer.isBuffer(payloadBuffer)
    ? payloadBuffer
    : Buffer.from(String(payloadBuffer), "utf8");
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len <= 0xffff) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function attachWsClient(socket, head, handlers) {
  let open = true;
  let authed = false;
  let recv = head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
  let fragments = [];
  let fragmentBytes = 0;

  const client = {
    role: null,
    setAuthed() {
      authed = true;
    },
    get isOpen() {
      return open && !socket.destroyed && socket.writable;
    },
    sendText(text) {
      if (!client.isOpen) return false;
      socket.write(encodeWsFrame(0x1, Buffer.from(text, "utf8")));
      return true;
    },
    sendJson(obj) {
      return client.sendText(JSON.stringify(obj));
    },
    close() {
      if (!open) return;
      open = false;
      try {
        if (!socket.destroyed && socket.writable) {
          socket.end(encodeWsFrame(0x8));
        } else {
          socket.destroy();
        }
      } catch {
        socket.destroy();
      }
    },
  };

  function failProtocol() {
    open = false;
    recv = Buffer.alloc(0);
    fragments = [];
    socket.destroy();
  }

  function parseFrames() {
    while (open && recv.length >= 2) {
      const b0 = recv[0];
      const b1 = recv[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;

      const maxAllowed = authed ? MAX_WS_PAYLOAD_BYTES : MAX_WS_PREAUTH_BYTES;
      if (len === 126) {
        if (recv.length < 4) break;
        len = recv.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (recv.length < 10) break;
        const bigLen = recv.readBigUInt64BE(2);
        if (bigLen > BigInt(maxAllowed)) {
          failProtocol();
          return;
        }
        len = Number(bigLen);
        offset = 10;
      }

      if (len > maxAllowed) {
        failProtocol();
        return;
      }

      const maskOffset = offset;
      if (masked) offset += 4;
      if (recv.length < offset + len) break;

      const payload = Buffer.from(recv.subarray(offset, offset + len));
      if (masked) {
        const m0 = recv[maskOffset];
        const m1 = recv[maskOffset + 1];
        const m2 = recv[maskOffset + 2];
        const m3 = recv[maskOffset + 3];
        const masks = [m0, m1, m2, m3];
        for (let i = 0; i < payload.length; i++) {
          payload[i] ^= masks[i & 3];
        }
      }
      recv =
        recv.length === offset + len
          ? Buffer.alloc(0)
          : Buffer.from(recv.subarray(offset + len));

      if (opcode === 0x8) {
        // Close frame
        client.close();
        return;
      }
      if (opcode === 0x9) {
        // Ping -> Pong
        if (client.isOpen) socket.write(encodeWsFrame(0xa, payload));
        continue;
      }
      if (opcode === 0xa) {
        // Pong
        continue;
      }
      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          handlers.onMessage?.(payload.toString("utf8"));
        } else {
          fragments = [payload];
          fragmentBytes = payload.length;
        }
        continue;
      }
      if (opcode === 0x0) {
        fragmentBytes += payload.length;
        if (fragmentBytes > MAX_WS_PAYLOAD_BYTES) {
          failProtocol();
          return;
        }
        fragments.push(payload);
        if (fin) {
          const full = Buffer.concat(fragments);
          fragments = [];
          fragmentBytes = 0;
          handlers.onMessage?.(full.toString("utf8"));
        }
        continue;
      }
      failProtocol();
      return;
    }
  }

  socket.on("data", (chunk) => {
    if (!open) return;
    const maxBuf = (authed ? MAX_WS_PAYLOAD_BYTES : MAX_WS_PREAUTH_BYTES) + 64;
    recv = recv.length === 0 ? chunk : Buffer.concat([recv, chunk]);
    if (recv.length > maxBuf) {
      failProtocol();
      return;
    }
    parseFrames();
  });

  const handleClose = () => {
    if (!open && recv.length === 0) {
      handlers.onClose?.();
      return;
    }
    open = false;
    recv = Buffer.alloc(0);
    fragments = [];
    handlers.onClose?.();
  };

  socket.on("close", handleClose);
  socket.on("end", handleClose);
  socket.on("error", () => {
    open = false;
    socket.destroy();
  });

  if (recv.length > 0) {
    queueMicrotask(parseFrames);
  }

  return client;
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > MAX_HTTP_BODY_BYTES) {
        finish({ ok: false, status: 413, error: "Request body too large." });
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        finish({ ok: true, body: {} });
        return;
      }
      try {
        finish({ ok: true, body: JSON.parse(raw) });
      } catch {
        finish({ ok: false, status: 400, error: "Invalid JSON request body." });
      }
    });
    req.on("error", () => {
      finish({ ok: false, status: 400, error: "Failed to read request body." });
    });
  });
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(payload));
}

function createBridgeServer({
  host = DEFAULT_BRIDGE_HOST,
  port = DEFAULT_BRIDGE_PORT,
  extensionDir = DEFAULT_EXTENSION_DIR,
  maxConcurrent = 5,
  connectGraceMs = 4500,
  defaultActionTimeoutMs = 25_000,
  unref = true,
  token,
} = {}) {
  const clients = new Set();
  let pendingWsCount = 0;
  const pendingRequests = new Map();
  const connectWaiters = new Set();
  const semaphore = createSemaphore(maxConcurrent);
  let primaryClient = null;
  let actualPort = port;
  let closed = false;
  let bridgeToken = typeof token === "string" && token ? token : null;

  function getBridgeToken() {
    if (!bridgeToken) bridgeToken = loadOrCreateBridgeToken();
    return bridgeToken;
  }

  function getActiveClient() {
    if (primaryClient && primaryClient.isOpen) return primaryClient;
    for (const c of clients) {
      if (c.isOpen) return c;
    }
    return null;
  }

  function notifyExtensionConnected() {
    for (const waiter of connectWaiters) {
      clearTimeout(waiter.timer);
      connectWaiters.delete(waiter);
      waiter.resolve(true);
    }
  }

  function waitForExtension(timeoutMs) {
    if (getActiveClient()) {
      return Promise.resolve(true);
    }
    const rawWait = Number(timeoutMs);
    if (!Number.isFinite(rawWait) || rawWait <= 0) {
      return Promise.resolve(false);
    }
    const safeWaitMs = Math.min(Math.max(Math.trunc(rawWait), 10), MAX_CONNECT_WAIT_MS);
    return new Promise((resolve) => {
      const waiter = {
        resolve,
        timer: setTimeout(() => {
          connectWaiters.delete(waiter);
          resolve(Boolean(getActiveClient()));
        }, safeWaitMs),
      };
      if (unref && typeof waiter.timer.unref === "function") {
        waiter.timer.unref();
      }
      connectWaiters.add(waiter);
    });
  }

  function resolvePending(id, data, error) {
    const entry = id ? pendingRequests.get(id) : null;
    if (!entry) return false;
    clearTimeout(entry.timer);
    pendingRequests.delete(id);
    if (error) {
      entry.resolve({
        ok: false,
        status: 502,
        error: sanitizeClientErrorMessage(
          typeof error === "string" ? error : null,
          "Extension action failed.",
        ),
      });
    } else {
      entry.resolve({ ok: true, data });
    }
    return true;
  }

  async function dispatchExtensionAction(action, data = {}) {
    if (!getActiveClient()) {
      await waitForExtension(connectGraceMs);
    }
    const activeClient = getActiveClient();

    if (!activeClient) {
      return {
        ok: false,
        status: 503,
        error: `Chrome extension is not connected to the local bridge (${host}:${actualPort}). Open chrome://extensions/, enable Developer mode, click "Load unpacked", and select: ${extensionDir} . Then paste the pairing token (run \`npx guihand --pair-token\`) into the extension sidepanel.`,
      };
    }

    const requestId = crypto.randomBytes(6).toString("hex");
    const baseDefaultMs = Math.min(
      Math.max(Math.trunc(Number(defaultActionTimeoutMs) || 25_000), MIN_ACTION_TIMEOUT_MS),
      MAX_ACTION_TIMEOUT_MS,
    );
    const requestedMs =
      typeof data.timeout === "number" && Number.isFinite(data.timeout) && data.timeout > 0
        ? Math.trunc(data.timeout) + 2000
        : baseDefaultMs;
    const timeoutMs = Math.min(
      Math.max(requestedMs, baseDefaultMs, MIN_ACTION_TIMEOUT_MS),
      MAX_ACTION_TIMEOUT_MS,
    );

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (pendingRequests.has(requestId)) {
          pendingRequests.delete(requestId);
          resolve({
            ok: false,
            status: 504,
            error: `Chrome extension timed out executing "${action}" (${Math.round(timeoutMs / 1000)}s).`,
          });
        }
      }, timeoutMs);
      if (unref && typeof timer.unref === "function") timer.unref();

      pendingRequests.set(requestId, { resolve, timer });

      const payload = {
        id: requestId,
        action,
        tabId: data.tabId !== undefined ? data.tabId : undefined,
        sessionId: data.sessionId !== undefined ? data.sessionId : undefined,
        data,
      };

      activeClient.sendJson(payload);
    });
  }

  const httpServer = http.createServer(async (req, res) => {
    // 1. Anti DNS-rebinding: only loopback Host headers for our own port.
    if (!isAllowedHost(req.headers.host, actualPort)) {
      sendJson(res, 403, { error: "Forbidden host." });
      return;
    }

    // 2. Web pages are never allowed; only the GuiHand Chrome extension or
    //    non-browser local clients (no Origin header) may talk to the bridge.
    const originKind = classifyOrigin(req.headers.origin);
    if (originKind === "forbidden") {
      sendJson(res, 403, { error: "Forbidden origin." });
      return;
    }
    if (originKind === "extension") {
      res.setHeader("Access-Control-Allow-Origin", req.headers.origin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      res.setHeader(
        "Access-Control-Allow-Headers",
        "Content-Type, Authorization",
      );
    }

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const urlObj = new URL(req.url || "/", `http://${host}:${actualPort}`);
    const pathname = urlObj.pathname;

    if (pathname === "/health" && req.method === "GET") {
      sendJson(res, 200, { status: "ok" });
      return;
    }

    // 3. Every other endpoint requires the pairing token.
    if (!tokensEqual(getBridgeToken(), bearerToken(req))) {
      sendJson(res, 401, {
        error:
          "Unauthorized: missing or invalid GuiHand bridge pairing token (run `npx guihand --pair-token`).",
      });
      return;
    }

    if (
      (pathname === "/api/status" || pathname === "/daemon/status") &&
      req.method === "GET"
    ) {
      const active = getActiveClient();
      sendJson(res, 200, {
        status: "ok",
        mode: "embedded",
        port: actualPort,
        extensionPath: extensionDir,
        concurrency: {
          max: maxConcurrent,
          active: semaphore.activeCount,
          queued: semaphore.queueLength,
        },
        connections: {
          total: clients.size,
          hasPrimary: Boolean(active),
          primaryRole: active ? active.role || "background" : null,
        },
      });
      return;
    }

    if (pathname === "/api/action" && req.method === "POST") {
      let release = null;
      try {
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, { error: bodyRes.error });
          return;
        }
        const parsed = bodyRes.body;
        const action = parsed?.action;
        if (!action || typeof action !== "string") {
          sendJson(res, 400, { error: "Missing action name." });
          return;
        }
        const data =
          parsed.data && typeof parsed.data === "object" && !Array.isArray(parsed.data)
            ? { ...parsed.data }
            : {};
        if (parsed.tabId !== undefined && data.tabId === undefined) {
          data.tabId = parsed.tabId;
        }
        if (parsed.sessionId !== undefined && data.sessionId === undefined) {
          data.sessionId = parsed.sessionId;
        }

        release = await semaphore.acquire();
        const outcome = await dispatchExtensionAction(action, data);
        if (!outcome.ok) {
          sendJson(res, outcome.status, { error: outcome.error });
          return;
        }
        sendJson(res, 200, { success: true, data: outcome.data });
      } catch {
        sendJson(res, 500, { error: "Internal bridge error." });
      } finally {
        if (release) release();
      }
      return;
    }

    sendJson(res, 404, { error: "Not Found" });
  });

  httpServer.on("upgrade", (req, socket, head) => {
    const upgrade = String(req.headers.upgrade || "").toLowerCase();
    const key = req.headers["sec-websocket-key"];
    if (
      upgrade !== "websocket" ||
      !key ||
      typeof key !== "string" ||
      key.length < 16 ||
      key.length > 64
    ) {
      socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      socket.destroy();
      return;
    }
    if (
      !isAllowedHost(req.headers.host, actualPort) ||
      classifyOrigin(req.headers.origin) === "forbidden"
    ) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }
    if (clients.size + pendingWsCount >= MAX_WS_CLIENTS) {
      socket.write("HTTP/1.1 503 Service Unavailable\r\n\r\n");
      socket.destroy();
      return;
    }

    const accept = crypto
      .createHash("sha1")
      .update(key.trim() + WS_GUID)
      .digest("base64");

    socket.setNoDelay(true);
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "\r\n",
      ].join("\r\n"),
    );
    if (unref && typeof socket.unref === "function") {
      socket.unref();
    }
    pendingWsCount++;
    let clientRef = null;
    let authed = false;
    let pendingReleased = false;
    const releasePendingSlot = () => {
      if (!pendingReleased) {
        pendingReleased = true;
        pendingWsCount = Math.max(0, pendingWsCount - 1);
      }
    };
    // Protocol v2 mutual HMAC-SHA256 challenge-response: the server proves
    // knowledge of the pairing token before the client ever trusts it, and the
    // static token never crosses the wire.
    const serverNonce = crypto.randomBytes(32).toString("hex");
    const wsHmac = (secret, label, sNonce, cNonce) =>
      crypto
        .createHmac("sha256", String(secret))
        .update(`${label}|${sNonce}|${cNonce}`)
        .digest("hex");
    const safeEqualHex = (a, b) => {
      if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
      return crypto.timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
    };
    const authTimer = setTimeout(() => {
      if (!authed && clientRef) clientRef.close();
    }, WS_AUTH_TIMEOUT_MS);
    if (unref && typeof authTimer.unref === "function") authTimer.unref();

    clientRef = attachWsClient(socket, head, {
      onMessage(raw) {
        let payload;
        try {
          payload = JSON.parse(raw);
        } catch {
          return;
        }
        if (!payload || typeof payload !== "object") return;
        if (!authed) {
          if (
            payload.type === "auth" &&
            payload.v === 2 &&
            typeof payload.nonce === "string" &&
            payload.nonce.length >= 32
          ) {
            const secret = getBridgeToken();
            const expected = wsHmac(secret, "guihand-ws-client", serverNonce, payload.nonce);
            if (safeEqualHex(expected, payload.proof)) {
              authed = true;
              clientRef.setAuthed();
              releasePendingSlot();
              clearTimeout(authTimer);
              clients.add(clientRef);
              clientRef.role = payload.role || "unknown";
              if (clientRef.role === "background" || !primaryClient) {
                primaryClient = clientRef;
              }
              clientRef.sendJson({
                type: "auth_ok",
                v: 2,
                proof: wsHmac(secret, "guihand-ws-server", serverNonce, payload.nonce),
              });
              notifyExtensionConnected();
              return;
            }
          }
          clearTimeout(authTimer);
          const msg =
            payload.type === "hello" && payload.token !== undefined
              ? "Protocol v2 mutual HMAC authentication required; update or reload the GuiHand extension."
              : "Invalid pairing token or authentication proof.";
          clientRef.sendJson({ type: "auth_error", v: 2, error: msg });
          clientRef.close();
          return;
        }
        if (payload.type === "ping") {
          clientRef.sendJson({ type: "pong" });
          return;
        }
        if (payload.type === "hello") {
          clientRef.role = payload.role || "unknown";
          if (clientRef.role === "background" || !primaryClient) {
            primaryClient = clientRef;
          }
          notifyExtensionConnected();
          return;
        }
        if (payload.id) {
          resolvePending(payload.id, payload.data, payload.error);
        }
      },
      onClose() {
        clearTimeout(authTimer);
        releasePendingSlot();
        if (clientRef) clients.delete(clientRef);
        if (primaryClient === clientRef) {
          primaryClient = null;
          for (const candidate of clients) {
            if (candidate.isOpen && candidate.role === "background") {
              primaryClient = candidate;
              break;
            }
          }
          if (!primaryClient) {
            for (const candidate of clients) {
              if (candidate.isOpen) {
                primaryClient = candidate;
                break;
              }
            }
          }
        }
      },
    });
    clientRef.sendJson({ type: "challenge", v: 2, nonce: serverNonce });
  });

  function start() {
    return new Promise((resolve, reject) => {
      const onError = (err) => {
        httpServer.removeListener("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        httpServer.removeListener("error", onError);
        try {
          getBridgeToken();
        } catch (error) {
          httpServer.close();
          reject(error);
          return;
        }
        const addr = httpServer.address();
        if (addr && typeof addr === "object" && addr.port) {
          actualPort = addr.port;
        }
        if (unref && typeof httpServer.unref === "function") {
          httpServer.unref();
        }
        resolve({
          host,
          port: actualPort,
          baseUrl: `http://${host}:${actualPort}`,
          extensionDir,
          close,
        });
      };
      httpServer.once("error", onError);
      httpServer.once("listening", onListening);
      httpServer.listen(port, host);
    });
  }

  function close() {
    if (closed) return Promise.resolve();
    closed = true;
    for (const waiter of connectWaiters) {
      clearTimeout(waiter.timer);
      waiter.resolve(false);
    }
    connectWaiters.clear();
    for (const [id, entry] of pendingRequests.entries()) {
      clearTimeout(entry.timer);
      pendingRequests.delete(id);
      entry.resolve({ ok: false, status: 503, error: "Bridge server closed." });
    }
    for (const client of clients) {
      client.close();
    }
    clients.clear();
    primaryClient = null;
    return new Promise((resolve) => {
      if (!httpServer.listening) {
        resolve();
        return;
      }
      httpServer.close(() => resolve());
    });
  }

  return {
    start,
    close,
    get port() {
      return actualPort;
    },
    get baseUrl() {
      return `http://${host}:${actualPort}`;
    },
    extensionDir,
  };
}

module.exports = {
  DEFAULT_BRIDGE_HOST,
  DEFAULT_BRIDGE_PORT,
  DEFAULT_EXTENSION_DIR,
  encodeWsFrame,
  createBridgeServer,
};
