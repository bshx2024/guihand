// Runtime & native addon (koffi) diagnostics for standalone Node and bundled Electron hosts.
"use strict";

function parseMajor(versionStr) {
  const m = /^v?(\d+)/.exec(String(versionStr || ""));
  return m ? Number(m[1]) : 0;
}

function inspectRuntime({
  versions = process.versions,
  platform = process.platform,
  arch = process.arch,
  loadKoffi = () => require("koffi"),
} = {}) {
  const nodeVersion = String(versions.node || "0.0.0");
  const nodeMajor = parseMajor(nodeVersion);
  const isElectron = Boolean(versions.electron);
  const electronVersion = isElectron ? String(versions.electron) : null;
  const nodeOk = nodeMajor >= 22;

  let koffiOk = false;
  let koffiError = null;
  let koffiVersion = null;
  try {
    const koffi = loadKoffi();
    koffiOk = Boolean(koffi);
    koffiVersion = typeof koffi?.version === "string" ? koffi.version : null;
  } catch (err) {
    koffiOk = false;
    koffiError = err?.message || String(err);
  }

  return {
    ok: nodeOk && koffiOk,
    platform,
    arch,
    nodeVersion,
    nodeMajor,
    nodeOk,
    isElectron,
    electronVersion,
    electronRunAsNode: Boolean(process.env.ELECTRON_RUN_AS_NODE),
    koffiOk,
    koffiVersion,
    koffiError,
    hint: !koffiOk
      ? `Native addon 'koffi' failed to load for ${platform}-${arch}. Run 'npm install' (or ship prebuilt koffi binaries for this target) to enable desktop_* automation.`
      : !nodeOk
        ? `Node.js >= 22 is required (detected ${nodeVersion}).`
        : null,
  };
}

module.exports = {
  inspectRuntime,
};
