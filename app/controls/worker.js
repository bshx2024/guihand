// Accessibility calls (AX / UIA / AT-SPI) can block on unresponsive apps.
// Run every platform adapter inside an isolated worker thread and bridge
// takeover checks back to the main thread.
const path = require("node:path");
const { parentPort, workerData } = require("node:worker_threads");

const BUILTIN_ADAPTERS = new Set(["mac", "windows", "linux"]);
const spec = workerData?.adapter || "mac";
let resolved;
if (BUILTIN_ADAPTERS.has(spec)) {
  resolved = path.join(__dirname, spec);
} else if (
  typeof spec === "string" &&
  path.isAbsolute(spec) &&
  workerData?.allowCustom === true
) {
  resolved = spec;
} else {
  throw new Error(`Disallowed worker adapter specification: ${String(spec)}`);
}
const adapter = require(resolved);

const pendingChecks = new Map();
const activeControllers = new Map();

parentPort.on("message", async (msg) => {
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "checkResult") {
    const waiter = pendingChecks.get(msg.id);
    if (waiter) {
      pendingChecks.delete(msg.id);
      waiter(Boolean(msg.ok));
    }
    return;
  }
  if (msg.type === "abort") {
    activeControllers.get(msg.id)?.abort();
    const waiter = pendingChecks.get(msg.id);
    if (waiter) {
      pendingChecks.delete(msg.id);
      waiter(false);
    }
    return;
  }
  if (msg.method === "close") {
    for (const ctrl of activeControllers.values()) ctrl.abort();
    activeControllers.clear();
    for (const waiter of pendingChecks.values()) waiter(false);
    pendingChecks.clear();
    adapter.dispose?.();
    parentPort.close();
    return;
  }
  const { id, method, target, aborted } = msg;
  const fail =
    method === "snapshot" || method === "readText" || method === "focused"
      ? null
      : false;
  const controller = new AbortController();
  activeControllers.set(id, controller);
  try {
    const signal = {
      get aborted() {
        return (
          controller.signal.aborted ||
          Boolean(aborted && Atomics.load(aborted, 0) !== 0)
        );
      },
      addEventListener: (...args) =>
        controller.signal.addEventListener(...args),
      removeEventListener: (...args) =>
        controller.signal.removeEventListener(...args),
      throwIfAborted() {
        if (this.aborted) throw Error("Cancelled");
      },
      rawSignal: controller.signal,
    };
    const check = () => {
      if (signal.aborted) return Promise.resolve(false);
      return new Promise((resolve) => {
        pendingChecks.set(id, resolve);
        parentPort.postMessage({ id, type: "check" });
      });
    };
    const result =
      !signal.aborted && typeof adapter[method] === "function"
        ? await adapter[method]({ ...target, signal, check })
        : fail;
    const status =
      typeof adapter.getLastStatus === "function"
        ? adapter.getLastStatus()
        : undefined;
    pendingChecks.delete(id);
    activeControllers.delete(id);
    parentPort.postMessage({ id, type: "result", value: result, status });
  } catch {
    pendingChecks.delete(id);
    activeControllers.delete(id);
    parentPort.postMessage({ id, type: "result", value: fail, status: "error" });
  }
});
