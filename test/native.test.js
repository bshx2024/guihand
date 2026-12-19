const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { PassThrough } = require("node:stream");

// Never touch the developer's real keychain / ~/.guihand from tests.
process.env.GUIHAND_KEYCHAIN = "0";

const {
  EXTENSION_ID,
  encodeFrame,
  createFrameDecoder,
  createIpcServer,
  connectIpc,
} = require("../app/native/protocol");
const { runNativeHost } = require("../app/native/host");
const { installNativeHost, uninstallNativeHost, normalizeExtensionIds } = require("../app/native/install");
const { createBrowserBridge } = require("../app/headless/browser");
const { classifyOrigin, loadOrCreateBridgeToken, readBridgeToken } = require("../app/headless/bridge-auth");
const { createFileSecretStore } = require("../app/gateway/keychain");
const { loadStoredGatewayState, saveStoredGatewayState } = require("../app/gateway/config");

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function tempIpcPath() {
  const id = crypto.randomBytes(6).toString("hex");
  return process.platform === "win32"
    ? `\\\\.\\pipe\\guihand-test-${id}`
    : path.join(tempDir("guihand-ipc-"), "b.sock");
}

function memoryStore() {
  const map = new Map();
  return {
    backend: "memory-test",
    get: (k) => map.get(k) ?? null,
    set: (k, v) => map.set(k, v),
    delete: (k) => map.delete(k),
    map,
  };
}

// Simulated Chrome extension on the other end of the native host's stdio.
function startFakeExtension({ secret, ipcPath, handler }) {
  const toHost = new PassThrough();
  const fromHost = new PassThrough();
  const seen = [];
  const decode = createFrameDecoder(async (msg) => {
    seen.push(msg);
    if (!msg.action) return;
    try {
      const data = await handler(msg);
      toHost.write(encodeFrame({ id: msg.id, type: "response", data }));
    } catch (error) {
      toHost.write(encodeFrame({ id: msg.id, type: "response", error: error.message }));
    }
  });
  fromHost.on("data", decode);
  let exited = false;
  const host = runNativeHost({
    input: toHost,
    output: fromHost,
    ipcPath,
    getSecret: () => secret,
    logger: () => {},
    onExit: () => {
      exited = true;
    },
  });
  return {
    host,
    seen,
    get exited() {
      return exited;
    },
    disconnect: () => toHost.end(),
  };
}

async function waitFor(fn, ms = 2000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw Error("waitFor timed out");
}

test("native frames round-trip across split chunks and reject oversize frames", () => {
  const got = [];
  const push = createFrameDecoder((m) => got.push(m), { maxBytes: 1024 });
  const buf = Buffer.concat([encodeFrame({ a: 1 }), encodeFrame({ b: "中文" })]);
  for (const byte of buf) push(Buffer.from([byte]));
  assert.deepEqual(got, [{ a: 1 }, { b: "中文" }]);
  const huge = Buffer.alloc(4);
  huge.writeUInt32LE(4096, 0);
  assert.throws(() => push(huge), /too large/);
});

test("native host relays actions between MCP client and extension with mutual HMAC auth", async () => {
  const secret = crypto.randomBytes(32).toString("base64url");
  const ipcPath = tempIpcPath();
  const ext = startFakeExtension({
    secret,
    ipcPath,
    handler: async (msg) => {
      if (msg.action === "listTabs") return { success: true, tabs: [{ id: 1 }], tabId: msg.tabId };
      throw Error(`unknown ${msg.action}`);
    },
  });
  await waitFor(() => ext.host.listening);
  assert.ok(ext.seen.some((m) => m.type === "host_status" && m.listening));

  const bridge = createBrowserBridge({ transport: "native", ipcPath, ipcSecret: secret });
  const status = await bridge.status();
  assert.equal(status.mode, "native");
  assert.equal(status.connections.hasPrimary, true);

  const result = await bridge.action("listTabs", { tabId: 7 });
  assert.deepEqual(result, { success: true, tabs: [{ id: 1 }], tabId: 7 });
  await assert.rejects(bridge.action("nope"), /unknown nope/);

  // Wrong secret: the host refuses and never relays to the extension.
  const intruder = createBrowserBridge({ transport: "native", ipcPath, ipcSecret: "x".repeat(43) });
  const before = ext.seen.filter((m) => m.action).length;
  await assert.rejects(intruder.action("listTabs"), /native host unavailable/i);
  assert.equal(ext.seen.filter((m) => m.action).length, before);

  await bridge.close();
  ext.disconnect();
  await waitFor(() => ext.exited);
});

test("IPC client refuses a squatting server that cannot prove the secret", async () => {
  const ipcPath = tempIpcPath();
  const relayed = [];
  const squatter = createIpcServer({
    ipcPath,
    getSecret: () => "attacker-does-not-know-the-secret",
    onRequest: (msg) => relayed.push(msg),
  });
  await squatter.listen();
  await assert.rejects(
    connectIpc({ ipcPath, getSecret: () => "the-real-shared-secret-value" }),
    /rejected|prove|closed/i,
  );
  assert.equal(relayed.length, 0);
  await squatter.close();
});

test("auto transport falls back silently when no native host is running", async () => {
  const bridge = createBrowserBridge({
    transport: "auto",
    ipcPath: tempIpcPath(),
    ipcSecret: "unused-secret-unused-secret-unused-0000",
    token: "t".repeat(43),
    autoStart: false,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ status: "ok", mode: "external", connections: {} }) }),
  });
  const status = await bridge.status();
  assert.equal(status.mode, "external");
});

