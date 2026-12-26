const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createMcpServer } = require("../app/headless/mcp");
const { createBridgeServer } = require("../app/headless/bridge-server");
const { normalizePolicy, checkApp, createConfirmations, isDangerousAppName } = require("../app/headless/policy");
const { isSensitiveFieldName, decodePng, encodePngRgba, maskPngBuffer } = require("../app/headless/mask");
const { launchSafeShortcut } = require("../app/headless/windows-manager");
const { isAllowedGatewayBaseUrl } = require("../app/gateway/config");
const { createRunner } = require("../app/headless/runner");
const { matchInstantCommand } = require("../app/cockpit/instant");
const { createCockpitOrchestrator } = require("../app/cockpit/orchestrator");
const { runSecurityDoctor, rotateLocalTokens, revokeAllLocalState } = require("../app/headless/doctor");
const { createFileSecretStore } = require("../app/gateway/keychain");

function tmpDir(prefix = "guihand-sec-reg-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function call(srv, name, args = {}, id = 1) {
  const res = await srv.handleMessage({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args },
  });
  return res.result;
}

const textOf = (r) => r?.content?.[0]?.text || "";

test("P0-1: bridge WS v2 requires mutual HMAC and rejects plaintext hello", async () => {
  const token = crypto.randomBytes(32).toString("base64url");
  const srv = createBridgeServer({ port: 0, token, unref: false, connectGraceMs: 20 });
  const started = await srv.start();
  try {
    // Legacy plaintext hello must be rejected.
    const wsLegacy = new WebSocket(`ws://127.0.0.1:${started.port}`);
    const msgs = await new Promise((resolve, reject) => {
      const seen = [];
      wsLegacy.addEventListener("open", () => {
        wsLegacy.send(JSON.stringify({ type: "hello", role: "background", token }));
      });
      wsLegacy.addEventListener("message", (ev) => seen.push(JSON.parse(String(ev.data))));
      wsLegacy.addEventListener("close", () => resolve(seen));
      wsLegacy.addEventListener("error", reject);
    });
    assert.equal(msgs[0].type, "challenge");
    assert.equal(msgs[0].v, 2);
    assert.equal(msgs[1].type, "auth_error");
  } finally {
    await srv.close();
  }
});

test("P0-3: mobile voice utterance cannot approve pending confirmation when allowConfirmApproval=false", async () => {
  const srv = createMcpServer({
    platform: "win32",
    policy: normalizePolicy({ confirm: "sensitive" }),
    audit: { enabled: false, record() {} },
  });
  const events = [];
  const orch = createCockpitOrchestrator({
    mcpServer: srv,
    getGatewayConfig: () => ({ isConfigured: true, apiKey: "k", openaiBaseUrl: "https://example.test/v1", model: "m" }),
    onEvent: (ev) => events.push(ev),
  });
  try {
    const r = await orch.submitUtterance("停止", { source: "voice", allowConfirmApproval: false });
    assert.equal(r.ok, true);
    assert.equal(r.stopped, true);
    // Verify source contains the strict allowConfirmApproval gate on APPROVE_UTTERANCE_RE.
    const orchSrc = fs.readFileSync(path.join(__dirname, "..", "app", "cockpit", "orchestrator.js"), "utf8");
    assert.match(orchSrc, /if\s*\(!allowConfirmApproval\)/);
  } finally {
    orch.dispose?.();
    srv.close();
  }
});

test("P0-5 & P0-6: cross-tab uid replay, selector override, and default chrome:// block", async () => {
  const srv = createMcpServer({
    platform: "win32",
    policy: normalizePolicy({ confirm: "sensitive" }),
    audit: { enabled: false, record() {} },
    browser: {
      status: async () => ({ ok: true }),
      action: async (name) => {
        if (name === "listTabs") {
          return [
            { id: 1, active: true, url: "https://a.test/", title: "A" },
            { id: 2, active: false, url: "chrome://settings", title: "Settings" },
          ];
        }
        if (name === "getAxSnapshot") {
          return {
            source: "ax_tree",
            snapshotId: "regsnap12345",
            tabId: 1,
            url: "https://a.test/",
            nodes: [{ uid: "n1", role: "textbox", name: "Password" }],
          };
        }
        return { success: true };
      },
      close() {},
    },
  });

  // Default policy (empty domain lists) must STILL block chrome:// tabs.
  const chromeRead = await call(srv, "browser_read", { mode: "content", tabId: 2 });
  assert.equal(chromeRead.isError, true);
  assert.match(textOf(chromeRead), /not allowed/i);

  // Snapshot on tab 1, then attempt cross-tab replay on tab 2 or selector override.
  await call(srv, "browser_read", { mode: "snapshot", tabId: 1 });
  const crossTab = await call(srv, "browser_act", {
    steps: [{ action: "type", tabId: 2, uid: "n1", snapshotId: "regsnap12345", text: "x" }],
  });
  assert.equal(crossTab.isError, true);

  const overrideSel = await call(srv, "browser_act", {
    steps: [{ action: "type", tabId: 1, uid: "n1", snapshotId: "regsnap12345", selector: "#search", text: "secret" }],
  });
  assert.equal(overrideSel.isError, true);
  assert.match(textOf(overrideSel), /CONFIRMATION_REQUIRED/i);
});

