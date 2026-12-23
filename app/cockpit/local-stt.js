// Optional local offline Speech-to-Text bridge using Python `faster-whisper`.
// - Keeps a persistent warm Python daemon once invoked so model weights stay
//   loaded in memory for sub-second transcription.
// - Writes incoming audio bytes to a private temp file and removes it immediately.
// - Fails gracefully with { available: false } if Python or faster-whisper is missing.
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const LOCAL_STT_SCRIPT = String.raw`
import json, os, sys, time
try:
    import av, numpy as np
    from faster_whisper import WhisperModel
except Exception as exc:
    sys.stdout.write(json.dumps({"ready": False, "error": str(exc)}) + "\n")
    sys.stdout.flush()
    sys.exit(2)

MAX_AUDIO_SAMPLES = 16000 * 60  # Cap decoded audio at 60 seconds (prevent decompression bomb)

def decode_mono_16k(audio_path):
    with av.open(audio_path) as container:
        resampler = av.AudioResampler(format="fltp", layout="mono", rate=16000)
        chunks = []
        total = 0
        for frame in container.decode(audio=0):
            for out_frame in resampler.resample(frame):
                arr = out_frame.to_ndarray().reshape(-1)
                total += arr.size
                if total > MAX_AUDIO_SAMPLES:
                    raise ValueError("Audio duration exceeds 60s limit")
                chunks.append(arr)
        for out_frame in resampler.resample(None):
            arr = out_frame.to_ndarray().reshape(-1)
            total += arr.size
            if total > MAX_AUDIO_SAMPLES:
                raise ValueError("Audio duration exceeds 60s limit")
            chunks.append(arr)
    if not chunks:
        return np.zeros((0,), dtype=np.float32)
    return np.concatenate(chunks).astype(np.float32, copy=False)

model_name = os.environ.get("GUIHAND_LOCAL_WHISPER_MODEL", "base")
device = os.environ.get("GUIHAND_LOCAL_WHISPER_DEVICE", "auto")
compute_type = os.environ.get("GUIHAND_LOCAL_WHISPER_COMPUTE", "int8")
try:
    beam_size = max(1, min(5, int(os.environ.get("GUIHAND_LOCAL_STT_BEAM_SIZE", "2"))))
except Exception:
    beam_size = 2

try:
    model = WhisperModel(model_name, device=device, compute_type=compute_type)
except Exception:
    model = WhisperModel(model_name, device="cpu", compute_type="int8")

sys.stdout.write(json.dumps({"ready": True, "backend": "local-whisper", "model": model_name, "beamSize": beam_size}) + "\n")
sys.stdout.flush()

for raw in sys.stdin:
    raw = raw.strip()
    if not raw:
        continue
    try:
        req = json.loads(raw)
        audio_path = req.get("path", "")
        lang = req.get("language") or None
        raw_hint = str(req.get("hint") or "").strip()[:160]
        audio = decode_mono_16k(audio_path)
        if audio.size == 0:
            sys.stdout.write(json.dumps({"ok": True, "text": "", "language": lang, "metrics": None}) + "\n")
            sys.stdout.flush()
            continue
        rms = float(np.sqrt(np.mean(np.square(audio))))
        peak = float(np.max(np.abs(audio)))
        if peak < 0.015 and rms < 0.003:
            sys.stdout.write(json.dumps({"ok": True, "text": "", "language": lang, "metrics": None}) + "\n")
            sys.stdout.flush()
            continue
        t0 = time.perf_counter()
        audio_ms = round((audio.size / 16000.0) * 1000.0, 1)
        prompt = None
        if lang is None or str(lang).startswith("zh"):
            base_prompt = (
                "以下是简体中文普通话桌面与浏览器操控指令：打开记事本、计算器、微信、Chrome浏览器、"
                "标签页、点击按钮、输入文字、读取内容、写入、保存、关闭窗口、确认、取消。"
            )
            prompt = f"{base_prompt} 当前窗口：{raw_hint}。" if raw_hint else base_prompt
        segments, info = model.transcribe(
            audio,
            language=lang,
            initial_prompt=prompt,
            vad_filter=False,
            condition_on_previous_text=False,
            no_speech_threshold=0.6,
            log_prob_threshold=-1.0,
            beam_size=beam_size,
        )
        seg_list = list(segments)
        elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 1)
        rtf = round(elapsed_ms / max(1.0, audio_ms), 3)
        text = "".join(seg.text for seg in seg_list).strip()
        metrics = None
        if seg_list:
            total_dur = 0.0
            weighted_lp = 0.0
            max_nsp = 0.0
            max_cr = 0.0
            for seg in seg_list:
                dur = max(0.05, float(getattr(seg, "end", 0.0)) - float(getattr(seg, "start", 0.0)))
                lp = float(getattr(seg, "avg_logprob", 0.0) or 0.0)
                nsp = float(getattr(seg, "no_speech_prob", 0.0) or 0.0)
                cr = float(getattr(seg, "compression_ratio", 1.0) or 1.0)
                total_dur += dur
                weighted_lp += lp * dur
                if nsp > max_nsp:
                    max_nsp = nsp
                if cr > max_cr:
                    max_cr = cr
            avg_lp = round(weighted_lp / max(0.05, total_dur), 4)
            max_nsp = round(max_nsp, 4)
            max_cr = round(max_cr, 4)
            metrics = {
                "avgLogprob": avg_lp,
                "noSpeechProb": max_nsp,
                "compressionRatio": max_cr,
            }
        sys.stdout.write(json.dumps({
            "ok": True,
            "text": text,
            "language": getattr(info, "language", lang),
            "metrics": metrics,
            "elapsedMs": elapsed_ms,
            "audioMs": audio_ms,
            "rtf": rtf,
        }) + "\n")
    except Exception as exc:
        sys.stdout.write(json.dumps({"ok": False, "error": str(exc)}) + "\n")
    sys.stdout.flush()
`;

