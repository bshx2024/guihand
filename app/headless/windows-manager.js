// Safe multi-monitor window inspector, focus/recall controller, and shell-free
// Desktop / Start Menu (.lnk) app launcher.
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { setTimeout: sleep } = require("node:timers/promises");
const { DANGEROUS_APPS_RE, checkApp } = require("./policy");

const UNSAFE_SHORTCUT_RE =
  /(?:uninstall|uninst|卸载|删除|remove|cleaner|repair|修复)/iu;
const LNK_CLSID = Buffer.from("0114020000000000c000000000000046", "hex");

function readNullTerminated(buf, offset, maxEnd, unicode) {
  if (offset < 0 || offset >= maxEnd) return "";
  if (unicode) {
    let end = offset;
    while (end + 1 < maxEnd && (buf[end] !== 0 || buf[end + 1] !== 0)) end += 2;
    return buf.subarray(offset, end).toString("utf16le").trim();
  }
  let end = offset;
  while (end < maxEnd && buf[end] !== 0) end++;
  return buf.subarray(offset, end).toString("latin1").trim();
}

function expandWinEnvVars(rawPath, env = process.env) {
  return String(rawPath || "").replace(/%([^%]+)%/g, (_m, name) => {
    const target = String(name || "").toLowerCase();
    for (const [k, v] of Object.entries(env)) {
      if (k.toLowerCase() === target && typeof v === "string") return v;
    }
    return `%${name}%`;
  });
}

function readLnkTargetInfo(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 76) return null;
  if (buf.readUInt32LE(0) !== 0x4c) return null;
  if (!buf.subarray(4, 20).equals(LNK_CLSID)) return null;
  const flags = buf.readUInt32LE(20);
  const forceNoLinkInfo = (flags & 0x100) !== 0;
  const hasExpString = (flags & 0x200) !== 0;
  const isUnicode = (flags & 0x80) !== 0;
  let pos = 76;
  if (flags & 0x01) {
    if (pos + 2 > buf.length) return null;
    const idLen = buf.readUInt16LE(pos);
    pos += 2 + idLen;
  }
  let linkInfoPath = "";
  if (flags & 0x02) {
    if (pos + 12 > buf.length) return null;
    const infoSize = buf.readUInt32LE(pos);
    const infoEnd = pos + infoSize;
    if (infoSize < 12 || infoEnd > buf.length) return null;
    const headerSize = buf.readUInt32LE(pos + 4);
    const infoFlags = buf.readUInt32LE(pos + 8);
    if (!forceNoLinkInfo && (infoFlags & 0x01)) {
      let basePath = "";
      let commonSuffix = "";
      if (headerSize >= 0x24 && pos + 36 <= infoEnd) {
        const uniOff = buf.readUInt32LE(pos + 28);
        const uniSuffixOff = buf.readUInt32LE(pos + 32);
        if (uniOff > 0) basePath = readNullTerminated(buf, pos + uniOff, infoEnd, true);
        if (uniSuffixOff > 0) commonSuffix = readNullTerminated(buf, pos + uniSuffixOff, infoEnd, true);
      }
      if (!basePath && pos + 28 <= infoEnd) {
        const ansiOff = buf.readUInt32LE(pos + 16);
        const ansiSuffixOff = buf.readUInt32LE(pos + 24);
        if (ansiOff > 0) basePath = readNullTerminated(buf, pos + ansiOff, infoEnd, false);
        if (ansiSuffixOff > 0) commonSuffix = readNullTerminated(buf, pos + ansiSuffixOff, infoEnd, false);
      }
      if (basePath) {
        linkInfoPath = commonSuffix
          ? basePath.replace(/[\\/]+$/, "") + "\\" + commonSuffix.replace(/^[\\/]+/, "")
          : basePath;
      }
    }
    pos = infoEnd;
  }
  let args = "";
  for (const bit of [0x04, 0x08, 0x10, 0x20]) {
    if (!(flags & bit)) continue;
    if (pos + 2 > buf.length) break;
    const count = buf.readUInt16LE(pos);
    pos += 2;
    const byteLen = count * (isUnicode ? 2 : 1);
    if (pos + byteLen > buf.length) break;
    if (bit === 0x20) {
      args = buf.subarray(pos, pos + byteLen).toString(isUnicode ? "utf16le" : "latin1").trim();
    }
    pos += byteLen;
  }
  // Always parse ExtraData blocks (e.g. EnvironmentVariableDataBlock 0xA0000001)
  // so conflicting HasExpString / env targets cannot bypass LinkInfo validation.
  let expTargetPath = "";
  while (pos + 8 <= buf.length) {
    const blockSize = buf.readUInt32LE(pos);
    if (blockSize < 4 || pos + blockSize > buf.length) break;
    const blockSig = buf.readUInt32LE(pos + 4);
    if (blockSig === 0xa0000001 && blockSize >= 788) {
      const uniEnv = readNullTerminated(buf, pos + 268, pos + 788, true);
      const ansiEnv = readNullTerminated(buf, pos + 8, pos + 268, false);
      expTargetPath = uniEnv || ansiEnv;
    }
    pos += blockSize;
  }
  const hasConflict =
    Boolean(linkInfoPath && expTargetPath) &&
    path.win32.normalize(expandWinEnvVars(linkInfoPath)).toLowerCase() !==
      path.win32.normalize(expandWinEnvVars(expTargetPath)).toLowerCase();
  const targetPath = hasExpString && expTargetPath ? expTargetPath : linkInfoPath || expTargetPath;
  return { targetPath, args, hasExpString, hasConflict, expTargetPath, linkInfoPath };
}

function findActiveWindow(windows) {
  if (!Array.isArray(windows)) return null;
  return windows.find((w) => w && w.isActive === true) || null;
}

