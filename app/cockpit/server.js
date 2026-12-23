// Hardened local HTTP + WebSocket Voice Cockpit Server (with opt-in private-IP
// LAN mobile pairing, 90s single-use QR ticket, 1-device lock, and 1-click revoke).
const http = require("node:http");
const https = require("node:https");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const { tokensEqual } = require("../headless/bridge-auth");
const { defaultStateDir, loadGatewayConfig } = require("../gateway/config");
const {
  streamGatewayChat,
  transcribeGatewayAudio,
} = require("../gateway/client");
const { createBrowserBridge } = require("../headless/browser");
const { createDesktopOverlay } = require("./overlay");
const { createCockpitOrchestrator } = require("./orchestrator");
const { createLocalStt } = require("./local-stt");
const { createRealtimeSession } = require("./realtime");
const { renderQrSvg } = require("./qr");
const { loadOrCreateLanTlsCert } = require("./tls");

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_AUDIO_BYTES = 15 * 1024 * 1024;
const MAX_JSON_BYTES = 256 * 1024;
const SESSION_COOKIE = "guihand_cockpit_sid";
const MOBILE_TICKET_TTL_MS = 90_000;
const DESKTOP_IDLE_TTL_MS = 2 * 3600_000;
const DESKTOP_ABS_TTL_MS = 12 * 3600_000;
const MOBILE_IDLE_TTL_MS = 30 * 60_000;
const MOBILE_ABS_TTL_MS = 4 * 3600_000;
const LAN_AUTH_WARN_WINDOW_MS = 15_000;
const MOBILE_EVENT_WINDOW_MS = 5_000;
const MOBILE_EVENT_MAX = 10;
const TRANSCRIBE_WINDOW_MS = 15_000;
const TRANSCRIBE_MAX_PER_WINDOW = 6;
const MAX_SSE_CLIENTS = 8;
const MAX_WS_CLIENTS = 8;
const UI_HTML_PATH = path.join(__dirname, "ui.html");
const AUDIO_WORKLET_JS_PATH = path.join(__dirname, "audio-worklet.js");
const VAD_JS_PATH = path.join(__dirname, "vad.js");

function isPrivateIpv4(ip, { allowCgnat = true } = {}) {
  if (typeof ip !== "string") return false;
  const parts = ip.trim().split(".").map(Number);
  if (
    parts.length !== 4 ||
    parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)
  ) {
    return false;
  }
  const [a, b] = parts;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (allowCgnat && a === 100 && b >= 64 && b <= 127) return true; // Tailscale / WireGuard CGNAT
  return false;
}

const VPN_INTERFACE_RE = /tailscale|wireguard|\bwg\d*\b|zerotier|\bzt\d*\b|\butun|\btun\d*/i;

function isVpnInterfaceName(name) {
  return VPN_INTERFACE_RE.test(String(name || ""));
}

function detectPrivateLanIp(interfaces = os.networkInterfaces()) {
  const candidates = [];
  for (const [name, list] of Object.entries(interfaces || {})) {
    if (!Array.isArray(list)) continue;
    const lowerName = name.toLowerCase();
    const isVpn = isVpnInterfaceName(lowerName);
    const isVirtual =
      !isVpn &&
      /vethernet|wsl|docker|vmware|vbox|virtual|hyper-v|loopback/i.test(
        lowerName,
      );
    for (const addr of list) {
      const family = addr?.family === 4 ? "IPv4" : addr?.family;
      if (
        family !== "IPv4" ||
        addr.internal ||
        !isPrivateIpv4(addr.address, { allowCgnat: isVpn || process.env.GUIHAND_ALLOW_CGNAT === "1" })
      ) {
        continue;
      }
      let score = isVirtual ? 10 : 100;
      if (addr.address.startsWith("192.168.")) score += 30;
      else if (addr.address.startsWith("10.")) score += 20;
      else if (addr.address.startsWith("100.")) score += 15;
      if (/wi-?fi|wlan|en0|eth/i.test(lowerName)) score += 15;
      candidates.push({ ip: addr.address, name, score });
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0]?.ip || null;
}

function parseCookies(cookieHeader) {
  const out = new Map();
  if (typeof cookieHeader !== "string" || !cookieHeader) return out;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k) out.set(k, v);
  }
  return out;
}

function isAllowedCockpitHost(hostHeader, boundPort, exactHost = null) {
  if (typeof hostHeader !== "string" || !hostHeader) return false;
  const h = hostHeader.trim().toLowerCase();
  if (exactHost) {
    return h === `${exactHost.toLowerCase()}:${boundPort}`;
  }
  return h === `127.0.0.1:${boundPort}` || h === `localhost:${boundPort}`;
}

function isSameCockpitOrigin(
  originHeader,
  boundPort,
  exactHost = null,
  scheme = "http",
) {
  if (typeof originHeader !== "string" || !originHeader) return false;
  const o = originHeader.trim().toLowerCase();
  if (exactHost) {
    return o === `${scheme}://${exactHost.toLowerCase()}:${boundPort}`;
  }
  return (
    o === `${scheme}://127.0.0.1:${boundPort}` ||
    o === `${scheme}://localhost:${boundPort}`
  );
}

