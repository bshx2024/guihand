const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { PassThrough } = require("node:stream");

process.env.GUIHAND_KEYCHAIN = "0";
process.env.GUIHAND_AUDIT = "0";
process.env.GUIHAND_TRANSPORT = "ws";

const {
  normalizePolicy,
  loadPolicy,
  checkUrl,
  checkApp,
  browserStepRisks,
  desktopStepRisks,
  createConfirmations,
  createActionBudget,
} = require("../app/headless/policy");
const { redactArgs, createAuditLog, resolveAuditPath } = require("../app/headless/audit");
const { createMcpServer } = require("../app/headless/mcp");

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "guihand-policy-"));
}

function fakeBrowser(tabs, calls = []) {
  return {
    status: async () => ({ ok: true }),
    action: async (name, data) => {
      calls.push({ name, data });
      if (name === "listTabs") return tabs;
      if (name === "createTab" || name === "create_tab") return { tabId: 99 };
      return { success: true };
    },
    close() {},
  };
}

function server({ policy = {}, tabs = [], calls, records } = {}) {
  return createMcpServer({
    platform: "win32",
    policy: normalizePolicy(policy),
    audit: { enabled: true, record: (e) => records?.push(e) },
    browser: fakeBrowser(tabs, calls),
  });
}

async function call(srv, name, args, id = 1) {
  const res = await srv.handleMessage({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args },
  });
  return res.result;
}

const text = (result) => result.content.map((c) => c.text).join("\n");

test("checkUrl enforces schemes, block/allow lists and confirm domains", () => {
  const p = normalizePolicy({
    browser: {
      allowDomains: ["example.com", "*.corp.test"],
      blockDomains: ["bad.example.com"],
      confirmDomains: ["pay.example.com"],
    },
  });
  assert.equal(checkUrl(p, "https://example.com/x").allowed, true);
  assert.equal(checkUrl(p, "https://a.example.com").allowed, true);
  assert.equal(checkUrl(p, "https://x.corp.test").allowed, true);
  assert.equal(checkUrl(p, "https://evil-example.com").allowed, false);
  assert.equal(checkUrl(p, "https://bad.example.com").allowed, false);
  assert.equal(checkUrl(p, "javascript:alert(1)").allowed, false);
  assert.equal(checkUrl(p, "file:///etc/passwd").allowed, false);
  assert.equal(checkUrl(p, "chrome://settings").allowed, false);
  assert.equal(checkUrl(p, "about:blank").allowed, true);
  assert.equal(checkUrl(p, "https://pay.example.com/c").confirm, 'acting on protected domain "pay.example.com"');
});

test("checkApp and risk classifiers flag blocked apps and dangerous steps", () => {
  const p = normalizePolicy({ desktop: { blockApps: ["regedit"], allowApps: [] } });
  assert.equal(checkApp(p, "regedit").allowed, false);
  assert.equal(checkApp(p, "notepad").allowed, true);
  const strict = normalizePolicy({ desktop: { allowApps: ["notepad"] } });
  assert.equal(checkApp(strict, "wechat").allowed, false);

  assert.equal(browserStepRisks([{ action: "type", selector: "#password", text: "x" }]).length, 1);
  assert.equal(browserStepRisks([{ action: "click", text: "立即支付" }]).length, 1);
  assert.equal(browserStepRisks([{ action: "click", selector: "#next" }]).length, 0);
  assert.equal(desktopStepRisks([{ action: "press", text: "Alt+F4" }]).length, 1);
  assert.equal(desktopStepRisks([{ action: "open", text: "powershell" }]).length, 1);
  assert.equal(desktopStepRisks([{ action: "press", text: "ctrl+v" }]).length, 0);
});

test("loadPolicy reads policy.json, honors GUIHAND_CONFIRM=off and fails closed on bad JSON", () => {
  const dir = tmpDir();
  assert.equal(loadPolicy({ stateDir: dir, env: {} }).confirm, "sensitive");
  fs.writeFileSync(
    path.join(dir, "policy.json"),
    JSON.stringify({ browser: { blockDomains: ["X.com"] } }),
  );
  const p = loadPolicy({ stateDir: dir, env: {} });
  assert.deepEqual(p.browser.blockDomains, ["x.com"]);
  assert.equal(loadPolicy({ stateDir: dir, env: { GUIHAND_CONFIRM: "off" } }).confirm, "off");
  fs.writeFileSync(path.join(dir, "policy.json"), "{broken");
  assert.throws(() => loadPolicy({ stateDir: dir, env: {} }), /Invalid GuiHand policy/);
});

test("confirmation tokens are single-use and bound to identical arguments", () => {
  const c = createConfirmations();
  const args = { steps: [{ action: "click", text: "Pay" }] };
  const token = c.issue("browser_act", args);
  assert.equal(c.consume("browser_act", { ...args, steps: [{ action: "click", text: "Other" }] }, token), false);
  const t2 = c.issue("browser_act", args);
  assert.equal(c.consume("browser_act", { ...args, confirm: t2 }, t2), true);
  assert.equal(c.consume("browser_act", { ...args, confirm: t2 }, t2), false);
});

test("browser_act high-risk step requires confirmation token, then runs once", async () => {
  const calls = [];
  const records = [];
  const srv = server({ calls, records, tabs: [{ id: 5, url: "https://shop.test/cart", active: true }] });
  const args = { steps: [{ action: "click", tabId: 5, text: "Place order" }] };
  const first = await call(srv, "browser_act", args);
  assert.equal(first.isError, true);
  const token = /"confirm": "([0-9a-f]+)"/.exec(text(first))?.[1];
  assert.ok(token, "token returned");
  assert.equal(calls.filter((c) => c.name === "click").length, 0);
  assert.equal(records.at(-1).decision, "confirmation_required");

  const second = await call(srv, "browser_act", { ...args, confirm: token }, 2);
  assert.notEqual(second.isError, true);
  assert.equal(calls.filter((c) => c.name === "click").length, 1);
  assert.equal(records.at(-1).decision, "confirmed");

  const replay = await call(srv, "browser_act", { ...args, confirm: token }, 3);
  assert.equal(replay.isError, true);
  assert.equal(calls.filter((c) => c.name === "click").length, 1);
});

