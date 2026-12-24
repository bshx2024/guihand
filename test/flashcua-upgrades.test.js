"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const {
  encodePngRgba,
  decodePng,
  cropPngBuffer,
} = require("../app/headless/mask");
const {
  computeFrameDigest,
  computeDirtyRegion,
} = require("../app/headless/change-detector");
const {
  parseActionLine,
  parseCompactActionLine,
} = require("../app/cockpit/orchestrator");

function makeSolidPng(width, height, r, g, b, patch = null) {
  const buf = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const o = i * 4;
    buf[o] = r;
    buf[o + 1] = g;
    buf[o + 2] = b;
    buf[o + 3] = 255;
  }
  if (patch) {
    for (let y = patch.y; y < Math.min(height, patch.y + patch.h); y++) {
      for (let x = patch.x; x < Math.min(width, patch.x + patch.w); x++) {
        const o = (y * width + x) * 4;
        buf[o] = patch.r;
        buf[o + 1] = patch.g;
        buf[o + 2] = patch.b;
        buf[o + 3] = 255;
      }
    }
  }
  return encodePngRgba(width, height, buf);
}

test("cropPngBuffer crops exact normalized region and rejects non-PNG input", () => {
  const png = makeSolidPng(80, 80, 10, 20, 30, {
    x: 40,
    y: 40,
    w: 20,
    h: 20,
    r: 250,
    g: 100,
    b: 50,
  });
  const cropped = cropPngBuffer(png, { x: 500, y: 500, w: 250, h: 250 });
  assert.ok(cropped);
  assert.deepEqual(cropped.pixelRect, { x: 40, y: 40, width: 20, height: 20 });
  const decoded = decodePng(cropped.buffer);
  assert.equal(decoded.width, 20);
  assert.equal(decoded.height, 20);
  assert.equal(decoded.pixels[0], 250);
  assert.equal(decoded.pixels[1], 100);
  assert.equal(decoded.pixels[2], 50);
  assert.equal(cropPngBuffer(Buffer.from("not-a-png"), { x: 0, y: 0, w: 100, h: 100 }), null);
});

test("computeDirtyRegion detects localized change, handles padding, and falls back on large/mismatched frames", () => {
  const basePng = makeSolidPng(160, 160, 20, 20, 20);
  // Change only the top-left 1/8 x 1/8 cell (20x20 px)
  const smallChangePng = makeSolidPng(160, 160, 20, 20, 20, {
    x: 0,
    y: 0,
    w: 20,
    h: 20,
    r: 240,
    g: 240,
    b: 240,
  });
  // Change almost the entire screen
  const hugeChangePng = makeSolidPng(160, 160, 240, 240, 240);
  const resizedPng = makeSolidPng(80, 80, 20, 20, 20);

  const dBase = computeFrameDigest(basePng, "image/png");
  const dSmall = computeFrameDigest(smallChangePng, "image/png");
  const dHuge = computeFrameDigest(hugeChangePng, "image/png");
  const dResized = computeFrameDigest(resizedPng, "image/png");

  // First frame
  const first = computeDirtyRegion(null, dBase);
  assert.equal(first.changed, true);
  assert.equal(first.crop, null);
  assert.equal(first.reason, "no_previous_frame");

  // Identical frame
  const same = computeDirtyRegion(dBase, dBase);
  assert.equal(same.changed, false);
  assert.equal(same.reason, "identical_hash");

  // Single cell changed
  const dirty = computeDirtyRegion(dBase, dSmall);
  assert.equal(dirty.changed, true);
  assert.equal(dirty.changedBlocks, 1);
  assert.deepEqual(dirty.crop, { x: 0, y: 0, w: 125, h: 125 });
  assert.ok(dirty.areaRatio < 0.02);

  // With 1-cell padding
  const padded = computeDirtyRegion(dBase, dSmall, { padCells: 1 });
  assert.deepEqual(padded.crop, { x: 0, y: 0, w: 250, h: 250 });

  // Huge change falls back to full frame
  const huge = computeDirtyRegion(dBase, dHuge);
  assert.equal(huge.changed, true);
  assert.equal(huge.crop, null);
  assert.equal(huge.reason, "area_exceeds_threshold");

  // Resolution mismatch falls back to full frame
  const mismatch = computeDirtyRegion(dBase, dResized);
  assert.equal(mismatch.changed, true);
  assert.equal(mismatch.crop, null);
  assert.equal(mismatch.reason, "size_mismatch");
});

