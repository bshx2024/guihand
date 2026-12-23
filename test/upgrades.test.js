const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");

process.env.GUIHAND_KEYCHAIN = "0";
process.env.GUIHAND_AUDIT = "0";
process.env.GUIHAND_TRANSPORT = "ws";
process.env.GUIHAND_POLICY = path.join(
  os.tmpdir(),
  "guihand-upgrades-no-policy.json",
);

const {
  Access,
  workerAdapter,
  pickWorkerEnv,
} = require("../app/controls/platform");
const { createAdapter: createWindowsAdapter } = require("../app/controls/windows");
const { createAdapter: createLinuxAdapter } = require("../app/controls/linux");
const {
  isSensitiveFieldName,
  extractMaskRects,
  projectMasksToCapture,
  encodePngRgba,
  decodePng,
  maskPngBuffer,
} = require("../app/headless/mask");
const {
  computeFrameDigest,
  framesChanged,
  diffSnapshots,
} = require("../app/headless/change-detector");
const { shot } = require("../app/headless/capture");
const { normalizePolicy } = require("../app/headless/policy");
const { createMcpServer } = require("../app/headless/mcp");

const WIN_HASH = "b".repeat(64);
const LINUX_HASH = "c".repeat(32);

function makeSolidPng(width, height, [r, g, b, a = 255]) {
  const rgba = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    rgba[i * 4] = r;
    rgba[i * 4 + 1] = g;
    rgba[i * 4 + 2] = b;
    rgba[i * 4 + 3] = a;
  }
  return encodePngRgba(width, height, rgba);
}

function pixelAt(decoded, x, y) {
  const idx = (y * decoded.width + x) * decoded.bpp;
  return [...decoded.pixels.subarray(idx, idx + decoded.bpp)];
}

test("pickWorkerEnv strips secret API keys and keeps only minimal OS runtime vars", () => {
  const fakeEnv = {
    SystemRoot: "C:\\Windows",
    TEMP: "C:\\Temp",
    DISPLAY: ":0",
    DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
    OPENAI_API_KEY: "sk-secret-must-not-leak",
    ANTHROPIC_API_KEY: "sk-ant-secret",
    GUIHAND_BRIDGE_TOKEN: "bridge-secret",
  };
  const winEnv = pickWorkerEnv("windows", fakeEnv);
  assert.deepEqual(winEnv, {
    SystemRoot: "C:\\Windows",
    TEMP: "C:\\Temp",
  });
  assert.equal(winEnv.OPENAI_API_KEY, undefined);

  const linuxEnv = pickWorkerEnv("linux", fakeEnv);
  assert.deepEqual(linuxEnv, {
    DISPLAY: ":0",
    DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
  });
  assert.equal(linuxEnv.ANTHROPIC_API_KEY, undefined);
  assert.deepEqual(pickWorkerEnv("mac", fakeEnv), {});
});