function redactWindowTitle(raw) {
  if (typeof raw !== "string") return "";
  let s = raw.replace(/[\p{Cc}\p{Cf}]+/gu, " ").trim();
  if (!s) return "";
  // Mask API keys / bearer tokens, emails, URLs, and 6+ digit numeric sequences (IDs, phones, OTPs).
  s = s
    .replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{8,}|xox[baprs]-[A-Za-z0-9-]{8,})/giu, "[REDACTED]")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gu, "[REDACTED]")
    .replace(/https?:\/\/\S+/giu, "[REDACTED]")
    .replace(/(?:\d[ -]?){6,}/gu, "[REDACTED]")
    .replace(/\b[\w-]{32,}\b/gu, "[REDACTED]");
  if (s.length > 96) s = s.slice(0, 93) + "...";
  return s;
}

function sanitizeDialogText(raw) {
  if (typeof raw !== "string") return "";
  let s = raw.replace(/[\p{Cc}\p{Cf}]+/gu, " ").replace(/\s+/gu, " ").trim();
  if (!s) return "";
  s = s
    .replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{8,}|xox[baprs]-[A-Za-z0-9-]{8,})/giu, "[REDACTED]")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gu, "[REDACTED]")
    .replace(/https?:\/\/\S+/giu, "[REDACTED]")
    .replace(/(?:\d[ -]?){6,}/gu, "[REDACTED]")
    .replace(/\b[A-Za-z0-9_-]{32,}\b/gu, "[REDACTED]");
  if (s.length > 200) s = s.slice(0, 197) + "...";
  return s;
}

function defaultShortcutRoots(env = process.env) {
  const roots = [];
  if (env.USERPROFILE) roots.push(path.join(env.USERPROFILE, "Desktop"));
  if (env.PUBLIC) roots.push(path.join(env.PUBLIC, "Desktop"));
  if (env.APPDATA) {
    roots.push(
      path.join(env.APPDATA, "Microsoft", "Windows", "Start Menu", "Programs"),
    );
  }
  if (env.ProgramData) {
    roots.push(
      path.join(
        env.ProgramData,
        "Microsoft",
        "Windows",
        "Start Menu",
        "Programs",
      ),
    );
  }
  return roots;
}

function isSafeShortcutName(name, relFolder = "") {
  if (!name || UNSAFE_SHORTCUT_RE.test(name)) return false;
  if (relFolder && UNSAFE_SHORTCUT_RE.test(relFolder)) return false;
  return true;
}

function scanShortcuts({
  roots = defaultShortcutRoots(),
  query = "",
  limit = 40,
} = {}) {
  const needle = String(query || "").trim().toLowerCase();
  const found = [];
  const seenNames = new Set();
  let scanned = 0;

  function walkDir(dir, depth, sourceLabel) {
    if (depth > 3 || scanned > 600 || found.length >= limit) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (scanned > 600 || found.length >= limit) break;
      scanned++;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!UNSAFE_SHORTCUT_RE.test(entry.name)) {
          walkDir(fullPath, depth + 1, sourceLabel);
        }
        continue;
      }
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".lnk")) {
        continue;
      }
      const baseName = entry.name.slice(0, -4).trim();
      const parentName = path.basename(dir);
      if (!isSafeShortcutName(baseName, parentName)) continue;
      if (needle && !baseName.toLowerCase().includes(needle)) continue;
      const dedupeKey = baseName.toLowerCase();
      if (seenNames.has(dedupeKey)) continue;
      seenNames.add(dedupeKey);
      found.push({
        name: baseName,
        source: sourceLabel,
        lnkPath: fullPath,
      });
    }
  }

  roots.forEach((root, idx) => {
    const label = idx < 2 ? "desktop" : "start_menu";
    walkDir(root, 0, label);
  });

  // Sort exact or prefix matches ahead of substring matches when query is provided.
  if (needle) {
    found.sort((a, b) => {
      const al = a.name.toLowerCase();
      const bl = b.name.toLowerCase();
      const aExact = al === needle ? 0 : al.startsWith(needle) ? 1 : 2;
      const bExact = bl === needle ? 0 : bl.startsWith(needle) ? 1 : 2;
      return aExact - bExact;
    });
  }

  return found;
}

// Constant PowerShell/.NET helper: reads JSON commands from stdin, never interpolates user strings.
const WIN_ENUM_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public sealed class WinItem {
  public long hwnd;
  public int pid;
  public string process;
  public string title;
  public bool isActive;
  public bool isMinimized;
  public bool isDialog;
  public int x, y, width, height;
  public int monX, monY, monWidth, monHeight;
  public bool isPrimaryMonitor;
}

public sealed class FocusResult {
  public bool ok;
  public string reason;
  public string method;
  public long actualHwnd;
  public string actualProcess;
  public string actualTitle;
}

