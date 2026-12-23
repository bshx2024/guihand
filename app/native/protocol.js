// Native Messaging + local IPC transport for GuiHand.
//
// Chrome <-> native host:  4-byte little-endian length prefix + UTF-8 JSON (stdio).
// MCP server <-> host:      same framing over a per-user Named Pipe (Windows) or
//                           Unix domain socket inside the 0700 state dir.
//
// IPC peers mutually authenticate with an HMAC challenge-response over a shared
// per-user secret (stored in the OS keychain). The secret itself never crosses
// the wire, so a process squatting on the pipe name learns nothing useful and
// clients refuse to talk to a server that cannot prove knowledge of the secret.
const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { writePrivateFileAtomic, assertNotSymlink } = require("../headless/fs-security");

const IPC_ID_FILE = "ipc-id";
const IPC_ID_RE = /^[a-f0-9]{16,64}$/;

const NATIVE_HOST_NAME = "com.guihand.bridge";
const EXTENSION_ID = "kepfjbkcdcgilloopieldieookkpmaon";
const PROTOCOL_VERSION = 1;
// Chrome rejects messages larger than 1 MB sent from the host to the extension.
const MAX_TO_EXTENSION_BYTES = 1024 * 1024;
const MAX_FRAME_BYTES = 64 * 1024 * 1024;
const MAX_PREAUTH_FRAME_BYTES = 4 * 1024;
const MAX_IPC_CLIENTS = 16;
const HANDSHAKE_TIMEOUT_MS = 3000;

function encodeFrame(message) {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length, 0);
  return Buffer.concat([header, body]);
}

function createFrameDecoder(onMessage, { maxBytes = MAX_FRAME_BYTES, getMaxBytes } = {}) {
  let chunks = [];
  let totalBytes = 0;
  function flatten() {
    if (chunks.length === 0) return Buffer.alloc(0);
    if (chunks.length === 1) return chunks[0];
    const merged = Buffer.concat(chunks, totalBytes);
    chunks = [merged];
    return merged;
  }
  return function push(chunk) {
    if (!chunk || !chunk.length) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    chunks.push(buf);
    totalBytes += buf.length;
    while (totalBytes >= 4) {
      const limit = typeof getMaxBytes === "function" ? getMaxBytes() : maxBytes;
      let buffer = flatten();
      const len = buffer.readUInt32LE(0);
      if (len > limit) throw Error(`Frame too large (${len} bytes).`);
      if (totalBytes < 4 + len) break;
      const body = buffer.subarray(4, 4 + len);
      const rest = buffer.subarray(4 + len);
      chunks = rest.length ? [rest] : [];
      totalBytes = rest.length;
      let parsed;
      try {
        parsed = JSON.parse(body.toString("utf8"));
      } catch {
        throw Error("Malformed frame (invalid JSON).");
      }
      onMessage(parsed);
    }
  };
}

function sanitizeName(value) {
  return String(value || "user").replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 64) || "user";
}

function readIpcId(dir) {
  try {
    const file = path.join(dir, IPC_ID_FILE);
    assertNotSymlink(file);
    const value = fs.readFileSync(file, "utf8").trim().toLowerCase();
    return IPC_ID_RE.test(value) ? value : null;
  } catch {
    return null;
  }
}

function loadOrCreateIpcId(stateDir) {
  const dir = stateDir || process.env.GUIHAND_STATE_DIR || path.join(os.homedir(), ".guihand");
  const existing = readIpcId(dir);
  if (existing) return existing;
  const generated = crypto.randomBytes(16).toString("hex");
  writePrivateFileAtomic(path.join(dir, IPC_ID_FILE), generated + "\n");
  return generated;
}

function validateIpcPath(rawPath) {
  const p = String(rawPath || "").trim();
  if (!p) return "";
  if (process.platform === "win32") {
    // Reject remote UNC named pipes (\\server\pipe\...) to prevent SMB coercion/leakage.
    if (/^\\\\(?!\.\\pipe\\)/i.test(p)) {
      throw Error(`Refused non-local Windows IPC pipe path: ${p}`);
    }
  }
  return p;
}

