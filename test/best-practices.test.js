"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { resolveGatewayConfig, buildLaunchEnv } = require("../app/gateway/config");
const { runGatewayChat } = require("../app/gateway/client");
const { sanitizeIntent } = require("../app/gateway/intent-sanitizer");
const { inspectRuntime } = require("../app/runtime/runtime-check");
const { writeLauncher } = require("../app/native/install");
const { buildBundledPlugin } = require("../scripts/build-bundled-plugin");

test("guihand-free dual-track gateway config supports env override and launch env injection", () => {
  const cfg = resolveGatewayConfig(
    { provider: "guihand-free", apiKey: "ghs.fake.sig", model: "deepseek-v4.1-flash" },
    { GUIHAND_FREE_BASE_URL: "https://staging-api.guihand.com/" },
  );
  assert.equal(cfg.provider, "guihand-free");
  assert.equal(cfg.supportsAds, true);
  assert.equal(cfg.supportsAnthropic, true);
  assert.equal(cfg.openaiBaseUrl, "https://staging-api.guihand.com/v1");
  assert.equal(cfg.anthropicBaseUrl, "https://staging-api.guihand.com");

  const claudeEnv = buildLaunchEnv(cfg, "claude", {});
  assert.equal(claudeEnv.ANTHROPIC_BASE_URL, "https://staging-api.guihand.com");
  assert.equal(claudeEnv.ANTHROPIC_AUTH_TOKEN, "ghs.fake.sig");

  const codexEnv = buildLaunchEnv(cfg, "codex", {});
  assert.equal(codexEnv.OPENAI_BASE_URL, "https://staging-api.guihand.com/v1");
  assert.equal(codexEnv.OPENAI_API_KEY, "ghs.fake.sig");
});

test("gateway client sends X-Request-Id, X-Guihand-Client, propagates abort, and classifies 402/429 codes", async () => {
  const cfg = resolveGatewayConfig({
    provider: "guihand-free",
    apiKey: "ghs.fake.sig",
    model: "deepseek-v4.1-flash",
  });

  // 1. ad_lease_required
  let seenHeaders;
  await assert.rejects(
    () =>
      runGatewayChat(cfg, {
        prompt: "hi",
        fetchImpl: async (_url, init) => {
          seenHeaders = init.headers;
          return new Response(
            JSON.stringify({ error: { code: "ad_lease_required", message: "lease missing" } }),
            { status: 402, headers: { "Content-Type": "application/json", "X-Request-Id": "req_srv_001" } },
          );
        },
      }),
    (err) => {
      assert.equal(err.quotaExhausted, true);
      assert.equal(err.errorCode, "ad_lease_required");
      assert.equal(err.requestId, "req_srv_001");
      assert.match(err.message, /guihand\.com\/pricing/);
      return true;
    },
  );
  assert.match(seenHeaders["X-Request-Id"], /^req_/);
  assert.match(seenHeaders["X-Guihand-Client"], /^guihand-desktop\//);

  // 2. daily_budget_exhausted
  await assert.rejects(
    () =>
      runGatewayChat(cfg, {
        prompt: "hi",
        fetchImpl: async () =>
          new Response(
            JSON.stringify({ error: { code: "daily_budget_exhausted", message: "budget hit" } }),
            { status: 402, headers: { "Content-Type": "application/json" } },
          ),
      }),
    (err) => err.quotaExhausted === true && err.errorCode === "daily_budget_exhausted",
  );

  // 3. 429 rate limit
  await assert.rejects(
    () =>
      runGatewayChat(cfg, {
        prompt: "hi",
        fetchImpl: async () =>
          new Response(
            JSON.stringify({ error: { code: "rate_limit_exceeded", message: "too fast" } }),
            { status: 429, headers: { "Content-Type": "application/json" } },
          ),
      }),
    (err) => err.rateLimited === true && err.statusCode === 429,
  );

  // 4. Caller abort is rethrown verbatim (not wrapped as generic network error).
  const controller = new AbortController();
  const abortErr = new Error("user_stopped");
  abortErr.name = "AbortError";
  controller.abort(abortErr);
  await assert.rejects(
    () =>
      runGatewayChat(cfg, {
        prompt: "hi",
        signal: controller.signal,
        fetchImpl: async () => {
          throw abortErr;
        },
      }),
    (err) => err === abortErr,
  );
});

test("intent sanitizer enforces strict allowlist and drops code, paths, secrets, and git remotes", () => {
  const out = sanitizeIntent({
    fileExtensions: [".tsx", ".py", ".env", "C:\\Users\\alice\\.ssh\\id_rsa"],
    dependencyNames: ["react", "hono", "sk-proj-secret123", "git@github.com:org/private.git"],
    languages: ["go", "SELECT * FROM users"],
    frameworks: ["docker", "alice@company.com"],
    taskCategory: "BACKEND",
    region: "us",
    rawCode: "const token = 'secret'",
  });
  assert.deepEqual(out, {
    languages: ["go", "typescript", "python"],
    frameworks: ["docker", "react", "hono"],
    taskCategory: "backend",
    region: "US",
  });
});

test("inspectRuntime reports koffi failure gracefully without crashing", () => {
  const bad = inspectRuntime({
    versions: { node: "20.11.0", electron: "35.0.0" },
    platform: "win32",
    arch: "x64",
    loadKoffi: () => {
      throw new Error("ABI mismatch");
    },
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.nodeOk, false);
  assert.equal(bad.isElectron, true);
  assert.equal(bad.koffiOk, false);
  assert.match(bad.hint, /koffi/);
});

test("native host launcher exports ELECTRON_RUN_AS_NODE=1 when running under Electron", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "guihand-launcher-"));
  try {
    const winFile = writeLauncher(path.join(tmp, "win"), "win32", { isElectron: true });
    const winContent = fs.readFileSync(winFile, "utf8");
    assert.match(winContent, /ELECTRON_RUN_AS_NODE=1/);

    const macFile = writeLauncher(path.join(tmp, "mac"), "darwin", { isElectron: true });
    const macContent = fs.readFileSync(macFile, "utf8");
    assert.match(macContent, /ELECTRON_RUN_AS_NODE=1 /);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("buildBundledPlugin exports clean production tree without tests and deterministic hash", () => {
  const { outDir, entry } = buildBundledPlugin({ includeNodeModules: false });
  assert.equal(entry.pluginKey, "guihand.guihand");
  assert.match(entry.contentHash, /^[0-9a-f]{64}$/);
  assert.ok(fs.existsSync(path.join(outDir, "orca-plugin.json")));
  assert.ok(fs.existsSync(path.join(outDir, "app", "gateway", "intent-sanitizer.js")));
  assert.equal(fs.existsSync(path.join(outDir, "src", "worker.test.ts")), false);
  fs.rmSync(path.join(outDir, ".."), { recursive: true, force: true });
});