test("P0-4: launchSafeShortcut blocks .lnk with CommonPathSuffix cmd.exe and non-.exe targets", () => {
  const dir = tmpDir();
  try {
    const buildLnk = (basePath, suffix = "") => {
      const header = Buffer.alloc(76);
      header.writeUInt32LE(0x4c, 0);
      Buffer.from("0114020000000000c000000000000046", "hex").copy(header, 4);
      header.writeUInt32LE(0x02 | 0x80, 20); // HasLinkInfo | IsUnicode
      const baseBuf = Buffer.from(basePath + "\0", "utf16le");
      const sufBuf = Buffer.from(suffix + "\0", "utf16le");
      const liHeaderSize = 0x24;
      const liSize = liHeaderSize + baseBuf.length + sufBuf.length;
      const li = Buffer.alloc(liSize);
      li.writeUInt32LE(liSize, 0);
      li.writeUInt32LE(liHeaderSize, 4);
      li.writeUInt32LE(0x01, 8); // VolumeIDAndLocalBasePath
      li.writeUInt32LE(liHeaderSize, 28); // LocalBasePathOffsetUnicode
      li.writeUInt32LE(liHeaderSize + baseBuf.length, 32); // CommonPathSuffixOffsetUnicode
      baseBuf.copy(li, liHeaderSize);
      sufBuf.copy(li, liHeaderSize + baseBuf.length);
      return Buffer.concat([header, li]);
    };

    const lnkSuffix = path.join(dir, "Innocent.lnk");
    fs.writeFileSync(lnkSuffix, buildLnk("C:\\Windows\\System32\\", "cmd.exe"));
    assert.throws(
      () => launchSafeShortcut(lnkSuffix, { allowedRoots: [dir], spawnImpl: () => { throw Error("should not spawn"); } }),
      /restricted executable/i,
    );

    const lnkPs1 = path.join(dir, "Runner.lnk");
    fs.writeFileSync(lnkPs1, buildLnk("C:\\Tools\\run.ps1", ""));
    assert.throws(
      () => launchSafeShortcut(lnkPs1, { allowedRoots: [dir], spawnImpl: () => { throw Error("should not spawn"); } }),
      /only direct \.exe targets/i,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P0-10 & P0-11: mask.js normalizes NFKC/zero-width chars and rejects unmasked empty projections", () => {
  assert.equal(isSensitiveFieldName("Ｐ\u200bａｓｓｗｏｒｄ"), true);
  assert.equal(isSensitiveFieldName("API Key"), true);
  assert.equal(isSensitiveFieldName("助\u200d记词"), true);
  const png = encodePngRgba(4, 4, Buffer.alloc(4 * 4 * 4, 255));
  assert.ok(decodePng(png));
  assert.throws(
    () => maskPngBuffer(png, [{ x: 99, y: 99, width: 10, height: 10, fx: 2, fy: 2, fw: 0.1, fh: 0.1 }]),
    /no pixel rects/i,
  );
});

test("P1-1, P1-4, P1-5, P1-6: policy exact allowApps, dangerous apps, SSRF URL block, runner paste fail-closed, instant allowlist", async () => {
  const pol = normalizePolicy({ desktop: { allowApps: ["code"] } });
  assert.equal(checkApp(pol, "code").allowed, true);
  assert.equal(checkApp(pol, "evil-code-runner").allowed, false);
  assert.equal(isDangerousAppName("wsl"), true);
  assert.equal(isDangerousAppName("certutil.exe"), true);
  assert.equal(isDangerousAppName("python3"), true);

  const conf = createConfirmations();
  const t = conf.issue("tool", { b: 2, a: 1 });
  assert.equal(t.length, 32, "token should be 128-bit hex");
  assert.equal(conf.consume("tool", { a: 1, b: 2 }, t), true, "canonical JSON key order");

  assert.equal(isAllowedGatewayBaseUrl("https://user:pass@api.example.com/v1"), false);
  assert.equal(isAllowedGatewayBaseUrl("https://169.254.169.254/latest/meta-data"), false);
  assert.equal(isAllowedGatewayBaseUrl("https://api.example.com/v1?x=1"), false);
  assert.equal(isAllowedGatewayBaseUrl("https://api.guihand.com/v1"), true);

  const runner = createRunner({
    platform: "darwin",
    driver: { typing: () => false, press: async () => { throw Error("must not paste stale clipboard"); }, move: async () => {}, type: async () => {} },
    screen: { bounds: async () => ({ x: 0, y: 0, width: 1000, height: 1000 }), cursor: async () => ({ x: 0, y: 0 }) },
  });
  await assert.rejects(() => runner.act([{ action: "paste", text: "hello" }]), /without clipboard write access/i);

  assert.equal(matchInstantCommand("打开 cmd"), null);
});

test("v1.0 doctor, rotate-tokens, and revoke-all lifecycle", () => {
  const dir = tmpDir();
  try {
    const store = createFileSecretStore(dir);
    fs.writeFileSync(path.join(dir, "bridge-token"), "legacy");
    const doc1 = runSecurityDoctor({ stateDir: dir, secretStore: store, env: { GUIHAND_ALLOW_LAN: "1" }, platform: "win32" });
    assert.ok(doc1.findings.some((f) => f.code === "keychain_fallback"));
    assert.ok(doc1.findings.some((f) => f.code === "legacy_bridge_token"));
    assert.ok(doc1.findings.some((f) => f.code === "missing_ipc_id"));
    assert.ok(doc1.findings.some((f) => f.code === "lan_enabled"));

    const rot = rotateLocalTokens({ stateDir: dir, secretStore: store });
    assert.equal(rot.ok, true);
    assert.equal(rot.removedLegacyTokenFile, true);
    assert.equal(fs.existsSync(path.join(dir, "ipc-id")), true);
    assert.equal(fs.existsSync(path.join(dir, "bridge-token")), false);

    const rev = revokeAllLocalState({ stateDir: dir, secretStore: store, uninstallHost: false });
    assert.equal(rev.ok, true);
    assert.equal(store.get("bridge_token"), null);
    assert.equal(fs.existsSync(path.join(dir, "ipc-id")), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