test("workerAdapter isolates hung synchronous CPU loops, recovers on next snapshot, and bridges check()", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "guihand-worker-test-"));
  const stateFile = path.join(dir, "attempt.txt");
  const adapterFile = path.join(dir, "fake-adapter.js");
  fs.writeFileSync(
    adapterFile,
    `
    const fs = require("node:fs");
    const stateFile = ${JSON.stringify(stateFile)};
    module.exports = {
      async snapshot() {
        const count = fs.existsSync(stateFile) ? Number(fs.readFileSync(stateFile, "utf8")) : 0;
        fs.writeFileSync(stateFile, String(count + 1));
        if (count === 0) {
          // Simulate a frozen native UIA / AX provider spinning synchronously.
          for (;;) {}
        }
        return {
          window: "${WIN_HASH}",
          controls: [{ id: "${"1".repeat(64)}", role: "button", name: "OK", x: 10, y: 10, width: 40, height: 20 }],
          masks: [{ x: 100, y: 100, width: 200, height: 30 }],
        };
      },
      async press({ check }) {
        const ok = await check();
        return Boolean(ok);
      },
    };
    `,
  );

  const access = new Access(
    workerAdapter(adapterFile, { stateless: true, graceMs: 50 }),
    1000,
  );
  try {
    let mainThreadTicks = 0;
    const ticker = setInterval(() => {
      mainThreadTicks++;
    }, 20);
    const hungResult = await access.run("snapshot");
    clearInterval(ticker);
    assert.equal(hungResult, null, "hung worker must time out cleanly");
    assert.equal(fs.existsSync(stateFile), true, "first worker must start before timeout");
    assert.ok(mainThreadTicks >= 2, "main thread event loop must remain responsive");

    // Next call must automatically respawn a clean worker and succeed.
    const recovered = await access.run("snapshot");
    assert.equal(recovered?.window, WIN_HASH);
    assert.equal(recovered?.controls?.length, 1);
    assert.deepEqual(recovered?.masks, [{ x: 100, y: 100, width: 200, height: 30 }]);

    // Verify check() callback bridges back across worker_threads boundary.
    let allowCheck = false;
    const blockedPress = await access.run("press", {
      check: async () => allowCheck,
    });
    assert.equal(blockedPress, false);

    allowCheck = true;
    const allowedPress = await access.run("press", {
      check: async () => allowCheck,
    });
    assert.equal(allowedPress, true);
  } finally {
    access.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Windows persistent UIA daemon reuses single helper across snapshot/matches/press and respawns on crash", async () => {
  let spawnCount = 0;
  let activeChild = null;
  const control = {
    id: "2".repeat(64),
    role: "button",
    name: "Submit",
    x: 200,
    y: 300,
    width: 80,
    height: 32,
  };

  function fakeSpawn() {
    spawnCount++;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const child = new EventEmitter();
    child.stdin = stdin;
    child.stdout = stdout;
    child.exitCode = null;
    child.kill = () => {
      if (child.exitCode !== null) return;
      child.exitCode = 1;
      child.emit("close", 1);
    };

    let awaitingAck = false;
    let buf = "";
    stdin.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        if (awaitingAck) {
          awaitingAck = false;
          stdout.write((line === "invoke" ? "true" : "false") + "\n");
          continue;
        }
        const req = JSON.parse(line);
        if (!req.window) {
          stdout.write(
            JSON.stringify({
              window: WIN_HASH,
              controls: [control],
              texts: ["Confirm login"],
              masks: [{ x: 200, y: 240, width: 180, height: 28 }],
            }) + "\n",
          );
        } else if (req.window !== WIN_HASH) {
          stdout.write('{"error":"window_mismatch"}\n');
        } else {
          stdout.write(
            JSON.stringify({
              window: WIN_HASH,
              controls: [control],
            }) + "\n",
          );
          if (req.press) awaitingAck = true;
        }
      }
    });
    activeChild = child;
    return child;
  }

  const win = createWindowsAdapter(fakeSpawn);
  try {
    const snap = await win.snapshot();
    assert.equal(spawnCount, 1);
    assert.equal(snap.controls.length, 1);
    assert.deepEqual(snap.masks, [{ x: 200, y: 240, width: 180, height: 28 }]);

    const matched = await win.matches({ window: WIN_HASH, control });
    assert.equal(matched, true);
    assert.equal(spawnCount, 1, "must reuse persistent helper");

    const cancelledPress = await win.press({
      window: WIN_HASH,
      control,
      check: async () => false,
    });
    assert.equal(cancelledPress, false);
    assert.equal(spawnCount, 1, "cancelled press keeps daemon synchronized");

    const okPress = await win.press({
      window: WIN_HASH,
      control,
      check: async () => true,
    });
    assert.equal(okPress, true);
    assert.equal(spawnCount, 1);

    // Simulate helper crash -> next call must respawn automatically.
    activeChild.kill();
    const snap2 = await win.snapshot();
    assert.equal(snap2.window, WIN_HASH);
    assert.equal(spawnCount, 2);
  } finally {
    win.dispose();
  }
});

