// Headless replacement for openProgram in main.js. Names are checked against
// fixed tables and nothing goes through a shell.
const { execFile, spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { promisify } = require("node:util");
const { folders, programs } = require("../commands");
const { windowsApps, openWindowsApp } = require("../windows-apps");

const folderNames = {
  desktop: "Desktop",
  downloads: "Downloads",
  documents: "Documents",
  pictures: "Pictures",
  videos: "Videos",
};
const launchers = { darwin: "/usr/bin/open", win32: "explorer.exe" };

function detach(file, args, run = spawn) {
  return new Promise((resolve, reject) => {
    const child = run(file, args, {
      detached: true,
      stdio: "ignore",
    });
    child.once("error", () =>
      reject(Error("Could not open " + path.basename(file) + ".")),
    );
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

function resolveWindowsTarget(target, env = process.env) {
  const lower = target.toLowerCase();
  const sysRoot = env.SystemRoot || "C:\\Windows";
  if (lower === "explorer.exe") {
    return path.win32.join(sysRoot, "explorer.exe");
  }
  if (lower === "calc.exe" || lower === "notepad.exe") {
    return path.win32.join(sysRoot, "System32", target);
  }
  if (lower === "chrome.exe") {
    const roots = [env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA].filter(Boolean);
    for (const root of roots) {
      const candidate = path.win32.join(root, "Google", "Chrome", "Application", "chrome.exe");
      if (fs.existsSync(candidate)) return candidate;
    }
    throw Error("Could not find Google Chrome in standard installation paths.");
  }
  return target;
}

function createOpen({
  platform = process.platform,
  driver,
  home = os.homedir(),
  exec = promisify(execFile),
  run = spawn,
  openApp = openWindowsApp,
} = {}) {
  const mac = platform === "darwin";
  const launcher =
    platform === "win32"
      ? path.win32.join(process.env.SystemRoot || "C:\\Windows", "explorer.exe")
      : launchers[platform] || "xdg-open";
  return async function open(name) {
    if (folders.includes(name)) {
      const dir = path.join(home, folderNames[name]);
      if (!fs.existsSync(dir))
        throw Error("Could not open the " + name + " folder.");
      // explorer.exe exits with 1 even on success, so don't wait on it.
      if (mac) await exec(launcher, [dir]);
      else await detach(launcher, [dir], run);
      return;
    }
    // The same allowlisted launcher as the app, so validate() and open agree.
    if (platform === "win32" && windowsApps.includes(name))
      return openApp(name);
    if (!Object.hasOwn(programs, name)) throw Error("Unsupported app");
    const target = programs[name][mac ? 0 : 1];
    if (platform === "linux") return driver.launch(name);
    if (mac) await exec(launcher, ["-a", target]);
    else if (target.endsWith(".exe")) await detach(resolveWindowsTarget(target), [], run);
    else await detach(launcher, [target], run);
  };
}

module.exports = { createOpen };