// Optional CPU-fast Chinese offline backend via sherpa-onnx SenseVoice (zero hard dependency).
const SENSEVOICE_STT_SCRIPT = String.raw`
import json, os, sys, time
try:
    import av, numpy as np, sherpa_onnx
except Exception as exc:
    sys.stdout.write(json.dumps({"ready": False, "error": f"sherpa-onnx unavailable: {exc}"}) + "\n")
    sys.stdout.flush()
    sys.exit(2)

model_dir = os.environ.get("GUIHAND_SENSEVOICE_MODEL_DIR", "").strip()
if not model_dir or not os.path.isdir(model_dir):
    sys.stdout.write(json.dumps({"ready": False, "error": "GUIHAND_SENSEVOICE_MODEL_DIR is not set or missing"}) + "\n")
    sys.stdout.flush()
    sys.exit(2)

model_path = os.path.join(model_dir, "model.int8.onnx")
if not os.path.isfile(model_path):
    model_path = os.path.join(model_dir, "model.onnx")
tokens_path = os.path.join(model_dir, "tokens.txt")
if not os.path.isfile(model_path) or not os.path.isfile(tokens_path):
    sys.stdout.write(json.dumps({"ready": False, "error": "model(.int8).onnx or tokens.txt missing in GUIHAND_SENSEVOICE_MODEL_DIR"}) + "\n")
    sys.stdout.flush()
    sys.exit(2)

try:
    threads = max(1, min(8, int(os.environ.get("GUIHAND_SENSEVOICE_THREADS", "4"))))
except Exception:
    threads = 4
recognizer = sherpa_onnx.OfflineRecognizer.from_sense_voice(
    model=model_path,
    tokens=tokens_path,
    num_threads=threads,
    use_itn=True,
    provider="cpu",
)
sys.stdout.write(json.dumps({"ready": True, "backend": "local-sensevoice", "model": os.path.basename(model_path)}) + "\n")
sys.stdout.flush()

MAX_AUDIO_SAMPLES = 16000 * 60  # Cap decoded audio at 60 seconds (prevent decompression bomb)

def decode_mono_16k(audio_path):
    with av.open(audio_path) as container:
        resampler = av.AudioResampler(format="fltp", layout="mono", rate=16000)
        chunks = []
        total = 0
        for frame in container.decode(audio=0):
            for out_frame in resampler.resample(frame):
                arr = out_frame.to_ndarray().reshape(-1)
                total += arr.size
                if total > MAX_AUDIO_SAMPLES:
                    raise ValueError("Audio duration exceeds 60s limit")
                chunks.append(arr)
        for out_frame in resampler.resample(None):
            arr = out_frame.to_ndarray().reshape(-1)
            total += arr.size
            if total > MAX_AUDIO_SAMPLES:
                raise ValueError("Audio duration exceeds 60s limit")
            chunks.append(arr)
    if not chunks:
        return np.zeros((0,), dtype=np.float32)
    return np.concatenate(chunks).astype(np.float32, copy=False)

for raw in sys.stdin:
    raw = raw.strip()
    if not raw:
        continue
    try:
        req = json.loads(raw)
        audio = decode_mono_16k(req.get("path", ""))
        if audio.size == 0:
            sys.stdout.write(json.dumps({"ok": True, "text": "", "elapsedMs": 0.0, "audioMs": 0.0, "rtf": 0.0}) + "\n")
            sys.stdout.flush()
            continue
        audio_ms = round((audio.size / 16000.0) * 1000.0, 1)
        t0 = time.perf_counter()
        stream = recognizer.create_stream()
        stream.accept_waveform(16000, audio)
        recognizer.decode_stream(stream)
        elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 1)
        rtf = round(elapsed_ms / max(1.0, audio_ms), 3)
        text = str(getattr(stream.result, "text", "") or "").strip()
        sys.stdout.write(json.dumps({
            "ok": True,
            "text": text,
            "language": req.get("language") or "zh",
            "metrics": None,
            "elapsedMs": elapsed_ms,
            "audioMs": audio_ms,
            "rtf": rtf,
        }) + "\n")
    except Exception as exc:
        sys.stdout.write(json.dumps({"ok": False, "error": str(exc)}) + "\n")
    sys.stdout.flush()
`;