test("Linux persistent AT-SPI daemon reuses python3 --loop process and returns masks", async () => {
  let spawnCount = 0;
  function fakeSpawn(_cmd, args) {
    assert.ok(args.includes("--loop"));
    spawnCount++;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const child = new EventEmitter();
    child.stdin = stdin;
    child.stdout = stdout;
    child.exitCode = null;
    child.kill = () => {
      child.exitCode = 137;
      child.emit("close", 137);
    };
    let buf = "";
    stdin.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const req = JSON.parse(line);
        if (req.op === "snapshot") {
          stdout.write(
            JSON.stringify({
              window: LINUX_HASH,
              controls: [
                {
                  id: "d".repeat(32),
                  role: "button",
                  name: "Login",
                  x: 20,
                  y: 40,
                  width: 80,
                  height: 30,
                },
              ],
              masks: [{ x: 20, y: 5, width: 160, height: 24 }],
            }) + "\n",
          );
        } else {
          stdout.write("true\n");
        }
      }
    });
    return child;
  }

  const linux = createLinuxAdapter({
    platform: "linux",
    env: {
      DISPLAY: ":0",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/tmp/bus",
      XDG_SESSION_TYPE: "x11",
    },
    start: fakeSpawn,
  });
  try {
    const s1 = await linux.snapshot();
    const s2 = await linux.snapshot();
    assert.equal(spawnCount, 1);
    assert.equal(s1.window, LINUX_HASH);
    assert.deepEqual(s2.masks, [{ x: 20, y: 5, width: 160, height: 24 }]);
  } finally {
    linux.dispose();
  }
});