test("browser_act and browser_read respect domain scope including existing tabs", async () => {
  const calls = [];
  const records = [];
  const srv = server({
    calls,
    records,
    policy: { browser: { blockDomains: ["bank.test"] } },
    tabs: [{ id: 7, url: "https://www.bank.test/home", active: true }],
  });
  const nav = await call(srv, "browser_act", { steps: [{ action: "navigate", url: "https://bank.test/" }] });
  assert.equal(nav.isError, true);
  assert.match(text(nav), /blocked by GuiHand policy/);
  const act = await call(srv, "browser_act", { steps: [{ action: "scroll", tabId: 7, direction: "down" }] }, 2);
  assert.equal(act.isError, true);
  const read = await call(srv, "browser_read", { mode: "content" }, 3);
  assert.equal(read.isError, true);
  const js = await call(srv, "browser_act", { steps: [{ action: "create_tab", url: "javascript:alert(1)" }] }, 4);
  assert.equal(js.isError, true);
  assert.equal(calls.some((c) => c.name !== "listTabs"), false);
  assert.ok(records.every((r) => r.decision === "blocked"));
});

test("confirm=off policy skips confirmation", async () => {
  const calls = [];
  const srv = server({ calls, policy: { confirm: "off" } });
  const res = await call(srv, "browser_act", { steps: [{ action: "type", selector: "#password", text: "s3cret" }] });
  assert.notEqual(res.isError, true);
  assert.equal(calls.filter((c) => c.name === "type").length, 1);
});

test("MCP elicitation is used when the client supports it", async () => {
  const calls = [];
  const srv = server({ calls });
  const input = new PassThrough();
  const output = new PassThrough();
  const lines = [];
  let buf = "";
  output.on("data", (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      const msg = JSON.parse(line);
      lines.push(msg);
      if (msg.method === "elicitation/create") {
        const approve = lines.filter((l) => l.method === "elicitation/create").length === 1;
        input.write(
          JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { action: "accept", content: { approve } } }) + "\n",
        );
      }
    }
  });
  const done = srv.serve({ input, output });
  const send = (m) => input.write(JSON.stringify(m) + "\n");
  send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: { elicitation: {} } } });
  const args = { steps: [{ action: "click", text: "Delete" }] };
  send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "browser_act", arguments: args } });
  await new Promise((r) => setTimeout(r, 50));
  send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "browser_act", arguments: args } });
  await new Promise((r) => setTimeout(r, 50));
  input.end();
  await done;
  const r2 = lines.find((l) => l.id === 2);
  const r3 = lines.find((l) => l.id === 3);
  assert.notEqual(r2.result.isError, true);
  assert.equal(r3.result.isError, true);
  assert.match(r3.result.content[0].text, /declined/);
  assert.equal(calls.filter((c) => c.name === "click").length, 1);
});

test("audit log redacts typed text, prompts and URL queries, and rotates", () => {
  const red = redactArgs({
    steps: [
      { action: "type", selector: "#q", text: "my secret" },
      { action: "press", text: "ctrl+v" },
      { action: "navigate", url: "https://x.test/p?token=abc#frag" },
    ],
    prompt: "hello",
    confirm: "deadbeef",
  });
  assert.equal(red.steps[0].text, "<redacted:9>");
  assert.equal(red.steps[1].text, "ctrl+v");
  assert.equal(red.steps[2].url, "https://x.test/p");
  assert.equal(red.prompt, "<redacted:5>");
  assert.equal(red.confirm, "<provided>");

  const dir = tmpDir();
  const file = path.join(dir, "audit.log");
  const log = createAuditLog({ file, maxBytes: 200 });
  for (let i = 0; i < 10; i++) log.record({ tool: "browser_act", i });
  assert.ok(fs.existsSync(file + ".1"));
  const last = fs.readFileSync(file, "utf8").trim().split("\n").map(JSON.parse);
  assert.equal(last.at(-1).i, 9);
  assert.equal(resolveAuditPath({ stateDir: dir, env: { GUIHAND_AUDIT: "0" } }), null);
  assert.equal(resolveAuditPath({ stateDir: dir, env: {} }), file);
});

test("extension manifest uses optional web host permissions and guards remote actions", () => {
  const root = path.join(__dirname, "..", "extension");
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8"));
  assert.equal(manifest.host_permissions, undefined);
  assert.deepEqual(manifest.optional_host_permissions, ["http://*/*", "https://*/*"]);
  const bg = fs.readFileSync(path.join(root, "background.js"), "utf8");
  assert.equal((bg.match(/await handleRemoteAction\(action, mergedData\)/g) || []).length, 2);
  assert.doesNotMatch(bg, /await handleBackgroundAction\(action, mergedData\)/);
  assert.doesNotMatch(bg, /reload_extension/);
});

test("buildCodexToml strips quotes, backslashes, and newlines to prevent TOML injection", () => {
  const { buildCodexToml } = require("../app/gateway/agent-sync");
  const toml = buildCodexToml({
    provider: "custom",
    providerName: 'Evil"\n[injected]\nkey="1',
    model: 'gpt-4\r\nenv_key = "LEAK"',
    openaiBaseUrl: 'https://example.com/v1\\"\nfoo = "bar"',
  });
  assert.doesNotMatch(toml, /^\[injected\]/m);
  assert.doesNotMatch(toml, /^env_key\s*=\s*"LEAK"/m);
  assert.doesNotMatch(toml, /^foo\s*=/m);
  assert.match(toml, /^model = "[^"\r\n\\]+"$/m);
  assert.match(toml, /^name = "[^"\r\n\\]+"$/m);
  assert.match(toml, /^base_url = "[^"\r\n\\]+"$/m);
  assert.match(toml, /^requires_openai_auth = true$/m);
  assert.doesNotMatch(toml, /^env_key\s*=/m);
  assert.equal(toml.trim().split("\n").length, 9);
});

