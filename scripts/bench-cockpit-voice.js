// Offline deterministic Voice Replay & Latency Benchmark for GuiHand Cockpit.
// Zero network, zero real mic, zero destructive OS actions.
//
// Usage:
//   node scripts/bench-cockpit-voice.js
//   node scripts/bench-cockpit-voice.js --json
//   node scripts/bench-cockpit-voice.js --local-stt-smoke
const path = require("node:path");
const os = require("node:os");
const { createVadTracker } = require("../app/cockpit/vad");
const { isStopUtterance, matchInstantCommand } = require("../app/cockpit/instant");
const { createCockpitOrchestrator } = require("../app/cockpit/orchestrator");
const { createMcpServer } = require("../app/headless/mcp");
const { createLocalStt } = require("../app/cockpit/local-stt");

const args = new Set(process.argv.slice(2));
const JSON_OUT = args.has("--json");
const STT_SMOKE = args.has("--local-stt-smoke");

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(1));
}

function summarize(values) {
  return {
    n: values.length,
    p50: percentile(values, 50),
    p95: percentile(values, 95),
    max: values.length ? Number(Math.max(...values).toFixed(1)) : 0,
  };
}

// 1. VAD endpoint & truncation replay across silenceEndMs candidates
function runVadReplay() {
  const stepMs = 30;
  const scenarios = [
    // Normal short command: 900ms speech -> silence
    {
      name: "clean_short",
      frames: [...Array(30).fill(0.08), ...Array(60).fill(0.001)],
      speechEndIdx: 29,
      expectTruncation: false,
    },
    // Slow Chinese utterance with 650ms mid-sentence hesitation ("打开……那个……记事本")
    {
      name: "zh_mid_pause_650ms",
      frames: [
        ...Array(15).fill(0.09),
        ...Array(22).fill(0.001), // 660ms pause
        ...Array(15).fill(0.085),
        ...Array(60).fill(0.001),
      ],
      speechEndIdx: 51,
      expectEarlyEnd: true,
    },
    // Steady fan/AC hum after speech (0.02, ~19 dB below peak)
    {
      name: "steady_fan_after_speech",
      frames: [
        ...Array(25).fill(0.18),
        ...Array(60).fill(0.02),
      ],
      speechEndIdx: 24,
      expectNoiseEscape: true,
    },
    // Quiet modulated tail syllable (>6 dB swing) -> silence
    {
      name: "modulated_tail",
      frames: [
        ...Array(20).fill(0.16),
        ...[0.05, 0.015, 0.048, 0.014, 0.052, 0.016, 0.045, 0.015, 0.05, 0.015, 0.045, 0.015],
        ...Array(60).fill(0.001),
      ],
      speechEndIdx: 31,
      expectNoNoiseEscape: true,
    },
  ];

  const results = [];
  for (const silenceEndMs of [500, 700, 900, 1100]) {
    let truncatedMidPause = 0;
    let fanEscaped = false;
    let modulatedFalseEscape = false;
    let cleanEndpointMs = null;
    let fanEndpointMs = null;

    for (const sc of scenarios) {
      const vad = createVadTracker({ silenceEndMs, noiseEscapeMs: 750 });
      let recording = false;
      let endedAt = null;
      let endReason = null;
      for (let i = 0; i < sc.frames.length; i++) {
        const now = i * stepMs;
        const out = vad.step(sc.frames[i], now, { activeBusy: false, recording });
        for (const ev of out.events) {
          if (ev.type === "begin_capture") recording = true;
          if (ev.type === "discard_capture") recording = false;
          if (ev.type === "end_capture") {
            recording = false;
            endedAt = now;
            endReason = ev.reason;
          }
        }
        if (endedAt !== null) break;
      }
      const deltaFromTrueEnd =
        endedAt !== null ? endedAt - sc.speechEndIdx * stepMs : null;
      if (sc.name === "clean_short") cleanEndpointMs = deltaFromTrueEnd;
      if (sc.name === "zh_mid_pause_650ms" && endedAt !== null && endedAt < sc.speechEndIdx * stepMs) {
        truncatedMidPause++;
      }
      if (sc.name === "steady_fan_after_speech") {
        fanEscaped = endReason === "noise_escape";
        fanEndpointMs = deltaFromTrueEnd;
      }
      if (sc.name === "modulated_tail" && endReason === "noise_escape") {
        modulatedFalseEscape = true;
      }
    }

    results.push({
      silenceEndMs,
      cleanEndpointMs,
      truncatedMidPause,
      fanEscaped,
      fanEndpointMs,
      modulatedFalseEscape,
    });
  }
  return results;
}