function encodeWsText(text) {
  const payload = Buffer.from(String(text), "utf8");
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x81;
    header[1] = len;
  } else if (len <= 0xffff) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function attachSimpleWs(socket, head, onMessage, onClose) {
  let open = true;
  let recv = head && head.length ? Buffer.from(head) : Buffer.alloc(0);

  const client = {
    role: "desktop",
    sid: null,
    sendJson(obj) {
      if (!open || socket.destroyed || !socket.writable) return;
      socket.write(encodeWsText(JSON.stringify(obj)));
    },
    close() {
      if (!open) return;
      open = false;
      try {
        socket.end(Buffer.from([0x88, 0x00]));
      } catch {
        socket.destroy();
      }
    },
  };

  function parse() {
    while (open && recv.length >= 2) {
      const opcode = recv[0] & 0x0f;
      const fin = (recv[0] & 0x80) !== 0;
      const masked = (recv[1] & 0x80) !== 0;
      if (!masked || !fin || opcode === 0x0) {
        open = false;
        socket.destroy();
        return;
      }
      let len = recv[1] & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (recv.length < 4) break;
        len = recv.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (recv.length < 10) break;
        const big = recv.readBigUInt64BE(2);
        if (big > BigInt(MAX_JSON_BYTES)) {
          socket.destroy();
          return;
        }
        len = Number(big);
        offset = 10;
      }
      if (len > MAX_JSON_BYTES) {
        socket.destroy();
        return;
      }
      const maskStart = offset;
      if (masked) offset += 4;
      if (recv.length < offset + len) break;
      const payload = Buffer.from(recv.subarray(offset, offset + len));
      if (masked) {
        for (let i = 0; i < payload.length; i++) {
          payload[i] ^= recv[maskStart + (i & 3)];
        }
      }
      recv = recv.subarray(offset + len);
      if (opcode === 0x8) {
        client.close();
        return;
      }
      if (opcode === 0x9) {
        if (!socket.destroyed && socket.writable) {
          socket.write(Buffer.from([0x8a, 0x00]));
        }
        continue;
      }
      if (opcode === 0x1) {
        onMessage(payload.toString("utf8"));
      }
    }
  }

  socket.on("data", (chunk) => {
    if (!open) return;
    recv = recv.length ? Buffer.concat([recv, chunk]) : chunk;
    if (recv.length > MAX_JSON_BYTES + 64) {
      open = false;
      socket.destroy();
      return;
    }
    parse();
  });
  const finish = () => {
    if (!open) return;
    open = false;
    onClose?.();
  };
  socket.on("close", finish);
  socket.on("end", finish);
  socket.on("error", () => {
    open = false;
    socket.destroy();
    onClose?.();
  });
  if (recv.length) queueMicrotask(parse);
  return client;
}

function readRawBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(Object.assign(Error("Payload too large"), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", (err) => reject(err));
  });
}

function sendJson(res, status, obj, extraHeaders = {}) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
  });
  res.end(JSON.stringify(obj));
}

function findChromiumBinary(platform = process.platform, env = process.env) {
  if (platform === "win32") {
    const roots = [
      env.ProgramFiles,
      env["ProgramFiles(x86)"],
      env.LOCALAPPDATA,
    ].filter(Boolean);
    const rels = [
      ["Google", "Chrome", "Application", "chrome.exe"],
      ["Microsoft", "Edge", "Application", "msedge.exe"],
    ];
    for (const root of roots) {
      for (const rel of rels) {
        const candidate = path.win32.join(root, ...rel);
        if (fs.existsSync(candidate)) return candidate;
      }
    }
    return null;
  }
  if (platform === "darwin") {
    const apps = [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    ];
    return apps.find((p) => fs.existsSync(p)) || null;
  }
  return null;
}

function openCockpitWindow(
  launchUrl,
  { platform = process.platform, spawnImpl = spawn } = {},
) {
  const chromium = findChromiumBinary(platform);
  if (chromium) {
    const child = spawnImpl(
      chromium,
      [`--app=${launchUrl}`, "--window-size=420,660"],
      { detached: true, stdio: "ignore", shell: false },
    );
    child.on("error", () => { });
    child.unref?.();
    return { mode: "app-window", binary: chromium };
  }
  const opener =
    platform === "win32"
      ? "explorer.exe"
      : platform === "darwin"
        ? "/usr/bin/open"
        : "xdg-open";
  const child = spawnImpl(opener, [launchUrl], {
    detached: true,
    stdio: "ignore",
    shell: false,
  });
  child.on("error", () => { });
  child.unref?.();
  return { mode: "default-browser", binary: opener };
}

