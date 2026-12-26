const test = require("node:test");
const assert = require("node:assert/strict");
const { PassThrough } = require("node:stream");
const {
  createMcpServer,
  parseDataUrl,
  MCP_INSTRUCTIONS,
} = require("../app/headless/mcp");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const { createBrowserBridge } = require("../app/headless/browser");
const { createBridgeServer } = require("../app/headless/bridge-server");
const {
  redactWindowTitle,
  scanShortcuts,
  createWindowsManager,
} = require("../app/headless/windows-manager");
const {
  resolveGatewayConfig,
  normalizeAnthropicBaseUrl,
} = require("../app/gateway/config");
const { runGatewayChat } = require("../app/gateway/client");

const JPEG_B64 = Buffer.from("fake-jpeg-bytes").toString("base64");
const PNG_B64 = Buffer.from("fake-png-bytes").toString("base64");
const WIN_HASH = "a".repeat(64);
// Deterministic pairing token so tests never touch ~/.guihand/bridge-token.
const TEST_BRIDGE_TOKEN = "test_bridge_token_" + "x".repeat(32);
process.env.GUIHAND_BRIDGE_TOKEN = TEST_BRIDGE_TOKEN;
// Tests must never reach a real Chrome via the native host or touch the OS keychain.
process.env.GUIHAND_TRANSPORT = "ws";
process.env.GUIHAND_KEYCHAIN = "0";
// Never read the user's real policy or write to the real audit log from tests.
process.env.GUIHAND_AUDIT = "0";
process.env.GUIHAND_POLICY = path.join(os.tmpdir(), "guihand-test-no-policy.json");
process.env.GUIHAND_EXTENSION_IDS = "a".repeat(32);
const TEST_EXT_ORIGIN = "chrome-extension://" + "a".repeat(32);
const http = require("node:http");

function rawHttp(port, { method = "GET", path: p = "/", headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, method, path: p, headers },
      (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function sampleControls() {
  return {
    window: WIN_HASH,
    controls: [
      {
        id: "1".repeat(64),
        role: "button",
        name: "Save",
        x: 900,
        y: 500,
        width: 120,
        height: 80,
      },
      {
        id: "2".repeat(64),
        role: "link",
        name: "Learn more",
        x: 192,
        y: 108,
        width: 192,
        height: 54,
      },
      {
        id: "3".repeat(64),
        role: "button",
        name: "Duplicate",
        x: 100,
        y: 100,
        width: 80,
        height: 40,
      },
      {
        id: "4".repeat(64),
        role: "button",
        name: "Duplicate",
        x: 300,
        y: 100,
        width: 80,
        height: 40,
      },
      {
        // Sensitive token label must be stripped by controlMap/cleanName.
        id: "5".repeat(64),
        role: "button",
        name: "sk-live-secret-key-value",
        x: 400,
        y: 400,
        width: 80,
        height: 40,
      },
    ],
  };
}

function fakeDesktop({
  bounds = { x: 0, y: 0, width: 1920, height: 1080 },
  start = { x: 960, y: 540 },
  typing = false,
  activeWindow = 1001n,
  snapshot = sampleControls(),
  matches = true,
  press = true,
  onFrame,
  onCrop,
} = {}) {
  const log = [];
  const state = {
    pointer: { ...start },
    typing,
    activeWindow,
    drift: null,
    snapshot,
    matches,
    press,
    closed: false,
  };
  const driver = {
    active: () => state.activeWindow,
    typing: () => state.typing,
    move: async (p) => {
      log.push(["move", p.x, p.y]);
      state.pointer = { ...p };
    },
    click: async (p, button, count) =>
      log.push(["click", p.x, p.y, button, count]),
    scroll: async (dy) => log.push(["scroll", dy]),
    press: async (text) => log.push(["press", text]),
    type: async (text) => log.push(["type", text]),
  };
  const screen = {
    bounds: async () => bounds,
    cursor: async () => state.drift?.(state.pointer) ?? state.pointer,
    frame: async (signal) => {
      if (onFrame) return onFrame(signal);
      return "data:image/jpeg;base64," + JPEG_B64;
    },
    crop: async (region, signal) => {
      log.push(["crop", region]);
      if (onCrop) return onCrop(region, signal);
      return "data:image/png;base64," + PNG_B64;
    },
  };
  const access = {
    close: () => {
      state.closed = true;
    },
    run: async (method, target) => {
      log.push(["access", method, target?.control?.name ?? null]);
      if (method === "snapshot")
        return typeof state.snapshot === "function"
          ? state.snapshot()
          : state.snapshot;
      if (method === "matches")
        return typeof state.matches === "function"
          ? state.matches(target)
          : state.matches;
      if (method === "press") {
        if (target?.check && !(await target.check())) return false;
        return typeof state.press === "function"
          ? state.press(target)
          : state.press;
      }
      return null;
    },
  };
  return { log, state, driver, screen, access };
}

test("initialize, ping, notifications and tools/list follow MCP JSON-RPC 2.0", async () => {
  const server = createMcpServer({
    platform: "win32",
    version: "0.9.1",
    delay: async () => {},
  });

  const init = await server.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-03-26" },
  });
  assert.equal(init.result.protocolVersion, "2025-03-26");
  assert.deepEqual(init.result.capabilities, { tools: {} });
  assert.deepEqual(init.result.serverInfo, {
    name: "guihand",
    version: "0.9.1",
  });
  assert.equal(init.result.instructions, MCP_INSTRUCTIONS);

  const notif = await server.handleMessage({
    jsonrpc: "2.0",
    method: "notifications/initialized",
  });
  assert.equal(notif, null);

  const ping = await server.handleMessage({
    jsonrpc: "2.0",
    id: 2,
    method: "ping",
  });
  assert.deepEqual(ping.result, {});

  const listed = await server.handleMessage({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/list",
  });
  assert.deepEqual(
    listed.result.tools.map((t) => t.name),
    [
      "desktop_controls",
      "desktop_windows",
      "desktop_screenshot",
      "desktop_status",
      "browser_status",
      "browser_read",
      "llm_status",
      "desktop_click_control",
      "desktop_act",
      "browser_act",
      "llm_chat",
    ],
  );
});

