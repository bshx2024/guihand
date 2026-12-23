// Electron-free port of the action loop in main.js. Positions use the space
// of screen.bounds() and screen.cursor(), which must match driver.move().
const { setTimeout: sleep } = require("node:timers/promises");
const { validate } = require("../commands");
const {
  pointerMode,
  movedDuringAction,
  typeWindowsText,
} = require("../input-guard");
const { createOpen } = require("./open");

// Both need Electron (desktop capture and the image clipboard).
const unsupported = ["copy_region", "record"];
const marks = ["label", "box", "line"];

function toScreen(bounds, { x, y }) {
  return {
    x:
      bounds.x +
      Math.min(bounds.width - 1, Math.round((x * bounds.width) / 1000)),
    y:
      bounds.y +
      Math.min(bounds.height - 1, Math.round((y * bounds.height) / 1000)),
  };
}

function parseWaitMs(step) {
  const parsedMs =
    typeof step.ms === "number" && Number.isFinite(step.ms)
      ? step.ms
      : typeof step.text === "string" && /^\d+$/.test(step.text.trim())
        ? Number(step.text.trim())
        : 400;
  return Math.min(5000, Math.max(50, Math.round(parsedMs)));
}

// Rejects the whole batch before any input.
function supported(steps) {
  validate(steps);
  const blocked = steps.find((s) => unsupported.includes(s.action));
  if (blocked)
    throw Error(blocked.action.replace("_", " ") + " needs the desktop app.");
}