function sanitizeSttHint(hints, maxLen = 160) {
  const list = Array.isArray(hints) ? hints : hints ? [hints] : [];
  const seen = new Set();
  const kept = [];
  let total = 0;
  for (const item of list) {
    if (typeof item !== "string") continue;
    const clean = item
      .replace(/[\u0000-\u001f\u007f]+/g, " ")
      .replace(/["'`<>\\/*\[\]{}();:!?@#$%^&+=|]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 24)
      .trim();
    if (!clean || clean.length < 2) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    const added = kept.length ? clean.length + 1 : clean.length;
    if (total + added > maxLen) break;
    seen.add(key);
    kept.push(clean);
    total += added;
  }
  return kept.join("、");
}

function normalizeSttMetrics(raw) {
  if (!raw || typeof raw !== "object") return null;
  const avgLogprob = Number(raw.avgLogprob);
  const noSpeechProb = Number(raw.noSpeechProb);
  const compressionRatio = Number(raw.compressionRatio);
  if (
    !Number.isFinite(avgLogprob) ||
    !Number.isFinite(noSpeechProb) ||
    !Number.isFinite(compressionRatio)
  ) {
    return null;
  }
  return {
    avgLogprob,
    noSpeechProb,
    compressionRatio,
    lowConfidence:
      avgLogprob < -0.65 || noSpeechProb > 0.55 || compressionRatio > 2.4,
  };
}

function resolveBackendScript(backend) {
  const chosen = String(backend || process.env.GUIHAND_LOCAL_STT_BACKEND || "whisper")
    .trim()
    .toLowerCase();
  if (chosen === "sensevoice") {
    return { name: "local-sensevoice", script: SENSEVOICE_STT_SCRIPT };
  }
  if (chosen === "auto") {
    const dir = String(process.env.GUIHAND_SENSEVOICE_MODEL_DIR || "").trim();
    if (dir && fs.existsSync(dir)) {
      return { name: "local-sensevoice", script: SENSEVOICE_STT_SCRIPT };
    }
  }
  return { name: "local-whisper", script: LOCAL_STT_SCRIPT };
}

const LOCAL_STT_ENV_KEYS = [
  "SystemRoot",
  "WINDIR",
  "PATH",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "HOME",
  "APPDATA",
  "LOCALAPPDATA",
  "ProgramData",
  "ProgramFiles",
  "ProgramFiles(x86)",
  "HF_HOME",
  "HUGGINGFACE_HUB_CACHE",
  "CUDA_PATH",
  "GUIHAND_LOCAL_WHISPER_MODEL",
  "GUIHAND_LOCAL_WHISPER_DEVICE",
  "GUIHAND_LOCAL_WHISPER_COMPUTE",
  "GUIHAND_LOCAL_STT_BEAM_SIZE",
  "GUIHAND_SENSEVOICE_MODEL_DIR",
  "GUIHAND_SENSEVOICE_THREADS",
];

function pickLocalSttEnv(sourceEnv = process.env, extra = {}) {
  const out = {};
  for (const key of LOCAL_STT_ENV_KEYS) {
    if (typeof sourceEnv[key] === "string") out[key] = sourceEnv[key];
  }
  return { ...out, ...extra };
}

function createLocalStt({
  pythonBin = process.env.GUIHAND_PYTHON || (process.platform === "win32" ? "python" : "python3"),
  spawnImpl = spawn,
  backend = process.env.GUIHAND_LOCAL_STT_BACKEND || "whisper",
  model = process.env.GUIHAND_LOCAL_WHISPER_MODEL || "base",
  beamSize = process.env.GUIHAND_LOCAL_STT_BEAM_SIZE,
  timeoutMs = 45_000,
  maxQueueSize = 4,
} = {}) {
  const resolved = resolveBackendScript(backend);
  let daemon = null;
  let busy = Promise.resolve();
  let queuedCount = 0;

  function dispose() {
    const current = daemon;
    daemon = null;
    if (current?.child && current.child.exitCode === null) {
      try {
        current.child.kill();
      } catch {}
    }
  }

  function ensureDaemon() {
    if (daemon && !daemon.dead && daemon.child.exitCode === null) {
      return Promise.resolve(daemon);
    }
    return new Promise((resolve, reject) => {
      const child = spawnImpl(pythonBin, ["-u", "-c", resolved.script], {
        shell: false,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
        env: pickLocalSttEnv(process.env, {
          GUIHAND_LOCAL_WHISPER_MODEL: model,
          ...(beamSize !== undefined ? { GUIHAND_LOCAL_STT_BEAM_SIZE: String(beamSize) } : {}),
        }),
      });
      const state = {
        child,
        buffer: "",
        waiter: null,
        dead: false,
        stderr: "",
      };
      let readySettled = false;

      const failAll = (err) => {
        if (state.dead) return;
        state.dead = true;
        if (daemon === state) daemon = null;
        if (!readySettled) {
          readySettled = true;
          reject(err);
        }
        if (state.waiter) {
          const w = state.waiter;
          state.waiter = null;
          w.reject(err);
        }
      };

      child.once("error", (err) => failAll(err));
      child.once("close", (code) => {
        failAll(
          Object.assign(
            Error(state.stderr.trim() || `Local STT exited (${code})`),
            { unavailable: true },
          ),
        );
      });
      child.stderr.setEncoding("utf8").on("data", (d) => {
        state.stderr = (state.stderr + d).slice(-1000);
      });
      child.stdout.setEncoding("utf8").on("data", (chunk) => {
        state.buffer += chunk;
        if (state.buffer.length > 1024 * 1024) {
          failAll(Error("Local STT daemon output exceeded 1 MB limit."));
          try {
            child.kill();
          } catch {}
          return;
        }
        let nl;
        while ((nl = state.buffer.indexOf("\n")) >= 0) {
          const line = state.buffer.slice(0, nl).trim();
          state.buffer = state.buffer.slice(nl + 1);
          if (!line) continue;
          let parsed;
          try {
            parsed = JSON.parse(line);
          } catch {
            continue;
          }
          if (!readySettled) {
            readySettled = true;
            if (!parsed.ready) {
              const err = Object.assign(
                Error(parsed.error || "faster-whisper not installed"),
                { unavailable: true },
              );
              failAll(err);
              try {
                child.kill();
              } catch {}
              return;
            }
            daemon = state;
            resolve(state);
            continue;
          }
          if (state.waiter) {
            const w = state.waiter;
            state.waiter = null;
            w.resolve(parsed);
          }
        }
      });
    });
  }

  async function transcribe(
    audioBuffer,
    { mimeType = "audio/webm", language, hints, signal } = {},
  ) {
    if (!Buffer.isBuffer(audioBuffer) || audioBuffer.length === 0) {
      throw Error("audioBuffer must be a non-empty Buffer.");
    }
    if (signal?.aborted) {
      throw Object.assign(signal.reason || Error("STT cancelled before enqueue"), {
        cancelled: true,
      });
    }
    if (queuedCount >= maxQueueSize) {
      throw Object.assign(Error("Local STT queue is full; please try again shortly."), {
        status: 429,
        queueFull: true,
      });
    }
    queuedCount++;
    const safeHint = sanitizeSttHint(hints);
    const task = busy.then(async () => {
      // Preemption guard: drop stale queued requests (e.g. cancelled Early STT)
      // BEFORE spawning or occupying the single serial Python worker!
      if (signal?.aborted) {
        throw Object.assign(signal.reason || Error("STT cancelled while queued"), {
          cancelled: true,
        });
      }
      const state = await ensureDaemon();
      const ext = mimeType.includes("wav")
        ? ".wav"
        : mimeType.includes("mp4") || mimeType.includes("m4a") || mimeType.includes("aac")
          ? ".m4a"
          : mimeType.includes("ogg")
            ? ".ogg"
            : ".webm";
      const tmpDir = await fs.promises.mkdtemp(
        path.join(os.tmpdir(), "guihand-stt-"),
      );
      await fs.promises.chmod(tmpDir, 0o700).catch(() => {});
      const audioFile = path.join(tmpDir, `input${ext}`);
      try {
        await fs.promises.writeFile(audioFile, audioBuffer);
        const reply = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            if (state.waiter) state.waiter = null;
            dispose();
            reject(Error("Local STT timed out."));
          }, timeoutMs);
          timer.unref?.();
          state.waiter = {
            resolve: (val) => {
              clearTimeout(timer);
              resolve(val);
            },
            reject: (err) => {
              clearTimeout(timer);
              reject(err);
            },
          };
          state.child.stdin.write(
            JSON.stringify({
              path: audioFile,
              language: language ? String(language).split("-")[0] : undefined,
              ...(safeHint ? { hint: safeHint } : {}),
            }) + "\n",
          );
        });
        if (!reply?.ok) {
          throw Error(reply?.error || "Local STT failed.");
        }
        return {
          ok: true,
          backend: resolved.name,
          model,
          text: String(reply.text || "").trim(),
          metrics: normalizeSttMetrics(reply.metrics),
          ...(Number.isFinite(Number(reply.elapsedMs))
            ? { elapsedMs: Number(reply.elapsedMs) }
            : {}),
          ...(Number.isFinite(Number(reply.audioMs))
            ? { audioMs: Number(reply.audioMs) }
            : {}),
          ...(Number.isFinite(Number(reply.rtf)) ? { rtf: Number(reply.rtf) } : {}),
        };
      } finally {
        await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      }
    }).finally(() => {
      queuedCount = Math.max(0, queuedCount - 1);
    });
    busy = task.catch(() => {});
    return task;
  }

  return {
    transcribe,
    close: dispose,
  };
}

module.exports = {
  LOCAL_STT_SCRIPT,
  SENSEVOICE_STT_SCRIPT,
  resolveBackendScript,
  sanitizeSttHint,
  normalizeSttMetrics,
  pickLocalSttEnv,
  createLocalStt,
};