test("desktop_controls filters, normalizes coordinates, strips sensitive labels and hints when empty", async () => {
  const desk = fakeDesktop();
  const server = createMcpServer({
    driver: desk.driver,
    screen: desk.screen,
    access: desk.access,
    platform: "win32",
    delay: async () => {},
  });

  const fullRes = await server.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "desktop_controls", arguments: {} },
  });
  const full = JSON.parse(fullRes.result.content[0].text);
  // 5 raw controls minus 1 filtered secret label = 4 visible controls.
  assert.equal(full.total, 4);
  assert.equal(full.controls[0].name, "Save");
  assert.deepEqual(
    { x: full.controls[0].x, y: full.controls[0].y },
    { x: 500, y: 500 },
  );

  // Filtered query preserves original snapshot index so desktop_click_control stays aligned.
  const filteredRes = await server.handleMessage({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {
      name: "desktop_controls",
      arguments: { query: "learn", role: "link" },
    },
  });
  const filtered = JSON.parse(filteredRes.result.content[0].text);
  assert.equal(filtered.returned, 1);
  assert.equal(filtered.controls[0].index, 2);
  assert.equal(filtered.controls[0].name, "Learn more");

  desk.state.snapshot = { window: WIN_HASH, controls: [] };
  const emptyRes = await server.handleMessage({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "desktop_controls", arguments: {} },
  });
  const empty = JSON.parse(emptyRes.result.content[0].text);
  assert.equal(empty.total, 0);
  assert.match(empty.hint, /desktop_windows/);
  assert.match(empty.hint, /desktop_screenshot/);
});

test("desktop_controls retries once after 350ms when initial snapshot is empty", async () => {
  let calls = 0;
  const delays = [];
  const desk = fakeDesktop({
    snapshot: () => {
      calls++;
      return calls === 1 ? { window: WIN_HASH, controls: [] } : sampleControls();
    },
  });
  const server = createMcpServer({
    driver: desk.driver,
    screen: desk.screen,
    access: desk.access,
    platform: "win32",
    delay: async (ms) => {
      delays.push(ms);
    },
  });

  const res = await server.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "desktop_controls", arguments: {} },
  });
  const payload = JSON.parse(res.result.content[0].text);
  assert.equal(calls, 2);
  assert.deepEqual(delays, [350]);
  assert.ok(payload.total > 0);
});

test("desktop_click_control invokes buttons natively without moving pointer and refuses second click on failure", async () => {
  const desk = fakeDesktop({ start: { x: 100, y: 100 } });
  const server = createMcpServer({
    driver: desk.driver,
    screen: desk.screen,
    access: desk.access,
    platform: "win32",
    delay: async () => {},
  });

  await server.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "desktop_controls", arguments: {} },
  });
  desk.log.length = 0;

  const okRes = await server.handleMessage({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {
      name: "desktop_click_control",
      arguments: { index: 1, controls: true },
    },
  });
  assert.equal(okRes.result.isError, undefined);
  const summary = JSON.parse(okRes.result.content[0].text);
  assert.equal(summary.method, "native_invoke");
  assert.equal(summary.control.name, "Save");
  // Post-action controls snapshot included as second text block.
  assert.equal(JSON.parse(okRes.result.content[1].text).total, 4);
  // Pointer never moved and no simulated mouse click was sent.
  assert.deepEqual(desk.state.pointer, { x: 100, y: 100 });
  assert.deepEqual(desk.log, [
    ["access", "press", "Save"],
    ["access", "snapshot", null],
  ]);

  // If native UIA press returns false, never retry with a simulated click.
  desk.state.press = false;
  desk.log.length = 0;
  const failRes = await server.handleMessage({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: {
      name: "desktop_click_control",
      arguments: { index: 1 },
    },
  });
  assert.equal(failRes.result.isError, true);
  assert.match(failRes.result.content[0].text, /No second click was sent/);
  assert.equal(
    desk.log.some(([kind]) => kind === "click" || kind === "move"),
    false,
  );
});

test("desktop_click_control verifies non-button targets right before pointer click and rejects ambiguous names", async () => {
  const desk = fakeDesktop();
  const server = createMcpServer({
    driver: desk.driver,
    screen: desk.screen,
    access: desk.access,
    platform: "win32",
    delay: async () => {},
  });

  // Ambiguous name ("Duplicate" appears twice) must fail without sending input.
  const ambig = await server.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "desktop_click_control",
      arguments: { name: "Duplicate" },
    },
  });
  assert.equal(ambig.result.isError, true);
  assert.match(ambig.result.content[0].text, /Ambiguous control/);

  // Unique link uses verified pointer click.
  desk.log.length = 0;
  const linkRes = await server.handleMessage({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {
      name: "desktop_click_control",
      arguments: { name: "Learn more" },
    },
  });
  assert.equal(linkRes.result.isError, undefined);
  assert.equal(
    JSON.parse(linkRes.result.content[0].text).method,
    "verified_click",
  );
  assert.deepEqual(desk.log, [
    ["move", 288, 135],
    ["access", "matches", "Learn more"],
    ["click", 288, 135, "left", 1],
  ]);

  // If the control moved before the click fires, matches returns false and stops the click.
  await server.handleMessage({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "desktop_controls", arguments: {} },
  });
  desk.state.matches = false;
  desk.log.length = 0;
  const movedRes = await server.handleMessage({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: {
      name: "desktop_click_control",
      arguments: { index: 2 },
    },
  });
  assert.equal(movedRes.result.isError, true);
  assert.match(movedRes.result.content[0].text, /target changed/);
  assert.equal(
    desk.log.some(([kind]) => kind === "click"),
    false,
  );
});

test("desktop_status and desktop_screenshot return normalized geometry and stripped base64", async () => {
  const desk = fakeDesktop();
  const fakeWindows = {
    list: async () => ({
      windows: [
        {
          id: "1001",
          hwnd: "1001",
          title: "Untitled - Notepad",
          process: "notepad.exe",
          bounds: { x: 0, y: 0, width: 1200, height: 800 },
          isActive: true,
          isMinimized: false,
        },
      ],
    }),
  };
  const server = createMcpServer({
    driver: desk.driver,
    screen: desk.screen,
    access: desk.access,
    windowsManager: fakeWindows,
    platform: "win32",
    delay: async () => {},
  });

  const statusRes = await server.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "desktop_status", arguments: {} },
  });
  const status = JSON.parse(statusRes.result.content[0].text);
  assert.equal(status.platform, "win32");
  assert.deepEqual(status.cursorNormalized, { x: 500, y: 500 });
  assert.ok(status.apps.includes("notepad"));

  const shotRes = await server.handleMessage({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "desktop_screenshot", arguments: {} },
  });
  assert.equal(shotRes.result.content[0].type, "image");
  assert.equal(shotRes.result.content[0].mimeType, "image/jpeg");
  assert.equal(shotRes.result.content[0].data, JPEG_B64);

  const cropRes = await server.handleMessage({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: {
      name: "desktop_screenshot",
      arguments: { crop: { x: 100, y: 200, w: 300, h: 400 } },
    },
  });
  assert.equal(cropRes.result.content[0].mimeType, "image/png");
  assert.equal(cropRes.result.content[0].data, PNG_B64);
  assert.deepEqual(desk.log, [["crop", { x: 100, y: 200, w: 300, h: 400 }]]);
});

