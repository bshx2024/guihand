#!/usr/bin/env node
// GuiHand Native Messaging host.
//
// Chrome launches this process when the GuiHand extension calls
// chrome.runtime.connectNative("com.guihand.bridge"). Only the extension IDs
// listed in the host manifest's `allowed_origins` can start it, so web pages
// and other local programs cannot impersonate the extension.
//
// The host relays browser actions between the extension (stdio) and local
// MCP servers (authenticated Named Pipe / Unix socket). STDOUT IS THE CHROME
// PROTOCOL CHANNEL: never print anything else to it.
const {
  PROTOCOL_VERSION,
  MAX_TO_EXTENSION_BYTES,
  encodeFrame,
  createFrameDecoder,
  defaultIpcPath,
  createIpcServer,
} = require("./protocol");

const DEFAULT_ACTION_TIMEOUT_MS = 180000;
const MAX_PENDING_IPC_REQUESTS = 32;
const MAX_STDIO_FRAME_BYTES = 24 * 1024 * 1024;
const LISTEN_RETRY_MS = 5000;

function runNativeHost({
  input = process.stdin,
  output = process.stdout,
  ipcPath = defaultIpcPath(),
  getSecret,
  logger = (msg) => process.stderr.write(`[guihand-native-host] ${msg}\n`),
  onExit = () => process.exit(0),
} = {}) {
  if (typeof getSecret !== "function") throw Error("runNativeHost requires getSecret().");
  const pending = new Map();
  let seq = 0;
  let listening = false;
  let retryTimer = null;
  let closed = false;

  function toExtension(message) {
    const frame = encodeFrame(message);
    if (frame.length - 4 > MAX_TO_EXTENSION_BYTES) {
      throw Error("Request exceeds Chrome's 1 MB native message limit.");
    }
    output.write(frame);
  }

  function reportStatus(extra = {}) {
    try {
      toExtension({
        type: "host_status",
        v: PROTOCOL_VERSION,
        listening,
        clients: ipc.clientCount,
        ...extra,
      });
    } catch {}
  }

  const ipc = createIpcServer({
    ipcPath,
    getSecret,
    logger,
    onClientChange: () => reportStatus(),
    onRequest(msg) {
      if (msg.action === "__status") {
        return {
          status: "ok",
          mode: "native",
          transport: "native-messaging",
          v: PROTOCOL_VERSION,
          pid: process.pid,
          clients: ipc.clientCount,
        };
      }
      if (typeof msg.action !== "string" || !msg.action) {
        throw Error("Missing action.");
      }
      if (pending.size >= MAX_PENDING_IPC_REQUESTS) {
        throw Error("Too many concurrent browser requests; retry shortly.");
      }
      const id = `h${++seq}`;
      const timeoutMs = Math.min(
        Math.max(Number(msg.timeoutMs) || DEFAULT_ACTION_TIMEOUT_MS, 1000),
        180000,
      );
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(Error(`Extension did not answer "${msg.action}" within ${timeoutMs}ms.`));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        try {
          toExtension({
            id,
            action: msg.action,
            data: msg.data && typeof msg.data === "object" ? msg.data : {},
            tabId: msg.tabId,
            sessionId: msg.sessionId,
          });
        } catch (error) {
          clearTimeout(timer);
          pending.delete(id);
          reject(error);
        }
      });
    },
  });

  async function tryListen() {
    if (closed) return;
    try {
      await ipc.listen();
      listening = true;
      logger(`listening on ${ipcPath}`);
      reportStatus();
    } catch (error) {
      listening = false;
      // Typically another Chrome profile already owns the endpoint. Stay alive
      // (so Chrome does not respawn us in a loop) and take over if it goes away.
      reportStatus({ error: String(error.code || error.message) });
      retryTimer = setTimeout(tryListen, LISTEN_RETRY_MS);
    }
  }

  const decode = createFrameDecoder((msg) => {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "response" && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) entry.reject(Error(msg.error));
      else entry.resolve(msg.data);
      return;
    }
    if (msg.type === "ping") {
      try {
        toExtension({ type: "pong" });
      } catch {}
      return;
    }
    if (msg.type === "hello") reportStatus();
  }, { maxBytes: MAX_STDIO_FRAME_BYTES });

  async function shutdown() {
    if (closed) return;
    closed = true;
    clearTimeout(retryTimer);
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(Error("Chrome extension disconnected."));
    }
    pending.clear();
    try {
      await ipc.close();
    } catch {}
    onExit();
  }

  input.on("data", (chunk) => {
    try {
      decode(chunk);
    } catch (error) {
      logger(`protocol error: ${error.message}`);
      shutdown();
    }
  });
  // Chrome closes stdin when the extension port disconnects.
  input.on("end", shutdown);
  input.on("close", shutdown);

  tryListen();
  return { shutdown, get listening() { return listening; } };
}

if (require.main === module) {
  // Guard the protocol channel against stray console.log from dependencies.
  console.log = (...args) => process.stderr.write(args.join(" ") + "\n");
  console.info = console.log;
  const { loadOrCreateIpcSecret } = require("../headless/bridge-auth");
  let cachedSecret = null;
  runNativeHost({
    getSecret() {
      if (!cachedSecret) cachedSecret = loadOrCreateIpcSecret();
      return cachedSecret;
    },
  });
}

module.exports = { runNativeHost };