// 2. Instant command & stop-word routing accuracy corpus
function runInstantCorpus() {
  const cases = [
    // Stop words
    { text: "停", fg: "chrome.exe", expect: "stop" },
    { text: "停下来", fg: "Notepad", expect: "stop" },
    { text: "请帮我停止吧", fg: "chrome.exe", expect: "stop" },
    { text: "取消", fg: "chrome.exe", expect: "stop" },
    { text: "stop stop", fg: "chrome.exe", expect: "stop" },
    // Must NOT be stop words
    { text: "取消订单", fg: "chrome.exe", expect: "llm" },
    { text: "停止录制", fg: "chrome.exe", expect: "llm" },
    { text: "stop the timer", fg: "chrome.exe", expect: "llm" },
    // Instant reversible actions
    { text: "刷新页面", fg: "chrome.exe", expect: "instant" },
    { text: "刷新页面", fg: "Notepad", expect: "llm" },
    { text: "新建标签页", fg: "msedge.exe", expect: "instant" },
    { text: "下一页", fg: "Notepad", expect: "instant" },
    { text: "往下滑三下", fg: "chrome.exe", expect: "instant" },
    { text: "打开记事本", fg: "chrome.exe", expect: "instant" },
    { text: "撤销", fg: "Notepad", expect: "instant" },
    // Anti-tasky & negation traps
    { text: "别关闭", fg: "chrome.exe", expect: "llm" },
    { text: "不要刷新页面", fg: "chrome.exe", expect: "llm" },
    { text: "刷新页面然后保存", fg: "chrome.exe", expect: "llm" },
    { text: "打开记事本并写一段总结", fg: "chrome.exe", expect: "llm" },
    { text: "取消订单并退款", fg: "chrome.exe", expect: "llm" },
  ];

  let passed = 0;
  const failures = [];
  for (const c of cases) {
    let actual = "llm";
    if (isStopUtterance(c.text)) actual = "stop";
    else if (matchInstantCommand(c.text, { foregroundProcess: c.fg })) actual = "instant";
    if (actual === c.expect) passed++;
    else failures.push({ ...c, actual });
  }
  return { total: cases.length, passed, failures };
}

// 3. Orchestrator end-to-end phase timing (instant vs simulated LLM)
async function runOrchestratorBench(iterations = 15) {
  process.env.GUIHAND_KEYCHAIN = "0";
  process.env.GUIHAND_AUDIT = "0";
  process.env.GUIHAND_POLICY = path.join(os.tmpdir(), "guihand-bench-no-policy.json");

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const instantActionMs = [];
  const llmFirstActionMs = [];
  const llmTotalMs = [];

  const mcp = createMcpServer({
    platform: "win32",
    delay: async () => {},
    driver: {
      active: () => 1,
      typing: () => false,
      move: async () => {},
      click: async () => {},
      scroll: async () => {},
      press: async () => sleep(8),
      type: async () => {},
      setClipboard: async () => {},
      open: async () => {},
    },
    screen: {
      bounds: async () => ({ x: 0, y: 0, width: 1920, height: 1080 }),
      cursor: async () => ({ x: 500, y: 500 }),
      frame: async () => "",
      crop: async () => "",
    },
    windowsManager: {
      list: async () => ({
        windows: [{ process: "chrome.exe", title: "Google Chrome", isForeground: true }],
      }),
      focus: async () => ({ ok: true, found: true, focused: true }),
      launch: async () => ({ ok: true }),
    },
    access: {
      close: () => {},
      run: async () => ({ window: "a".repeat(64), controls: [] }),
    },
  });

  let latestTiming = null;
  const orch = createCockpitOrchestrator({
    mcpServer: mcp,
    aimLeadMs: 0,
    delay: async () => {},
    onEvent: (ev) => {
      if (ev.type === "phase_timing") latestTiming = ev;
    },
    streamChat: async (_cfg, { onLine }) => {
      // Simulate realistic ~180ms TTFT fast cloud model
      await sleep(180);
      await onLine('{"op":"say","text":"好的"}');
      await sleep(20);
      await onLine('{"op":"desktop_act","window":"chrome.exe","steps":[{"action":"press","text":"pagedown"}]}');
      await onLine('{"op":"done","text":"完成"}');
      return { text: "" };
    },
  });

  try {
    for (let i = 0; i < iterations; i++) {
      latestTiming = null;
      await orch.submitUtterance("刷新页面", { source: "voice" });
      if (latestTiming?.mode === "instant") instantActionMs.push(latestTiming.totalMs);

      latestTiming = null;
      await orch.submitUtterance("帮我看看当前网页并翻一页", { source: "voice" });
      if (latestTiming?.mode === "llm") {
        llmFirstActionMs.push(latestTiming.firstActionMs ?? latestTiming.totalMs);
        llmTotalMs.push(latestTiming.totalMs);
      }
    }
  } finally {
    await orch.close();
  }

  return {
    instantTotalMs: summarize(instantActionMs),
    llmFirstActionMs: summarize(llmFirstActionMs),
    llmTotalMs: summarize(llmTotalMs),
  };
}