test("desktop_act executes Windows click, type, press and optional post-action controls or screenshot", async () => {
  const desk = fakeDesktop();
  const fakeWindows = {
    list: async () => ({
      windows: [
        {
          id: "1001",
          hwnd: "1001",
          title: "Untitled - Notepad",
          process: "notepad.exe",
          bounds: { x: 0, y: 0, width: 1200, height: 800 },
          isActive: true,
          isMinimized: false,
        },
      ],
    }),
  };
  const server = createMcpServer({
    driver: desk.driver,
    screen: desk.screen,
    access: desk.access,
    windowsManager: fakeWindows,
    platform: "win32",
    delay: async () => {},
  });

  const steps = [
    { action: "click", x: 500, y: 500 },
    { action: "type", text: "Hi" },
    { action: "press", text: "Enter" },
  ];
  const res = await server.handleMessage({
    jsonrpc: "2.0",
    id: 10,
    method: "tools/call",
    params: {
      name: "desktop_act",
      arguments: { steps, controls: true, screenshot: true },
    },
  });

  assert.equal(res.result.isError, undefined);
  // Original caller step must not be mutated by press normalization.
  assert.equal(steps[2].text, "Enter");
  const summary = JSON.parse(res.result.content[0].text);
  assert.equal(summary.ok, true);
  assert.equal(summary.executed, 3);
  assert.equal(JSON.parse(res.result.content[1].text).total, 4);
  assert.equal(res.result.content[2].type, "image");
  assert.equal(res.result.content[2].data, JPEG_B64);
  assert.deepEqual(desk.log, [
    ["move", 960, 540],
    ["click", 960, 540, "left", 1],
    ["type", "H"],
    ["type", "i"],
    ["press", "enter"],
    ["access", "snapshot", null],
  ]);
});

test("desktop_act surfaces takeover and validation failures as MCP tool errors", async () => {
  const desk = fakeDesktop({ typing: true });
  const server = createMcpServer({
    driver: desk.driver,
    screen: desk.screen,
    access: desk.access,
    platform: "win32",
    delay: async () => {},
  });

  const takeover = await server.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "desktop_act",
      arguments: { steps: [{ action: "click", x: 100, y: 100 }] },
    },
  });
  assert.equal(takeover.result.isError, true);
  assert.match(takeover.result.content[0].text, /You took control/);

  const badAction = await server.handleMessage({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {
      name: "desktop_act",
      arguments: { steps: [{ action: "record", seconds: 3 }] },
    },
  });
  assert.equal(badAction.result.isError, true);
  assert.match(badAction.result.content[0].text, /Unsupported action/);

  const badStep = await server.handleMessage({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: {
      name: "desktop_act",
      arguments: { steps: [true, false] },
    },
  });
  assert.equal(badStep.result.isError, true);
  assert.match(badStep.result.content[0].text, /got boolean at steps\[0\]/);
  assert.match(badStep.result.content[0].text, /"action":"paste"/);
});

test("read-only mode keeps desktop_controls and blocks mutating tools", async () => {
  const desk = fakeDesktop();
  const server = createMcpServer({
    driver: desk.driver,
    screen: desk.screen,
    access: desk.access,
    platform: "win32",
    readOnly: true,
    delay: async () => {},
  });

  const listed = await server.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/list",
  });
  assert.deepEqual(
    listed.result.tools.map((t) => t.name),
    [
      "desktop_controls",
      "desktop_windows",
      "desktop_screenshot",
      "desktop_status",
      "browser_status",
      "browser_read",
      "llm_status",
    ],
  );

  for (const [id, name, args] of [
    [2, "desktop_act", { steps: [{ action: "wait" }] }],
    [3, "desktop_click_control", { index: 1 }],
    [4, "browser_act", { steps: [{ action: "navigate", url: "https://example.com" }] }],
    [5, "llm_chat", { prompt: "hi" }],
    [6, "desktop_windows", { action: "focus", query: "豆包" }],
    [7, "desktop_windows", { action: "launch", query: "豆包" }],
  ]) {
    const blocked = await server.handleMessage({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    });
    assert.equal(blocked.error.code, -32602);
    assert.match(blocked.error.message, /read-only/);
  }
});

test("notifications/cancelled aborts an in-flight screenshot", async () => {
  let started;
  const ready = new Promise((r) => (started = r));
  const desk = fakeDesktop({
    onFrame: (signal) =>
      new Promise((_, reject) => {
        started();
        signal.addEventListener("abort", () => reject(Error("Cancelled")), {
          once: true,
        });
      }),
  });
  const server = createMcpServer({
    driver: desk.driver,
    screen: desk.screen,
    access: desk.access,
    platform: "win32",
    delay: async () => {},
  });

  const inflight = server.handleMessage({
    jsonrpc: "2.0",
    id: "req-42",
    method: "tools/call",
    params: { name: "desktop_screenshot", arguments: {} },
  });
  await ready;
  await server.handleMessage({
    jsonrpc: "2.0",
    method: "notifications/cancelled",
    params: { requestId: "req-42" },
  });

  const res = await inflight;
  assert.equal(res.result.isError, true);
  assert.match(res.result.content[0].text, /Cancelled/);
});

test("serve() speaks newline-delimited JSON-RPC over stdio and closes access on exit", async () => {
  const desk = fakeDesktop();
  const server = createMcpServer({
    driver: desk.driver,
    screen: desk.screen,
    access: desk.access,
    platform: "win32",
    delay: async () => {},
  });
  const input = new PassThrough();
  const output = new PassThrough();
  const chunks = [];
  output.on("data", (chunk) => chunks.push(chunk.toString("utf8")));

  const done = server.serve({ input, output });
  input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) + "\n");
  input.write("{bad json\n");
  input.end();

  const code = await done;
  assert.equal(code, 0);
  assert.equal(desk.state.closed, true);
  const lines = chunks
    .join("")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(lines.length, 2);
  assert.deepEqual(
    lines.find((m) => m.id === 1),
    { jsonrpc: "2.0", id: 1, result: {} },
  );
  assert.equal(lines.find((m) => m.id === null).error.code, -32700);
});

test("parseDataUrl rejects non-image payloads", () => {
  assert.throws(() => parseDataUrl("not-a-data-url"), /Invalid image data URL/);
});

test("version identifiers across package.json, package-lock.json, orca-plugin.json, and extension/manifest.json stay unified", () => {
  const root = path.resolve(__dirname, "..");
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const lock = JSON.parse(fs.readFileSync(path.join(root, "package-lock.json"), "utf8"));
  const orca = JSON.parse(fs.readFileSync(path.join(root, "orca-plugin.json"), "utf8"));
  const ext = JSON.parse(fs.readFileSync(path.join(root, "extension/manifest.json"), "utf8"));

  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages[""].version, pkg.version);
  assert.equal(orca.version, pkg.version);
  assert.equal(ext.version, pkg.version);
});