function createRunner({
  driver,
  screen,
  platform = process.platform,
  open = createOpen({ platform, driver }),
  onMark = () => {},
  slow = false,
  pointer,
  delay = sleep,
}) {
  const mode = pointerMode(pointer, platform);
  const windows = platform === "win32";
  // These drivers click wherever the pointer is, not at the point passed in.
  const exactClick = windows || platform === "linux";
  let busy = false;

  // Same policy as alignWindowsPointer, without Electron's DIP conversion:
  // the headless screen already reports the space SetCursorPos uses.
  async function align(target, current, { send, read }) {
    const atTarget = (p) => p.x === target.x && p.y === target.y;
    if (atTarget(current)) return;
    await send("move", target);
    const observed = await read();
    if (atTarget(observed)) return;
    if (!movedDuringAction(mode, target, observed)) {
      await send("move", target);
      if (atTarget(await read())) return;
    }
    throw Error("Paused · The pointer moved off target");
  }

  async function execute(steps, signal, verify = async () => {}, geometry) {
    let step, keyTarget;
    const abortError = () => {
      const reason = signal?.reason;
      if (reason instanceof Error) return reason;
      if (typeof reason === "string" && reason) return Error(reason);
      return Error("Cancelled");
    };
    const cancelled = () => {
      if (signal?.aborted) throw abortError();
    };
    // A cancel can land during any await, so check right before every input.
    // verify() can take a while, so look at the pointer again after it.
    const send = async (method, ...args) => {
      await verify(step, method);
      cancelled();
      // A wheel event lands at the cursor on every platform. A positioned
      // scroll, like a click at the cursor, must land on the exact point.
      const current = await check();
      const exact =
        (method === "click" && exactClick) ||
        (method === "scroll" && step.x != null);
      if (exact && (current.x !== last.x || current.y !== last.y))
        throw Error("Paused · The pointer moved off target");
      cancelled();
      if (
        windows &&
        (method === "press" || method === "type") &&
        (!keyTarget || driver.active() !== keyTarget)
      )
        throw Error("Paused · The target changed. Ask again.");
      await driver[method](...args);
      cancelled();
    };
    const read = async () => {
      const point = await screen.cursor();
      cancelled();
      return point;
    };
    const pause = (ms) => {
      cancelled();
      if (!signal) return delay(ms);
      return new Promise((resolve, reject) => {
        const onAbort = () => reject(abortError());
        signal.addEventListener("abort", onAbort, { once: true });
        Promise.resolve(delay(ms)).then(
          () => {
            signal.removeEventListener("abort", onAbort);
            if (signal.aborted) reject(abortError());
            else resolve();
          },
          (err) => {
            signal.removeEventListener("abort", onAbort);
            reject(err);
          },
        );
      });
    };
    // A bound batch moves in the geometry its targets were checked against.
    const bounds = geometry ?? (await screen.bounds());
    cancelled();
    let last = await screen.cursor();
    const check = async () => {
      const current = await read();
      if (movedDuringAction(mode, last, current) || driver.typing())
        throw Error("Paused · You took control");
      return current;
    };
    for (const s of steps) {
      step = s;
      const a = s.action;
      cancelled();
      // verify() enforces the original approval. Also pin the foreground
      // window across the waits in send(), including the last cursor read.
      if (windows && (a === "press" || a === "type" || a === "paste"))
        keyTarget = driver.active();
      const pointerInput = a.includes("click") || a === "scroll";
      let observed;
      if (!marks.includes(a) && a !== "open") observed = await check();
      if (marks.includes(a)) {
        const { action, x, y, w, h, text } = s;
        onMark({ action, x, y, w, h, text });
        continue;
      }
      if (a === "open") {
        await verify(s, "open");
        cancelled();
        await open(s.text);
        cancelled();
        await pause(220);
        continue;
      }
      if (a === "wait") {
        await pause(parseWaitMs(s));
        continue;
      }
      if (s.x != null && (a === "move" || pointerInput)) {
        const p = toScreen(bounds, s);
        const start = last;
        const frames = slow ? 16 : 1;
        for (let i = 1; i <= frames; i++) {
          // While verify() is pending, takeover is measured from the
          // previous position. Advance it only after the move succeeds.
          const next = {
            x: Math.round(start.x + ((p.x - start.x) * i) / frames),
            y: Math.round(start.y + ((p.y - start.y) * i) / frames),
          };
          await send("move", next);
          last = next;
          if (frames > 1) await pause(12);
        }
        if (a.includes("click")) await pause(15);
        if (a.includes("click") || (a === "scroll" && windows))
          observed = await check();
      }
      if (pointerInput && windows) await align(last, observed, { send, read });
      if (a.includes("click")) {
        const current = await check();
        if (exactClick) await align(last, current, { send, read });
        await send(
          "click",
          last,
          a === "right_click" ? "right" : "left",
          a === "double_click" ? 2 : 1,
        );
      }
      if (a === "scroll") {
        await check();
        await send("scroll", s.dy);
      }
      if (a === "press") await send("press", s.text, signal);
      if (a === "paste") {
        if (typeof driver.setClipboard !== "function") {
          throw Error(
            `Paste is not supported on ${platform} without clipboard write access (refused sending Ctrl+V/Cmd+V to prevent leaking stale clipboard content).`,
          );
        }
        await verify(step, "paste");
        await check();
        if (windows && (!keyTarget || driver.active() !== keyTarget)) {
          throw Error("Paused · The target changed. Ask again.");
        }
        await driver.setClipboard(s.text);
        await send(
          "press",
          platform === "darwin" ? "primary+v" : "ctrl+v",
          signal,
        );
      }
      // Paced like the app, stopping once the foreground window changes. Each
      // character still goes through send(), so cancel and verify apply.
      if (a === "type" && windows)
        await typeWindowsText(
          s.text,
          { active: () => driver.active(), type: (c) => send("type", c) },
          check,
          pause,
          keyTarget,
        );
      else if (a === "type") {
        // One code point per helper on Linux, so focus, takeover and cancel
        // are checked before each one, and a cancel stops the running helper.
        const linux = platform === "linux";
        for (const chunk of linux ? [...s.text] : s.text.match(/.{1,60}/gsu)) {
          await check();
          await send("type", chunk, signal);
          await pause(12);
        }
      }
      await pause(slow ? 250 : 55);
    }
    return "";
  }

  async function plan(steps, { bounds, cursor } = {}) {
    const cloned = Array.isArray(steps)
      ? steps.map((s) => (s && typeof s === "object" ? { ...s } : s))
      : steps;
    supported(cloned);
    const targetBounds = bounds ?? (await screen.bounds());
    const startCursor = cursor ?? (await screen.cursor());
    let virtualCursor = { ...startCursor };
    const planned = cloned.map((s, idx) => {
      const a = s.action;
      const entry = { step: idx + 1, action: a };
      if (a === "open") {
        entry.app = s.text;
      } else if (a === "wait") {
        entry.waitMs = parseWaitMs(s);
      } else if (a === "press") {
        entry.shortcut = s.text;
      } else if (a === "type" || a === "paste") {
        entry.textLength = [...String(s.text || "")].length;
      } else if (marks.includes(a)) {
        entry.normalized = { x: s.x, y: s.y };
        if (s.w != null) entry.size = { w: s.w, h: s.h };
      } else {
        const pointerInput = a.includes("click") || a === "scroll";
        if (s.x != null && (a === "move" || pointerInput)) {
          virtualCursor = toScreen(targetBounds, s);
          entry.normalized = { x: s.x, y: s.y };
        }
        entry.screenPoint = { ...virtualCursor };
        if (a === "scroll") entry.dy = s.dy;
      }
      return entry;
    });
    return {
      dryRun: true,
      monitor: targetBounds,
      startCursor,
      endCursor: virtualCursor,
      steps: planned,
    };
  }

  // verify(step, method) runs before every input and throws to stop the batch.
  // `bounds` is the geometry verify() checks the display against.
  async function act(steps, { signal, verify, bounds, dryRun = false } = {}) {
    if (dryRun) return plan(steps, { bounds });
    supported(steps);
    if (busy) throw Error("Paused · Another action is pending.");
    busy = true;
    try {
      return await execute(steps, signal, verify, bounds);
    } finally {
      busy = false;
    }
  }

  return { act, plan };
}

module.exports = { createRunner, supported, toScreen, parseWaitMs };