test("parseCompactActionLine parses valid <10-token ops and rejects prose or out-of-range coords", () => {
  assert.deepEqual(parseActionLine("c 420 315"), {
    op: "desktop_act",
    steps: [{ action: "click", x: 420, y: 315 }],
  });
  assert.deepEqual(parseActionLine("dc 100 200"), {
    op: "desktop_act",
    steps: [{ action: "double_click", x: 100, y: 200 }],
  });
  assert.deepEqual(parseActionLine("rc 500 500"), {
    op: "desktop_act",
    steps: [{ action: "right_click", x: 500, y: 500 }],
  });
  assert.deepEqual(parseActionLine("m 10 20"), {
    op: "desktop_act",
    steps: [{ action: "move", x: 10, y: 20 }],
  });
  assert.deepEqual(parseActionLine("sc 500 500 -3"), {
    op: "desktop_act",
    steps: [{ action: "scroll", x: 500, y: 500, deltaY: -3 }],
  });
  assert.deepEqual(parseActionLine("k ctrl+s"), {
    op: "desktop_act",
    steps: [{ action: "press", text: "ctrl+s" }],
  });
  assert.deepEqual(parseActionLine('p "你好\\n世界"'), {
    op: "desktop_act",
    steps: [{ action: "paste", text: "你好\n世界" }],
  });
  assert.deepEqual(parseActionLine('t "hello"'), {
    op: "desktop_act",
    steps: [{ action: "type", text: "hello" }],
  });
  assert.deepEqual(parseActionLine("w 300"), {
    op: "desktop_act",
    steps: [{ action: "wait", ms: 300 }],
  });
  assert.deepEqual(parseActionLine("cc 3 Submit"), {
    op: "click_control",
    index: 3,
    name: "Submit",
  });
  assert.deepEqual(parseActionLine("fw Notepad"), {
    op: "focus_window",
    query: "Notepad",
  });
  assert.deepEqual(parseActionLine("la calculator"), {
    op: "launch_app",
    query: "calculator",
  });
  assert.deepEqual(parseActionLine("rt"), { op: "read_text", maxChars: 4000 });
  assert.deepEqual(parseActionLine("ss"), { op: "screenshot" });
  assert.deepEqual(parseActionLine("ss 100 200 300 400"), {
    op: "screenshot",
    crop: { x: 100, y: 200, w: 300, h: 400 },
  });
  assert.deepEqual(parseActionLine("ok: 已完成"), { op: "done", text: "已完成" });

  // JSON lines keep working identically
  assert.deepEqual(parseActionLine('{"op":"done","text":"hi"}'), {
    op: "done",
    text: "hi",
  });

  // Invalid bounds / non-actions must NEVER trigger compact actions
  assert.equal(parseCompactActionLine("c 1200 300"), null);
  assert.equal(parseCompactActionLine("c -5 100"), null);
  assert.equal(parseCompactActionLine("w 10"), null);
  assert.equal(parseCompactActionLine("k not a key"), null);
  assert.equal(parseCompactActionLine("done with this task"), null);
  assert.equal(parseCompactActionLine("I clicked the button"), null);
  assert.equal(parseCompactActionLine("已帮你打开记事本"), null);
  assert.deepEqual(parseActionLine("已帮你打开记事本"), {
    op: "say",
    text: "已帮你打开记事本",
    plainText: true,
  });
});

test("desktop_screenshot delta mode returns cropped masked PNG on localized change", async () => {
  const { createMcpServer } = require("../app/headless/mcp");

  const frame1 = makeSolidPng(160, 160, 20, 20, 20);
  const frame2 = makeSolidPng(160, 160, 20, 20, 20, {
    x: 0,
    y: 0,
    w: 20,
    h: 20,
    r: 250,
    g: 250,
    b: 250,
  });
  let currentFrame = frame1;

  const server = createMcpServer({
    screen: {
      bounds: async () => ({ x: 0, y: 0, width: 160, height: 160 }),
      cursor: async () => ({ x: 10, y: 10 }),
      frame: async () => `data:image/png;base64,${currentFrame.toString("base64")}`,
      crop: async () => `data:image/png;base64,${currentFrame.toString("base64")}`,
    },
    access: {
      close: () => {},
      masks: async () => [{ x: 0, y: 0, width: 10, height: 10 }],
      getLastStatus: () => "ok",
      run: async () => ({ controls: [], masks: [] }),
    },
    windows: { list: async () => ({ windows: [] }) },
    audit: { record: () => {} },
  });

  // First capture: full frame (no previous frame)
  const r1 = await server.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "desktop_screenshot", arguments: { delta: true } },
  });
  assert.ok(!r1.result.isError, r1.result.content[0]?.text);
  const meta1 = JSON.parse(r1.result.content.find((c) => c.type === "text").text);
  assert.equal(meta1.delta, false);
  assert.equal(meta1.deltaFallback, "no_previous_frame");
  const img1 = r1.result.content.find((c) => c.type === "image");
  assert.equal(decodePng(Buffer.from(img1.data, "base64")).width, 160);

  // Second capture: localized change -> cropped PNG with sensitive mask intact (pixel 0,0 is black)
  currentFrame = frame2;
  const r2 = await server.handleMessage({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "desktop_screenshot", arguments: { delta: true } },
  });
  assert.ok(!r2.result.isError, r2.result.content[0]?.text);
  const meta2 = JSON.parse(r2.result.content.find((c) => c.type === "text").text);
  assert.equal(meta2.delta, true);
  assert.equal(meta2.maskedRegions, 1);
  assert.deepEqual(meta2.deltaCrop, { x: 0, y: 0, w: 125, h: 125 });
  const img2Buf = Buffer.from(
    r2.result.content.find((c) => c.type === "image").data,
    "base64",
  );
  const decoded2 = decodePng(img2Buf);
  assert.equal(decoded2.width, 20);
  assert.equal(decoded2.height, 20);
  // Pixel (0,0) must still be masked black!
  assert.equal(decoded2.pixels[0], 0);
  assert.equal(decoded2.pixels[1], 0);
  assert.equal(decoded2.pixels[2], 0);
});