test("browser_status, browser_read, and browser_act proxy to local Chrome bridge", async () => {
  const calls = [];
  const fakeFetch = async (url, init = {}) => {
    calls.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : null });
    if (url.endsWith("/api/status")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ status: "ok", port: 3010, connections: { total: 1 } }),
      };
    }
    const body = JSON.parse(init.body);
    if (body.action === "create_tab") {
      return {
        ok: true,
        status: 200,
        json: async () => ({ success: true, data: { tabId: 42 } }),
      };
    }
    if (body.action === "getActiveTab") {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          data: { title: "Example", url: "https://example.com", length: 12, content: "Hello world" },
        }),
      };
    }
    if (body.action === "getElements") {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          data: [{ tag: "button", text: "Submit", selector: "#submit" }],
        }),
      };
    }
    if (body.action === "listTabs") {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          data: [{ id: 42, title: "Example", url: "https://example.com", active: true }],
        }),
      };
    }
    if (body.action === "screenshot") {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          data: { dataUrl: "data:image/png;base64," + PNG_B64 },
        }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ success: true, data: { success: true } }),
    };
  };

  const bridge = createBrowserBridge({
    baseUrl: "http://127.0.0.1:3010",
    fetchImpl: fakeFetch,
  });
  const server = createMcpServer({
    browser: bridge,
    platform: "win32",
    delay: async () => {},
  });

  const statusRes = await server.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "browser_status", arguments: {} },
  });
  assert.equal(JSON.parse(statusRes.result.content[0].text).port, 3010);

  const actRes = await server.handleMessage({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {
      name: "browser_act",
      arguments: {
        steps: [
          { action: "create_tab", url: "https://example.com" },
          { action: "wait", mode: "load" },
          { action: "wait", mode: "element", selector: "#submit" },
          { action: "type", selector: "#q", text: "Model Context Protocol" },
          { action: "click", selector: "#submit" },
        ],
        read: "elements",
      },
    },
  });
  const actSummary = JSON.parse(actRes.result.content[0].text);
  assert.equal(actSummary.ok, true);
  assert.equal(actSummary.executed, 5);
  // tabId=42 from create_tab should propagate to subsequent steps and post-read,
  // wait steps translate to waitForLoad / waitForElement, and type defaults humanLike=false for background-tab reliability.
  assert.equal(calls.find((c) => c.body?.action === "waitForLoad").body.tabId, 42);
  assert.deepEqual(
    calls.find((c) => c.body?.action === "waitForElement").body.data,
    { selector: "#submit", tabId: 42 },
  );
  assert.deepEqual(calls.find((c) => c.body?.action === "type").body.data, {
    selector: "#q",
    text: "Model Context Protocol",
    tabId: 42,
    humanLike: false,
  });
  assert.equal(calls.find((c) => c.body?.action === "click").body.tabId, 42);
  assert.equal(calls.find((c) => c.body?.action === "getElements").body.tabId, 42);
  assert.match(actRes.result.content[1].text, /#submit/);

  const readTabs = await server.handleMessage({
    jsonrpc: "2.0",
    id: 25,
    method: "tools/call",
    params: { name: "browser_read", arguments: { mode: "tabs" } },
  });
  assert.equal(JSON.parse(readTabs.result.content[0].text)[0].id, 42);

  const readContent = await server.handleMessage({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "browser_read", arguments: { mode: "content", tabId: 42 } },
  });
  assert.match(readContent.result.content[0].text, /# Example/);

  const readShot = await server.handleMessage({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "browser_read", arguments: { mode: "screenshot" } },
  });
  assert.deepEqual(readShot.result.content[0], {
    type: "image",
    data: PNG_B64,
    mimeType: "image/png",
  });
});

test("createBrowserBridge surfaces actionable message when bridge is unreachable and autoStart is off", async () => {
  const bridge = createBrowserBridge({
    baseUrl: "http://127.0.0.1:3010",
    autoStart: false,
    fetchImpl: async () => {
      throw Error("fetch failed: ECONNREFUSED");
    },
  });
  await assert.rejects(
    () => bridge.status(),
    /Browser bridge unreachable at http:\/\/127\.0\.0\.1:3010/,
  );
});

function reserveFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

test("embedded bridge server auto-starts on demand, reuses existing port, and handles large WS payloads", async () => {
  const freePort = await reserveFreePort();
  const baseUrl = `http://127.0.0.1:${freePort}`;

  const bridgeA = createBrowserBridge({
    baseUrl,
    autoStart: true,
    serverOptions: { connectGraceMs: 50, unref: false },
  });
  const bridgeB = createBrowserBridge({
    baseUrl,
    autoStart: true,
    serverOptions: { connectGraceMs: 50, unref: false },
  });

  try {
    // 1. First call auto-starts the embedded HTTP+WS bridge on freePort.
    const statusA = await bridgeA.status();
    assert.equal(statusA.status, "ok");
    assert.equal(statusA.mode, "embedded");
    assert.equal(statusA.port, freePort);
    assert.equal(statusA.connections.total, 0);
    assert.match(statusA.extensionPath, /extension$/);

    // 2. Second bridge probing the same port reuses bridgeA's server without conflict.
    const statusB = await bridgeB.status();
    assert.equal(statusB.port, freePort);

    // 3. Action without connected Chrome extension returns clear load-unpacked instructions.
    await assert.rejects(
      () => bridgeA.action("listTabs"),
      /chrome:\/\/extensions\/.*Load unpacked/,
    );

    // 4. Connect a real WebSocket simulating extension/background.js v2 mutual HMAC handshake (including >100KB screenshot).
    const largePngB64 = Buffer.alloc(120_000, 0x61).toString("base64");
    const ws = new WebSocket(`ws://127.0.0.1:${freePort}`);
    let pongReceived = false;
    const crypto = require("node:crypto");
    const wsHmac = (secret, label, sNonce, cNonce) =>
      crypto.createHmac("sha256", secret).update(`${label}|${sNonce}|${cNonce}`).digest("hex");

    await new Promise((resolve, reject) => {
      let expectedServerProof = null;
      const onMsg = (event) => {
        const msg = JSON.parse(String(event.data));
        if (msg.type === "challenge" && msg.v === 2) {
          const cNonce = crypto.randomBytes(32).toString("hex");
          expectedServerProof = wsHmac(TEST_BRIDGE_TOKEN, "guihand-ws-server", msg.nonce, cNonce);
          ws.send(
            JSON.stringify({
              type: "auth",
              v: 2,
              role: "background",
              nonce: cNonce,
              proof: wsHmac(TEST_BRIDGE_TOKEN, "guihand-ws-client", msg.nonce, cNonce),
            }),
          );
          return;
        }
        if (msg.type === "auth_ok") {
          assert.equal(msg.v, 2);
          assert.equal(msg.proof, expectedServerProof);
          ws.send(JSON.stringify({ type: "ping" }));
          ws.removeEventListener("message", onMsg);
          resolve();
        }
      };
      ws.addEventListener("message", onMsg);
      ws.addEventListener("error", reject);
    });

    ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.type === "pong") {
        pongReceived = true;
        return;
      }
      if (msg.type === "auth_ok") return;
      if (msg.action === "screenshot") {
        ws.send(
          JSON.stringify({
            id: msg.id,
            type: "response",
            data: { dataUrl: `data:image/png;base64,${largePngB64}`, tabId: 7 },
          }),
        );
        return;
      }
      if (msg.action === "getActiveTab") {
        ws.send(
          JSON.stringify({
            id: msg.id,
            type: "response",
            data: {
              title: "Live WS Tab",
              url: "https://example.org",
              content: "DOM over embedded WS",
            },
          }),
        );
      }
    });

    const connectedStatus = await bridgeB.status();
    assert.equal(connectedStatus.connections.hasPrimary, true);
    assert.equal(connectedStatus.connections.primaryRole, "background");

    const tabPage = await bridgeB.action("getActiveTab", { tabId: 7 });
    assert.equal(tabPage.title, "Live WS Tab");
    assert.equal(pongReceived, true);

    // Verify >128KB extended RFC 6455 masked client->server frame round-trips intact.
    const shot = await bridgeA.action("screenshot", { tabId: 7 });
    assert.equal(shot.dataUrl, `data:image/png;base64,${largePngB64}`);

    // The plaintext-API-key endpoint has been removed entirely.
    const codexCfgRes = await fetch(`${baseUrl}/api/codex-config`, {
      method: "POST",
      headers: { Authorization: `Bearer ${TEST_BRIDGE_TOKEN}`, Origin: TEST_EXT_ORIGIN },
    });
    assert.equal(codexCfgRes.status, 404);
    assert.equal(codexCfgRes.headers.get("access-control-allow-origin"), TEST_EXT_ORIGIN);

    ws.close();
  } finally {
    await bridgeB.close();
    await bridgeA.close();
  }
});

