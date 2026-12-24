// Installs / removes the GuiHand Native Messaging host manifest for the
// current user (no admin rights needed) in Chrome, Edge and Chromium.
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { NATIVE_HOST_NAME, EXTENSION_ID, loadOrCreateIpcId } = require("./protocol");
const { hardenWindowsAcl, ensurePrivateDir } = require("../headless/fs-security");

const HOST_SCRIPT = path.join(__dirname, "host.js");
const ID_RE = /^[a-p]{32}$/;

const WIN_REGISTRY_ROOTS = {
  chrome: "HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts",
  edge: "HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts",
  chromium: "HKCU\\Software\\Chromium\\NativeMessagingHosts",
};

function manifestDirs(homeDir = os.homedir(), platform = process.platform) {
  if (platform === "darwin") {
    const base = path.join(homeDir, "Library", "Application Support");
    return {
      chrome: path.join(base, "Google", "Chrome", "NativeMessagingHosts"),
      edge: path.join(base, "Microsoft Edge", "NativeMessagingHosts"),
      chromium: path.join(base, "Chromium", "NativeMessagingHosts"),
    };
  }
  const base = path.join(homeDir, ".config");
  return {
    chrome: path.join(base, "google-chrome", "NativeMessagingHosts"),
    edge: path.join(base, "microsoft-edge", "NativeMessagingHosts"),
    chromium: path.join(base, "chromium", "NativeMessagingHosts"),
  };
}

function normalizeExtensionIds(extra) {
  const ids = new Set([EXTENSION_ID]);
  for (const raw of String(extra || "").split(",")) {
    const id = raw.trim().toLowerCase();
    if (!id) continue;
    if (!ID_RE.test(id)) throw Error(`Invalid Chrome extension ID: ${raw}`);
    ids.add(id);
  }
  return [...ids];
}

function buildManifest(launcherPath, extensionIds) {
  return {
    name: NATIVE_HOST_NAME,
    description: "GuiHand local browser bridge (Native Messaging host)",
    path: launcherPath,
    type: "stdio",
    allowed_origins: extensionIds.map((id) => `chrome-extension://${id}/`),
  };
}

function escapeCmdValue(value) {
  const s = String(value);
  if (/[\r\n\0&|<>^!]/.test(s)) {
    throw Error(`Unsafe shell metacharacter in Windows launcher path: ${s}`);
  }
  return s.replace(/%/g, "%%").replace(/"/g, "");
}

function escapeShSingleQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function windowsRegExe() {
  const sysRoot = process.env.SystemRoot || "C:\\Windows";
  return path.win32.join(sysRoot, "System32", "reg.exe");
}

function writeLauncher(dir, platform = process.platform, { isElectron = Boolean(process.versions.electron) } = {}) {
  ensurePrivateDir(dir, { platform });
  if (platform === "win32") {
    const file = path.join(dir, "guihand-native-host.cmd");
    const electronLine = isElectron ? 'set "ELECTRON_RUN_AS_NODE=1"\r\n' : "";
    fs.writeFileSync(
      file,
      `@echo off\r\n${electronLine}"${escapeCmdValue(process.execPath)}" "${escapeCmdValue(HOST_SCRIPT)}" %*\r\n`,
      "utf8",
    );
    hardenWindowsAcl(file, { platform, isDir: false });
    return file;
  }
  const file = path.join(dir, "guihand-native-host.sh");
  const electronPrefix = isElectron ? "ELECTRON_RUN_AS_NODE=1 " : "";
  fs.writeFileSync(
    file,
    `#!/bin/sh\nexec ${electronPrefix}${escapeShSingleQuote(process.execPath)} ${escapeShSingleQuote(HOST_SCRIPT)} "$@"\n`,
    { encoding: "utf8", mode: 0o755 },
  );
  fs.chmodSync(file, 0o755);
  return file;
}

function installNativeHost({
  stateDir = path.join(os.homedir(), ".guihand"),
  extensionIds,
  homeDir = os.homedir(),
  platform = process.platform,
  regExec = (args) => execFileSync(windowsRegExe(), args, { stdio: "ignore", windowsHide: true }),
} = {}) {
  const ids = normalizeExtensionIds(extensionIds);
  const hostDir = path.join(stateDir, "native-host");
  const launcher = writeLauncher(hostDir, platform);
  if (platform === "win32") {
    try {
      loadOrCreateIpcId(stateDir);
    } catch {}
  }
  const manifest = buildManifest(launcher, ids);
  const targets = [];

  if (platform === "win32") {
    const manifestPath = path.join(hostDir, `${NATIVE_HOST_NAME}.json`);
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf8");
    for (const [browser, root] of Object.entries(WIN_REGISTRY_ROOTS)) {
      const key = `${root}\\${NATIVE_HOST_NAME}`;
      regExec(["add", key, "/ve", "/t", "REG_SZ", "/d", manifestPath, "/f"]);
      targets.push({ browser, location: key });
    }
  } else {
    for (const [browser, dir] of Object.entries(manifestDirs(homeDir, platform))) {
      // Always install for Chrome; others only when the browser profile exists.
      if (browser !== "chrome" && !fs.existsSync(path.dirname(dir))) continue;
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `${NATIVE_HOST_NAME}.json`);
      fs.writeFileSync(file, JSON.stringify(manifest, null, 2), "utf8");
      targets.push({ browser, location: file });
    }
  }
  return { launcher, manifest, targets, extensionIds: ids };
}

function uninstallNativeHost({
  stateDir = path.join(os.homedir(), ".guihand"),
  homeDir = os.homedir(),
  platform = process.platform,
  regExec = (args) => execFileSync(windowsRegExe(), args, { stdio: "ignore", windowsHide: true }),
} = {}) {
  const removed = [];
  if (platform === "win32") {
    for (const root of Object.values(WIN_REGISTRY_ROOTS)) {
      const key = `${root}\\${NATIVE_HOST_NAME}`;
      try {
        regExec(["delete", key, "/f"]);
        removed.push(key);
      } catch {}
    }
  } else {
    for (const dir of Object.values(manifestDirs(homeDir, platform))) {
      const file = path.join(dir, `${NATIVE_HOST_NAME}.json`);
      try {
        fs.unlinkSync(file);
        removed.push(file);
      } catch {}
    }
  }
  try {
    fs.rmSync(path.join(stateDir, "native-host"), { recursive: true, force: true });
  } catch {}
  return { removed };
}

module.exports = {
  HOST_SCRIPT,
  buildManifest,
  normalizeExtensionIds,
  writeLauncher,
  installNativeHost,
  uninstallNativeHost,
};