// 4. Optional local Whisper warm smoke test (synthetic 1s silent+tone WAV)
function makeSyntheticWav(durationSec = 1.0, sampleRate = 16000) {
  const numSamples = Math.floor(durationSec * sampleRate);
  const dataBytes = numSamples * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    const amp = t > 0.2 && t < 0.7 ? 0.12 * Math.sin(2 * Math.PI * 440 * t) : 0;
    buf.writeInt16LE(Math.round(amp * 32767), 44 + i * 2);
  }
  return buf;
}

async function runSttSmoke() {
  const stt = createLocalStt({
    backend: process.env.GUIHAND_LOCAL_STT_BACKEND || "whisper",
    model: process.env.GUIHAND_LOCAL_WHISPER_MODEL || "base",
  });
  try {
    const wav = makeSyntheticWav(1.0);
    const t0 = Date.now();
    const cold = await stt.transcribe(wav, { mimeType: "audio/wav", language: "zh" });
    const coldWallMs = Date.now() - t0;
    const t1 = Date.now();
    const warm = await stt.transcribe(wav, { mimeType: "audio/wav", language: "zh" });
    const warmWallMs = Date.now() - t1;
    return {
      ok: true,
      backend: warm.backend,
      model: warm.model,
      coldWallMs,
      warmWallMs,
      warmInferMs: warm.elapsedMs ?? null,
      warmRtf: warm.rtf ?? null,
    };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  } finally {
    stt.close();
  }
}

async function main() {
  const report = {
    at: new Date().toISOString(),
    vadReplay: runVadReplay(),
    instantCorpus: runInstantCorpus(),
    orchestratorBench: await runOrchestratorBench(15),
    ...(STT_SMOKE ? { localSttSmoke: await runSttSmoke() } : {}),
  };

  if (JSON_OUT) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log("=== GuiHand Offline Voice Replay Benchmark ===");
  console.log("\n[1] VAD silenceEndMs Replay (noiseEscapeMs = 750ms)");
  console.log("silenceEndMs | cleanEndpointMs | truncatedMidPause(660ms) | fanEscaped | fanEndpointMs | modulatedFalseEscape");
  for (const r of report.vadReplay) {
    console.log(
      `${String(r.silenceEndMs).padStart(12)} | ${String(r.cleanEndpointMs).padStart(15)} | ${String(r.truncatedMidPause).padStart(24)} | ${String(r.fanEscaped).padStart(10)} | ${String(r.fanEndpointMs).padStart(13)} | ${r.modulatedFalseEscape}`,
    );
  }

  console.log(`\n[2] Instant Command & Stop-Word Corpus: ${report.instantCorpus.passed}/${report.instantCorpus.total}`);
  if (report.instantCorpus.failures.length) {
    console.log("Failures:", report.instantCorpus.failures);
  }

  const ob = report.orchestratorBench;
  console.log("\n[3] Orchestrator Phase Timing (ms, simulated 180ms TTFT LLM)");
  console.log(`  instant total     : p50=${ob.instantTotalMs.p50} p95=${ob.instantTotalMs.p95} max=${ob.instantTotalMs.max}`);
  console.log(`  llm first_action  : p50=${ob.llmFirstActionMs.p50} p95=${ob.llmFirstActionMs.p95} max=${ob.llmFirstActionMs.max}`);
  console.log(`  llm total         : p50=${ob.llmTotalMs.p50} p95=${ob.llmTotalMs.p95} max=${ob.llmTotalMs.max}`);

  if (report.localSttSmoke) {
    const s = report.localSttSmoke;
    console.log("\n[4] Local STT Warm Smoke (1.0s synthetic WAV)");
    if (s.ok) {
      console.log(`  backend=${s.backend} model=${s.model} coldWallMs=${s.coldWallMs} warmWallMs=${s.warmWallMs} warmInferMs=${s.warmInferMs} rtf=${s.warmRtf}`);
    } else {
      console.log(`  unavailable: ${s.error}`);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