public static class WinMgr {
  delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] static extern bool IsHungAppWindow(IntPtr hWnd);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);
  [DllImport("user32.dll")] static extern int GetWindowLongW(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] static extern int GetWindowTextLengthW(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out int lpdwProcessId);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
  [DllImport("user32.dll")] static extern IntPtr MonitorFromWindow(IntPtr hwnd, uint dwFlags);
  [DllImport("user32.dll")] static extern bool GetMonitorInfoW(IntPtr hMonitor, ref MONITORINFO lpmi);
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr dpiContext);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, int dwProcessId);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool QueryFullProcessImageNameW(IntPtr hProcess, int dwFlags, StringBuilder lpExeName, ref int lpdwSize);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr hObject);
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("user32.dll")] static extern void SwitchToThisWindow(IntPtr hWnd, bool fAltTab);
  [DllImport("user32.dll")] static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out int pvAttribute, int cbAttribute);

  static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
  static readonly IntPtr HWND_NOTOPMOST = new IntPtr(-2);
  const uint SWP_NOSIZE = 0x0001;
  const uint SWP_NOMOVE = 0x0002;
  const uint SWP_NOZORDER = 0x0004;
  const uint SWP_SHOWWINDOW = 0x0040;

  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left, Top, Right, Bottom; }

  [StructLayout(LayoutKind.Sequential)]
  public struct MONITORINFO {
    public int cbSize;
    public RECT rcMonitor;
    public RECT rcWork;
    public uint dwFlags;
  }

  static string FastProcessName(int pid) {
    IntPtr hp = OpenProcess(0x1000 /* PROCESS_QUERY_LIMITED_INFORMATION */, false, pid);
    if (hp == IntPtr.Zero) return "";
    try {
      var sb = new StringBuilder(512);
      int sz = sb.Capacity;
      if (!QueryFullProcessImageNameW(hp, 0, sb, ref sz) || sz <= 0) return "";
      string full = sb.ToString(0, sz);
      int slash = full.LastIndexOf('\\');
      string file = slash >= 0 ? full.Substring(slash + 1) : full;
      return file.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)
        ? file.Substring(0, file.Length - 4)
        : file;
    } finally {
      CloseHandle(hp);
    }
  }

  static void FillActualForeground(FocusResult res) {
    IntPtr curFg = GetForegroundWindow();
    res.actualHwnd = curFg.ToInt64();
    if (curFg == IntPtr.Zero) return;
    int pid = 0;
    GetWindowThreadProcessId(curFg, out pid);
    if (pid > 0) res.actualProcess = FastProcessName(pid);
    int len = GetWindowTextLengthW(curFg);
    if (len > 0) {
      var sb = new StringBuilder(Math.Min(len + 1, 256));
      GetWindowTextW(curFg, sb, sb.Capacity);
      res.actualTitle = sb.ToString().Trim();
    }
  }

  static bool WaitForForeground(IntPtr hWnd, int maxWaitMs) {
    int waited = 0;
    while (waited <= maxWaitMs) {
      if (GetForegroundWindow() == hWnd) return true;
      Thread.Sleep(20);
      waited += 20;
    }
    return GetForegroundWindow() == hWnd;
  }

  public static List<WinItem> ListAll(int selfPid) {
    SetThreadDpiAwarenessContext(new IntPtr(-4));
    var list = new List<WinItem>();
    var procCache = new Dictionary<int, string>();
    IntPtr fg = GetForegroundWindow();
    EnumWindows((hWnd, lParam) => {
      if (!IsWindowVisible(hWnd)) return true;
      int cloaked = 0;
      if (DwmGetWindowAttribute(hWnd, 14, out cloaked, 4) == 0 && cloaked != 0) return true;
      int len = GetWindowTextLengthW(hWnd);
      if (len <= 0) return true;
      var sb = new StringBuilder(Math.Min(len + 1, 256));
      GetWindowTextW(hWnd, sb, sb.Capacity);
      string title = sb.ToString().Trim();
      if (String.IsNullOrEmpty(title) || title == "Program Manager") return true;

      int pid = 0;
      GetWindowThreadProcessId(hWnd, out pid);
      if (pid <= 0 || pid == selfPid) return true;

      RECT r;
      if (!GetWindowRect(hWnd, out r)) return true;
      bool iconic = IsIconic(hWnd);
      int w = r.Right - r.Left;
      int h = r.Bottom - r.Top;
      if (!iconic && (w < 40 || h < 30)) return true;

      string procName;
      if (!procCache.TryGetValue(pid, out procName)) {
        procName = FastProcessName(pid);
        procCache[pid] = procName;
      }

      IntPtr hMon = MonitorFromWindow(hWnd, 2);
      var mi = new MONITORINFO();
      mi.cbSize = Marshal.SizeOf(typeof(MONITORINFO));
      int mx = 0, my = 0, mw = 1920, mh = 1080;
      bool isPrimary = true;
      if (hMon != IntPtr.Zero && GetMonitorInfoW(hMon, ref mi)) {
        mx = mi.rcMonitor.Left;
        my = mi.rcMonitor.Top;
        mw = mi.rcMonitor.Right - mi.rcMonitor.Left;
        mh = mi.rcMonitor.Bottom - mi.rcMonitor.Top;
        isPrimary = (mi.dwFlags & 1) == 1;
      }

      IntPtr owner = GetWindow(hWnd, 4 /* GW_OWNER */);
      int exStyle = GetWindowLongW(hWnd, -20 /* GWL_EXSTYLE */);
      // Skip tiny WS_EX_TOOLWINDOW floating helper/tray overlays (e.g. dictionary hover badges, IME bars).
      if (!iconic && (exStyle & 0x00000080) != 0 && w < 220 && h < 140) return true;
      var clsBuf = new StringBuilder(128);
      GetClassNameW(hWnd, clsBuf, clsBuf.Capacity);
      string cls = clsBuf.ToString();
      bool dialog =
        cls == "#32770" ||
        cls.IndexOf("Dialog", StringComparison.OrdinalIgnoreCase) >= 0 ||
        cls.IndexOf("Alert", StringComparison.OrdinalIgnoreCase) >= 0 ||
        ((exStyle & 0x00000001) != 0 && w <= 1100 && h <= 850) ||
        (owner != IntPtr.Zero && !iconic && w <= 1000 && h <= 800);

      list.Add(new WinItem {
        hwnd = hWnd.ToInt64(),
        pid = pid,
        process = procName,
        title = title,
        isActive = (hWnd == fg),
        isMinimized = iconic,
        isDialog = dialog,
        x = r.Left, y = r.Top, width = w, height = h,
        monX = mx, monY = my, monWidth = mw, monHeight = mh,
        isPrimaryMonitor = isPrimary
      });
      return true;
    }, IntPtr.Zero);
    return list;
  }

  public static FocusResult FocusWindow(long hwndVal, bool moveToPrimary, int primaryW, int primaryH) {
    SetThreadDpiAwarenessContext(new IntPtr(-4));
    var res = new FocusResult { ok = false, reason = "foreground_blocked", method = "none" };
    IntPtr hWnd = new IntPtr(hwndVal);
    if (hWnd == IntPtr.Zero || !IsWindow(hWnd)) {
      res.reason = "not_found";
      FillActualForeground(res);
      return res;
    }
    if (IsHungAppWindow(hWnd)) {
      res.reason = "hung";
      FillActualForeground(res);
      return res;
    }

    if (IsIconic(hWnd)) {
      ShowWindow(hWnd, 9 /* SW_RESTORE */);
      Thread.Sleep(40);
    }
    if (moveToPrimary && primaryW > 0 && primaryH > 0) {
      RECT r;
      if (GetWindowRect(hWnd, out r)) {
        int w = Math.Min(Math.Max(400, r.Right - r.Left), primaryW - 40);
        int h = Math.Min(Math.Max(300, r.Bottom - r.Top), primaryH - 80);
        int nx = Math.Max(20, (primaryW - w) / 2);
        int ny = Math.Max(20, (primaryH - h) / 2);
        SetWindowPos(hWnd, IntPtr.Zero, nx, ny, w, h, SWP_NOZORDER);
      }
    }

    // Tier 0: Already foreground — short-circuit with zero key/z-order side effects.
    if (GetForegroundWindow() == hWnd) {
      res.ok = true;
      res.reason = "already_active";
      res.method = "short_circuit";
      FillActualForeground(res);
      return res;
    }

    // Tier 1: Direct SetForegroundWindow without Alt or TOPMOST flicker.
    BringWindowToTop(hWnd);
    SetForegroundWindow(hWnd);
    if (WaitForForeground(hWnd, 100)) {
      res.ok = true;
      res.reason = "ok";
      res.method = "direct";
      FillActualForeground(res);
      return res;
    }

    // Tier 2: AttachThreadInput to BOTH foreground and target window threads.
    IntPtr fg = GetForegroundWindow();
    int fgPid, targetPid;
    uint fgThread = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out fgPid) : 0;
    uint targetThread = GetWindowThreadProcessId(hWnd, out targetPid);
    uint curThread = GetCurrentThreadId();
    bool attachedFg = false;
    bool attachedTarget = false;
    try {
      if (fgThread != 0 && fgThread != curThread) attachedFg = AttachThreadInput(curThread, fgThread, true);
      if (targetThread != 0 && targetThread != curThread && targetThread != fgThread) {
        attachedTarget = AttachThreadInput(curThread, targetThread, true);
      }
      BringWindowToTop(hWnd);
      SetForegroundWindow(hWnd);
      if (WaitForForeground(hWnd, 120)) {
        res.ok = true;
        res.reason = "ok";
        res.method = "attach_thread";
        FillActualForeground(res);
        return res;
      }
    } finally {
      if (attachedTarget) AttachThreadInput(curThread, targetThread, false);
      if (attachedFg) AttachThreadInput(curThread, fgThread, false);
    }

    // Tier 3 (fallback only): Paired Alt press+release to satisfy Windows foreground lock.
    try {
      keybd_event(0x12, 0, 0x0000, UIntPtr.Zero);
      keybd_event(0x12, 0, 0x0002, UIntPtr.Zero);
      SwitchToThisWindow(hWnd, true);
      BringWindowToTop(hWnd);
      SetForegroundWindow(hWnd);
      if (WaitForForeground(hWnd, 120)) {
        res.ok = true;
        res.reason = "ok";
        res.method = "alt_unlock";
        FillActualForeground(res);
        return res;
      }
    } catch {}

    // Tier 4 (last resort): Brief TOPMOST -> NOTOPMOST z-order nudge + SetForegroundWindow.
    try {
      SetWindowPos(hWnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
      SetWindowPos(hWnd, HWND_NOTOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
      BringWindowToTop(hWnd);
      SetForegroundWindow(hWnd);
      if (WaitForForeground(hWnd, 120)) {
        res.ok = true;
        res.reason = "ok";
        res.method = "topmost_nudge";
        FillActualForeground(res);
        return res;
      }
    } catch {}

    res.ok = false;
    res.reason = IsIconic(hWnd) ? "minimized" : "foreground_blocked";
    FillActualForeground(res);
    return res;
  }
}
'@