test("bridge rejects web origins, DNS rebinding, missing tokens, and unauthenticated WebSockets", async () => {
  const freePort = await reserveFreePort();
  const srv = createBridgeServer({
    port: freePort,
    connectGraceMs: 50,
    unref: false,
    token: TEST_BRIDGE_TOKEN,
  });
  await srv.start();
  const host = `127.0.0.1:${freePort}`;
  const auth = { Authorization: `Bearer ${TEST_BRIDGE_TOKEN}` };
  try {
    // Any web page origin is refused outright, and no wildcard CORS is ever sent.
    const evil = await rawHttp(freePort, {
      path: "/api/codex-config",
      headers: { Host: host, Origin: "https://evil.example", ...auth },
    });
    assert.equal(evil.status, 403);
    assert.equal(evil.headers["access-control-allow-origin"], undefined);

    // DNS rebinding (foreign Host header) is refused even with a valid token.
    const rebind = await rawHttp(freePort, {
      path: "/api/status",
      headers: { Host: `attacker.example:${freePort}`, ...auth },
    });
    assert.equal(rebind.status, 403);

    // Missing / wrong token -> 401 on every privileged endpoint.
    for (const [method, p] of [["GET", "/api/status"], ["POST", "/api/action"], ["GET", "/api/codex-config"]]) {
      const noTok = await rawHttp(freePort, { method, path: p, headers: { Host: host } });
      assert.equal(noTok.status, 401, `${method} ${p} without token`);
      const badTok = await rawHttp(freePort, {
        method,
        path: p,
        headers: { Host: host, Authorization: "Bearer wrong-token-wrong-token-wrong-token" },
      });
      assert.equal(badTok.status, 401, `${method} ${p} with bad token`);
    }

    // Legacy unauthenticated HTTP polling endpoints are gone.
    const poll = await rawHttp(freePort, { path: "/api/poll", headers: { Host: host, ...auth } });
    assert.equal(poll.status, 404);

    // No endpoint hands out the gateway API key any more, even with a valid token.
    const nodeCfg = await rawHttp(freePort, { path: "/api/codex-config", headers: { Host: host, ...auth } });
    assert.equal(nodeCfg.status, 404);

    // Health stays public but reveals nothing sensitive.
    const health = await rawHttp(freePort, { path: "/health", headers: { Host: host } });
    assert.equal(health.status, 200);
    assert.deepEqual(JSON.parse(health.body), { status: "ok" });

    // WebSocket with legacy plaintext hello is refused with auth_error; it never becomes a client.
    const ws = new WebSocket(`ws://127.0.0.1:${freePort}`);
    const outcome = await new Promise((resolve, reject) => {
      const msgs = [];
      ws.addEventListener("open", () =>
        ws.send(JSON.stringify({ type: "hello", role: "background", token: "nope" })),
      );
      ws.addEventListener("message", (e) => msgs.push(JSON.parse(String(e.data))));
      ws.addEventListener("close", () => resolve(msgs));
      ws.addEventListener("error", reject);
    });
    assert.ok(outcome.some((m) => m.type === "auth_error"));
    const status = await rawHttp(freePort, { path: "/api/status", headers: { Host: host, ...auth } });
    assert.equal(JSON.parse(status.body).connections.total, 0);

    // WebSocket handshake from a web page origin is refused before upgrade.
    const wsEvil = await new Promise((resolve) => {
      const req = http.request({
        host: "127.0.0.1",
        port: freePort,
        headers: {
          Host: host,
          Origin: "https://evil.example",
          Connection: "Upgrade",
          Upgrade: "websocket",
          "Sec-WebSocket-Key": Buffer.from("0123456789abcdef").toString("base64"),
          "Sec-WebSocket-Version": "13",
        },
      });
      req.on("upgrade", () => resolve("upgraded"));
      req.on("response", (res) => resolve(res.statusCode));
      req.on("error", () => resolve("error"));
      req.end();
    });
    assert.notEqual(wsEvil, "upgraded");
  } finally {
    await srv.close();
  }
});