test("only the pinned GuiHand extension ID (plus opt-in IDs) passes the origin check", () => {
  assert.equal(EXTENSION_ID, "kepfjbkcdcgilloopieldieookkpmaon");
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "extension", "manifest.json"), "utf8"));
  const der = Buffer.from(manifest.key, "base64");
  const derived = crypto
    .createHash("sha256")
    .update(der)
    .digest("hex")
    .slice(0, 32)
    .replace(/[0-9a-f]/g, (h) => String.fromCharCode(97 + parseInt(h, 16)));
  assert.equal(derived, EXTENSION_ID, "manifest key must match pinned extension ID");
  assert.ok(manifest.permissions.includes("nativeMessaging"));

  const prev = process.env.GUIHAND_EXTENSION_IDS;
  delete process.env.GUIHAND_EXTENSION_IDS;
  try {
    assert.equal(classifyOrigin(`chrome-extension://${EXTENSION_ID}`), "extension");
    assert.equal(classifyOrigin(`chrome-extension://${"b".repeat(32)}`), "forbidden");
    assert.equal(classifyOrigin("https://evil.example"), "forbidden");
    process.env.GUIHAND_EXTENSION_IDS = "b".repeat(32);
    assert.equal(classifyOrigin(`chrome-extension://${"b".repeat(32)}`), "extension");
  } finally {
    if (prev === undefined) delete process.env.GUIHAND_EXTENSION_IDS;
    else process.env.GUIHAND_EXTENSION_IDS = prev;
  }
});

test("plaintext apiKey in gateway.json is migrated into the secret store and scrubbed", () => {
  const stateDir = tempDir("guihand-gw-");
  fs.writeFileSync(
    path.join(stateDir, "gateway.json"),
    JSON.stringify({ provider: "apivale", model: "m1", apiKey: "sk-test-plaintext-123456" }),
  );
  const store = memoryStore();
  const loaded = loadStoredGatewayState({ stateDir, secretStore: store });
  assert.equal(loaded.apiKey, "sk-test-plaintext-123456");
  assert.equal(store.get("api_key_apivale"), "sk-test-plaintext-123456");
  const onDisk = fs.readFileSync(path.join(stateDir, "gateway.json"), "utf8");
  assert.ok(!onDisk.includes("sk-test-plaintext"), "key must not remain on disk");
  assert.equal(JSON.parse(onDisk).keyBackend, "memory-test");

  const saved = saveStoredGatewayState({ apiKey: "sk-new-987654321", model: "m2" }, { stateDir, secretStore: store });
  assert.equal(saved.apiKey, "sk-new-987654321");
  assert.ok(!fs.readFileSync(path.join(stateDir, "gateway.json"), "utf8").includes("sk-new"));
  saveStoredGatewayState({ apiKey: "" }, { stateDir, secretStore: store });
  assert.equal(store.get("api_key_apivale"), null);
  fs.rmSync(stateDir, { recursive: true, force: true });
});

test("legacy bridge-token file migrates into the keychain and is deleted", () => {
  const stateDir = tempDir("guihand-tok-");
  const legacy = "L".repeat(43);
  fs.writeFileSync(path.join(stateDir, "bridge-token"), legacy);
  const prevEnv = process.env.GUIHAND_BRIDGE_TOKEN;
  delete process.env.GUIHAND_BRIDGE_TOKEN;
  try {
    const store = memoryStore();
    assert.equal(loadOrCreateBridgeToken(stateDir, { secretStore: store }), legacy);
    assert.equal(store.get("bridge_token"), legacy);
    assert.ok(!fs.existsSync(path.join(stateDir, "bridge-token")));
    assert.equal(readBridgeToken(stateDir, { secretStore: store }), legacy);

    // File fallback store keeps working without an OS keychain.
    const fileStore = createFileSecretStore(stateDir);
    fileStore.set("k", "v");
    assert.equal(createFileSecretStore(stateDir).get("k"), "v");
  } finally {
    if (prevEnv !== undefined) process.env.GUIHAND_BRIDGE_TOKEN = prevEnv;
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("native host installer writes manifests / registry entries and validates IDs", () => {
  assert.throws(() => normalizeExtensionIds("not-an-id"), /Invalid/);
  assert.deepEqual(normalizeExtensionIds(""), [EXTENSION_ID]);

  const stateDir = tempDir("guihand-inst-");
  const regCalls = [];
  const win = installNativeHost({ stateDir, platform: "win32", regExec: (a) => regCalls.push(a) });
  assert.equal(regCalls.length, 3);
  assert.ok(regCalls[0].join(" ").includes("NativeMessagingHosts\\com.guihand.bridge"));
  const manifestPath = regCalls[0][regCalls[0].indexOf("/d") + 1];
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  assert.deepEqual(manifest.allowed_origins, [`chrome-extension://${EXTENSION_ID}/`]);
  assert.equal(manifest.type, "stdio");
  assert.ok(fs.readFileSync(win.launcher, "utf8").includes("host.js"));

  const homeDir = tempDir("guihand-home-");
  const linux = installNativeHost({ stateDir, homeDir, platform: "linux" });
  assert.equal(linux.targets.length, 1);
  assert.ok(fs.existsSync(linux.targets[0].location));
  const removed = uninstallNativeHost({ stateDir, homeDir, platform: "linux" });
  assert.equal(removed.removed.length, 1);
  assert.ok(!fs.existsSync(linux.targets[0].location));
  fs.rmSync(stateDir, { recursive: true, force: true });
  fs.rmSync(homeDir, { recursive: true, force: true });
});