test("maskPngBuffer, projectMasksToCapture, shot() and MCP tools black out password & API-key fields", async () => {
  assert.equal(isSensitiveFieldName("Enter Password"), true);
  assert.equal(isSensitiveFieldName("请输入登录密码"), true);
  assert.equal(isSensitiveFieldName("OpenAI API Key"), true);
  assert.equal(isSensitiveFieldName("Search query"), false);

  // 1. Windows PowerShell script emits FillRectangle before resize/save.
  const winScript = shot(
    "frame",
    null,
    { x: 0, y: 0, width: 1920, height: 1080 },
    [{ x: 100.4, y: 200.6, width: 300, height: 40 }],
  );
  assert.match(
    winScript,
    /\$g\.FillRectangle\(\[System\.Drawing\.Brushes\]::Black,100,201,300,40\)/,
  );

  // 2. End-to-end MCP masking across desktop_screenshot and llm_chat(includeScreenshot: true).
  const whitePng = makeSolidPng(100, 100, [240, 245, 250, 255]);
  let llmReceivedImage = null;
  const rawSnap = {
    window: WIN_HASH,
    controls: [
      {
        id: "1".repeat(64),
        role: "input",
        name: "API Key",
        x: 20,
        y: 30,
        width: 40,
        height: 20,
      },
      {
        id: "2".repeat(64),
        role: "button",
        name: "Sign In",
        x: 20,
        y: 70,
        width: 40,
        height: 20,
      },
    ],
    masks: [{ x: 65, y: 10, width: 25, height: 15 }],
  };
  assert.equal(extractMaskRects(rawSnap).length, 2);

  const realAccess = new Access({
    snapshot: async () => rawSnap,
    matches: async () => true,
    press: async () => true,
    close: () => {},
  });

  const server = createMcpServer({
    platform: "win32",
    delay: async () => {},
    access: realAccess,
    screen: {
      bounds: async () => ({ x: 0, y: 0, width: 100, height: 100 }),
      cursor: async () => ({ x: 50, y: 50 }),
      frame: async () => "data:image/png;base64," + whitePng.toString("base64"),
      crop: async () => "data:image/png;base64," + whitePng.toString("base64"),
    },
    gateway: {
      getConfig: () => ({ provider: "apivale", isConfigured: true, hasApiKey: true }),
      fetchModels: async () => ({ models: [] }),
      chat: async (_cfg, opts) => {
        llmReceivedImage = opts.imageDataUrl;
        return { text: "analyzed" };
      },
      markQuota: () => {},
    },
  });

  const shotRes = await server.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "desktop_screenshot", arguments: {} },
  });
  assert.equal(shotRes.result.isError, undefined);
  const meta = JSON.parse(shotRes.result.content[1].text);
  assert.equal(meta.maskedRegions, 2);

  const decoded = decodePng(Buffer.from(shotRes.result.content[0].data, "base64"));
  // Inside "API Key" input [20..60, 30..50] -> masked black!
  assert.deepEqual(pixelAt(decoded, 35, 40), [0, 0, 0, 255]);
  // Inside password mask [65..90, 10..25] -> masked black!
  assert.deepEqual(pixelAt(decoded, 75, 18), [0, 0, 0, 255]);
  // Inside "Sign In" button [20..60, 70..90] -> unmasked original color!
  assert.deepEqual(pixelAt(decoded, 35, 80), [240, 245, 250, 255]);

  // Verify llm_chat(includeScreenshot: true) also sends masked screenshot to vision model.
  await server.handleMessage({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {
      name: "llm_chat",
      arguments: { prompt: "What is on screen?", includeScreenshot: true },
    },
  });
  assert.ok(llmReceivedImage?.startsWith("data:image/png;base64,"));
  const llmDecoded = decodePng(
    Buffer.from(llmReceivedImage.split(",")[1], "base64"),
  );
  assert.deepEqual(pixelAt(llmDecoded, 35, 40), [0, 0, 0, 255]);
  assert.deepEqual(pixelAt(llmDecoded, 75, 18), [0, 0, 0, 255]);

  // Crop intersection projection check.
  const cropProjected = projectMasksToCapture(
    [{ x: 20, y: 30, width: 40, height: 20 }],
    { x: 0, y: 0, width: 100, height: 100 },
    { x: 300, y: 350, w: 500, h: 400 },
    0,
  );
  assert.equal(cropProjected.length, 1);
  assert.deepEqual(
    {
      x: cropProjected[0].x,
      y: cropProjected[0].y,
      width: cropProjected[0].width,
      height: cropProjected[0].height,
    },
    { x: 0, y: 0, width: 30, height: 15 },
  );
});