test("llm_status, llm_chat (with desktop crop vision & 402 wallet prompt), and Anthropic /v1 stripping", async () => {
  // Accidental trailing /v1 on Anthropic base URL must be stripped to prevent /v1/v1/messages 404.
  assert.equal(normalizeAnthropicBaseUrl("https://api.guihand.com/v1/"), "https://api.guihand.com");

  const cfg = resolveGatewayConfig({
    provider: "guihand",
    apiKey: "gh_live_secret_9999",
  });
  assert.equal(cfg.openaiBaseUrl, "https://api.guihand.com/v1");
  assert.equal(cfg.anthropicBaseUrl, "https://api.guihand.com");
  assert.equal(cfg.keysUrl, "https://guihand.com/settings/apikeys");
  assert.equal(cfg.walletUrl, "https://guihand.com/pricing");
  assert.deepEqual(cfg.recommendedModels, [
    "deepseek-v4.1-flash",
    "glm-5.3-flash",
    "qwen3.8-max",
  ]);

  let quotaFlag = false;
  let capturedBody = null;
  let shouldReturn402 = false;

  const fakeLlmFetch = async (_url, init) => {
    capturedBody = JSON.parse(init.body);
    if (shouldReturn402) {
      return {
        ok: false,
        status: 402,
        json: async () => ({ error: { message: "insufficient_quota", code: "insufficient_quota" } }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        model: capturedBody.model,
        choices: [{ message: { content: "Button located at (500, 500)" } }],
      }),
    };
  };

  const desk = fakeDesktop();
  const server = createMcpServer({
    driver: desk.driver,
    screen: desk.screen,
    access: desk.access,
    gateway: {
      getConfig: () => cfg,
      fetchModels: async () => ({ ok: true, models: cfg.recommendedModels, remoteCount: 3 }),
      chat: (c, opts) => runGatewayChat(c, { ...opts, fetchImpl: fakeLlmFetch }),
      markQuota: (val) => {
        quotaFlag = val;
      },
    },
    platform: "win32",
    delay: async () => {},
  });

  const statusRes = await server.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "llm_status", arguments: {} },
  });
  const statusPayload = JSON.parse(statusRes.result.content[0].text);
  assert.equal(statusPayload.provider, "guihand");
  assert.equal(statusPayload.defaultModel, "deepseek-v4.1-flash");
  assert.equal(statusPayload.maskedApiKey, "gh_li***9999");
  assert.ok(!JSON.stringify(statusPayload).includes("gh_live_secret_9999"));

  const chatRes = await server.handleMessage({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {
      name: "llm_chat",
      arguments: {
        prompt: "Find confirm button",
        model: "qwen3.8-max",
        includeScreenshot: true,
        crop: { x: 100, y: 100, w: 400, h: 400 },
      },
    },
  });
  assert.equal(chatRes.result.content[0].text, "Button located at (500, 500)");
  assert.equal(capturedBody.model, "qwen3.8-max");
  assert.equal(capturedBody.messages[0].content[1].type, "image_url");
  assert.match(capturedBody.messages[0].content[1].image_url.url, /^data:image\/png;base64,/);

  shouldReturn402 = true;
  const quotaRes = await server.handleMessage({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "llm_chat", arguments: { prompt: "Hello" } },
  });
  assert.equal(quotaRes.result.isError, true);
  assert.equal(
    (quotaRes.result.content[0].text.match(/https:\/\/[^\s）)]+/g) || []).some((u) => {
      const parsed = new URL(u);
      return parsed.origin === "https://guihand.com" && parsed.pathname === "/pricing";
    }),
    true,
  );
  assert.equal(quotaFlag, true);
});

test("multi-monitor in-place controls, input privacy fallback, opt-in listitem, and safe desktop_windows", async () => {
  // 1. Title redaction & shortcut uninstall filtering
  assert.equal(
    redactWindowTitle("Photo 410102199001011234.jpg - user@test.com"),
    "Photo [REDACTED].jpg - [REDACTED]",
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "guihand-lnk-test-"));
  try {
    fs.writeFileSync(path.join(tmpDir, "豆包.lnk"), "fake");
    fs.writeFileSync(path.join(tmpDir, "卸载豆包.lnk"), "fake");
    fs.writeFileSync(path.join(tmpDir, "Uninstall App.lnk"), "fake");
    const apps = scanShortcuts({ roots: [tmpDir], query: "豆包" });
    assert.deepEqual(
      apps.map((a) => a.name),
      ["豆包"],
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 2. Right vertical monitor (x=1920, y=0, 1080x1920) active window with input & listitem
  const rightMonitor = {
    x: 1920,
    y: 0,
    width: 1080,
    height: 1920,
    isPrimary: false,
  };
  const secondarySnapshot = {
    window: WIN_HASH,
    controls: [
      {
        // Input whose raw Name contains typed email must redact safely to "Text input"
        id: "6".repeat(64),
        role: "input",
        name: "secret@user.com",
        x: 2100,
        y: 1600,
        width: 720,
        height: 80,
      },
      {
        id: "7".repeat(64),
        role: "listitem",
        name: "豆包历史会话",
        x: 2000,
        y: 400,
        width: 240,
        height: 48,
      },
      {
        id: "8".repeat(64),
        role: "button",
        name: "发送",
        x: 2850,
        y: 1600,
        width: 100,
        height: 80,
      },
    ],
  };

  const desk = fakeDesktop({ snapshot: secondarySnapshot });
  desk.screen.activeBounds = async () => rightMonitor;

  let launchedArgs = null;
  const fakeWinMgr = {
    list: async () => ({ total: 1, returned: 1, windows: [{ index: 1, process: "Doubao", title: "豆包" }] }),
    focus: async (opts) => ({ ok: true, found: true, movedToPrimary: opts.moveToPrimary, window: { process: "Doubao", title: "豆包" } }),
    launch: async (opts) => {
      launchedArgs = opts;
      return {
        ok: true,
        alreadyRunning: true,
        movedToPrimary: opts.moveToPrimary,
        window: { process: "Doubao", title: "豆包", monitor: rightMonitor },
      };
    },
  };

  const server = createMcpServer({
    driver: desk.driver,
    screen: desk.screen,
    access: desk.access,
    windowsManager: fakeWinMgr,
    platform: "win32",
    delay: async () => {},
  });

  // Launch "豆包" keeps moveToPrimary=false by default and returns controls in the same call!
  const launchRes = await server.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "desktop_windows", arguments: { action: "launch", query: "豆包" } },
  });
  assert.equal(launchedArgs.moveToPrimary, false);
  assert.equal(launchRes.result.content.length, 2);
  const inlineControls = JSON.parse(launchRes.result.content[1].text);
  assert.deepEqual(inlineControls.monitor, rightMonitor);
  // listitem hidden by default; input redacted to "Text input"; button "发送" visible!
  assert.equal(inlineControls.hiddenListItems, 1);
  assert.deepEqual(
    inlineControls.controls.map((c) => [c.role, c.name]),
    [
      ["input", "Text input"],
      ["button", "发送"],
    ],
  );

  // Explicit query unlocks matching listitem!
  const listQueryRes = await server.handleMessage({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "desktop_controls", arguments: { query: "豆包" } },
  });
  const listPayload = JSON.parse(listQueryRes.result.content[0].text);
  assert.equal(listPayload.controls.length, 1);
  assert.equal(listPayload.controls[0].role, "listitem");

  // Clicking the input box on the right monitor moves pointer to physical Display 1 (x = 2460, y = 1640)!
  const clickInputRes = await server.handleMessage({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "desktop_click_control", arguments: { index: 1, role: "input" } },
  });
  assert.equal(JSON.parse(clickInputRes.result.content[0].text).method, "verified_click");
  const clickEntry = desk.log.find((entry) => entry[0] === "click");
  assert.ok(clickEntry[1] >= 1920 && clickEntry[1] <= 3000);
});

