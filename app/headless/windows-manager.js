// Safe multi-monitor window inspector, focus/recall controller, and shell-free
// Desktop / Start Menu (.lnk) app launcher.
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { setTimeout: sleep } = require("node:timers/promises");

const UNSAFE_SHORTCUT_RE =
  /(?:uninstall|uninst|卸载|删除|remove|cleaner|repair|修复)/iu;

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
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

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

public static class WinMgr {
  delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hWnd);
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
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("user32.dll")] static extern void SwitchToThisWindow(IntPtr hWnd, bool fAltTab);
  [DllImport("user32.dll")] static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out int pvAttribute, int cbAttribute);

  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left, Top, Right, Bottom; }

  [StructLayout(LayoutKind.Sequential)]
  public struct MONITORINFO {
    public int cbSize;
    public RECT rcMonitor;
    public RECT rcWork;
    public uint dwFlags;
  }

  public static List<WinItem> ListAll(int selfPid) {
    SetThreadDpiAwarenessContext(new IntPtr(-4));
    var list = new List<WinItem>();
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

      string procName = "";
      try {
        using (var p = Process.GetProcessById(pid)) { procName = p.ProcessName; }
      } catch {}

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

  public static bool FocusWindow(long hwndVal, bool moveToPrimary, int primaryW, int primaryH) {
    SetThreadDpiAwarenessContext(new IntPtr(-4));
    IntPtr hWnd = new IntPtr(hwndVal);
    if (hWnd == IntPtr.Zero) return false;
    if (IsIconic(hWnd)) {
      ShowWindow(hWnd, 9 /* SW_RESTORE */);
    }
    if (moveToPrimary && primaryW > 0 && primaryH > 0) {
      RECT r;
      if (GetWindowRect(hWnd, out r)) {
        int w = Math.Min(Math.Max(400, r.Right - r.Left), primaryW - 40);
        int h = Math.Min(Math.Max(300, r.Bottom - r.Top), primaryH - 80);
        int nx = Math.Max(20, (primaryW - w) / 2);
        int ny = Math.Max(20, (primaryH - h) / 2);
        SetWindowPos(hWnd, IntPtr.Zero, nx, ny, w, h, 0x0004 /* SWP_NOZORDER */);
      }
    }
    IntPtr fg = GetForegroundWindow();
    int fgPid;
    uint fgThread = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out fgPid) : 0;
    uint curThread = GetCurrentThreadId();
    bool attached = false;
    if (fgThread != 0 && fgThread != curThread) {
      attached = AttachThreadInput(curThread, fgThread, true);
    }
    try {
      keybd_event(0x12, 0, 0x0002, UIntPtr.Zero);
      SwitchToThisWindow(hWnd, true);
      BringWindowToTop(hWnd);
      SetForegroundWindow(hWnd);
    } finally {
      if (attached) AttachThreadInput(curThread, fgThread, false);
    }
    return GetForegroundWindow() == hWnd;
  }
}
'@

$raw = [Console]::In.ReadLine()
if ([string]::IsNullOrWhiteSpace($raw)) { exit 0 }
$cmd = ConvertFrom-Json -InputObject $raw
if ($cmd.op -eq 'list') {
  $items = [WinMgr]::ListAll([int]$cmd.self)
  [Console]::Out.WriteLine((ConvertTo-Json -InputObject @{ windows = $items } -Depth 4 -Compress))
} elseif ($cmd.op -eq 'focus') {
  $ok = [WinMgr]::FocusWindow([long]$cmd.hwnd, [bool]$cmd.moveToPrimary, [int]$cmd.primaryW, [int]$cmd.primaryH)
  [Console]::Out.WriteLine((ConvertTo-Json -InputObject @{ ok = $ok } -Compress))
}
`;

function runWinHelper(payload, { spawnImpl = spawn, signal } = {}) {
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
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
    }
    child.on("error", (err) => finish(err));
    child.stdout.setEncoding("utf8").on("data", (d) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d) => (stderr += d));
    child.on("close", (code) => {
      if (code !== 0) {
        return finish(
          Error(stderr.trim() || `Window helper exited with code ${code}`),
        );
      }
      try {
        finish(null, JSON.parse(stdout.trim() || "{}"));
      } catch (err) {
        finish(Error(`Invalid JSON from window helper: ${err.message}`));
      }
    });
    child.stdin.end(JSON.stringify(payload) + "\n");
  });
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

function launchSafeShortcut(lnkPath, { spawnImpl = spawn } = {}) {
  const real = fs.realpathSync(lnkPath);
  if (!real.toLowerCase().endsWith(".lnk")) {
    throw Error("Refused to launch non-.lnk target.");
  }
  const base = path.basename(real, ".lnk");
  if (!isSafeShortcutName(base, path.basename(path.dirname(real)))) {
    throw Error(`Refused unsafe shortcut "${base}".`);
  }
  const { SystemRoot = "C:\\Windows" } = process.env;
  const explorer = path.join(SystemRoot, "explorer.exe");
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
  async function rawList(signal) {
    if (platform !== "win32") {
      throw Error("desktop_windows is currently supported on Windows (win32).");
    }
    const res = await runWinHelper(
      { op: "list", self: process.pid },
      { spawnImpl, signal },
    );
    return Array.isArray(res?.windows) ? res.windows : [];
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

  async function focus({
    query,
    moveToPrimary = false,
    primaryBounds = { width: 1920, height: 1080 },
    signal,
  } = {}) {
    const q = String(query || "").trim();
    if (!q) throw Error("Pass query (window title or process name) to focus.");
    const raw = await rawList(signal);
    const candidates = raw.filter((w) => matchesWindowQuery(w, q));
    // If the matched app currently has a modal/owned dialog open, focus that dialog first.
    const target = candidates.find((w) => w.isDialog) || candidates[0];
    if (!target) {
      return {
        ok: false,
        found: false,
        query: q,
        hint: "No visible window matched (may be starting, in tray, or cloaked on another desktop). Retry briefly or use action='launch' / list with query.",
      };
    }
    const focusRes = await runWinHelper(
      {
        op: "focus",
        hwnd: target.hwnd,
        moveToPrimary: Boolean(moveToPrimary),
        primaryW: primaryBounds.width || 1920,
        primaryH: primaryBounds.height || 1080,
      },
      { spawnImpl, signal },
    );
    await delay(120);
    const refreshed = await rawList(signal);
    const updated =
      refreshed.find((w) => w.hwnd === target.hwnd) || target;
    return {
      ok: true,
      found: true,
      focused: Boolean(focusRes?.ok),
      movedToPrimary: Boolean(moveToPrimary),
      window: formatPublicWindow(updated, 0),
    };
  }

  async function launch({
    query,
    moveToPrimary = false,
    forceLaunch = false,
    primaryBounds = { width: 1920, height: 1080 },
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
    launchSafeShortcut(chosen.lnkPath, { spawnImpl });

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
      await runWinHelper(
        {
          op: "focus",
          hwnd: appeared.hwnd,
          moveToPrimary: true,
          primaryW: primaryBounds.width || 1920,
          primaryH: primaryBounds.height || 1080,
        },
        { spawnImpl, signal },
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

  return { list, focus, launch };
}

module.exports = {
  redactWindowTitle,
  sanitizeDialogText,
  isSafeShortcutName,
  scanShortcuts,
  createWindowsManager,
};