function defaultIpcPath(stateDir) {
  if (process.env.GUIHAND_IPC_PATH) return validateIpcPath(process.env.GUIHAND_IPC_PATH);
  const dir = stateDir || process.env.GUIHAND_STATE_DIR || path.join(os.homedir(), ".guihand");
  if (process.platform === "win32") {
    let user = "user";
    try {
      user = os.userInfo().username;
    } catch {}
    let ipcId = readIpcId(dir);
    if (!ipcId) {
      try {
        ipcId = loadOrCreateIpcId(dir);
      } catch {}
    }
    const suffix = ipcId ? `-${ipcId.slice(0, 12)}` : "";
    return `\\\\.\\pipe\\guihand-bridge-${sanitizeName(user)}${suffix}`;
  }
  return path.join(dir, "bridge.sock");
}

function hmac(secret, label, serverNonce, clientNonce) {
  return crypto
    .createHmac("sha256", String(secret))
    .update(`${label}|${serverNonce}|${clientNonce}`)
    .digest("hex");
}

function safeEqualHex(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

function nonce() {
  return crypto.randomBytes(32).toString("hex");
}

// ---------------------------------------------------------------------------
// Server side (runs inside the Chrome-spawned native host).
// ---------------------------------------------------------------------------
function createIpcServer({ ipcPath, getSecret, onRequest, onClientChange, logger } = {}) {
  const clients = new Set();
  let pendingCount = 0;
  const log = logger || (() => {});

  const server = net.createServer((socket) => {
    if (clients.size + pendingCount >= MAX_IPC_CLIENTS) {
      socket.destroy();
      return;
    }
    pendingCount++;
    let pendingReleased = false;
    const releasePending = () => {
      if (!pendingReleased) {
        pendingReleased = true;
        pendingCount = Math.max(0, pendingCount - 1);
      }
    };
    const serverNonce = nonce();
    let authed = false;
    const timer = setTimeout(() => {
      if (!authed) socket.destroy();
    }, HANDSHAKE_TIMEOUT_MS);

    const send = (msg) => {
      if (!socket.destroyed) socket.write(encodeFrame(msg));
    };

    const decode = createFrameDecoder((msg) => {
      if (!authed) {
        if (!msg || msg.type !== "auth" || typeof msg.nonce !== "string" || msg.nonce.length < 32) {
          socket.destroy();
          return;
        }
        const secret = getSecret();
        const expected = hmac(secret, "guihand-client", serverNonce, msg.nonce);
        if (!safeEqualHex(expected, msg.proof)) {
          log("IPC client failed authentication; closing.");
          send({ type: "auth_error" });
          socket.end();
          return;
        }
        authed = true;
        releasePending();
        clearTimeout(timer);
        clients.add(socket);
        if (onClientChange) onClientChange(clients.size);
        send({
          type: "auth_ok",
          v: PROTOCOL_VERSION,
          proof: hmac(secret, "guihand-server", serverNonce, msg.nonce),
        });
        return;
      }
      if (msg && msg.type === "request") {
        Promise.resolve()
          .then(() => onRequest(msg))
          .then(
            (data) => send({ type: "response", id: msg.id, data }),
            (error) => send({ type: "response", id: msg.id, error: String(error?.message || error) }),
          );
      }
    }, { getMaxBytes: () => (authed ? MAX_FRAME_BYTES : MAX_PREAUTH_FRAME_BYTES) });

    socket.on("data", (chunk) => {
      try {
        decode(chunk);
      } catch {
        socket.destroy();
      }
    });
    socket.on("error", () => {});
    socket.on("close", () => {
      clearTimeout(timer);
      releasePending();
      if (clients.delete(socket) && onClientChange) onClientChange(clients.size);
    });
    send({ type: "challenge", v: PROTOCOL_VERSION, nonce: serverNonce });
  });

  async function prepareUnixSocket() {
    if (process.platform === "win32") return;
    fs.mkdirSync(path.dirname(ipcPath), { recursive: true, mode: 0o700 });
    if (!fs.existsSync(ipcPath)) return;
    assertNotSymlink(ipcPath);
    // Remove a stale socket only if nobody is listening on it.
    const alive = await new Promise((resolve) => {
      const probe = net.connect(ipcPath);
      probe.once("connect", () => {
        probe.destroy();
        resolve(true);
      });
      probe.once("error", () => resolve(false));
    });
    if (alive) {
      const err = Error(`IPC endpoint already in use: ${ipcPath}`);
      err.code = "EADDRINUSE";
      throw err;
    }
    try {
      fs.unlinkSync(ipcPath);
    } catch {}
  }

function hardenWindowsPipeDacl(ipcPath) {
  if (process.platform !== "win32" || !/^\\\\\.\\pipe\\/i.test(String(ipcPath || ""))) {
    return false;
  }
  try {
    const ffi = require("koffi");
    const advapi = ffi.load("advapi32.dll");
    const kernel = ffi.load("kernel32.dll");
    const ConvertSD = advapi.func(
      "bool __stdcall ConvertStringSecurityDescriptorToSecurityDescriptorW(str16 StringSecurityDescriptor, uint32 StringSDRevision, _Out_ void **SecurityDescriptor, _Out_ uint32 *SecurityDescriptorSize)",
    );
    const GetSDDacl = advapi.func(
      "bool __stdcall GetSecurityDescriptorDacl(void *pSecurityDescriptor, _Out_ bool *lpbDaclPresent, _Out_ void **pDacl, _Out_ bool *lpbDaclDefaulted)",
    );
    const SetNamedSecurityInfoW = advapi.func(
      "uint32 __stdcall SetNamedSecurityInfoW(str16 pObjectName, int32 ObjectType, uint32 SecurityInfo, void *psidOwner, void *psidGroup, void *pDacl, void *pSacl)",
    );
    const LocalFree = kernel.func("void * __stdcall LocalFree(void *hMem)");
    const pSd = [null];
    const sdLen = [0];
    // Protected DACL: SYSTEM + pipe owner (current user) only.
    if (!ConvertSD("D:P(A;;GA;;;SY)(A;;GA;;;OW)", 1, pSd, sdLen) || !pSd[0]) {
      return false;
    }
    try {
      const present = [false];
      const dacl = [null];
      const defaulted = [false];
      if (!GetSDDacl(pSd[0], present, dacl, defaulted) || !present[0]) {
        return false;
      }
      // SE_KERNEL_OBJECT = 6 or SE_FILE_OBJECT = 1 (pipes accept SE_FILE_OBJECT);
      // DACL_SECURITY_INFORMATION (0x4) | PROTECTED_DACL_SECURITY_INFORMATION (0x80000000).
      const rc = SetNamedSecurityInfoW(ipcPath, 1, 0x80000004, null, null, dacl[0], null);
      return rc === 0;
    } finally {
      LocalFree(pSd[0]);
    }
  } catch {
    return false;
  }
}

  async function listen() {
    await prepareUnixSocket();
    await new Promise((resolve, reject) => {
      const onError = (err) => {
        server.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(ipcPath);
    });
    if (process.platform === "win32") {
      if (!hardenWindowsPipeDacl(ipcPath)) {
        log("Warning: could not apply restricted DACL to Windows named pipe.");
      }
    } else {
      try {
        fs.chmodSync(ipcPath, 0o600);
      } catch {}
    }
  }

  async function close() {
    for (const socket of clients) socket.destroy();
    clients.clear();
    await new Promise((resolve) => server.close(() => resolve()));
  }

  return {
    listen,
    close,
    get clientCount() {
      return clients.size;
    },
  };
}

// ---------------------------------------------------------------------------
// Client side (runs inside the MCP server process).
// ---------------------------------------------------------------------------
function connectIpc({ ipcPath, getSecret, timeoutMs = HANDSHAKE_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(ipcPath);
    const pending = new Map();
    let clientNonce = null;
    let serverNonce = null;
    let ready = false;
    let settled = false;
    let seq = 0;
    const closeHandlers = new Set();

    const fail = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(error);
    };
    const timer = setTimeout(() => fail(Error("IPC handshake timed out.")), timeoutMs);

    const decode = createFrameDecoder((msg) => {
      if (!ready) {
        if (!serverNonce) {
          if (
            !msg ||
            msg.type !== "challenge" ||
            typeof msg.nonce !== "string" ||
            msg.nonce.length < 32
          ) {
            fail(Error("IPC peer sent an unexpected or weak challenge."));
            return;
          }
          serverNonce = msg.nonce;
          clientNonce = nonce();
          let secret;
          try {
            secret = getSecret();
          } catch (error) {
            fail(error);
            return;
          }
          socket.write(
            encodeFrame({
              type: "auth",
              nonce: clientNonce,
              proof: hmac(secret, "guihand-client", serverNonce, clientNonce),
            }),
          );
          return;
        }
        if (msg && msg.type === "auth_ok") {
          const expected = hmac(getSecret(), "guihand-server", serverNonce, clientNonce);
          if (!safeEqualHex(expected, msg.proof)) {
            fail(Error("IPC server failed to prove the shared secret (possible impersonation)."));
            return;
          }
          ready = true;
          settled = true;
          clearTimeout(timer);
          resolve(api);
          return;
        }
        fail(Error("IPC authentication rejected (secret mismatch)."));
        return;
      }
      if (msg && msg.type === "response" && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) entry.reject(Error(msg.error));
        else entry.resolve(msg.data);
      }
    });

    socket.on("data", (chunk) => {
      try {
        decode(chunk);
      } catch (error) {
        fail(error);
        socket.destroy();
      }
    });
    socket.on("error", (error) => fail(error));
    socket.on("close", () => {
      ready = false;
      for (const entry of pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(Error("Native host connection closed."));
      }
      pending.clear();
      for (const handler of closeHandlers) handler();
      fail(Error("IPC connection closed during handshake."));
    });

    function request(payload, { timeoutMs: reqTimeout = 30000, signal } = {}) {
      if (!ready || socket.destroyed) return Promise.reject(Error("Native host not connected."));
      const id = `r${++seq}`;
      return new Promise((res, rej) => {
        const entryTimer = setTimeout(() => {
          pending.delete(id);
          rej(Error(`Native host request timed out after ${reqTimeout}ms.`));
        }, reqTimeout);
        pending.set(id, { resolve: res, reject: rej, timer: entryTimer });
        if (signal) {
          if (signal.aborted) {
            clearTimeout(entryTimer);
            pending.delete(id);
            rej(Error("Request aborted."));
            return;
          }
          signal.addEventListener(
            "abort",
            () => {
              if (!pending.has(id)) return;
              clearTimeout(entryTimer);
              pending.delete(id);
              rej(Error("Request aborted."));
            },
            { once: true },
          );
        }
        socket.write(encodeFrame({ ...payload, type: "request", id }));
      });
    }

    const api = {
      request,
      get isOpen() {
        return ready && !socket.destroyed;
      },
      onClose(handler) {
        closeHandlers.add(handler);
      },
      close() {
        socket.end();
        socket.destroy();
      },
    };
  });
}

module.exports = {
  NATIVE_HOST_NAME,
  EXTENSION_ID,
  PROTOCOL_VERSION,
  MAX_TO_EXTENSION_BYTES,
  encodeFrame,
  createFrameDecoder,
  readIpcId,
  loadOrCreateIpcId,
  defaultIpcPath,
  createIpcServer,
  connectIpc,
};
