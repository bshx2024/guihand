// Native click-through desktop highlight overlay for Voice/Visual Cockpit.
// Best-practice guarantees on Windows:
// 1. Never steals focus: WS_EX_NOACTIVATE + ShowWithoutActivation.
// 2. 100% mouse click-through: WS_EX_LAYERED | WS_EX_TRANSPARENT.
// 3. Invisible to screenshots (zero self-pollution): SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE = 0x11).
// 4. Crash-proof cleanup: built-in TTL timer hides expired boxes automatically,
//    and closing stdin terminates the helper immediately.
const { spawn } = require("node:child_process");
const path = require("node:path");

const OVERLAY_PS_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type -ReferencedAssemblies 'System.Windows.Forms.dll', 'System.Drawing.dll' -TypeDefinition @'
using System;
using System.Collections.Concurrent;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

public sealed class AimCommand {
  public string op;
  public int x, y, width, height, ttlMs;
  public string label;
  public string tone;
}

public sealed class AimOverlayForm : Form {
  [DllImport("user32.dll")] static extern bool SetWindowDisplayAffinity(IntPtr hWnd, uint dwAffinity);
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr dpiContext);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

  static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
  const uint SWP_NOACTIVATE = 0x0010;
  const uint SWP_SHOWWINDOW = 0x0040;
  const uint WDA_EXCLUDEFROMCAPTURE = 0x00000011;

  readonly ConcurrentQueue<AimCommand> queue = new ConcurrentQueue<AimCommand>();
  readonly System.Windows.Forms.Timer tickTimer = new System.Windows.Forms.Timer();
  volatile bool stdinClosed = false;
  DateTime hideAt = DateTime.MinValue;
  Rectangle targetLocal = Rectangle.Empty;
  string badgeText = "";
  Color strokeColor = Color.FromArgb(56, 189, 248);

  public static void RunLoop() {
    try { SetThreadDpiAwarenessContext(new IntPtr(-4)); } catch {}
    Application.EnableVisualStyles();
    var form = new AimOverlayForm();
    Application.Run(form);
  }

  public AimOverlayForm() {
    FormBorderStyle = FormBorderStyle.None;
    ShowInTaskbar = false;
    TopMost = true;
    StartPosition = FormStartPosition.Manual;
    DoubleBuffered = true;
    BackColor = Color.FromArgb(1, 2, 3);
    TransparencyKey = Color.FromArgb(1, 2, 3);
    Bounds = new Rectangle(-32000, -32000, 10, 10);
    Opacity = 0.96;

    var reader = new Thread(ReadStdin) { IsBackground = true };
    reader.Start();

    tickTimer.Interval = 40;
    tickTimer.Tick += OnTick;
    tickTimer.Start();
  }

  protected override bool ShowWithoutActivation {
    get { return true; }
  }

  protected override CreateParams CreateParams {
    get {
      var cp = base.CreateParams;
      // WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_TOPMOST
      cp.ExStyle |= 0x00080000 | 0x00000020 | 0x00000080 | 0x08000000 | 0x00000008;
      return cp;
    }
  }

  protected override void OnHandleCreated(EventArgs e) {
    base.OnHandleCreated(e);
    try { SetWindowDisplayAffinity(this.Handle, WDA_EXCLUDEFROMCAPTURE); } catch {}
  }

  protected override void OnShown(EventArgs e) {
    base.OnShown(e);
    HideBox();
  }

  void ReadStdin() {
    try {
      string line;
      while ((line = Console.ReadLine()) != null) {
        line = line.Trim();
        if (line.Length == 0) continue;
        var parts = line.Split('\t');
        if (parts.Length == 0) continue;
        if (parts[0] == "clear") {
          queue.Enqueue(new AimCommand { op = "clear" });
        } else if (parts[0] == "exit") {
          stdinClosed = true;
          break;
        } else if (parts[0] == "show" && parts.Length >= 8) {
          int x, y, w, h, ttl;
          if (int.TryParse(parts[1], out x) &&
              int.TryParse(parts[2], out y) &&
              int.TryParse(parts[3], out w) &&
              int.TryParse(parts[4], out h) &&
              int.TryParse(parts[5], out ttl)) {
            queue.Enqueue(new AimCommand {
              op = "show", x = x, y = y, width = w, height = h,
              ttlMs = ttl, tone = parts[6], label = parts[7]
            });
          }
        }
      }
    } catch {}
    stdinClosed = true;
  }

  void HideBox() {
    hideAt = DateTime.MinValue;
    Bounds = new Rectangle(-32000, -32000, 10, 10);
  }

  void ApplyShow(AimCommand cmd) {
    if (cmd.tone == "warn") strokeColor = Color.FromArgb(251, 191, 36);
    else if (cmd.tone == "ok") strokeColor = Color.FromArgb(52, 211, 153);
    else strokeColor = Color.FromArgb(56, 189, 248);

    badgeText = cmd.label ?? "";
    int pad = 8;
    int badgeHeight = badgeText.Length > 0 ? 30 : 0;
    int winX = cmd.x - pad;
    int winY = Math.Max(0, cmd.y - pad - badgeHeight);
    int topOffset = (cmd.y - pad) - winY;
    int winW = Math.Max(160, cmd.width + pad * 2);
    int winH = cmd.height + pad * 2 + topOffset;

    targetLocal = new Rectangle(pad, topOffset + pad, Math.Max(8, cmd.width), Math.Max(8, cmd.height));
    hideAt = DateTime.UtcNow.AddMilliseconds(Math.Max(200, Math.Min(10000, cmd.ttlMs)));
    SetWindowPos(this.Handle, HWND_TOPMOST, winX, winY, winW, winH, SWP_NOACTIVATE | SWP_SHOWWINDOW);
    Invalidate();
  }

  void OnTick(object sender, EventArgs e) {
    if (stdinClosed) {
      tickTimer.Stop();
      Application.Exit();
      return;
    }
    AimCommand latest = null;
    AimCommand item;
    while (queue.TryDequeue(out item)) {
      latest = item;
    }
    if (latest != null) {
      if (latest.op == "clear") HideBox();
      else if (latest.op == "show") ApplyShow(latest);
    }
    if (hideAt != DateTime.MinValue && DateTime.UtcNow >= hideAt) {
      HideBox();
    }
  }

  protected override void OnPaint(PaintEventArgs e) {
    base.OnPaint(e);
    if (hideAt == DateTime.MinValue || targetLocal.Width <= 0 || targetLocal.Height <= 0) return;
    var g = e.Graphics;
    g.SmoothingMode = SmoothingMode.None;

    using (var outerPen = new Pen(Color.FromArgb(15, 23, 42), 5f)) {
      g.DrawRectangle(outerPen, targetLocal);
    }
    using (var mainPen = new Pen(strokeColor, 3f)) {
      g.DrawRectangle(mainPen, targetLocal);
    }

    if (!String.IsNullOrEmpty(badgeText)) {
      using (var font = new Font("Segoe UI", 9.5f, FontStyle.Bold)) {
        var measured = g.MeasureString(badgeText, font);
        int bw = Math.Min(Width - 4, (int)Math.Ceiling(measured.Width) + 16);
        int bh = 24;
        int bx = Math.Max(2, targetLocal.X - 2);
        int by = Math.Max(2, targetLocal.Y - bh - 4);
        var pill = new Rectangle(bx, by, bw, bh);
        using (var bgBrush = new SolidBrush(Color.FromArgb(15, 23, 42))) {
          g.FillRectangle(bgBrush, pill);
        }
        using (var borderPen = new Pen(strokeColor, 2f)) {
          g.DrawRectangle(borderPen, pill);
        }
        using (var textBrush = new SolidBrush(strokeColor)) {
          g.DrawString(badgeText, font, textBrush, bx + 7, by + 3);
        }
      }
    }
  }
}
'@
[AimOverlayForm]::RunLoop()
`;

function sanitizeOverlayLabel(raw) {
  return String(raw || "")
    .replace(/[\r\n\t\p{Cc}]/gu, " ")
    .trim()
    .slice(0, 72);
}

function sanitizeInt(n, min, max, fallback) {
  const v = Math.round(Number(n));
  if (!Number.isFinite(v)) return fallback;
  return Math.max(min, Math.min(max, v));
}

function createDesktopOverlay({
  platform = process.platform,
  spawnImpl = spawn,
  enabled = true,
  onEvent,
} = {}) {
  const supported = Boolean(enabled && platform === "win32" && spawnImpl);
  let child = null;
  let lastBox = null;

  function ensureHelper() {
    if (!supported) return null;
    if (child && child.exitCode === null && !child.killed) return child;
    const sysRoot = process.env.SystemRoot || "C:\\Windows";
    const psDir = path.win32.join(
      sysRoot,
      "System32",
      "WindowsPowerShell",
      "v1.0",
    );
    const proc = spawnImpl(
      path.win32.join(psDir, "powershell.exe"),
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Sta",
        "-Command",
        OVERLAY_PS_SCRIPT,
      ],
      {
        shell: false,
        windowsHide: true,
        stdio: ["pipe", "ignore", "ignore"],
        cwd: psDir,
      },
    );
    proc.on("error", () => {
      if (child === proc) child = null;
    });
    proc.on("close", () => {
      if (child === proc) child = null;
    });
    proc.stdin?.on("error", () => {
      if (child === proc) child = null;
    });
    proc.unref?.();
    proc.stdin?.unref?.();
    child = proc;
    return child;
  }

  function show({
    x,
    y,
    width = 64,
    height = 36,
    label = "",
    tone = "target",
    ttlMs = 1600,
  } = {}) {
    const cleanTone =
      tone === "warn" || tone === "ok" ? tone : "target";
    const box = {
      x: sanitizeInt(x, -32768, 32768, 0),
      y: sanitizeInt(y, -32768, 32768, 0),
      width: sanitizeInt(width, 8, 16384, 64),
      height: sanitizeInt(height, 8, 16384, 36),
      ttlMs: sanitizeInt(ttlMs, 200, 10000, 1600),
      tone: cleanTone,
      label: sanitizeOverlayLabel(label),
    };
    lastBox = box;
    onEvent?.({ type: "overlay_show", scope: "desktop", ...box });

    if (!supported) return { ok: true, native: false, box };
    try {
      const proc = ensureHelper();
      if (!proc?.stdin?.writable) return { ok: false, native: false, box };
      const line = [
        "show",
        box.x,
        box.y,
        box.width,
        box.height,
        box.ttlMs,
        box.tone,
        box.label,
      ].join("\t");
      proc.stdin.write(line + "\n");
      return { ok: true, native: true, box };
    } catch {
      return { ok: false, native: false, box };
    }
  }

  function clear() {
    lastBox = null;
    onEvent?.({ type: "overlay_clear", scope: "desktop" });
    if (!child?.stdin?.writable) return;
    try {
      child.stdin.write("clear\n");
    } catch {}
  }

  function close() {
    lastBox = null;
    const proc = child;
    child = null;
    if (!proc) return;
    try {
      if (proc.stdin?.writable) proc.stdin.end("exit\n");
    } catch {}
    try {
      if (proc.exitCode === null) proc.kill();
    } catch {}
  }

  return {
    supported,
    show,
    clear,
    close,
    get lastBox() {
      return lastBox;
    },
  };
}

module.exports = {
  OVERLAY_PS_SCRIPT,
  sanitizeOverlayLabel,
  createDesktopOverlay,
};