while ($null -ne ($raw = [Console]::In.ReadLine())) {
  if ([string]::IsNullOrWhiteSpace($raw)) { continue }
  try {
    $cmd = ConvertFrom-Json -InputObject $raw
    if ($cmd.op -eq 'list') {
      $items = [WinMgr]::ListAll([int]$cmd.self)
      [Console]::Out.WriteLine((ConvertTo-Json -InputObject @{ windows = $items } -Depth 4 -Compress))
    } elseif ($cmd.op -eq 'focus') {
      $fres = [WinMgr]::FocusWindow([long]$cmd.hwnd, [bool]$cmd.moveToPrimary, [int]$cmd.primaryW, [int]$cmd.primaryH)
      [Console]::Out.WriteLine((ConvertTo-Json -InputObject $fres -Depth 3 -Compress))
    } else {
      [Console]::Out.WriteLine('{"ok":false,"error":"unknown_op"}')
    }
  } catch {
    [Console]::Out.WriteLine((ConvertTo-Json -InputObject @{ ok = $false; error = $_.Exception.Message } -Compress))
  }
}
`;

function helperEnv() {
  const { SystemRoot = "C:\\Windows", TEMP, TMP } = process.env;
  const dir = path.join(SystemRoot, "System32", "WindowsPowerShell", "v1.0");
  return {
    SystemRoot,
    WINDIR: SystemRoot,
    TEMP,
    TMP,
    USERPROFILE: process.env.USERPROFILE,
    APPDATA: process.env.APPDATA,
    LOCALAPPDATA: process.env.LOCALAPPDATA,
    ProgramData: process.env.ProgramData,
    ProgramFiles: process.env.ProgramFiles,
    ComSpec: path.join(SystemRoot, "System32", "cmd.exe"),
    PATH: [path.join(SystemRoot, "System32"), SystemRoot, dir].join(";"),
    PSModulePath: path.join(dir, "Modules"),
  };
}

function runWinHelperOneShot(payload, { spawnImpl = spawn, signal } = {}) {
  const { SystemRoot = "C:\\Windows" } = process.env;
  const psExe = path.join(
    SystemRoot,
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  return new Promise((resolve, reject) => {
    const child = spawnImpl(
      psExe,
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", WIN_ENUM_SCRIPT],
      {
        shell: false,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
        env: helperEnv(),
      },
    );
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (child.exitCode === null) child.kill();
      if (err) reject(err);
      else resolve(val);
    };
    const onAbort = () => finish(Error("Cancelled"));
    const timer = setTimeout(
      () => finish(Error("Window manager helper timed out.")),
      4000,
    );
    timer.unref?.();
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
    }
    child.on("error", (err) => finish(err));
    child.stdout.setEncoding("utf8").on("data", (d) => {
      stdout += d;
      if (stdout.length > 512 * 1024) {
        finish(Error("Window manager helper output exceeded 512 KB limit."));
      }
    });
    child.stderr.setEncoding("utf8").on("data", (d) => {
      if (stderr.length < 16 * 1024) stderr += d;
    });
    child.on("close", (code) => {
      if (code !== 0) {
        return finish(
          Error(stderr.trim() || `Window helper exited with code ${code}`),
        );
      }
      try {
        const firstLine = stdout.trim().split(/\r?\n/)[0] || "{}";
        finish(null, JSON.parse(firstLine));
      } catch (err) {
        finish(Error(`Invalid JSON from window helper: ${err.message}`));
      }
    });
    child.stdin.end(JSON.stringify(payload) + "\n");
  });
}

function createPersistentWinHelper(spawnImpl = spawn) {
  let daemon = null;
  let chain = Promise.resolve();

  function dispose() {
    const current = daemon;
    daemon = null;
    if (!current) return;
    current.dead = true;
    if (current.waiter) {
      const w = current.waiter;
      current.waiter = null;
      w.reject(Error("helper_closed"));
    }
    try {
      current.child.stdin?.end();
    } catch {}
    try {
      if (current.child.exitCode === null) current.child.kill();
    } catch {}
  }

  function ensureDaemon() {
    if (daemon && !daemon.dead && daemon.child.exitCode === null) return daemon;
    const { SystemRoot = "C:\\Windows" } = process.env;
    const dir = path.join(SystemRoot, "System32", "WindowsPowerShell", "v1.0");
    const child = spawnImpl(
      path.join(dir, "powershell.exe"),
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", WIN_ENUM_SCRIPT],
      {
        shell: false,
        windowsHide: true,
        stdio: ["pipe", "pipe", "ignore"],
        cwd: dir,
        env: helperEnv(),
      },
    );
    const state = {
      child,
      buffer: "",
      queue: [],
      waiter: null,
      dead: false,
    };
    const failDaemon = (err) => {
      if (state.dead) return;
      state.dead = true;
      if (daemon === state) daemon = null;
      if (state.waiter) {
        const w = state.waiter;
        state.waiter = null;
        w.reject(err || Error("helper_closed"));
      }
      try {
        if (child.exitCode === null) child.kill();
      } catch {}
    };
    child.once("error", failDaemon);
    child.once("close", () => failDaemon(Error("helper_closed")));
    child.stdin.on("error", failDaemon);
    child.stdout.on("error", failDaemon);
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      if (state.dead) return;
      state.buffer += chunk;
      if (state.buffer.length > 512 * 1024) {
        failDaemon(Error("Window helper output overflow."));
        return;
      }
      let nl;
      while ((nl = state.buffer.indexOf("\n")) >= 0) {
        const raw = state.buffer.slice(0, nl).trim();
        state.buffer = state.buffer.slice(nl + 1);
        if (!raw) continue;
        let parsed;
        try {
          parsed = JSON.parse(raw);
        } catch (err) {
          failDaemon(Error(`Invalid JSON from window helper: ${err.message}`));
          return;
        }
        if (state.waiter) {
          const w = state.waiter;
          state.waiter = null;
          w.resolve(parsed);
        } else {
          state.queue.push(parsed);
        }
      }
    });
    const setIdle = (idle) => {
      if (idle) {
        child.unref?.();
        child.stdin?.unref?.();
        child.stdout?.unref?.();
      } else {
        child.ref?.();
        child.stdout?.ref?.();
      }
    };
    setIdle(true);
    state.setIdle = setIdle;
    daemon = state;
    return state;
  }

  function execOne(payload, signal) {
    if (signal?.aborted) return Promise.reject(Error("Cancelled"));
    let state;
    try {
      state = ensureDaemon();
    } catch (err) {
      return Promise.reject(err);
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (err, val, killHelper = false) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (killHelper) dispose();
        else state.setIdle?.(true);
        if (err) reject(err);
        else resolve(val);
      };
      const onAbort = () => finish(Error("Cancelled"), undefined, true);
      const timer = setTimeout(
        () => finish(Error("Window manager helper timed out."), undefined, true),
        4000,
      );
      timer.unref?.();
      signal?.addEventListener("abort", onAbort, { once: true });
      state.setIdle?.(false);
      if (state.queue.length > 0) {
        return finish(null, state.queue.shift(), false);
      }
      state.waiter = {
        resolve: (val) => finish(null, val, false),
        reject: (err) => finish(err, undefined, true),
      };
      try {
        state.child.stdin.write(JSON.stringify(payload) + "\n");
      } catch (err) {
        finish(err, undefined, true);
      }
    });
  }

  function call(payload, signal) {
    // Strictly serialize helper requests so parallel list/focus calls never interleave stdout.
    const next = chain.then(() => execOne(payload, signal));
    chain = next.catch(() => {});
    return next;
  }

  return { call, dispose };
}

const DIALOG_ACTION_HINT =
  "Modal/popup dialog active; inspect dialogText/controls and activate the desired button via desktop_click_control (preferred, as default Enter focus often rests on 'No/Cancel'), or press 'enter'/'escape' only if controls are empty.";

function formatPublicWindow(w, index) {
  const pub = {
    index: index + 1,
    process: w.process || "unknown",
    title: redactWindowTitle(w.title),
    isActive: Boolean(w.isActive),
    isMinimized: Boolean(w.isMinimized),
    isDialog: Boolean(w.isDialog),
    bounds: {
      x: w.x,
      y: w.y,
      width: w.width,
      height: w.height,
    },
    monitor: {
      x: w.monX,
      y: w.monY,
      width: w.monWidth,
      height: w.monHeight,
      isPrimary: Boolean(w.isPrimaryMonitor),
    },
  };
  if (pub.isDialog) {
    pub.hint = DIALOG_ACTION_HINT;
  }
  return pub;
}

function windowSortRank(w) {
  if (w.isActive) return 0;
  if (!w.isMinimized && w.isDialog) return 1;
  if (!w.isMinimized) return 2;
  return 3;
}

function formatCompactWindowList(items) {
  const monitors = [];
  const monitorMap = new Map();
  let hasDialog = false;

  const windows = items.map((w, idx) => {
    const monKey = `${w.monX},${w.monY},${w.monWidth},${w.monHeight},${Boolean(w.isPrimaryMonitor)}`;
    let monitorId = monitorMap.get(monKey);
    if (monitorId === undefined) {
      monitorId = monitors.length;
      monitorMap.set(monKey, monitorId);
      monitors.push({
        id: monitorId,
        x: w.monX,
        y: w.monY,
        width: w.monWidth,
        height: w.monHeight,
        isPrimary: Boolean(w.isPrimaryMonitor),
      });
    }
    const minimized = Boolean(w.isMinimized);
    const dialog = Boolean(w.isDialog);
    if (dialog) hasDialog = true;
    const entry = {
      index: idx + 1,
      process: w.process || "unknown",
      title: redactWindowTitle(w.title),
      monitorId,
    };
    if (!minimized) {
      entry.bounds = [w.x, w.y, w.width, w.height];
    }
    if (w.isActive) entry.isActive = true;
    if (minimized) entry.isMinimized = true;
    if (dialog) entry.isDialog = true;
    return entry;
  });

  return { monitors, windows, hasDialog };
}

function matchesWindowQuery(winItem, needle) {
  const q = String(needle || "").trim().toLowerCase();
  if (!q) return true;
  const safeTitle = redactWindowTitle(winItem.title).toLowerCase();
  const proc = String(winItem.process || "").toLowerCase();
  return safeTitle.includes(q) || proc.includes(q);
}

function focusMatchRank(winItem, needle) {
  // Always prioritize blocking modal dialogs of the matched app (existing safety contract).
  const dialogBias = winItem.isDialog ? 0 : 10;
  const q = String(needle || "").trim().toLowerCase();
  const proc = String(winItem.process || "").toLowerCase();
  const safeTitle = redactWindowTitle(winItem.title).toLowerCase();
  if (!q) return dialogBias + 9;
  if (proc === q) return dialogBias + 0;
  if (safeTitle === q) return dialogBias + 1;
  if (proc.startsWith(q)) return dialogBias + 2;
  if (safeTitle.startsWith(q)) return dialogBias + 3;
  // Slightly prefer windows whose title is just a dirty-state variant like "*无标题 - 记事本".
  if (safeTitle.replace(/^\*+\s*/, "") === q) return dialogBias + 1;
  if (proc.includes(q)) return dialogBias + 4;
  return dialogBias + 5;
}

function isPathInsideRoots(realPath, roots) {
  const norm = path.resolve(realPath).toLowerCase();
  for (const root of roots || []) {
    if (!root) continue;
    let realRoot;
    try {
      realRoot = fs.realpathSync(root);
    } catch {
      continue;
    }
    const base = path.resolve(realRoot).toLowerCase();
    const prefix = base.endsWith(path.sep) ? base : base + path.sep;
    if (norm === base || norm.startsWith(prefix)) return true;
  }
  return false;
}

const DANGEROUS_LNK_ARGS_RE =
  /(?:^|[\s"'\\/])(?:cmd|powershell|powershell_ise|pwsh|wsl|conhost|mshta|wscript|cscript|rundll32|regsvr32|certutil|bitsadmin|msiexec|schtasks|psexec|bash|sh|zsh|python3?|node)(?:\.exe)?(?:[\s"']|$)|(?:^|\s)(?:-(?:e|ec|en|enc|encodedcommand|ep|executionpolicy|c|command|file|w(?:indowstyle)?)\b|\/(?:c|k|r)(?:\s|"|'|$))/i;

function launchSafeShortcut(
  lnkPath,
  { spawnImpl = spawn, policy, allowedRoots = defaultShortcutRoots() } = {},
) {
  const real = fs.realpathSync(lnkPath);
  if (!real.toLowerCase().endsWith(".lnk")) {
    throw Object.assign(Error("Refused to launch non-.lnk target."), { policyBlocked: true });
  }
  if (Array.isArray(allowedRoots) && allowedRoots.length > 0 && !isPathInsideRoots(real, allowedRoots)) {
    throw Object.assign(
      Error(`Refused shortcut "${path.basename(real)}" outside allowed Desktop/Start Menu roots.`),
      { policyBlocked: true },
    );
  }
  const base = path.basename(real, ".lnk");
  if (!isSafeShortcutName(base, path.basename(path.dirname(real)))) {
    throw Object.assign(Error(`Refused unsafe shortcut "${base}".`), { policyBlocked: true });
  }
  let info = null;
  try {
    const lnkBuf = fs.readFileSync(real);
    info = readLnkTargetInfo(lnkBuf);
  } catch (err) {
    throw Object.assign(
      Error(`Refused shortcut "${base}": unable to read target metadata (${err.message}).`),
      { policyBlocked: true },
    );
  }
  if (!info || !info.targetPath) {
    throw Object.assign(
      Error(`Refused shortcut "${base}": target executable path could not be verified.`),
      { policyBlocked: true },
    );
  }
  if (info.hasConflict) {
    throw Object.assign(
      Error(`Refused shortcut "${base}": conflicting LinkInfo and EnvironmentVariableDataBlock targets.`),
      { policyBlocked: true },
    );
  }
  const expandedTarget = expandWinEnvVars(info.targetPath).trim();
  if (/%[^%]+%/.test(expandedTarget)) {
    throw Object.assign(
      Error(`Refused shortcut "${base}": unresolved environment variable in target path.`),
      { policyBlocked: true },
    );
  }
  const normalizedTarget = path.win32.normalize(expandedTarget);
  const targetExeRaw = path.win32.basename(normalizedTarget);
  // Reject trailing dots/spaces (Windows alias tricks) and 8.3 short names (e.g. POWERS~1.EXE)
  if (!targetExeRaw || /[. ]$/.test(targetExeRaw) || /~\d+(?:\.|$)/i.test(targetExeRaw)) {
    throw Object.assign(
      Error(`Refused shortcut "${base}": unsafe executable filename "${targetExeRaw}".`),
      { policyBlocked: true },
    );
  }
  if (!/\.exe$/i.test(targetExeRaw)) {
    throw Object.assign(
      Error(`Refused shortcut "${base}": only direct .exe targets are permitted (got "${targetExeRaw}").`),
      { policyBlocked: true },
    );
  }
  const targetExe = targetExeRaw;
  const targetStem = targetExe.replace(/\.exe$/i, "");
  if (
    DANGEROUS_APPS_RE.test(targetExe) ||
    DANGEROUS_APPS_RE.test(targetStem) ||
    /^(?:powershell_ise|wsl|conhost|certutil|bitsadmin|msiexec|schtasks|psexec|python3?|node|explorer)$/i.test(targetStem)
  ) {
    throw Object.assign(
      Error(`Refused shortcut "${base}" pointing to restricted executable "${targetExe}".`),
      { policyBlocked: true },
    );
  }
  if (info.args && DANGEROUS_LNK_ARGS_RE.test(info.args)) {
    throw Object.assign(
      Error(`Refused shortcut "${base}" with restricted launch arguments.`),
      { policyBlocked: true },
    );
  }
  if (policy) {
    const verdictTarget = checkApp(policy, targetStem);
    const verdictName = checkApp(policy, base);
    if (!verdictTarget.allowed) {
      throw Object.assign(Error(`Blocked by GuiHand policy: ${verdictTarget.reason}`), {
        policyBlocked: true,
      });
    }
    if (!verdictName.allowed) {
      throw Object.assign(Error(`Blocked by GuiHand policy: ${verdictName.reason}`), {
        policyBlocked: true,
      });
    }
  }
  // Launch verified target directly when it exists without args to eliminate .lnk TOCTOU;
  // fall back to explorer.exe only when args are present (tokenized args are not re-parsed by shell).
  if (!info.args && fs.existsSync(normalizedTarget)) {
    let targetReal = normalizedTarget;
    try {
      targetReal = fs.realpathSync(normalizedTarget);
      if (!fs.statSync(targetReal).isFile()) {
        throw Object.assign(Error(`Refused shortcut "${base}": target is not a regular file.`), {
          policyBlocked: true,
        });
      }
    } catch (err) {
      if (err?.policyBlocked) throw err;
    }
    const child = spawnImpl(targetReal, [], {
      shell: false,
      detached: true,
      windowsHide: false,
      stdio: "ignore",
    });
    child.unref?.();
    return;
  }
  const { SystemRoot = "C:\\Windows" } = process.env;
  if (!/^[a-z]:[\\/]/i.test(SystemRoot)) {
    throw Object.assign(Error("Refused shortcut launch: invalid SystemRoot."), { policyBlocked: true });
  }
  const explorer = path.win32.join(SystemRoot, "explorer.exe");
  const child = spawnImpl(explorer, [real], {
    shell: false,
    detached: true,
    windowsHide: true,
    stdio: "ignore",
  });
  child.unref?.();
}

function createWindowsManager({
  platform = process.platform,
  spawnImpl = spawn,
  shortcutRoots,
  delay = sleep,
} = {}) {
  // Use a persistent PowerShell daemon for the real Windows spawn (reduces 600-2000ms -> <30ms);
  // keep one-shot mode when a custom fake spawnImpl is injected in unit tests.
  const usePersistent = platform === "win32" && spawnImpl === spawn;
  const persistentHelper = usePersistent ? createPersistentWinHelper(spawnImpl) : null;

  function runHelper(payload, signal) {
    if (persistentHelper) return persistentHelper.call(payload, signal);
    return runWinHelperOneShot(payload, { spawnImpl, signal });
  }

  function dispose() {
    persistentHelper?.dispose();
  }

  async function rawList(signal) {
    if (platform !== "win32") {
      throw Error("desktop_windows is currently supported on Windows (win32).");
    }
    const res = await runHelper({ op: "list", self: process.pid }, signal);
    return Array.isArray(res?.windows) ? res.windows : [];
  }

  async function activeIdentity(signal) {
    const raw = await rawList(signal);
    const active = findActiveWindow(raw);
    if (!active) return null;
    const { isSensitiveWindow } = require("./policy");
    const sensitive = isSensitiveWindow(active);
    return {
      pid: Number.isInteger(active.pid) ? active.pid : null,
      hwnd: Number.isFinite(active.hwnd) ? active.hwnd : null,
      process: active.process || "unknown",
      title: redactWindowTitle(active.title),
      isActive: true,
      ...(sensitive ? { sensitive: true } : {}),
    };
  }

  async function list({ query = "", includeApps = false, signal } = {}) {
    const raw = await rawList(signal);
    const matched = raw
      .filter((w) => matchesWindowQuery(w, query))
      .sort((a, b) => windowSortRank(a) - windowSortRank(b));
    const sliced = matched.slice(0, 48);
    const { monitors, windows, hasDialog } = formatCompactWindowList(sliced);
    const result = {
      total: raw.length,
      returned: windows.length,
      monitors,
      windows,
    };
    if (hasDialog) {
      result.dialogHint = DIALOG_ACTION_HINT;
    }
    if (includeApps) {
      result.apps = scanShortcuts({
        roots: shortcutRoots,
        query,
        limit: 30,
      }).map(({ name, source }) => ({ name, source }));
    }
    return result;
  }

  function formatActualForeground(focusRes) {
    if (!focusRes || (!focusRes.actualProcess && !focusRes.actualTitle)) return null;
    return {
      process: focusRes.actualProcess || "unknown",
      title: redactWindowTitle(focusRes.actualTitle || ""),
    };
  }

  async function focus({
    query,
    hwnd,
    moveToPrimary = false,
    primaryBounds = { width: 1920, height: 1080 },
    signal,
  } = {}) {
    const q = String(query || "").trim();
    const targetHwnd = Number.isInteger(hwnd) && hwnd > 0 ? hwnd : null;
    if (!q && !targetHwnd) {
      throw Error("Pass query (window title or process name) to focus.");
    }
    const raw = await rawList(signal);
    let target = null;
    if (targetHwnd) {
      target = raw.find((w) => w.hwnd === targetHwnd) || null;
    }
    if (!target && q) {
      const candidates = raw
        .filter((w) => matchesWindowQuery(w, q))
        .sort((a, b) => focusMatchRank(a, q) - focusMatchRank(b, q));
      target = candidates[0] || null;
    }
    if (!target) {
      return {
        ok: false,
        found: false,
        focused: false,
        query: q || String(targetHwnd),
        hint: "No visible window matched (may be starting, in tray, or cloaked on another desktop). Retry briefly or use action='launch' / list with query.",
      };
    }
    const focusRes = await runHelper(
      {
        op: "focus",
        hwnd: target.hwnd,
        moveToPrimary: Boolean(moveToPrimary),
        primaryW: primaryBounds.width || 1920,
        primaryH: primaryBounds.height || 1080,
      },
      signal,
    );
    const didFocus = Boolean(focusRes?.ok);
    let updated = target;
    if (didFocus && (moveToPrimary || !target.isActive)) {
      await delay(60);
      const refreshed = await rawList(signal);
      updated = refreshed.find((w) => w.hwnd === target.hwnd) || target;
    }
    const pubWin = formatPublicWindow(updated, 0);
    if (!didFocus) {
      return {
        ok: false,
        found: true,
        focused: false,
        reason: focusRes?.reason || "foreground_blocked",
        actualForeground: formatActualForeground(focusRes),
        movedToPrimary: Boolean(moveToPrimary),
        window: pubWin,
      };
    }
    return {
      ok: true,
      found: true,
      focused: true,
      movedToPrimary: Boolean(moveToPrimary),
      window: pubWin,
    };
  }

  async function launch({
    query,
    moveToPrimary = false,
    forceLaunch = false,
    primaryBounds = { width: 1920, height: 1080 },
    policy,
    signal,
  } = {}) {
    const q = String(query || "").trim();
    if (!q) throw Error("Pass query (app or shortcut name) to launch.");

    if (!forceLaunch) {
      const existing = await focus({
        query: q,
        moveToPrimary,
        primaryBounds,
        signal,
      });
      if (existing.found) {
        return {
          ...existing,
          alreadyRunning: true,
        };
      }
    }

    const shortcuts = scanShortcuts({
      roots: shortcutRoots,
      query: q,
      limit: 5,
    });
    if (!shortcuts.length) {
      throw Error(
        `No Desktop or Start Menu shortcut found matching "${q}". Call desktop_windows(action="list", includeApps=true) to see available apps.`,
      );
    }

    const chosen = shortcuts[0];
    const beforeHwnds = new Set((await rawList(signal)).map((w) => w.hwnd));
    launchSafeShortcut(chosen.lnkPath, {
      spawnImpl,
      policy,
      allowedRoots: shortcutRoots || defaultShortcutRoots(),
    });

    // Poll up to ~2.4s for the newly launched window to appear.
    let appeared = null;
    for (let attempt = 0; attempt < 8; attempt++) {
      await delay(300);
      if (signal?.aborted) throw Error("Cancelled");
      const current = await rawList(signal);
      appeared =
        current.find(
          (w) => !beforeHwnds.has(w.hwnd) && matchesWindowQuery(w, chosen.name),
        ) ||
        current.find((w) => matchesWindowQuery(w, chosen.name)) ||
        current.find((w) => !beforeHwnds.has(w.hwnd) && w.isActive);
      if (appeared) break;
    }

    if (appeared && moveToPrimary && !appeared.isPrimaryMonitor) {
      await runHelper(
        {
          op: "focus",
          hwnd: appeared.hwnd,
          moveToPrimary: true,
          primaryW: primaryBounds.width || 1920,
          primaryH: primaryBounds.height || 1080,
        },
        signal,
      );
      await delay(120);
      const refreshed = await rawList(signal);
      appeared = refreshed.find((w) => w.hwnd === appeared.hwnd) || appeared;
    }

    return {
      ok: true,
      alreadyRunning: false,
      launchedShortcut: chosen.name,
      source: chosen.source,
      movedToPrimary: Boolean(moveToPrimary && appeared),
      window: appeared ? formatPublicWindow(appeared, 0) : null,
    };
  }

  return { list, activeIdentity, focus, launch, dispose, close: dispose };
}

module.exports = {
  redactWindowTitle,
  sanitizeDialogText,
  isSafeShortcutName,
  readLnkTargetInfo,
  findActiveWindow,
  scanShortcuts,
  launchSafeShortcut,
  createWindowsManager,
};
