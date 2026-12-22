const { Worker } = require("node:worker_threads");
const { extractMaskRects } = require("../headless/mask");

const WORKER_ENV_KEYS = {
  windows: [
    "SystemRoot",
    "WINDIR",
    "TEMP",
    "TMP",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "ProgramData",
    "ProgramFiles",
    "ComSpec",
  ],
  linux: [
    "DISPLAY",
    "XAUTHORITY",
    "HOME",
    "DBUS_SESSION_BUS_ADDRESS",
    "XDG_RUNTIME_DIR",
    "WAYLAND_DISPLAY",
    "HYPRLAND_INSTANCE_SIGNATURE",
    "XDG_SESSION_TYPE",
    "PATH",
  ],
};

function pickWorkerEnv(adapterSpec, sourceEnv = process.env) {
  const keys = WORKER_ENV_KEYS[adapterSpec];
  if (!keys) return {};
  const out = {};
  for (const key of keys) {
    if (typeof sourceEnv[key] === "string") out[key] = sourceEnv[key];
  }
  return out;
}

function workerAdapter(
  adapterSpec = "mac",
  { stateless = false, env, graceMs = 80, allowCustom = false } = {},
) {
  let worker = null;
  let nextReqId = 1;
  let lastStatus = "idle";

  function close(terminateDelayMs = 400) {
    const old = worker;
    if (!old) return;
    worker = null;
    try {
      old.postMessage({ method: "close" });
    } catch {}
    const timeout = setTimeout(() => {
      old.terminate().catch(() => {});
    }, terminateDelayMs);
    timeout.unref?.();
    old.once("exit", () => clearTimeout(timeout));
  }

  function invoke(method, { signal, check, ...target } = {}) {
    const fail =
      method === "snapshot" || method === "readText" || method === "focused"
        ? null
        : false;
    if (
      signal?.aborted ||
      (!worker &&
        !stateless &&
        method !== "snapshot" &&
        method !== "readText" &&
        method !== "focused")
    ) {
      lastStatus = signal?.aborted ? "aborted" : "error";
      return Promise.resolve(fail);
    }
    if (!worker) {
      worker = new Worker(require.resolve("./worker"), {
        workerData: {
          adapter: adapterSpec,
          allowCustom: Boolean(allowCustom || process.env.NODE_TEST_CONTEXT),
        },
        env: env ?? pickWorkerEnv(adapterSpec),
        stdout: true,
        stderr: true,
      });
      const created = worker;
      const reset = () => {
        if (created === worker) worker = null;
      };
      worker.on("error", reset).once("exit", reset);
      worker.unref?.();
    }
    const current = worker;
    const reqId = nextReqId++;
    const aborted = new Int32Array(new SharedArrayBuffer(4));
    current.ref?.();
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        current.off("message", onMessage).off("error", onCrash).off("exit", onCrash);
        signal?.removeEventListener("abort", onAbort);
        if (current === worker) current.unref?.();
        resolve(value);
      };
      const onMessage = (msg) => {
        if (!msg || msg.id !== reqId) return;
        if (msg.type === "check") {
          Promise.resolve(check ? check() : true)
            .then((ok) => {
              if (!settled) {
                current.postMessage({
                  id: reqId,
                  type: "checkResult",
                  ok: ok !== false,
                });
              }
            })
            .catch(() => {
              if (!settled) {
                current.postMessage({ id: reqId, type: "checkResult", ok: false });
              }
            });
          return;
        }
        if (msg.type === "result") {
          lastStatus =
            typeof msg.status === "string" && msg.status
              ? msg.status
              : msg.value === null
                ? "error"
                : "ok";
          finish(msg.value);
        }
      };
      const onAbort = () => {
        lastStatus = "aborted";
        Atomics.store(aborted, 0, 1);
        if (current === worker) close(graceMs);
        finish(fail);
      };
      const onCrash = () => {
        lastStatus = "error";
        if (current === worker) worker = null;
        finish(fail);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      current.on("message", onMessage).once("error", onCrash).once("exit", onCrash);
      current.postMessage({ id: reqId, method, target, aborted });
    });
  }

  return {
    close: () => close(400),
    snapshot: (options) => invoke("snapshot", options),
    readText: (options) => invoke("readText", options),
    focused: (options) => invoke("focused", options),
    matches: (options) => invoke("matches", options),
    press: (options) => invoke("press", options),
    getLastStatus: () => lastStatus,
  };
}

function macAdapter() {
  return workerAdapter("mac", { stateless: false });
}

// Exactly one operation can access the active snapshot. A timeout invalidates
// subsequent targeting. Never replay input if the outcome is uncertain.
class Access {
  constructor(adapter, limit) {
    this.adapter = adapter;
    this.limit = limit;
    this.lastStatus = "idle";
  }
  getLastStatus() {
    return this.lastStatus;
  }
  close() {
    this.pending?.abort();
    this.adapter?.close?.();
  }
  async run(method, target = {}) {
    if (!this.adapter || (this.pending && method !== "snapshot")) {
      this.lastStatus = "error";
      return null;
    }
    this.pending?.abort();
    const controller = (this.pending = new AbortController());
    const { signal } = controller;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.limit ?? (method === "snapshot" ? 310 : 520));
    timer.unref?.();
    try {
      const result = await this.adapter[method]({ ...target, signal });
      if (timedOut) {
        this.lastStatus = "timeout";
        return null;
      }
      if (signal.aborted) {
        this.lastStatus = "aborted";
        return null;
      }
      const adapterStatus =
        typeof this.adapter.getLastStatus === "function"
          ? this.adapter.getLastStatus()
          : null;
      if (adapterStatus) {
        this.lastStatus = adapterStatus;
      } else if (result === null || result === undefined) {
        this.lastStatus = "error";
      } else if (
        method === "snapshot" &&
        Array.isArray(result.controls) &&
        result.controls.length === 0
      ) {
        this.lastStatus = "empty";
      } else {
        this.lastStatus = "ok";
      }
      return result;
    } catch {
      this.lastStatus = timedOut ? "timeout" : "error";
      return null;
    } finally {
      clearTimeout(timer);
      if (this.pending === controller) this.pending = null;
    }
  }
  async masks(signal) {
    if (!this.adapter || this.pending || signal?.aborted) return [];
    const onAbort = () => this.pending?.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const snap = await this.run("snapshot");
      return extractMaskRects(snap);
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }
}

function platformAccess(platform = process.platform) {
  switch (platform) {
    case "darwin":
      return new Access(workerAdapter("mac", { stateless: false }));
    case "win32":
      return new Access(workerAdapter("windows", { stateless: true }), 2200);
    case "linux":
      return new Access(workerAdapter("linux", { stateless: true }), 1100);
    default:
      return new Access(null);
  }
}

module.exports = { Access, platformAccess, workerAdapter, pickWorkerEnv };