test("desktop_act locks target window, prevents cross-monitor coordinate drift, and supports F-keys, paste, and custom wait", async () => {
  const leftMonitor = {
    x: -1080,
    y: 3,
    width: 1080,
    height: 1920,
    isPrimary: false,
  };
  const desk = fakeDesktop();
  let currentActiveBounds = { x: 0, y: 0, width: 1920, height: 1080, isPrimary: true };
  desk.screen.activeBounds = async () => currentActiveBounds;
  let clipboardText = null;
  desk.driver.setClipboard = async (val) => {
    clipboardText = val;
    desk.log.push(["clipboard", val]);
  };

  const waitedMs = [];
  const fakeWinMgr = {
    list: async () => ({ total: 0, returned: 0, windows: [] }),
    focus: async ({ query }) => {
      if (query === "Photoshop") {
        currentActiveBounds = leftMonitor;
        return {
          ok: true,
          found: true,
          focused: true,
          window: { process: "Photoshop", title: "马斯克1.jpg", monitor: leftMonitor },
        };
      }
      return { ok: false, found: false, focused: false };
    },
    launch: async () => ({ ok: false }),
  };

  const server = createMcpServer({
    driver: desk.driver,
    screen: desk.screen,
    access: desk.access,
    windowsManager: fakeWinMgr,
    platform: "win32",
    delay: async (ms) => {
      waitedMs.push(ms);
    },
  });

  // 1. Missing window aborts BEFORE sending any input so Orca is never clicked by mistake.
  const missRes = await server.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "desktop_act",
      arguments: {
        window: "MissingApp",
        steps: [{ action: "click", x: 500, y: 500 }],
      },
    },
  });
  assert.equal(missRes.result.isError, true);
  assert.match(missRes.result.content[0].text, /not found/);
  assert.equal(desk.log.length, 0);

  // 2. Observed monitor memory prevents cross-monitor drift:
  // Take primary-screen screenshot, then let focus drift to leftMonitor (-1080), then click (725, 980).
  await server.handleMessage({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "desktop_screenshot", arguments: { target: "primary" } },
  });
  currentActiveBounds = leftMonitor; // Simulate focus slipping to left monitor!
  const driftSafeClick = await server.handleMessage({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: {
      name: "desktop_act",
      arguments: { steps: [{ action: "click", x: 725, y: 980 }] },
    },
  });
  assert.equal(JSON.parse(driftSafeClick.result.content[0].text).monitor.x, 0);
  const primaryClick = desk.log.find((e) => e[0] === "click");
  assert.equal(primaryClick[1], 1392); // On primary (0..1920), NOT -297 on leftMonitor!

  // 3. Single-batch Photoshop .jsx trigger with window lock + F-key + custom wait + atomic paste:
  desk.log.length = 0;
  waitedMs.length = 0;
  const psBatch = await server.handleMessage({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: {
      name: "desktop_act",
      arguments: {
        window: "Photoshop",
        steps: [
          { action: "press", text: "f5" },
          { action: "press", text: "alt+f" },
          { action: "wait", ms: 850 },
          { action: "paste", text: "C:\\temp\\马斯克_cutout.jsx" },
          { action: "press", text: "enter" },
        ],
      },
    },
  });
  const psSummary = JSON.parse(psBatch.result.content[0].text);
  assert.equal(psSummary.ok, true);
  assert.equal(psSummary.window.process, "Photoshop");
  assert.equal(psSummary.monitor.x, -1080);
  assert.equal(clipboardText, "C:\\temp\\马斯克_cutout.jsx");
  assert.ok(waitedMs.includes(850));
  assert.deepEqual(
    desk.log.filter((e) => e[0] === "press" || e[0] === "clipboard"),
    [
      ["press", "f5"],
      ["press", "alt+f"],
      ["clipboard", "C:\\temp\\马斯克_cutout.jsx"],
      ["press", "ctrl+v"],
      ["press", "enter"],
    ],
  );

  // 4. Primary-screen screenshot warns when foreground window is on another monitor (leftMonitor).
  const mismatchShot = await server.handleMessage({
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: { name: "desktop_screenshot", arguments: { target: "primary" } },
  });
  const shotMeta = JSON.parse(mismatchShot.result.content[1].text);
  assert.deepEqual(shotMeta.activeWindowMonitor, leftMonitor);
  assert.match(shotMeta.hint, /target='active'/);
});

test("createWindowsManager prioritizes blocking isDialog popups and attaches keyboard shortcut hint", async () => {
  const { PassThrough } = require("node:stream");
  const focusedHwnds = [];
  const fakeSpawn = () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const listeners = {};
    let buf = "";
    stdin.on("data", (d) => (buf += d.toString("utf8")));
    stdin.on("end", () => {
      const req = JSON.parse(buf.trim());
      if (req.op === "list") {
        stdout.end(
          JSON.stringify({
            windows: [
              {
                hwnd: 100,
                pid: 888,
                process: "Photoshop",
                title: "马斯克1.jpg @ 66.7%",
                isActive: false,
                isMinimized: false,
                isDialog: false,
                x: -1080,
                y: 0,
                width: 1080,
                height: 1920,
                monX: -1080,
                monY: 0,
                monWidth: 1080,
                monHeight: 1920,
                isPrimaryMonitor: false,
              },
              {
                hwnd: 200,
                pid: 888,
                process: "Photoshop",
                title: "Adobe Photoshop",
                isActive: true,
                isMinimized: false,
                isDialog: true,
                x: -800,
                y: 600,
                width: 541,
                height: 300,
                monX: -1080,
                monY: 0,
                monWidth: 1080,
                monHeight: 1920,
                isPrimaryMonitor: false,
              },
            ],
          }) + "\n",
        );
      } else if (req.op === "focus") {
        focusedHwnds.push(req.hwnd);
        stdout.end(JSON.stringify({ ok: true }) + "\n");
      }
      queueMicrotask(() => listeners.close?.(0));
    });
    return {
      stdin,
      stdout,
      stderr,
      exitCode: 0,
      kill: () => {},
      on(ev, fn) {
        listeners[ev] = fn;
        return this;
      },
    };
  };

  const mgr = createWindowsManager({
    platform: "win32",
    spawnImpl: fakeSpawn,
    delay: async () => {},
  });

  const focusRes = await mgr.focus({ query: "Photoshop" });
  // Must select hwnd 200 (the blocking isDialog popup) over hwnd 100 (main window)!
  assert.deepEqual(focusedHwnds, [200]);
  assert.equal(focusRes.window.isDialog, true);
  assert.match(focusRes.window.hint, /desktop_click_control/);

  // Compact dialog controls payload also surfaces sanitized dialogText so 0 screenshots are needed!
  const dialogSnapshot = {
    window: WIN_HASH,
    texts: [
      "您即将运行脚本 cutout_musk.jsx (验证码 883920)。是否继续？",
    ],
    controls: [
      {
        id: "a".repeat(64),
        role: "button",
        name: "是(Y)",
        x: 200,
        y: 400,
        width: 80,
        height: 30,
      },
      {
        id: "b".repeat(64),
        role: "button",
        name: "否(N)",
        x: 320,
        y: 400,
        width: 80,
        height: 30,
      },
    ],
  };
  const desk = fakeDesktop({ snapshot: dialogSnapshot });
  const server = createMcpServer({
    driver: desk.driver,
    screen: desk.screen,
    access: desk.access,
    platform: "win32",
    delay: async () => {},
  });
  const ctrlsRes = await server.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "desktop_controls", arguments: {} },
  });
  const ctrlsBody = JSON.parse(ctrlsRes.result.content[0].text);
  assert.deepEqual(ctrlsBody.dialogText, [
    "您即将运行脚本 cutout_musk.jsx (验证码 [REDACTED])。是否继续？",
  ]);

  // list() deduplicates monitors, omits minimized fake bounds, sorts active/dialog ahead of minimized, and emits dialogHint once
  const listRes = await mgr.list();
  assert.equal(listRes.monitors.length, 1);
  assert.equal(listRes.monitors[0].x, -1080);
  assert.equal(listRes.windows[0].isActive, true);
  assert.equal(listRes.windows[0].monitorId, 0);
  assert.deepEqual(listRes.windows[0].bounds, [-800, 600, 541, 300]);
  assert.equal(listRes.windows[0].hint, undefined);
  assert.match(listRes.dialogHint, /desktop_click_control/);
});