test("change-gated screenshots (ifChanged) and adaptive UIA settle (waitForChange) cut tokens and latency", async () => {
  const frameA = makeSolidPng(32, 32, [30, 60, 90, 255]);
  // 1-pixel +1 sub-threshold jitter must NOT count as a visual screen change.
  const rgbaJitter = Buffer.alloc(32 * 32 * 4);
  for (let i = 0; i < 32 * 32; i++) {
    rgbaJitter[i * 4] = 30;
    rgbaJitter[i * 4 + 1] = 60;
    rgbaJitter[i * 4 + 2] = 90;
    rgbaJitter[i * 4 + 3] = 255;
  }
  rgbaJitter[0] = 31;
  const frameJitter = encodePngRgba(32, 32, rgbaJitter);
  const frameB = makeSolidPng(32, 32, [220, 220, 220, 255]);

  assert.equal(
    framesChanged(
      computeFrameDigest(frameA, "image/png"),
      computeFrameDigest(frameJitter, "image/png"),
    ),
    false,
  );
  assert.equal(
    framesChanged(
      computeFrameDigest(frameA, "image/png"),
      computeFrameDigest(frameB, "image/png"),
    ),
    true,
  );

  let currentPng = frameA;
  let clock = 1000;
  let pollCount = 0;
  const beforeControls = [
    {
      id: "1".repeat(64),
      role: "button",
      name: "Open Dialog",
      x: 100,
      y: 100,
      width: 120,
      height: 40,
    },
  ];
  const afterControls = [
    ...beforeControls,
    {
      id: "2".repeat(64),
      role: "button",
      name: "Confirm",
      x: 300,
      y: 200,
      width: 100,
      height: 40,
    },
  ];
  let activeControls = beforeControls;

  const server = createMcpServer({
    platform: "win32",
    now: () => clock,
    delay: async (ms) => {
      clock += ms;
    },
    driver: {
      active: () => 1n,
      typing: () => false,
      move: async () => {},
      click: async () => {},
      press: async () => {},
      type: async () => {},
    },
    screen: {
      bounds: async () => ({ x: 0, y: 0, width: 1000, height: 1000 }),
      cursor: async () => ({ x: 160, y: 120 }),
      frame: async () => "data:image/png;base64," + currentPng.toString("base64"),
      crop: async () => "data:image/png;base64," + currentPng.toString("base64"),
    },
    access: {
      close: () => {},
      run: async (method) => {
        if (method === "snapshot") {
          pollCount++;
          // Simulate dialog appearing on the 2nd post-click poll (240ms).
          if (pollCount >= 3) activeControls = afterControls;
          return { window: WIN_HASH, controls: activeControls };
        }
        if (method === "press") return true;
        return true;
      },
    },
  });

  // 1. First screenshot with ifChanged: true returns image + changed: true.
  const s1 = await server.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "desktop_screenshot", arguments: { ifChanged: true } },
  });
  assert.equal(s1.result.content[0].type, "image");
  assert.equal(JSON.parse(s1.result.content[1].text).changed, true);

  // 2. Second screenshot with sub-pixel jitter omits image payload (0 image tokens!).
  currentPng = frameJitter;
  const s2 = await server.handleMessage({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "desktop_screenshot", arguments: { ifChanged: true } },
  });
  assert.equal(s2.result.content.length, 1);
  assert.equal(s2.result.content[0].type, "text");
  const s2Meta = JSON.parse(s2.result.content[0].text);
  assert.equal(s2Meta.changed, false);
  assert.equal(s2Meta.unchanged, true);

  // 3. Real visual change sends image again.
  currentPng = frameB;
  const s3 = await server.handleMessage({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "desktop_screenshot", arguments: { ifChanged: true } },
  });
  assert.equal(s3.result.content[0].type, "image");
  assert.equal(JSON.parse(s3.result.content[1].text).changed, true);

  // 4. Adaptive waitForChange exits early at 240ms (instead of full 2000ms) when Confirm button appears.
  await server.handleMessage({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "desktop_controls", arguments: {} },
  });
  const clickRes = await server.handleMessage({
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: {
      name: "desktop_click_control",
      arguments: {
        index: 1,
        waitForChange: true,
        changeTimeoutMs: 2000,
        controls: true,
      },
    },
  });
  assert.equal(clickRes.result.isError, undefined);
  const clickPayload = JSON.parse(clickRes.result.content[0].text);
  assert.equal(clickPayload.change.changed, true);
  assert.equal(clickPayload.change.addedCount, 1);
  assert.equal(clickPayload.change.waitedMs, 240);
  const postControls = JSON.parse(clickRes.result.content[1].text);
  assert.equal(postControls.total, 2);

  // Unit check for diffSnapshots dialog change detection.
  const diff = diffSnapshots(
    { id: "a", entries: [], texts: ["Step 1"] },
    { id: "a", entries: [], texts: ["Step 2"] },
  );
  assert.equal(diff.dialogChanged, true);
  assert.equal(diff.changed, true);
});

