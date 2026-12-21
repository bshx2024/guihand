// Shared local filesystem security helpers:
// - Windows directory/file NTFS ACL restriction (via absolute icacls.exe)
// - POSIX 0700/0600 enforcement with O_NOFOLLOW + atomic temp-file rename
// - Symlink rejection for sensitive state files (audit.log, secrets, backups)
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

function resolveWindowsPrincipal({ env = process.env, username } = {}) {
  let user = username;
  if (!user) {
    try {
      user = os.userInfo().username;
    } catch {
      user = env.USERNAME || "";
    }
  }
  const cleanUser = String(user || "").trim();
  if (!cleanUser) return null;
  const domain = String(env.USERDOMAIN || "").trim();
  return domain && !cleanUser.includes("\\") ? `${domain}\\${cleanUser}` : cleanUser;
}

function hardenWindowsAcl(
  targetPath,
  {
    isDir = false,
    platform = process.platform,
    execFileSyncImpl = execFileSync,
    env = process.env,
    username,
  } = {},
) {
  if (platform !== "win32" || !targetPath) return false;
  const resolved = path.resolve(targetPath);
  const principal = resolveWindowsPrincipal({ env, username });
  if (!principal) return false;
  const sysRoot = env.SystemRoot || "C:\\Windows";
  const icaclsExe = path.win32.join(sysRoot, "System32", "icacls.exe");
  const perm = isDir ? `${principal}:(OI)(CI)(F)` : `${principal}:(R,W)`;
  try {
    execFileSyncImpl(
      icaclsExe,
      [resolved, "/inheritance:r", "/grant:r", perm],
      { stdio: "ignore", windowsHide: true, shell: false, timeout: 5000 },
    );
    return true;
  } catch {
    return false;
  }
}

function assertNotSymlink(targetPath) {
  try {
    const st = fs.lstatSync(targetPath);
    if (st.isSymbolicLink()) {
      throw Error(`Refused to access symlinked security path: ${targetPath}`);
    }
    return st;
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
}

function ensurePrivateDir(dirPath, opts = {}) {
  const existed = fs.existsSync(dirPath);
  if (existed) {
    assertNotSymlink(dirPath);
  }
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  const platform = opts.platform || process.platform;
  if (platform === "win32") {
    if (!existed) {
      hardenWindowsAcl(dirPath, { ...opts, isDir: true });
    }
  } else {
    try {
      fs.chmodSync(dirPath, 0o700);
    } catch {}
  }
  return dirPath;
}

function writePrivateFileAtomic(filePath, content, opts = {}) {
  const dir = path.dirname(filePath);
  ensurePrivateDir(dir, opts);
  assertNotSymlink(filePath);
  const tmpName = `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  const tmpPath = path.join(dir, tmpName);
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW || 0);
  let fd = null;
  try {
    fd = fs.openSync(tmpPath, flags, 0o600);
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), "utf8");
    fs.writeFileSync(fd, buf);
    if ((opts.platform || process.platform) !== "win32" && typeof fs.fchmodSync === "function") {
      try {
        fs.fchmodSync(fd, 0o600);
      } catch {}
    }
    fs.closeSync(fd);
    fd = null;
    hardenWindowsAcl(tmpPath, { ...opts, isDir: false });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

module.exports = {
  hardenWindowsAcl,
  assertNotSymlink,
  ensurePrivateDir,
  writePrivateFileAtomic,
};
