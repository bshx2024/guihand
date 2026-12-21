// Emergency stop monitor for physical Escape presses:
// - Single Esc during an active action immediately aborts the running action
//   (including mid-wait or mid-open steps).
// - Double Esc (two Esc presses within doubleTapWindowMs) aborts all in-flight
//   requests AND latches an emergency-stop gate requiring human confirmation
//   before any subsequent mutating tool call can execute.

function createEmergencyStop({
  isEscapeHeld,
  onSingleEscape = () => {},
  onDoubleEscape = () => {},
  now = () => performance.now(),
  doubleTapWindowMs = 600,
  pollIntervalMs = 25,
  autoPoll = true,
} = {}) {
  let wasDown = false;
  let lastTapAt = -Infinity;
  let armed = false;
  let triggeredAt = null;
  let reason = null;
  let activeWatchers = 0;
  let pollTimer = null;
  let lingerTimer = null;

  function stopPolling() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (lingerTimer) {
      clearTimeout(lingerTimer);
      lingerTimer = null;
    }
  }

  function scheduleLingerStop() {
    if (activeWatchers > 0 || !pollTimer) return;
    if (lingerTimer) clearTimeout(lingerTimer);
    lingerTimer = setTimeout(() => {
      lingerTimer = null;
      if (activeWatchers === 0) {
        stopPolling();
        wasDown = false;
      }
    }, doubleTapWindowMs + 150);
    lingerTimer.unref?.();
  }

  function startPolling() {
    if (!autoPoll || typeof isEscapeHeld !== "function") return;
    if (lingerTimer) {
      clearTimeout(lingerTimer);
      lingerTimer = null;
    }
    if (!pollTimer) {
      try {
        wasDown = Boolean(isEscapeHeld());
      } catch {
        wasDown = false;
      }
      pollTimer = setInterval(() => {
        sample();
      }, pollIntervalMs);
      pollTimer.unref?.();
    }
  }

  function trigger(customReason = "Paused · Emergency stop (Esc×2)") {
    armed = true;
    triggeredAt = Math.round(now());
    reason = customReason;
    lastTapAt = -Infinity;
    onDoubleEscape(Error(customReason));
  }

  function sample() {
    if (typeof isEscapeHeld !== "function") return null;
    let down = false;
    try {
      down = Boolean(isEscapeHeld());
    } catch {
      down = false;
    }
    const risingEdge = down && !wasDown;
    wasDown = down;
    if (!risingEdge) return null;

    const ts = now();
    if (ts - lastTapAt <= doubleTapWindowMs) {
      trigger("Paused · Emergency stop (Esc×2)");
      return "double";
    }
    lastTapAt = ts;
    onSingleEscape(Error("Paused · Emergency stop (Esc)"));
    scheduleLingerStop();
    return "single";
  }

  function watch() {
    activeWatchers++;
    startPolling();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      activeWatchers = Math.max(0, activeWatchers - 1);
      scheduleLingerStop();
    };
  }

  function clear() {
    armed = false;
    triggeredAt = null;
    reason = null;
  }

  function status() {
    return {
      armed,
      triggeredAt,
      reason,
    };
  }

  function close() {
    activeWatchers = 0;
    stopPolling();
  }

  return {
    sample,
    watch,
    trigger,
    clear,
    status,
    close,
  };
}

module.exports = { createEmergencyStop };