test("dryRun previews hit UIA controls, window resolution, and policy risks with zero side effects", async () => {
  const driverCalls = [];
  let focusCalled = false;
  const server = createMcpServer({
    platform: "win32",
    delay: async () => {},
    policy: normalizePolicy({
      desktop: { blockApps: ["regedit"] },
      limits: { maxActions: 1 },
    }),
    driver: {
      active: () => 1n,
      typing: () => false,
      move: async () => driverCalls.push("move"),
      click: async () => driverCalls.push("click"),
      press: async () => driverCalls.push("press"),
      type: async () => driverCalls.push("type"),
    },
    screen: {
      bounds: async () => ({ x: 0, y: 0, width: 1000, height: 1000 }),
      cursor: async () => ({ x: 100, y: 100 }),
      frame: async () => "",
      crop: async () => "",
    },
    windowsManager: {
      list: async ({ query }) => ({
        windows:
          !query || query === "Notepad"
            ? [
                {
                  process: "notepad",
                  title: "Untitled - Notepad",
                  isActive: true,
                  monitor: { x: 0, y: 0, width: 1000, height: 1000 },
                },
              ]
            : [],
      }),
      focus: async () => {
        focusCalled = true;
        return { ok: true, found: true, focused: true };
      },
      launch: async () => ({ ok: true }),
    },
    access: {
      close: () => {},
      run: async (method) => {
        if (method === "snapshot") {
          return {
            window: WIN_HASH,
            controls: [
              {
                id: "1".repeat(64),
                role: "button",
                name: "Delete File",
                x: 450,
                y: 480,
                width: 100,
                height: 40,
              },
            ],
          };
        }
        return true;
      },
    },
  });

  // 1. desktop_act dryRun resolves hitControl & dangerous shortcut risk without focusing or moving cursor.
  const dryAct = await server.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "desktop_act",
      arguments: {
        window: "Notepad",
        dryRun: true,
        steps: [
          { action: "click", x: 500, y: 500 },
          { action: "type", text: "secret-text" },
          { action: "press", text: "Alt+F4" },
        ],
      },
    },
  });
  assert.equal(dryAct.result.isError, undefined);
  const preview = JSON.parse(dryAct.result.content[0].text);
  assert.equal(preview.dryRun, true);
  assert.equal(preview.executed, 0);
  assert.equal(preview.window.found, true);
  assert.equal(preview.wouldRequireConfirmation, true);
  assert.ok(preview.risks.length >= 1);
  assert.deepEqual(preview.steps[0].hitControl, {
    index: 1,
    role: "button",
    name: "Delete File",
  });
  assert.equal(preview.steps[1].textLength, 11);
  assert.equal(preview.steps[1].text, undefined, "dryRun must not echo typed text");
  assert.equal(preview.steps[2].shortcut, "alt+f4");
  assert.equal(driverCalls.length, 0);
  assert.equal(focusCalled, false);

  // 2. desktop_click_control dryRun flags risky "Delete File" button without clicking.
  await server.handleMessage({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "desktop_controls", arguments: {} },
  });
  const dryClick = await server.handleMessage({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: {
      name: "desktop_click_control",
      arguments: { index: 1, dryRun: true },
    },
  });
  const clickPreview = JSON.parse(dryClick.result.content[0].text);
  assert.equal(clickPreview.dryRun, true);
  assert.equal(clickPreview.wouldMethod, "native_invoke");
  assert.equal(clickPreview.wouldRequireConfirmation, true);
  assert.equal(driverCalls.length, 0);

  // 3. Policy-blocked apps are STILL blocked during dryRun.
  const blockedDry = await server.handleMessage({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: {
      name: "desktop_act",
      arguments: {
        window: "regedit",
        dryRun: true,
        steps: [{ action: "wait", ms: 100 }],
      },
    },
  });
  assert.equal(blockedDry.result.isError, true);
  assert.match(blockedDry.result.content[0].text, /Blocked by GuiHand policy/);

  // 4. Action budget (maxActions: 1) was NOT consumed by dryRun calls!
  const realAct = await server.handleMessage({
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: {
      name: "desktop_act",
      arguments: { steps: [{ action: "wait", ms: 50 }] },
    },
  });
  assert.equal(realAct.result.isError, undefined);
});