test("browser_read supports pagination-aware truncation and compact null-free interactive elements", async () => {
  const longBody = "A".repeat(450) + "\n\n\n\n" + "B".repeat(450);
  const fakeFetch = async (_url, init = {}) => {
    const body = JSON.parse(init.body);
    if (body.action === "getActiveTab") {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          data: { title: "Long Doc", url: "https://example.com/doc", content: longBody },
        }),
      };
    }
    if (body.action === "getElements") {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          data: [
            { tag: "a", id: null, name: null, selector: null, text: "News" },
            { tag: "input", id: "q", name: "wd", selector: null, text: "", value: "MCP" },
            { tag: "button", id: "su", name: null, selector: "#su", text: "Search" },
          ],
        }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ success: true, data: [] }),
    };
  };

  const bridge = createBrowserBridge({
    baseUrl: "http://127.0.0.1:3010",
    fetchImpl: fakeFetch,
  });
  const server = createMcpServer({
    browser: bridge,
    platform: "win32",
    delay: async () => {},
  });

  // 1. Paginated read reports total chars and explicit continuation offset (never silent truncation)
  const page1 = await server.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "browser_read", arguments: { mode: "content", maxChars: 400, offset: 0 } },
  });
  const text1 = page1.result.content[0].text;
  assert.match(text1, /Chars: 902/);
  assert.match(text1, /\[Truncated: showing 0\.\.400 of 902 chars; pass offset=400 to read more\]/);

  const page2 = await server.handleMessage({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "browser_read", arguments: { mode: "content", maxChars: 600, offset: 400 } },
  });
  assert.match(page2.result.content[0].text, /\[Truncated: showing 400\.\.902 of 902 chars\]/);

  // 2. Elements strip null fields, synthesize fallback #id selector, and sort input/button ahead of <a>
  const elemsRes = await server.handleMessage({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "browser_read", arguments: { mode: "elements" } },
  });
  const rawElemsText = elemsRes.result.content[0].text;
  assert.ok(!rawElemsText.includes("null"));
  assert.ok(!rawElemsText.includes("\n"));
  const elems = JSON.parse(rawElemsText);
  assert.deepEqual(
    elems.map((e) => e.tag),
    ["input", "button", "a"],
  );
  assert.equal(elems[0].selector, "#q");
  assert.equal(elems[0].value, "MCP");

  // 3. Static deterministic tools/list schema stays compact for KV prompt caching
  const toolsA = await server.handleMessage({ jsonrpc: "2.0", id: 4, method: "tools/list" });
  const toolsB = await server.handleMessage({ jsonrpc: "2.0", id: 5, method: "tools/list" });
  const serializedTools = JSON.stringify(toolsA.result.tools);
  assert.equal(serializedTools, JSON.stringify(toolsB.result.tools));
  assert.ok(serializedTools.length < 8500, `Expected compact static schema <8500 chars, got ${serializedTools.length}`);
});

test("bridge clamps action timeouts and strips multiline stack traces from HTTP error responses", async () => {
  const freePort = await reserveFreePort();
  const srv = createBridgeServer({
    port: freePort,
    connectGraceMs: 50,
    defaultActionTimeoutMs: 500,
    unref: false,
    token: TEST_BRIDGE_TOKEN,
  });
  const started = await srv.start();
  const ws = new WebSocket(`ws://127.0.0.1:${started.port}`);
  try {
    const crypto = require("node:crypto");
    const wsHmac = (secret, label, sNonce, cNonce) =>
      crypto.createHmac("sha256", secret).update(`${label}|${sNonce}|${cNonce}`).digest("hex");
    await new Promise((resolve, reject) => {
      let expectedServerProof = null;
      ws.addEventListener("message", (event) => {
        const msg = JSON.parse(String(event.data));
        if (msg.type === "challenge" && msg.v === 2) {
          const cNonce = crypto.randomBytes(32).toString("hex");
          expectedServerProof = wsHmac(TEST_BRIDGE_TOKEN, "guihand-ws-server", msg.nonce, cNonce);
          ws.send(
            JSON.stringify({
              type: "auth",
              v: 2,
              role: "background",
              nonce: cNonce,
              proof: wsHmac(TEST_BRIDGE_TOKEN, "guihand-ws-client", msg.nonce, cNonce),
            }),
          );
          return;
        }
        if (msg.type === "auth_ok") {
          assert.equal(msg.proof, expectedServerProof);
          resolve();
          return;
        }
        if (!msg.id) return;
        if (msg.action === "explode") {
          ws.send(
            JSON.stringify({
              id: msg.id,
              type: "response",
              error: "Action blocked\n    at internalFrame (background.js:999:1)",
            }),
          );
          return;
        }
        ws.send(JSON.stringify({ id: msg.id, type: "response", data: { ok: true } }));
      });
      ws.addEventListener("error", reject);
    });

    const badJson = await fetch(`${started.baseUrl}/api/action`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TEST_BRIDGE_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: "{not-json",
    });
    assert.equal(badJson.status, 400);
    assert.deepEqual(await badJson.json(), { error: "Invalid JSON request body." });

    const errRes = await fetch(`${started.baseUrl}/api/action`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TEST_BRIDGE_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ action: "explode" }),
    });
    assert.equal(errRes.status, 502);
    const errBody = await errRes.json();
    assert.equal(errBody.error, "Action blocked");
    assert.ok(!errBody.error.includes("internalFrame"));

    const hugeTimeoutRes = await fetch(`${started.baseUrl}/api/action`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TEST_BRIDGE_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ action: "pingTab", data: { timeout: 9_999_999_999 } }),
    });
    assert.equal(hugeTimeoutRes.status, 200);
    assert.deepEqual(await hugeTimeoutRes.json(), { success: true, data: { ok: true } });
  } finally {
    ws.close();
    await srv.close();
  }
});