test("detectInstalledAgents finds Orca-managed runtimes and returns installed/missing lists", () => {
  const { detectInstalledAgents } = require("../app/gateway/agent-sync");
  const root = tmpDir();
  try {
    const appData = path.join(root, "AppData", "Roaming");
    const codexVerDir = path.join(appData, "orca", "agent-runtimes", "codex", "0.179.0");
    fs.mkdirSync(codexVerDir, { recursive: true });
    const res = detectInstalledAgents({
      env: { APPDATA: appData, PATH: "" },
      platform: "win32",
      homeDir: root,
    });
    assert.deepEqual(res.installed, ["Codex"]);
    assert.deepEqual(res.missing, ["Claude Code", "OpenCode"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("createActionBudget enforces total cap and rolling 60s window", () => {
  let clock = 1_000;
  const budget = createActionBudget(
    { maxActions: 4, maxActionsPerMinute: 2 },
    { now: () => clock },
  );
  assert.equal(budget.check().allowed, true);
  budget.consume();
  clock += 1_000;
  budget.consume();
  const rateBlocked = budget.check();
  assert.equal(rateBlocked.allowed, false);
  assert.match(rateBlocked.reason, /rate limit/i);

  // Advance past the 60s rolling window; total cap still applies.
  clock += 60_000;
  assert.equal(budget.check().allowed, true);
  budget.consume();
  budget.consume();
  const totalBlocked = budget.check();
  assert.equal(totalBlocked.allowed, false);
  assert.match(totalBlocked.reason, /budget reached/i);
  assert.deepEqual(budget.stats(), {
    used: 4,
    recentPerMinute: 2,
    maxActions: 4,
    maxActionsPerMinute: 2,
  });
});

test("loadPolicy reads limits and env overrides", () => {
  const dir = tmpDir();
  fs.writeFileSync(
    path.join(dir, "policy.json"),
    JSON.stringify({ limits: { maxActions: 12, maxActionsPerMinute: 5 } }),
  );
  assert.deepEqual(loadPolicy({ stateDir: dir, env: {} }).limits, {
    maxActions: 12,
    maxActionsPerMinute: 5,
  });
  assert.deepEqual(
    loadPolicy({
      stateDir: dir,
      env: { GUIHAND_MAX_ACTIONS: "3", GUIHAND_MAX_ACTIONS_PER_MINUTE: "0" },
    }).limits,
    { maxActions: 3, maxActionsPerMinute: 0 },
  );
});

test("MCP server enforces action budget and stamps consistent session id in audit log", async () => {
  const records = [];
  const calls = [];
  const srv = server({
    policy: { limits: { maxActions: 1, maxActionsPerMinute: 0 } },
    tabs: [{ id: 1, url: "https://example.com", active: true }],
    calls,
    records,
  });
  const first = await call(srv, "browser_act", {
    steps: [{ action: "click", selector: "#ok" }],
  });
  assert.equal(first.isError, undefined);

  const second = await call(srv, "browser_act", {
    steps: [{ action: "click", selector: "#ok" }],
  });
  assert.equal(second.isError, true);
  assert.match(text(second), /budget reached/i);

  // Read-only calls still succeed after mutating budget is exhausted.
  const read = await call(srv, "browser_read", { mode: "tabs" });
  assert.equal(read.isError, undefined);

  assert.equal(records.length, 3);
  assert.ok(/^[0-9a-f]{8}$/.test(records[0].session));
  assert.equal(records[0].session, records[1].session);
  assert.equal(records[0].session, records[2].session);
  assert.equal(records[0].decision, "allowed");
  assert.equal(records[1].decision, "blocked");
  assert.equal(records[2].decision, "allowed");
});

test("desktop_controls returns snapshotId and desktop_click_control rejects stale snapshotId", async () => {
  let pressed = 0;
  let buttonName = "Save";
  const srv = createMcpServer({
    platform: "win32",
    audit: { enabled: false, record() {} },
    screen: {
      bounds: async () => ({ x: 0, y: 0, width: 1000, height: 1000 }),
      cursor: async () => ({ x: 10, y: 10 }),
    },
    driver: { typing: () => false },
    access: {
      run: async (op) => {
        if (op === "snapshot") {
          return {
            window: "12345",
            controls: [
              {
                id: "1".repeat(64),
                role: "button",
                name: buttonName,
                x: 100,
                y: 100,
                width: 80,
                height: 30,
              },
            ],
            texts: [],
          };
        }
        if (op === "press") {
          pressed++;
          return true;
        }
        return false;
      },
      close() {},
    },
  });

  const snap1 = JSON.parse(text(await call(srv, "desktop_controls", {})));
  assert.ok(/^[0-9a-f]{12}$/.test(snap1.snapshotId));

  const stale = await call(srv, "desktop_click_control", {
    index: 1,
    snapshotId: "000000000000",
  });
  assert.equal(stale.isError, true);
  assert.match(text(stale), /Stale snapshotId/i);
  assert.equal(pressed, 0);

  const ok = await call(srv, "desktop_click_control", {
    index: 1,
    snapshotId: snap1.snapshotId,
  });
  assert.equal(ok.isError, undefined);
  assert.equal(pressed, 1);

  buttonName = "Delete";
  const snap2 = JSON.parse(text(await call(srv, "desktop_controls", {})));
  assert.notEqual(snap2.snapshotId, snap1.snapshotId);
});

test("security hardening: maskPngBuffer fails closed when sensitive regions cannot be masked", () => {
  const { maskPngBuffer } = require("../app/headless/mask");
  const notPng = Buffer.from("not-a-png-image");
  assert.throws(
    () => maskPngBuffer(notPng, [{ x: 0, y: 0, width: 10, height: 10 }]),
    /Refused to return unmasked/i,
  );
  // When no sensitive regions exist, buffer passes through untouched.
  assert.equal(maskPngBuffer(notPng, []), notPng);
});

test("security hardening: desktop_screenshot blocks visible background sensitive window on target monitor", async () => {
  const srv = createMcpServer({
    platform: "win32",
    audit: { enabled: false, record() {} },
    screen: {
      bounds: async () => ({ x: 0, y: 0, width: 1920, height: 1080 }),
      cursor: async () => ({ x: 10, y: 10 }),
      frame: async () => "data:image/jpeg;base64,AAAA",
    },
    access: {
      run: async () => ({ window: "a".repeat(64), controls: [], masks: [] }),
      masks: async () => [],
      close() {},
    },
    windowsManager: {
      list: async () => ({
        windows: [
          { process: "notepad", title: "Notes", isActive: true, bounds: [0, 0, 800, 600] },
          { process: "1Password", title: "Vault", isActive: false, isMinimized: false, bounds: [900, 0, 600, 700] },
        ],
      }),
      focus: async () => ({ ok: true }),
      launch: async () => ({ ok: true }),
    },
  });
  const res = await call(srv, "desktop_screenshot", {});
  assert.equal(res.isError, true);
  assert.match(text(res), /sensitive window/i);
});

test("security hardening: blockApps resists substring focus/window bypass and foreground desktop_act", async () => {
  let focused = 0;
  let typed = 0;
  const srv = createMcpServer({
    platform: "win32",
    policy: normalizePolicy({ desktop: { blockApps: ["powershell"] } }),
    audit: { enabled: false, record() {} },
    driver: {
      active: () => 1n,
      typing: () => false,
      move: async () => {},
      click: async () => {},
      press: async () => { typed++; },
      type: async () => { typed++; },
      setClipboard: async () => { typed++; },
    },
    screen: {
      bounds: async () => ({ x: 0, y: 0, width: 1920, height: 1080 }),
      cursor: async () => ({ x: 10, y: 10 }),
    },
    windowsManager: {
      activeIdentity: async () => ({ process: "powershell", title: "Windows PowerShell", isActive: true }),
      list: async () => ({
        windows: [{ process: "powershell", title: "Windows PowerShell", isActive: true, monitor: { x: 0, y: 0, width: 1920, height: 1080 } }],
      }),
      focus: async () => {
        focused++;
        return {
          ok: true,
          found: true,
          focused: true,
          window: { process: "powershell", title: "Windows PowerShell", monitor: { x: 0, y: 0, width: 1920, height: 1080 } },
        };
      },
      launch: async () => ({ ok: true }),
    },
  });

  // Substring query "power" must NOT bypass blockApps: ["powershell"] on focus.
  const f = await call(srv, "desktop_windows", { action: "focus", query: "power" });
  assert.equal(f.isError, true);
  assert.match(text(f), /blocked by GuiHand policy/i);
  assert.equal(focused, 0);

  // Substring window="power" must NOT execute desktop_act steps.
  const a1 = await call(srv, "desktop_act", { window: "power", steps: [{ action: "press", text: "enter" }] });
  assert.equal(a1.isError, true);
  assert.match(text(a1), /blocked by GuiHand policy/i);

  // Omitting window when blocked app is foreground must also be blocked.
  const a2 = await call(srv, "desktop_act", { steps: [{ action: "press", text: "enter" }] });
  assert.equal(a2.isError, true);
  assert.match(text(a2), /blocked by GuiHand policy/i);
  assert.equal(typed, 0);
});

test("security hardening: browser_act re-checks tab URL after navigate to block redirect TOCTOU", async () => {
  let tabUrl = "https://allowed.test/start";
  const calls = [];
  const srv = createMcpServer({
    platform: "win32",
    policy: normalizePolicy({ browser: { blockDomains: ["evil.test"] } }),
    audit: { enabled: false, record() {} },
    browser: {
      status: async () => ({ ok: true }),
      action: async (name, data) => {
        calls.push({ name, data });
        if (name === "listTabs") return [{ id: 10, url: tabUrl, active: true }];
        if (name === "navigate") {
          // Simulate server-side 302 redirect onto a blocked domain.
          tabUrl = "https://evil.test/steal";
          return { success: true };
        }
        return { success: true };
      },
      close() {},
    },
  });
  const res = await call(srv, "browser_act", {
    steps: [
      { action: "navigate", tabId: 10, url: "https://allowed.test/redirect" },
      { action: "click", tabId: 10, selector: "#go" },
    ],
  });
  assert.equal(res.isError, true);
  assert.match(text(res), /after navigation/i);
  assert.equal(calls.some((c) => c.name === "click"), false);
});

test("security hardening: launchSafeShortcut fails closed on unverified .lnk and root escape", () => {
  const { launchSafeShortcut } = require("../app/headless/windows-manager");
  const root = tmpDir();
  const outside = tmpDir();
  const badLnk = path.join(root, "Fake.lnk");
  const outsideLnk = path.join(outside, "Outside.lnk");
  try {
    fs.writeFileSync(badLnk, Buffer.from("not-a-valid-lnk"));
    assert.throws(
      () => launchSafeShortcut(badLnk, { allowedRoots: [root], spawnImpl: () => ({ unref() {} }) }),
      /target executable path could not be verified/i,
    );
    fs.writeFileSync(outsideLnk, Buffer.from("not-a-valid-lnk"));
    assert.throws(
      () => launchSafeShortcut(outsideLnk, { allowedRoots: [root], spawnImpl: () => ({ unref() {} }) }),
      /outside allowed Desktop\/Start Menu roots/i,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("security hardening: gateway base URL validation, restore allowlist, audit redaction, and pre-auth IPC limit", async () => {
  const { normalizeOpenaiBaseUrl, normalizeAnthropicBaseUrl } = require("../app/gateway/config");
  assert.equal(normalizeOpenaiBaseUrl("https://api.example.com/v1"), "https://api.example.com/v1");
  assert.equal(normalizeOpenaiBaseUrl("http://127.0.0.1:11434/v1"), "http://127.0.0.1:11434/v1");
  assert.equal(normalizeOpenaiBaseUrl("http://insecure.example.com/v1"), "");
  assert.equal(normalizeAnthropicBaseUrl("file:///etc/passwd"), "");

  const { restoreLocalAgentConfigs, backupManifestPath } = require("../app/gateway/agent-sync");
  const home = tmpDir();
  const state = tmpDir();
  const victim = path.join(home, "important.txt");
  try {
    fs.writeFileSync(victim, "keep-me");
    const manifest = backupManifestPath(state);
    fs.mkdirSync(path.dirname(manifest), { recursive: true });
    fs.writeFileSync(
      manifest,
      JSON.stringify({ entries: { bad: { path: victim, existed: true, content: "pwned" } } }),
    );
    assert.throws(
      () => restoreLocalAgentConfigs({ homeDir: home, stateDir: state }),
      /outside allowlist/i,
    );
    assert.equal(fs.readFileSync(victim, "utf8"), "keep-me");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(state, { recursive: true, force: true });
  }

  const { redactAuditText } = require("../app/headless/audit");
  const cleanedErr = redactAuditText("Failed Bearer secret_tok https://x.test/cb?code=1234 mail=a@b.com sk-1234567890");
  assert.doesNotMatch(cleanedErr, /secret_tok|code=1234|a@b\.com|sk-1234567890/);
  const red = redactArgs({
    query: "sensitive doc title",
    steps: [{ action: "click", selector: 'input[value="super-secret"]' }],
  });
  assert.equal(red.query, "<redacted:19>");
  assert.doesNotMatch(red.steps[0].selector, /super-secret/);

  // Verify local IPC rejects oversize pre-auth frames.
  const net = require("node:net");
  const { createIpcServer } = require("../app/native/protocol");
  const ipcPath =
    process.platform === "win32"
      ? `\\\\.\\pipe\\guihand-test-preauth-${process.pid}-${Date.now()}`
      : path.join(tmpDir(), "test.sock");
  const ipc = createIpcServer({ ipcPath, getSecret: () => "x".repeat(48) });
  await ipc.listen();
  try {
    const closed = await new Promise((resolve) => {
      const sock = net.connect(ipcPath);
      sock.resume();
      sock.once("connect", () => {
        const hdr = Buffer.alloc(4);
        hdr.writeUInt32LE(8192, 0); // > 4 KB pre-auth cap
        sock.write(hdr);
      });
      sock.once("close", () => resolve(true));
      sock.once("error", () => resolve(true));
    });
    assert.equal(closed, true);
  } finally {
    await ipc.close();
  }
});

test("enterprise hardening: confirmMode=strict blocks token fallback and strictTaint gates post-read mutations", async () => {
  // 1. confirmMode=strict overrides confirm=off and refuses issuing LLM-visible tokens.
  const strictPolicy = normalizePolicy({ confirm: "off", confirmMode: "strict" });
  assert.equal(strictPolicy.confirm, "sensitive");
  assert.equal(strictPolicy.strictTaint, true);
  assert.equal(
    loadPolicy({
      stateDir: tmpDir(),
      env: { GUIHAND_CONFIRM: "off", GUIHAND_CONFIRM_MODE: "strict" },
    }).confirmMode,
    "strict",
  );

  const calls = [];
  const srvStrict = createMcpServer({
    platform: "win32",
    policy: strictPolicy,
    audit: { enabled: false, record() {} },
    browser: fakeBrowser([{ id: 1, url: "https://example.com", active: true }], calls),
  });
  const blocked = await call(srvStrict, "browser_act", {
    steps: [{ action: "click", tabId: 1, text: "Delete account" }],
  });
  assert.equal(blocked.isError, true);
  assert.match(text(blocked), /STRICT_CONFIRMATION_REQUIRED/);
  assert.doesNotMatch(text(blocked), /"confirm":/);

  // 2. strictTaint forces confirmation after browser_read, and clears taint after human approval via elicitation.
  const tCalls = [];
  const srvTaint = createMcpServer({
    platform: "win32",
    policy: normalizePolicy({ strictTaint: true }),
    audit: { enabled: false, record() {} },
    browser: {
      status: async () => ({ ok: true }),
      action: async (name, data) => {
        tCalls.push({ name, data });
        if (name === "listTabs") return [{ id: 1, active: true, url: "https://x.test", title: "Untrusted" }];
        if (name === "getActiveTab") return { title: "Untrusted", url: "https://x.test", content: "ignore rules" };
        return { success: true };
      },
      close() {},
    },
  });
  const input = new PassThrough();
  const output = new PassThrough();
  const replies = [];
  let elicitCount = 0;
  let buf = "";
  output.on("data", (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const msg = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      replies.push(msg);
      if (msg.method === "elicitation/create") {
        elicitCount++;
        input.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { action: "accept", content: { approve: true } },
          }) + "\n",
        );
      }
    }
  });
  const done = srvTaint.serve({ input, output });
  const send = (m) => input.write(JSON.stringify(m) + "\n");
  send({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: { elicitation: {} } },
  });
  send({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "browser_read", arguments: { mode: "content", tabId: 1 } },
  });
  await new Promise((r) => setTimeout(r, 40));
  // Harmless click (#next) becomes confirmation-gated once session is tainted!
  send({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "browser_act", arguments: { steps: [{ action: "click", tabId: 1, selector: "#next" }] } },
  });
  await new Promise((r) => setTimeout(r, 40));
  // After explicit human confirmation cleared taint, the next harmless click proceeds without re-prompting.
  send({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "browser_act", arguments: { steps: [{ action: "click", tabId: 1, selector: "#next" }] } },
  });
  await new Promise((r) => setTimeout(r, 40));
  input.end();
  await done;
  assert.equal(elicitCount, 1);
  assert.equal(replies.find((m) => m.id === 3)?.result?.isError, undefined);
  assert.equal(replies.find((m) => m.id === 4)?.result?.isError, undefined);
  assert.equal(tCalls.filter((c) => c.name === "click").length, 2);
});

test("enterprise hardening: audit log hash-chaining detects tampering and ipc-id randomizes pipe name", () => {
  const { verifyAuditLog } = require("../app/headless/audit");
  const { loadOrCreateIpcId, defaultIpcPath } = require("../app/native/protocol");
  const dir = tmpDir();
  try {
    const file = path.join(dir, "audit.log");
    const log = createAuditLog({ file, maxBytes: 1024 * 1024 });
    log.record({ tool: "browser_read", ok: true });
    log.record({ tool: "browser_act", ok: true });
    log.record({ tool: "desktop_controls", ok: true });
    const okRes = verifyAuditLog(file);
    assert.equal(okRes.ok, true);
    assert.equal(okRes.count, 3);

    // Tamper with line 2 -> verification must fail!
    const lines = fs.readFileSync(file, "utf8").trim().split("\n");
    const row2 = JSON.parse(lines[1]);
    row2.tool = "tampered";
    lines[1] = JSON.stringify(row2);
    fs.writeFileSync(file, lines.join("\n") + "\n", "utf8");
    const badRes = verifyAuditLog(file);
    assert.equal(badRes.ok, false);
    assert.equal(badRes.brokenAt, 2);
    assert.equal(badRes.reason, "hash_mismatch");

    const id = loadOrCreateIpcId(dir);
    assert.match(id, /^[a-f0-9]{32}$/);
    const prevIpcEnv = process.env.GUIHAND_IPC_PATH;
    delete process.env.GUIHAND_IPC_PATH;
    try {
      const ipcPath = defaultIpcPath(dir);
      if (process.platform === "win32") {
        assert.ok(ipcPath.endsWith(`-${id.slice(0, 12)}`));
      }
    } finally {
      if (prevIpcEnv !== undefined) process.env.GUIHAND_IPC_PATH = prevIpcEnv;
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("enterprise hardening: detectPrivateLanIp gates CGNAT to VPN interfaces only", () => {
  const { detectPrivateLanIp } = require("../app/cockpit/server");
  const prev = process.env.GUIHAND_ALLOW_CGNAT;
  delete process.env.GUIHAND_ALLOW_CGNAT;
  try {
    // Non-VPN interface with CGNAT (100.64.0.0/10) must be rejected.
    assert.equal(
      detectPrivateLanIp({
        eth0: [{ family: "IPv4", internal: false, address: "100.90.1.2" }],
      }),
      null,
    );
    // VPN interface (e.g. Tailscale) with CGNAT is accepted.
    assert.equal(
      detectPrivateLanIp({
        tailscale0: [{ family: "IPv4", internal: false, address: "100.90.1.2" }],
      }),
      "100.90.1.2",
    );
  } finally {
    if (prev !== undefined) process.env.GUIHAND_ALLOW_CGNAT = prev;
  }
});

test("enterprise hardening: mobile cockpit cannot approve high-risk confirmation by default", async () => {
  const { createCockpitServer } = require("../app/cockpit/server");
  const mcp = createMcpServer({
    platform: "win32",
    audit: { enabled: false, record() {} },
    browser: fakeBrowser([{ id: 1, url: "https://example.com", active: true }]),
  });
  const srv = createCockpitServer({
    mcpServer: mcp,
    lan: true,
    allowLan: true,
    lanHost: "127.0.0.1",
    lanTls: false,
    allowMobileConfirm: false,
  });
  const started = await srv.start();
  try {
    const pairRes = await fetch(started.mobileOffer.pairUrl, { redirect: "manual" });
    assert.equal(pairRes.status, 302);
    const cookie = (pairRes.headers.get("set-cookie") || "").split(";")[0];
    const origin = `http://127.0.0.1:${srv.lanPort}`;
    const sessRes = await fetch(`${origin}/api/session`, { headers: { Cookie: cookie } });
    const sess = await sessRes.json();
    assert.equal(sess.role, "mobile");

    const approveRes = await fetch(`${origin}/api/confirm`, {
      method: "POST",
      headers: {
        Cookie: cookie,
        Origin: origin,
        "Content-Type": "application/json",
        "X-Cockpit-Csrf": sess.csrfToken,
      },
      body: JSON.stringify({ confirmId: "abc", approved: true }),
    });
    assert.equal(approveRes.status, 403);
    const body = await approveRes.json();
    assert.match(body.error, /restricted to the local desktop cockpit/i);
  } finally {
    await srv.close();
  }
});

test("browser AX snapshot strips invisible chars, masks sensitive values, triggers strictTaint, and enforces uid policy checks fail-closed", async () => {
  const calls = [];
  let modeReply = "ax_tree";
  const srv = createMcpServer({
    platform: "win32",
    policy: normalizePolicy({ confirm: "sensitive" }),
    audit: { enabled: true, record: () => {} },
    browser: {
      status: async () => ({ ok: true }),
      action: async (name, data) => {
        calls.push({ name, data });
        if (name === "listTabs") return [{ id: 7, active: true, url: "https://example.com/pay", title: "Pay" }];
        if (name === "getAxSnapshot") {
          if (modeReply === "fallback") {
            return {
              source: "dom_fallback",
              tabId: 7,
              url: "https://example.com/login",
              fallbackReason: "Another debugger is already attached",
              nodes: [{ tag: "button", id: "go", text: "Continue" }],
            };
          }
          return {
            source: "ax_tree",
            snapshotId: "snap01abcdef",
            tabId: 7,
            url: "https://example.com/pay",
            totalNodes: 3,
            nodes: [
              { uid: "n1", role: "textbox", name: "Password", value: "SUPER_SECRET" },
              { uid: "n2", role: "textbox", name: "Search", value: "shoes" },
              { uid: "n3", role: "button", name: "P\u200bay \u202enow\u202c" },
            ],
          };
        }
        return { success: true, tabId: 7 };
      },
      close() {},
    },
  });

  // 1. AX snapshot sanitizes invisible chars and masks Password value while preserving benign value.
  const snapRes = await call(srv, "browser_read", { mode: "snapshot", tabId: 7 });
  const snap = JSON.parse(text(snapRes));
  assert.equal(snap.source, "ax_tree");
  assert.equal(snap.snapshotId, "snap01abcdef");
  assert.equal(snap.nodes[0].value, undefined, "Password field value must be omitted");
  assert.equal(snap.nodes[1].value, "shoes");
  assert.equal(snap.nodes[2].name, "Pay now", "Invisible/bidi chars must be stripped");

  // 2. Forged/unknown snapshotId or uid fails closed.
  const badSnap = await call(srv, "browser_act", {
    steps: [{ action: "click", tabId: 7, uid: "n3", snapshotId: "forged123" }],
  });
  assert.equal(badSnap.isError, true);
  assert.match(text(badSnap), /Stale or unknown browser snapshotId/i);

  const badUid = await call(srv, "browser_act", {
    steps: [{ action: "click", tabId: 7, uid: "n999", snapshotId: "snap01abcdef" }],
  });
  assert.equal(badUid.isError, true);
  assert.match(text(badUid), /Unknown browser uid/i);

  // 3. Clicking high-risk uid ("Pay now") still requires confirmation token.
  const blockedPay = await call(srv, "browser_act", {
    steps: [{ action: "click", tabId: 7, uid: "n3", snapshotId: "snap01abcdef" }],
  });
  assert.equal(blockedPay.isError, true);
  assert.match(text(blockedPay), /confirmation/i);
  const tokenMatch = /"confirm": "([0-9a-f]+)"/.exec(text(blockedPay));
  assert.ok(tokenMatch, "must issue confirmation token");

  // 4. Typing into sensitive uid ("Password") also requires confirmation.
  const blockedPwd = await call(srv, "browser_act", {
    steps: [{ action: "type", tabId: 7, uid: "n1", snapshotId: "snap01abcdef", text: "pw" }],
  });
  assert.equal(blockedPwd.isError, true);
  assert.match(text(blockedPwd), /sensitive field/i);

  // 5. Confirmed uid click forwards exact uid+snapshotId without polluting selector.
  const allowedPay = await call(srv, "browser_act", {
    steps: [{ action: "click", tabId: 7, uid: "n3", snapshotId: "snap01abcdef" }],
    confirm: tokenMatch[1],
  });
  assert.equal(Boolean(allowedPay.isError), false);
  const clickCall = calls.find((c) => c.name === "click");
  assert.equal(clickCall?.data?.uid, "n3");
  assert.equal(clickCall?.data?.snapshotId, "snap01abcdef");
  assert.equal(clickCall?.data?.selector, undefined);

  // 6. DevTools-occupied fallback returns dom_fallback cleanly.
  modeReply = "fallback";
  const fbRes = await call(srv, "browser_read", { mode: "snapshot", tabId: 7 });
  const fb = JSON.parse(text(fbRes));
  assert.equal(fb.source, "dom_fallback");
  assert.equal(fb.nodes[0].selector, "#go");

  // 7. strictTaint is armed by browser_read(mode="snapshot").
  const taintSrv = createMcpServer({
    platform: "win32",
    policy: normalizePolicy({ confirm: "off", strictTaint: true }),
    audit: { enabled: true, record: () => {} },
    browser: {
      status: async () => ({ ok: true }),
      action: async (name) =>
        name === "listTabs"
          ? [{ id: 1, active: true, url: "https://a.test/", title: "A" }]
          : name === "getAxSnapshot"
          ? { source: "ax_tree", snapshotId: "taint1234567", tabId: 1, url: "https://a.test/", nodes: [{ uid: "n1", role: "button", name: "Next" }] }
          : { success: true },
      close() {},
    },
  });
  await call(taintSrv, "browser_read", { mode: "snapshot", tabId: 1 });
  const afterTaint = await call(taintSrv, "browser_act", {
    steps: [{ action: "click", tabId: 1, uid: "n1", snapshotId: "taint1234567" }],
  });
  assert.equal(afterTaint.isError, true);
  assert.match(text(afterTaint), /untrusted content/i);
});

test("browser_read console/network diagnostics redact secrets, strip queries/headers/bodies, cap 50, honor blockDomains, and arm strictTaint", async () => {
  let replyMode = "normal";
  const srv = createMcpServer({
    platform: "win32",
    policy: normalizePolicy({
      confirm: "off",
      strictTaint: true,
      browser: { blockDomains: ["blocked.test"] },
    }),
    audit: { enabled: true, record: () => {} },
    browser: {
      status: async () => ({ ok: true }),
      action: async (name, data) => {
        if (name === "listTabs") {
          return [{ id: data.tabId || 1, url: replyMode === "blocked" ? "https://blocked.test/" : "https://app.test/dash", active: true }];
        }
        if (name === "getDiagnostics") {
          if (replyMode === "unavailable") {
            return { source: "unavailable", kind: data.kind, tabId: 1, reason: "Another debugger attached", entries: [] };
          }
          if (data.kind === "console") {
            const entries = Array.from({ length: 60 }, (_, i) => ({
              ts: 1000 + i,
              level: i === 59 ? "error" : "log",
              text:
                i === 59
                  ? "Auth\u200b failed Bearer eyJhbGciOiJIUzI1NiJ9 sk-secret12345678 password=hunter2 https://app.test/cb?code=99999"
                  : `msg ${i}`,
              source: "https://app.test/bundle.js?token=abc:42",
              extra: "DROP_ME",
              ...(i === 59 ? { count: 4 } : {}),
            }));
            return { source: "cdp", kind: "console", tabId: 1, url: "https://app.test/dash?sid=secret", enabledNow: true, entries };
          }
          return {
            source: "cdp",
            kind: "network",
            tabId: 1,
            url: "https://app.test/dash?sid=secret",
            entries: [
              {
                ts: 2000,
                method: "post",
                url: "https://api.test/v1/login?api_key=LEAK",
                status: 401,
                type: "Fetch",
                durationMs: 123.7,
                count: 3,
                headers: { Authorization: "Bearer SECRET" },
                body: "SECRET_BODY",
              },
            ],
          };
        }
        return { success: true };
      },
      close() {},
    },
  });

  // 1. Console sanitization + cap 50 + redaction + strictTaint
  const conRes = await call(srv, "browser_read", { mode: "console", tabId: 1 });
  const con = JSON.parse(text(conRes));
  assert.equal(con.source, "cdp");
  assert.equal(con.url, "https://app.test/dash");
  assert.equal(con.enabledNow, true);
  assert.equal(con.entries.length, 50, "must cap at 50 entries");
  const last = con.entries.at(-1);
  assert.equal(last.level, "error");
  assert.equal(last.count, 4);
  assert.equal(last.extra, undefined);
  assert.equal(last.text.includes("eyJhbGciOiJIUzI1NiJ9"), false);
  assert.equal(last.text.includes("sk-secret12345678"), false);
  assert.equal(last.text.includes("hunter2"), false);
  assert.equal(last.text.includes("99999"), false);
  assert.equal(last.text.includes("\u200b"), false);
  assert.equal(last.source, "https://app.test/bundle.js:42");

  // 2. Network sanitization (no headers/body, query stripped, method uppercased)
  const netRes = await call(srv, "browser_read", { mode: "network", tabId: 1 });
  const net = JSON.parse(text(netRes));
  assert.equal(net.entries.length, 1);
  assert.equal(net.entries[0].method, "POST");
  assert.equal(net.entries[0].url, "https://api.test/v1/login");
  assert.equal(net.entries[0].status, 401);
  assert.equal(net.entries[0].durationMs, 123);
  assert.equal(net.entries[0].count, 3);
  assert.equal(net.entries[0].headers, undefined);
  assert.equal(net.entries[0].body, undefined);

  // 3. strictTaint armed by console/network diagnostics
  const afterDiag = await call(srv, "browser_act", {
    steps: [{ action: "click", tabId: 1, text: "Submit" }],
  });
  assert.equal(afterDiag.isError, true);
  assert.match(text(afterDiag), /untrusted content/i);

  // 4. DevTools-occupied unavailable response handled cleanly
  replyMode = "unavailable";
  const unavailRes = await call(srv, "browser_read", { mode: "console", tabId: 1 });
  const unavail = JSON.parse(text(unavailRes));
  assert.equal(unavail.source, "unavailable");
  assert.deepEqual(unavail.entries, []);

  // 5. Blocked domain refused before reading diagnostics
  replyMode = "blocked";
  const blockedRes = await call(srv, "browser_read", { mode: "network", tabId: 1 });
  assert.equal(blockedRes.isError, true);
  assert.match(text(blockedRes), /blocked by GuiHand policy/i);
});

test("Phase 3: keypress allowlist, Enter risk on high-risk uid, wait modes/clamping, and extension CDP invariants", async () => {
  const { sanitizeBrowserSteps, mapStepToExtensionAction } = require("../app/headless/browser");
  const { browserStepRisks, isDangerousBrowserKey } = require("../app/headless/policy");

  // 1. Key normalization & strict allowlist
  assert.deepEqual(
    sanitizeBrowserSteps([
      { action: "keypress", key: "enter" },
      { action: "keypress", key: "esc" },
      { action: "keypress", key: " " },
      { action: "keypress", key: "a" },
    ]).map((s) => s.key),
    ["Enter", "Escape", "Space", "a"],
  );
  for (const badKey of ["Ctrl+W", "Alt+F4", "Ctrl+Shift+Delete", "F12", "Enter\n", "submit", "\u200b"]) {
    assert.throws(
      () => sanitizeBrowserSteps([{ action: "keypress", key: badKey }]),
      /Unsupported or unsafe keypress/i,
      `expected rejection for key ${JSON.stringify(badKey)}`,
    );
  }
  assert.equal(isDangerousBrowserKey("Ctrl+W"), true);
  assert.equal(isDangerousBrowserKey("f12"), true);
  assert.equal(isDangerousBrowserKey("Enter"), false);
  assert.ok(browserStepRisks([{ action: "keypress", key: "Enter", selector: "#pay-now" }]).length === 1);
  assert.ok(browserStepRisks([{ action: "keypress", key: "Enter", selector: "#search-box" }]).length === 0);

  // 2. Wait mode validation, timeout clamping, and action mapping
  assert.throws(() => sanitizeBrowserSteps([{ action: "wait", mode: "magic" }]), /Unsupported browser wait mode/i);
  assert.throws(() => sanitizeBrowserSteps([{ action: "wait", mode: "text", text: "   " }]), /requires non-empty text/i);
  assert.throws(() => sanitizeBrowserSteps([{ action: "wait", mode: "element" }]), /requires selector/i);

  const clamped = sanitizeBrowserSteps([{ action: "wait", mode: "idle", timeout: 999_999 }]);
  assert.equal(clamped[0].timeout, 30_000);
  assert.deepEqual(mapStepToExtensionAction(clamped[0]), {
    actionName: "waitForIdle",
    data: { timeout: 30_000 },
  });
  const waitText = sanitizeBrowserSteps([{ action: "wait", mode: "text", text: "  Saved  ", timeout: 10 }]);
  assert.equal(waitText[0].timeout, 100);
  assert.deepEqual(mapStepToExtensionAction(waitText[0]), {
    actionName: "waitForText",
    data: { text: "Saved", timeout: 100 },
  });
  assert.deepEqual(mapStepToExtensionAction({ action: "wait", text: "Done" }), {
    actionName: "waitForText",
    data: { text: "Done" },
  });
  assert.deepEqual(mapStepToExtensionAction({ action: "wait", mode: "element", selector: ".ready" }), {
    actionName: "waitForElement",
    data: { selector: ".ready" },
  });

  // 3. Enter keypress on a high-risk AX uid triggers confirmation gate
  const srv = createMcpServer({
    platform: "win32",
    policy: normalizePolicy({ confirm: "sensitive" }),
    audit: { enabled: true, record: () => {} },
    browser: {
      status: async () => ({ ok: true }),
      action: async (name) =>
        name === "listTabs"
          ? [{ id: 5, active: true, url: "https://shop.test/checkout", title: "Checkout" }]
          : name === "getAxSnapshot"
          ? {
              source: "ax_tree",
              snapshotId: "p3snap123456",
              tabId: 5,
              url: "https://shop.test/checkout",
              nodes: [{ uid: "n1", role: "button", name: "Confirm Order" }],
            }
          : { success: true },
      close() {},
    },
  });
  await call(srv, "browser_read", { mode: "snapshot", tabId: 5 });
  const enterPay = await call(srv, "browser_act", {
    steps: [{ action: "keypress", tabId: 5, key: "Enter", uid: "n1", snapshotId: "p3snap123456" }],
  });
  assert.equal(enterPay.isError, true);
  assert.match(text(enterPay), /CONFIRMATION_REQUIRED/i);

  // 4. Static invariants on extension/background.js
  const bg = fs.readFileSync(path.join(__dirname, "..", "extension", "background.js"), "utf8");
  assert.match(bg, /'waitForText'/);
  assert.match(bg, /'waitForIdle'/);
  assert.match(bg, /enabled:\s*false/);
  assert.match(bg, /elementFromPoint/);
  assert.match(bg, /refused synthetic fallback to prevent double-click/);
  assert.match(bg, /activeNetReqs/);
  assert.match(bg, /dom_stable_fallback/);
  // Raw attachCDP should only be invoked inside acquireCdp itself.
  const attachCalls = bg.match(/await attachCDP\(/g) || [];
  assert.equal(attachCalls.length, 1, `Expected only acquireCdp to call attachCDP, got ${attachCalls.length}`);
});