test("single Esc aborts mid-wait immediately and double Esc (Esc×2) latches human confirmation gate", async () => {
  let clock = 1000;
  let escDown = false;
  let waitStartedResolve;
  const waitStarted = new Promise((r) => {
    waitStartedResolve = r;
  });
  const driverCalls = [];

  const server = createMcpServer({
    platform: "win32",
    // Even with confirm: "off", an explicit user Esc×2 emergency stop MUST require confirmation!
    policy: normalizePolicy({ confirm: "off" }),
    now: () => clock,
    delay: (ms) =>
      new Promise((resolve) => {
        if (ms >= 1000) waitStartedResolve();
        // Never resolves on its own during the test: abort must wake it immediately!
        if (ms < 100) resolve();
      }),
    driver: {
      active: () => 1n,
      typing: () => false,
      escapeHeld: () => escDown,
      move: async () => driverCalls.push("move"),
      click: async () => driverCalls.push("click"),
      press: async () => driverCalls.push("press"),
      type: async () => driverCalls.push("type"),
    },
    screen: {
      bounds: async () => ({ x: 0, y: 0, width: 1000, height: 1000 }),
      cursor: async () => ({ x: 500, y: 500 }),
      frame: async () => "",
      crop: async () => "",
    },
    access: {
      close: () => {},
      run: async () => ({ window: WIN_HASH, controls: [] }),
    },
  });

  // 1. Start a desktop_act blocked inside a 5000ms wait step.
  const inFlightAct = server.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "desktop_act",
      arguments: {
        steps: [
          { action: "wait", ms: 5000 },
          { action: "click", x: 500, y: 500 },
        ],
      },
    },
  });
  await waitStarted;

  // User presses Esc #1 -> immediate abort mid-wait, click never executes!
  escDown = true;
  assert.equal(server.emergencyStop.sample(), "single");
  escDown = false;
  server.emergencyStop.sample();

  const abortedRes = await inFlightAct;
  assert.equal(abortedRes.result.isError, true);
  assert.match(abortedRes.result.content[0].text, /Emergency stop \(Esc\)/);
  assert.equal(driverCalls.length, 0);
  assert.equal(server.emergencyStop.status().armed, false);

  // 2. User taps Esc #2 within 200ms (<= 600ms window) -> latches Emergency Stop!
  clock += 200;
  escDown = true;
  assert.equal(server.emergencyStop.sample(), "double");
  escDown = false;
  server.emergencyStop.sample();
  assert.equal(server.emergencyStop.status().armed, true);

  // Status endpoint reports emergencyStop.armed === true.
  const statusRes = await server.handleMessage({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "desktop_status", arguments: {} },
  });
  assert.equal(
    JSON.parse(statusRes.result.content[0].text).emergencyStop.armed,
    true,
  );

  // 3. Autonomous agent tries to retry desktop_act -> blocked by CONFIRMATION_REQUIRED!
  const retryArgs = { steps: [{ action: "click", x: 500, y: 500 }] };
  const gatedRes = await server.handleMessage({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "desktop_act", arguments: retryArgs },
  });
  assert.equal(gatedRes.result.isError, true);
  assert.match(gatedRes.result.content[0].text, /CONFIRMATION_REQUIRED/);
  assert.match(gatedRes.result.content[0].text, /emergency stop/i);
  assert.equal(driverCalls.length, 0);

  // 4. Human approves with single-use token -> executes and disarms emergencyStop latch!
  const token = /"confirm": "([0-9a-f]+)"/.exec(
    gatedRes.result.content[0].text,
  )?.[1];
  assert.ok(token);
  const resumedRes = await server.handleMessage({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "desktop_act", arguments: { ...retryArgs, confirm: token } },
  });
  assert.equal(resumedRes.result.isError, undefined);
  assert.equal(driverCalls.includes("click"), true);
  assert.equal(server.emergencyStop.status().armed, false);
  server.close();
});
