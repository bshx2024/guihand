// Shared two-stage energy VAD with steady-noise escape (browser + Node).
// Prevents steady background noise (fan / AC hum) from keeping an utterance
// open indefinitely while keeping normal pauses safe from word truncation.
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  } else {
    root.GuiHandVad = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  function rmsToDb(rms) {
    if (!Number.isFinite(rms) || rms <= 0) return -120;
    return 20 * Math.log10(rms);
  }

  function createVadTracker(options = {}) {
    const cfg = {
      softPauseMs: options.softPauseMs ?? 180,
      hardBargeMs: options.hardBargeMs ?? 380,
      idleConfirmMs: options.idleConfirmMs ?? 200,
      transientResetMs: options.transientResetMs ?? 220,
      // Conservative default keeps slow Chinese utterances intact; noiseEscapeMs
      // closes steady fan/AC hum promptly instead of waiting forever.
      silenceEndMs: options.silenceEndMs ?? 1100,
      noiseEscapeMs: options.noiseEscapeMs ?? 750,
      noiseEscapeBelowPeakDb: options.noiseEscapeBelowPeakDb ?? 10.0,
      noiseSteadyDb: options.noiseSteadyDb ?? 6.0,
      maxUtteranceMs: options.maxUtteranceMs ?? 25000,
      initialNoiseFloor: options.initialNoiseFloor ?? 0.004,
      busyMinThreshold: options.busyMinThreshold ?? 0.024,
      busyMaxThreshold: options.busyMaxThreshold ?? 0.10,
      busyNoiseMult: options.busyNoiseMult ?? 3.5,
      idleMinThreshold: options.idleMinThreshold ?? 0.006,
      idleMaxThreshold: options.idleMaxThreshold ?? 0.05,
      idleNoiseMult: options.idleNoiseMult ?? 2.0,
    };

    let noiseFloor = cfg.initialNoiseFloor;
    let speechStartAt = null;
    let lastVoiceAt = null;
    let lastTickAt = null;
    let speechConfirmed = false;
    let softPauseSent = false;
    let peakRms = 0;
    let steadyStartAt = null;
    let steadyLoDb = 0;
    let steadyHiDb = 0;

    function resetUtterance() {
      speechStartAt = null;
      lastVoiceAt = null;
      speechConfirmed = false;
      softPauseSent = false;
      peakRms = 0;
      steadyStartAt = null;
      steadyLoDb = 0;
      steadyHiDb = 0;
    }

    function computeThreshold(activeBusy) {
      if (activeBusy) {
        return Math.max(
          cfg.busyMinThreshold,
          Math.min(cfg.busyMaxThreshold, noiseFloor * cfg.busyNoiseMult),
        );
      }
      return Math.max(
        cfg.idleMinThreshold,
        Math.min(cfg.idleMaxThreshold, noiseFloor * cfg.idleNoiseMult),
      );
    }

    function step(rms, now, { activeBusy = false, recording = false } = {}) {
      const events = [];
      const level = Number.isFinite(rms) && rms > 0 ? rms : 0;
      const db = rmsToDb(level);
      const threshold = computeThreshold(activeBusy);
      const voiced = level >= threshold;
      lastTickAt = now;

      if (speechStartAt === null && !voiced) {
        noiseFloor = noiseFloor * 0.96 + level * 0.04;
      }

      if (voiced) {
        if (speechStartAt === null) {
          speechStartAt = now;
          speechConfirmed = false;
          peakRms = level;
          steadyStartAt = null;
          if (!activeBusy) {
            events.push({ type: "begin_capture" });
          }
        } else if (level > peakRms) {
          peakRms = level;
        }
        lastVoiceAt = now;

        const heldMs = now - speechStartAt;
        if (heldMs >= cfg.softPauseMs && !softPauseSent) {
          softPauseSent = true;
          events.push({ type: "soft_pause", paused: true });
        }

        const confirmMs = activeBusy ? cfg.hardBargeMs : cfg.idleConfirmMs;
        if (heldMs >= confirmMs && !speechConfirmed) {
          speechConfirmed = true;
          if (activeBusy) {
            events.push({ type: "barge_in", reason: "Voice barge-in" });
            events.push({ type: "begin_capture" });
          }
        }

        // Steady-noise escape: sound is still above threshold (e.g. loud fan/AC hum
        // right next to the mic), yet stays >= 10 dB below peak speech and within a
        // narrow 6 dB band for noiseEscapeMs. Real speech modulates far wider.
        if (speechConfirmed && cfg.noiseEscapeMs > 0 && peakRms > 0) {
          const peakDb = rmsToDb(peakRms);
          if (db <= peakDb - cfg.noiseEscapeBelowPeakDb) {
            if (steadyStartAt === null) {
              steadyStartAt = now;
              steadyLoDb = db;
              steadyHiDb = db;
            } else {
              const nextLo = Math.min(steadyLoDb, db);
              const nextHi = Math.max(steadyHiDb, db);
              if (nextHi - nextLo <= cfg.noiseSteadyDb) {
                steadyLoDb = nextLo;
                steadyHiDb = nextHi;
              } else {
                steadyStartAt = now;
                steadyLoDb = db;
                steadyHiDb = db;
              }
            }
            if (now - steadyStartAt >= cfg.noiseEscapeMs) {
              // Promote steady hum to the new room noise floor so it won't retrigger.
              const steadyRms = Math.pow(10, steadyHiDb / 20);
              noiseFloor = Math.max(noiseFloor, steadyRms);
              resetUtterance();
              events.push({ type: "end_capture", reason: "noise_escape" });
              return { events, threshold, noiseFloor, speechConfirmed: false };
            }
          } else {
            steadyStartAt = null;
          }
        }
      } else {
        steadyStartAt = null;
        if (speechStartAt !== null && !speechConfirmed && lastVoiceAt !== null && now - lastVoiceAt > cfg.transientResetMs) {
          const wasSoftPaused = softPauseSent;
          resetUtterance();
          if (wasSoftPaused) {
            events.push({ type: "soft_pause", paused: false });
          }
          if (recording) {
            events.push({ type: "discard_capture", reason: "transient_noise" });
          }
        }
        if (
          recording &&
          speechConfirmed &&
          lastVoiceAt !== null &&
          now - lastVoiceAt >= cfg.silenceEndMs
        ) {
          resetUtterance();
          events.push({ type: "end_capture", reason: "silence" });
        }
      }

      if (
        recording &&
        speechConfirmed &&
        speechStartAt !== null &&
        now - speechStartAt >= cfg.maxUtteranceMs
      ) {
        resetUtterance();
        events.push({ type: "end_capture", reason: "max_duration" });
      }

      return { events, threshold, noiseFloor, speechConfirmed };
    }

    return {
      step,
      reset: resetUtterance,
      get noiseFloor() {
        return noiseFloor;
      },
      get speechConfirmed() {
        return speechConfirmed;
      },
      get softPauseSent() {
        return softPauseSent;
      },
      get lastTickAt() {
        return lastTickAt;
      },
      config: cfg,
    };
  }

  return { rmsToDb, createVadTracker };
});