function createCockpitServer({
  mcpServer,
  host = "127.0.0.1",
  port = 0,
  lan = false,
  allowLan = process.env.GUIHAND_ALLOW_LAN === "1",
  allowMobileConfirm = process.env.GUIHAND_ALLOW_MOBILE_CONFIRM === "1",
  lanHost,
  lanPort = 0,
  lanTls = true,
  stateDir = defaultStateDir(),
  desktopOverlay,
  browserBridge,
  getGatewayConfig = () => loadGatewayConfig(),
  streamChat = streamGatewayChat,
  transcribeAudio = transcribeGatewayAudio,
  localStt,
  realtimeSession,
  WebSocketImpl = globalThis.WebSocket,
  aimLeadMs = 110,
  ticketTtlMs = 5 * 60_000,
  mobileTicketTtlMs = MOBILE_TICKET_TTL_MS,
} = {}) {
  if (host !== "127.0.0.1" && host !== "localhost") {
    throw Error("Cockpit primary server must bind strictly to loopback (127.0.0.1).");
  }

  const desktopTickets = new Map(); // ticket -> expiresAt
  const mobileTickets = new Map(); // ticket -> expiresAt
  const sessions = new Map(); // sid -> { role, csrfToken, ip, createdAt, lastSeenAt }
  const lastSttBySession = new Map(); // sid -> { text, metrics, at }
  const mobileEventCounts = new Map(); // sid -> { windowStart, count }
  const transcribeCounts = new Map(); // sid -> { windowStart, count }
  let lastLanAuthWarnAt = 0;
  let suppressedLanAuthWarns = 0;
  const wsClients = new Set();

  function rememberSttMeta(sid, text, metrics) {
    if (!sid || !text || !metrics) return;
    lastSttBySession.set(sid, { text: String(text).trim(), metrics, at: Date.now() });
  }

  function consumeSttMetrics(sid, text) {
    if (!sid) return null;
    const entry = lastSttBySession.get(sid);
    if (!entry) return null;
    const age = Date.now() - entry.at;
    if (age > 30_000) {
      lastSttBySession.delete(sid);
      return null;
    }
    if (entry.text === String(text || "").trim()) {
      lastSttBySession.delete(sid);
      return entry.metrics;
    }
    // Retain low-confidence flag briefly so minor punctuation edits cannot bypass confirmation.
    if (entry.metrics?.lowConfidence && age <= 15_000) {
      return entry.metrics;
    }
    lastSttBySession.delete(sid);
    return null;
  }
  const sseClients = new Set();
  let boundPort = port;

  let lanServer = null;
  let boundLanHost = null;
  let boundLanPort = 0;
  let lanTlsFingerprint = null;
  let activeMobileSid = null;

  const activeBridge = browserBridge !== undefined ? browserBridge : createBrowserBridge();
  const activeLocalStt = localStt !== undefined ? localStt : createLocalStt();
  let gatewaySttUnsupported = false;
  const activeOverlay =
    desktopOverlay !== undefined
      ? desktopOverlay
      : createDesktopOverlay({
        onEvent: (ev) => broadcast(ev),
      });

  function broadcast(event) {
    const json = JSON.stringify(event);
    for (const client of wsClients) {
      client.sendJson(event);
    }
    for (const sseRes of [...sseClients]) {
      try {
        if (sseRes.destroyed || sseRes.writableEnded) {
          sseClients.delete(sseRes);
        } else {
          sseRes.write(`data: ${json}\n\n`);
        }
      } catch {
        sseClients.delete(sseRes);
      }
    }
  }

  const orchestrator = createCockpitOrchestrator({
    mcpServer,
    desktopOverlay: activeOverlay,
    browserBridge: activeBridge,
    getGatewayConfig,
    streamChat,
    aimLeadMs,
    onEvent: (ev) => broadcast(ev),
  });

  const activeRealtime =
    realtimeSession !== undefined
      ? realtimeSession
      : createRealtimeSession({
        mcpServer,
        desktopOverlay: activeOverlay,
        browserBridge: activeBridge,
        getGatewayConfig,
        WebSocketImpl,
        onEvent: (ev) => broadcast(ev),
      });

  function issueTicket(store, ttl, byteLen = 24) {
    const now = Date.now();
    for (const [k, exp] of store.entries()) {
      if (now > exp) store.delete(k);
    }
    const ticket = crypto.randomBytes(byteLen).toString("base64url");
    store.set(ticket, now + ttl);
    return ticket;
  }

  function consumeTicket(store, candidate) {
    if (typeof candidate !== "string" || !candidate) return false;
    const now = Date.now();
    for (const [stored, exp] of store.entries()) {
      if (now > exp) {
        store.delete(stored);
        continue;
      }
      if (tokensEqual(stored, candidate)) {
        store.delete(stored);
        return true;
      }
    }
    return false;
  }

  function deleteSession(sid) {
    if (!sid) return;
    sessions.delete(sid);
    lastSttBySession.delete(sid);
    mobileEventCounts.delete(sid);
    transcribeCounts.delete(sid);
    if (activeMobileSid === sid) activeMobileSid = null;
  }

  function pruneSessions(now = Date.now()) {
    for (const [sid, data] of sessions.entries()) {
      const isMob = data.role === "mobile";
      const idleTtl = isMob ? MOBILE_IDLE_TTL_MS : DESKTOP_IDLE_TTL_MS;
      const absTtl = isMob ? MOBILE_ABS_TTL_MS : DESKTOP_ABS_TTL_MS;
      const lastSeen = data.lastSeenAt ?? data.createdAt;
      if (now - data.createdAt > absTtl || now - lastSeen > idleTtl) {
        deleteSession(sid);
      }
    }
  }

  function notifyLanAuthBlocked(reason) {
    const now = Date.now();
    if (now - lastLanAuthWarnAt < LAN_AUTH_WARN_WINDOW_MS) {
      suppressedLanAuthWarns++;
      return;
    }
    const extra = suppressedLanAuthWarns > 0 ? `（此前已折叠 ${suppressedLanAuthWarns} 次）` : "";
    lastLanAuthWarnAt = now;
    suppressedLanAuthWarns = 0;
    broadcast({
      type: "step_error",
      op: "📱 手机麦",
      error: `${reason}${extra}`,
    });
  }

  function getValidSession(req, expectedRole = null) {
    pruneSessions();
    const cookies = parseCookies(req.headers.cookie);
    const sid = cookies.get(SESSION_COOKIE);
    if (!sid || !sessions.has(sid)) return null;
    const data = sessions.get(sid);
    if (expectedRole && data.role !== expectedRole) return null;
    data.lastSeenAt = Date.now();
    return { sid, ...data };
  }

  function mobileSummary() {
    const mob = activeMobileSid ? sessions.get(activeMobileSid) : null;
    return {
      lanAllowed: Boolean(allowLan),
      lanActive: Boolean(lanServer),
      lanTls: Boolean(lanTls),
      tlsFingerprint: lanTlsFingerprint,
      lanHost: boundLanHost,
      lanPort: boundLanPort || null,
      paired: Boolean(mob),
      mobileIp: mob?.ip || null,
    };
  }

  function safeGatewaySummary() {
    const cfg = getGatewayConfig();
    return {
      provider: cfg.provider,
      providerName: cfg.providerName,
      model: cfg.model,
      isConfigured: Boolean(cfg.isConfigured),
      hasApiKey: Boolean(cfg.hasApiKey),
      maskedApiKey: cfg.maskedApiKey || "",
    };
  }

  async function ensureLanListener() {
    if (!allowLan) {
      throw Error(
        "LAN mobile QR remote is disabled by default (experimental/frozen). Set GUIHAND_ALLOW_LAN=1 to enable.",
      );
    }
    if (lanServer) {
      return {
        host: boundLanHost,
        port: boundLanPort,
        scheme: lanTls ? "https" : "http",
        tlsFingerprint: lanTlsFingerprint,
      };
    }
    const chosenIp = lanHost || detectPrivateLanIp();
    if (!chosenIp) {
      throw Error("未检测到可用的局域网私网 IPv4 地址（请确认电脑已连接 Wi-Fi 或局域网）。");
    }
    if (chosenIp !== "127.0.0.1") {
      const ifaces = os.networkInterfaces();
      let onVpn = false;
      for (const [ifName, list] of Object.entries(ifaces || {})) {
        if (!Array.isArray(list) || !isVpnInterfaceName(ifName)) continue;
        if (list.some((a) => a?.address === chosenIp)) {
          onVpn = true;
          break;
        }
      }
      if (
        !isPrivateIpv4(chosenIp, {
          allowCgnat: onVpn || process.env.GUIHAND_ALLOW_CGNAT === "1",
        })
      ) {
        throw Error(`拒绝绑定公网 IP (${chosenIp})（或非 VPN CGNAT 地址）：手机遥控仅允许绑定局域网私网或 VPN 地址。`);
      }
    }

    let srv;
    if (lanTls) {
      const tlsMat = loadOrCreateLanTlsCert({ ip: chosenIp, stateDir });
      lanTlsFingerprint = tlsMat.fingerprint;
      srv = https.createServer(
        { key: tlsMat.key, cert: tlsMat.cert, minVersion: "TLSv1.2" },
        (req, res) => handleHttpRequest(req, res, { isLan: true }),
      );
    } else {
      lanTlsFingerprint = null;
      srv = http.createServer((req, res) =>
        handleHttpRequest(req, res, { isLan: true }),
      );
    }
    srv.on("upgrade", (req, socket, head) =>
      handleWsUpgrade(req, socket, head, { isLan: true }),
    );

    await new Promise((resolve, reject) => {
      srv.once("error", reject);
      srv.listen(lanPort, chosenIp, () => {
        srv.off("error", reject);
        const addr = srv.address();
        boundLanHost = chosenIp;
        boundLanPort = typeof addr === "object" && addr ? addr.port : lanPort;
        lanServer = srv;
        resolve();
      });
    });

    return {
      host: boundLanHost,
      port: boundLanPort,
      scheme: lanTls ? "https" : "http",
      tlsFingerprint: lanTlsFingerprint,
    };
  }

  async function createMobilePairingOffer() {
    const {
      host: lHost,
      port: lPort,
      scheme,
      tlsFingerprint,
    } = await ensureLanListener();
    mobileTickets.clear();
    const ticket = issueTicket(mobileTickets, mobileTicketTtlMs, 16);
    const pairUrl = `${scheme}://${lHost}:${lPort}/m/${ticket}`;
    const qrSvg = renderQrSvg(pairUrl);
    broadcast({ type: "mobile_status", ...mobileSummary() });
    return {
      ok: true,
      scheme,
      tlsFingerprint,
      lanHost: lHost,
      lanPort: lPort,
      pairUrl,
      qrSvg,
      ttlSeconds: Math.round(mobileTicketTtlMs / 1000),
      mobile: mobileSummary(),
    };
  }

  async function revokeMobileAndLan() {
    mobileTickets.clear();
    if (activeMobileSid) {
      deleteSession(activeMobileSid);
    }
    for (const c of [...wsClients]) {
      if (c.role === "mobile") {
        c.close();
        wsClients.delete(c);
      }
    }
    for (const sseRes of [...sseClients]) {
      if (sseRes.__role === "mobile") {
        try {
          sseRes.end();
        } catch { }
        sseClients.delete(sseRes);
      }
    }
    if (lanServer) {
      const srv = lanServer;
      lanServer = null;
      boundLanHost = null;
      boundLanPort = 0;
      lanTlsFingerprint = null;
      await new Promise((resolve) => srv.close(() => resolve()));
    }
    const summary = mobileSummary();
    broadcast({ type: "mobile_status", ...summary });
    return { ok: true, mobile: summary };
  }

  async function handleHttpRequest(req, res, { isLan = false } = {}) {
    const activePort = isLan ? boundLanPort : boundPort;
    const exactHost = isLan ? boundLanHost : null;
    const scheme = isLan && lanTls ? "https" : "http";

    if (!isAllowedCockpitHost(req.headers.host, activePort, exactHost)) {
      return sendJson(res, 403, { error: "Forbidden Host header." });
    }

    const parsedUrl = new URL(
      req.url || "/",
      `${scheme}://${exactHost || "127.0.0.1"}:${activePort}`,
    );
    const pathname = parsedUrl.pathname;

    // 1A. Desktop loopback launch ticket (/launch?ticket=...)
    if (!isLan && req.method === "GET" && pathname === "/launch") {
      const ticket = parsedUrl.searchParams.get("ticket") || "";
      if (!consumeTicket(desktopTickets, ticket)) {
        return sendJson(res, 401, {
          error: "Invalid or expired launch ticket. Run `guihand --cockpit` to open a fresh session.",
        });
      }
      const sid = crypto.randomBytes(24).toString("base64url");
      const csrfToken = crypto.randomBytes(24).toString("base64url");
      const ts = Date.now();
      sessions.set(sid, {
        role: "desktop",
        csrfToken,
        ip: "127.0.0.1",
        createdAt: ts,
        lastSeenAt: ts,
      });
      res.writeHead(302, {
        Location: "/",
        "Set-Cookie": `${SESSION_COOKIE}=${sid}; HttpOnly; SameSite=Strict; Path=/`,
        "Cache-Control": "no-store",
      });
      res.end();
      return;
    }

    // 1B. Mobile LAN short-URL single-use ticket (/m/<ticket>)
    if (isLan && req.method === "GET" && pathname.startsWith("/m/")) {
      pruneSessions();
      const ticket = pathname.slice(3).trim();
      if (activeMobileSid && sessions.has(activeMobileSid)) {
        return sendJson(res, 403, {
          error: "已有另一台手机配对连接；请先在电脑座舱点击「断开手机」后再重新扫码。",
        });
      }
      if (!consumeTicket(mobileTickets, ticket)) {
        return sendJson(res, 401, {
          error: "二维码已过期（90秒有效）或已被使用，请在电脑座舱重新点击「📱 手机遥控」刷新二维码。",
        });
      }
      const sid = crypto.randomBytes(24).toString("base64url");
      const csrfToken = crypto.randomBytes(24).toString("base64url");
      const remoteIp = String(req.socket?.remoteAddress || "").replace(
        /^::ffff:/,
        "",
      );
      const ts = Date.now();
      sessions.set(sid, {
        role: "mobile",
        csrfToken,
        ip: remoteIp,
        createdAt: ts,
        lastSeenAt: ts,
      });
      activeMobileSid = sid;
      broadcast({ type: "mobile_status", ...mobileSummary() });
      const secureAttr = lanTls ? "; Secure" : "";
      res.writeHead(302, {
        Location: "/",
        "Set-Cookie": `${SESSION_COOKIE}=${sid}; HttpOnly${secureAttr}; SameSite=Strict; Path=/`,
        "Cache-Control": "no-store",
      });
      res.end();
      return;
    }

    // All remaining routes require an authenticated session matching this listener's role!
    const sess = getValidSession(req, isLan ? "mobile" : "desktop");
    if (!sess) {
      if (isLan && pathname !== "/favicon.ico") {
        notifyLanAuthBlocked("局域网收到未授权请求 (401)，已拦截");
      }
      return sendJson(res, 401, {
        error: isLan
          ? "未授权或手机会话已被电脑端断开，请重新扫码配对。"
          : "Unauthorized. Launch Cockpit via `guihand --cockpit`.",
      });
    }

    const reqOrigin = req.headers.origin;
    if (
      (req.method !== "GET" || reqOrigin !== undefined) &&
      !isSameCockpitOrigin(reqOrigin, activePort, exactHost, scheme)
    ) {
      if (isLan) {
        notifyLanAuthBlocked("局域网收到 Origin 不匹配的请求 (403)，已拦截");
      }
      return sendJson(res, 403, { error: "Cross-origin request blocked." });
    }

    if (req.method === "GET" && pathname === "/") {
      const nonce = crypto.randomBytes(16).toString("base64");
      const html = fs
        .readFileSync(UI_HTML_PATH, "utf8")
        .replace("<script>", `<script nonce="${nonce}">`);
      const wsProto = isLan && lanTls ? "wss" : "ws";
      const wsAllow = isLan
        ? `${wsProto}://${boundLanHost}:${boundLanPort}`
        : "ws://127.0.0.1:* ws://localhost:*";
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Frame-Options": "DENY",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": `default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'nonce-${nonce}'; connect-src 'self' ${wsAllow}; media-src 'self' blob:; frame-ancestors 'none'`,
      });
      res.end(html);
      return;
    }

    if (req.method === "GET" && (pathname === "/audio-worklet.js" || pathname === "/vad.js")) {
      const filePath = pathname === "/audio-worklet.js" ? AUDIO_WORKLET_JS_PATH : VAD_JS_PATH;
      const body = fs.readFileSync(filePath, "utf8");
      res.writeHead(200, {
        "Content-Type": "application/javascript; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
      });
      res.end(body);
      return;
    }

    if (req.method === "GET" && pathname === "/api/events") {
      if (sseClients.size >= MAX_SSE_CLIENTS) {
        return sendJson(res, 429, { error: "Too many event stream connections." });
      }
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        "X-Content-Type-Options": "nosniff",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.__role = sess.role;
      sseClients.add(res);
      res.write(`data: ${JSON.stringify({ type: "state", status: orchestrator.status })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: "mobile_status", ...mobileSummary() })}\n\n`);
      req.on("close", () => {
        sseClients.delete(res);
      });
      return;
    }

    if (req.method === "GET" && pathname === "/api/session") {
      return sendJson(res, 200, {
        ok: true,
        role: sess.role,
        csrfToken: sess.csrfToken,
        status: activeRealtime?.connected ? "realtime_ready" : orchestrator.status,
        realtime: {
          connected: Boolean(activeRealtime?.connected),
          protocol: activeRealtime?.protocol || "openai-realtime",
        },
        mobile: mobileSummary(),
        gateway: safeGatewaySummary(),
        pendingConfirmation: orchestrator.pendingConfirmation,
      });
    }

    if (req.method === "POST") {
      if (!isSameCockpitOrigin(req.headers.origin, activePort, exactHost, scheme)) {
        if (isLan) {
          broadcast({
            type: "step_error",
            op: "📱 手机麦",
            error: `手机 POST Origin 校验失败 (403 ${pathname}): origin=${String(req.headers.origin || "<empty>").slice(0, 80)}`,
          });
        }
        return sendJson(res, 403, { error: "Missing or invalid Origin header." });
      }
      const headerCsrf = String(req.headers["x-cockpit-csrf"] || "");
      if (!tokensEqual(sess.csrfToken, headerCsrf)) {
        if (isLan) {
          broadcast({
            type: "step_error",
            op: "📱 手机麦",
            error: `手机 CSRF 校验失败 (403 ${pathname})`,
          });
        }
        return sendJson(res, 403, { error: "Invalid CSRF token." });
      }

      // Desktop-only LAN management endpoints (mobile sessions strictly forbidden)
      if (pathname === "/api/lan/pair" || pathname === "/api/lan/revoke") {
        if (isLan || sess.role !== "desktop") {
          return sendJson(res, 403, {
            error: "LAN pairing management is restricted to the local desktop cockpit.",
          });
        }
        try {
          if (pathname === "/api/lan/pair") {
            if (!allowLan) {
              return sendJson(res, 403, {
                ok: false,
                error:
                  "LAN mobile pairing is disabled by default (experimental/frozen). Set GUIHAND_ALLOW_LAN=1 to enable.",
              });
            }
            const offer = await createMobilePairingOffer();
            return sendJson(res, 200, offer);
          }
          const revoked = await revokeMobileAndLan();
          return sendJson(res, 200, revoked);
        } catch {
          return sendJson(res, 400, {
            ok: false,
            error: "LAN operation failed.",
          });
        }
      }

      if (pathname === "/api/transcribe") {
        const ts = Date.now();
        let tBucket = transcribeCounts.get(sess.sid);
        if (!tBucket || ts - tBucket.windowStart >= TRANSCRIBE_WINDOW_MS) {
          tBucket = { windowStart: ts, count: 0 };
          transcribeCounts.set(sess.sid, tBucket);
        }
        if (tBucket.count >= TRANSCRIBE_MAX_PER_WINDOW) {
          return sendJson(res, 429, {
            ok: false,
            error: "Too many transcription requests. Please wait a few seconds.",
          });
        }
        tBucket.count++;
        const isMob = sess.role === "mobile";
        try {
          const audioBuf = await readRawBody(req, MAX_AUDIO_BYTES);
          if (!audioBuf.length) {
            return sendJson(res, 400, { error: "Empty audio payload." });
          }
          if (isMob) {
            broadcast({
              type: "step_done",
              op: "📱 手机麦",
              detail: `服务端已收到音频 (${(audioBuf.length / 1024).toFixed(1)} KB)，正在转写…`,
            });
          }
          const mimeType =
            String(req.headers["content-type"] || "audio/webm").split(";")[0].trim() ||
            "audio/webm";
          const language = String(req.headers["x-audio-lang"] || "").trim();
          const cfg = getGatewayConfig();
          if (!gatewaySttUnsupported) {
            try {
              const result = await transcribeAudio(cfg, {
                audioBuffer: audioBuf,
                mimeType,
                language,
              });
              if (isMob) {
                broadcast({
                  type: "step_done",
                  op: "📱 手机麦",
                  detail: result?.text ? `转写结果：「${result.text}」` : "转写结果为空（静音或未听清）",
                });
              }
              return sendJson(res, 200, result);
            } catch (gwErr) {
              if (!gwErr?.unsupportedStt) throw gwErr;
              gatewaySttUnsupported = true;
            }
          }
          try {
            const hints = await orchestrator.getHintTerms().catch(() => []);
            const localResult = await activeLocalStt.transcribe(audioBuf, {
              mimeType,
              language,
              hints,
            });
            rememberSttMeta(sess.sid, localResult?.text, localResult?.metrics);
            if (isMob) {
              const confTag = localResult?.metrics?.lowConfidence ? "（清晰度偏低）" : "";
              broadcast({
                type: "step_done",
                op: "📱 手机麦",
                detail: localResult?.text
                  ? `本机 Whisper 转写${confTag}：「${localResult.text}」`
                  : "本机 Whisper 未检测到有效人声（音量过低或静音）",
              });
            }
            return sendJson(res, 200, localResult);
          } catch (localErr) {
            if (isMob) {
              broadcast({
                type: "step_error",
                op: "📱 手机麦",
                error: "Local STT failed.",
              });
            }
            return sendJson(res, 501, {
              ok: false,
              unsupportedStt: true,
              error: localErr?.unavailable
                ? `当前网关 (${cfg.providerName}) 未开启 /audio/transcriptions，且本机未安装 faster-whisper。`
                : "Local STT failed.",
            });
          }
        } catch (error) {
          const code = error?.status || (error?.unsupportedStt ? 501 : 400);
          const safeMsg = code === 413 ? "Payload too large." : "Transcription failed.";
          if (isMob) {
            broadcast({
              type: "step_error",
              op: "📱 手机麦",
              error: safeMsg,
            });
          }
          return sendJson(res, code, {
            ok: false,
            unsupportedStt: Boolean(error?.unsupportedStt),
            error: safeMsg,
          });
        }
      }

      let body = {};
      try {
        const raw = await readRawBody(req, MAX_JSON_BYTES);
        body = raw.length ? JSON.parse(raw.toString("utf8")) : {};
      } catch (error) {
        return sendJson(res, error?.status || 400, { error: "Invalid JSON body." });
      }

      if (pathname === "/api/mobile-event") {
        const ts = Date.now();
        let bucket = mobileEventCounts.get(sess.sid);
        if (!bucket || ts - bucket.windowStart >= MOBILE_EVENT_WINDOW_MS) {
          bucket = { windowStart: ts, count: 0 };
          mobileEventCounts.set(sess.sid, bucket);
        }
        if (bucket.count >= MOBILE_EVENT_MAX) {
          return sendJson(res, 429, { error: "Too many mobile events." });
        }
        bucket.count++;
        const kind = body?.kind === "error" ? "error" : "info";
        const message = String(body?.message || "")
          .replace(/[\r\n\p{Cc}]/gu, " ")
          .trim()
          .slice(0, 240);
        if (message) {
          broadcast({
            type: kind === "error" ? "step_error" : "step_done",
            op: "📱 手机麦",
            detail: kind === "error" ? undefined : message,
            error: kind === "error" ? message : undefined,
          });
        }
        return sendJson(res, 200, { ok: true });
      }

      if (pathname === "/api/utterance") {
        const text = String(body?.text || "").trim();
        if (!text) return sendJson(res, 400, { error: "text is required." });
        const source =
          sess.role === "mobile"
            ? "voice"
            : body?.source === "text"
              ? "text"
              : "voice";
        const sttMetrics = source === "voice" ? consumeSttMetrics(sess.sid, text) : null;
        const allowConfirmApproval =
          (!isLan && sess.role !== "mobile") || allowMobileConfirm;
        if (body?.wait === true) {
          const resData = await orchestrator.submitUtterance(text, {
            source,
            sttMetrics,
            allowConfirmApproval,
          });
          return sendJson(res, 200, {
            ok: Boolean(resData?.ok),
            ...(resData?.runId !== undefined ? { runId: resData.runId } : {}),
            ...(resData?.stopped ? { stopped: true } : {}),
            ...(resData?.instant ? { instant: true } : {}),
            ...(resData?.cancelled ? { cancelled: true } : {}),
            ...(resData?.interrupted ? { interrupted: true } : {}),
            ...(Array.isArray(resData?.steps) ? { steps: resData.steps } : {}),
            ...(!resData?.ok && !resData?.interrupted
              ? {
                  error:
                    resData?.code === "mobile_confirm_denied"
                      ? "High-risk action approval is restricted to the local desktop cockpit; mobile may only decline or interrupt."
                      : "Utterance execution failed.",
                }
              : {}),
          });
        }
        orchestrator
          .submitUtterance(text, { source, sttMetrics, allowConfirmApproval })
          .catch(() => { });
        return sendJson(res, 202, { ok: true, accepted: true });
      }

      if (pathname === "/api/barge-in") {
        if (activeRealtime?.connected) {
          activeRealtime.bargeIn(String(body?.reason || "Interrupted via API"));
        }
        orchestrator.bargeIn(String(body?.reason || "Interrupted via API"));
        return sendJson(res, 200, { ok: true });
      }

      if (pathname === "/api/soft-pause") {
        orchestrator.setSoftPaused(Boolean(body?.paused));
        return sendJson(res, 200, { ok: true, softPaused: orchestrator.softPaused });
      }

      if (pathname === "/api/confirm") {
        const approved = Boolean(body?.approved);
        if (approved && (isLan || sess.role === "mobile") && !allowMobileConfirm) {
          return sendJson(res, 403, {
            ok: false,
            error: "High-risk action approval is restricted to the local desktop cockpit; mobile may only decline or interrupt.",
          });
        }
        const out = activeRealtime?.connected
          ? activeRealtime.respondConfirmation(
            body?.confirmId,
            approved,
          )
          : orchestrator.respondConfirmation(
            body?.confirmId,
            approved,
          );
        return sendJson(res, out.ok ? 200 : 400, out);
      }
    }

    return sendJson(res, 404, { error: "Not found." });
  }

  function handleWsUpgrade(req, socket, head, { isLan = false } = {}) {
    const activePort = isLan ? boundLanPort : boundPort;
    const exactHost = isLan ? boundLanHost : null;
    const scheme = isLan && lanTls ? "https" : "http";

    if (
      !isAllowedCockpitHost(req.headers.host, activePort, exactHost) ||
      !isSameCockpitOrigin(req.headers.origin, activePort, exactHost, scheme)
    ) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }
    const parsedUrl = new URL(
      req.url || "/",
      `${scheme}://${exactHost || "127.0.0.1"}:${activePort}`,
    );
    if (parsedUrl.pathname !== "/ws") {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }
    const upgrade = String(req.headers.upgrade || "").toLowerCase();
    const key = req.headers["sec-websocket-key"];
    if (
      upgrade !== "websocket" ||
      typeof key !== "string" ||
      key.length < 16 ||
      key.length > 64
    ) {
      socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      socket.destroy();
      return;
    }
    if (wsClients.size >= MAX_WS_CLIENTS) {
      socket.write("HTTP/1.1 503 Service Unavailable\r\n\r\n");
      socket.destroy();
      return;
    }
    const sess = getValidSession(req, isLan ? "mobile" : "desktop");
    if (!sess) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    socket.setTimeout?.(120_000, () => {
      socket.destroy();
    });

    const accept = crypto
      .createHash("sha1")
      .update(key + WS_GUID)
      .digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "\r\n",
      ].join("\r\n"),
    );

    const client = attachSimpleWs(
      socket,
      head,
      (rawMsg) => {
        pruneSessions();
        const liveSess = sessions.get(sess.sid);
        if (!liveSess) {
          client.close();
          return;
        }
        liveSess.lastSeenAt = Date.now();
        let msg;
        try {
          msg = JSON.parse(rawMsg);
        } catch {
          return;
        }
        if (!msg || typeof msg !== "object") return;
        if (msg.type === "vad_soft_pause") {
          orchestrator.setSoftPaused(Boolean(msg.paused));
        } else if (msg.type === "barge_in") {
          if (activeRealtime?.connected) {
            activeRealtime.bargeIn(String(msg.reason || "Voice barge-in"));
          }
          orchestrator.bargeIn(String(msg.reason || "Voice barge-in"));
        } else if (msg.type === "utterance" && typeof msg.text === "string") {
          if (activeRealtime?.connected && sess.role === "desktop" && !isLan) {
            activeRealtime.sendText(msg.text);
          } else if (activeRealtime?.connected) {
            client.sendJson({
              type: "error",
              error: "Mobile sessions cannot inject turns into an active desktop Realtime session.",
            });
          } else {
            const source =
              sess.role === "mobile"
                ? "voice"
                : msg.source === "text"
                  ? "text"
                  : "voice";
            const sttMetrics = source === "voice" ? consumeSttMetrics(sess.sid, msg.text) : null;
            const allowConfirmApproval =
              (!isLan && sess.role !== "mobile") || allowMobileConfirm;
            orchestrator
              .submitUtterance(msg.text, { source, sttMetrics, allowConfirmApproval })
              .catch(() => { });
          }
        } else if (msg.type === "confirm") {
          const approved = Boolean(msg.approved);
          if (approved && (isLan || sess.role === "mobile") && !allowMobileConfirm) {
            client.sendJson({
              type: "error",
              error: "High-risk action approval is restricted to the local desktop cockpit; mobile may only decline or interrupt.",
            });
            return;
          }
          const out = orchestrator.respondConfirmation(
            msg.confirmId,
            approved,
          );
          if (!out.ok && activeRealtime?.respondConfirmation) {
            activeRealtime.respondConfirmation(
              msg.confirmId,
              approved,
            );
          }
        } else if (
          msg.type === "realtime_connect" ||
          msg.type === "realtime_disconnect" ||
          msg.type === "realtime_audio"
        ) {
          if (sess.role !== "desktop") {
            client.sendJson({
              type: "error",
              error: "Realtime session management is restricted to the local desktop cockpit.",
            });
            return;
          }
          if (!activeRealtime) return;
          if (msg.type === "realtime_connect") {
            if (msg.customUrl !== undefined) {
              client.sendJson({
                type: "realtime_status",
                connected: false,
                error: "Custom realtime URL from client is not allowed. Configure GUIHAND_REALTIME_URL on the host instead.",
              });
              return;
            }
            orchestrator.bargeIn("Switching to Realtime mode");
            activeRealtime
              .connect({
                protocol: msg.protocol,
                model: msg.model,
              })
              .catch((err) => {
                client.sendJson({
                  type: "realtime_status",
                  connected: false,
                  error: "Realtime connection failed.",
                  unsupportedRealtime: Boolean(err?.unsupportedRealtime),
                });
              });
          } else if (msg.type === "realtime_disconnect") {
            activeRealtime.disconnect();
          } else if (
            msg.type === "realtime_audio" &&
            typeof msg.audio === "string" &&
            activeRealtime.connected
          ) {
            activeRealtime.appendAudioBase64(msg.audio);
          }
        }
      },
      () => {
        wsClients.delete(client);
      },
    );
    client.role = sess.role;
    client.sid = sess.sid;
    wsClients.add(client);
    client.sendJson({ type: "state", status: orchestrator.status });
    client.sendJson({ type: "mobile_status", ...mobileSummary() });
  }

  const server = http.createServer((req, res) =>
    handleHttpRequest(req, res, { isLan: false }),
  );
  server.on("upgrade", (req, socket, head) =>
    handleWsUpgrade(req, socket, head, { isLan: false }),
  );

  async function start() {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => {
        server.off("error", reject);
        const addr = server.address();
        boundPort = typeof addr === "object" && addr ? addr.port : port;
        resolve();
      });
    });
    const ticket = issueTicket(desktopTickets, ticketTtlMs);
    const baseUrl = `http://127.0.0.1:${boundPort}`;
    let mobileOffer = null;
    if (lan) {
      mobileOffer = await createMobilePairingOffer();
    }
    return {
      host,
      port: boundPort,
      baseUrl,
      launchUrl: `${baseUrl}/launch?ticket=${ticket}`,
      mobileOffer,
    };
  }

  function issueLaunchUrl() {
    const ticket = issueTicket(desktopTickets, ticketTtlMs);
    return `http://127.0.0.1:${boundPort}/launch?ticket=${ticket}`;
  }

  async function close() {
    await revokeMobileAndLan();
    for (const c of wsClients) c.close();
    wsClients.clear();
    for (const sseRes of sseClients) {
      try {
        sseRes.end();
      } catch { }
    }
    sseClients.clear();
    await activeRealtime?.close?.();
    await orchestrator.close();
    activeLocalStt?.close?.();
    await activeBridge?.close?.();
    await new Promise((resolve) => server.close(() => resolve()));
  }

  return {
    start,
    issueLaunchUrl,
    createMobilePairingOffer,
    revokeMobileAndLan,
    close,
    orchestrator,
    realtime: activeRealtime,
    get port() {
      return boundPort;
    },
    get lanPort() {
      return boundLanPort;
    },
  };
}

module.exports = {
  createCockpitServer,
  openCockpitWindow,
  isPrivateIpv4,
  detectPrivateLanIp,
  isAllowedCockpitHost,
  isSameCockpitOrigin,
};
