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
  assert.match(checkUrl(p, "https://pay.example.com/c").confirm, /pay\.example\.com/);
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
  assert.equal(toml.trim().split("\n").length, 9);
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
