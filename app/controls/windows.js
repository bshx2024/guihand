const { spawn } = require("node:child_process");
const { win32: path } = require("node:path");
const { cleanName } = require("./map");

// Windows PowerShell ships with the .NET Framework UI Automation client.
// Run inside a persistent helper process inside the controls Worker so WPF
// assembly loading and C# compilation happen once instead of on every call,
// while any hung UIA provider can be killed immediately without blocking Node.
const script = String.raw`
$ErrorActionPreference = 'Stop'
$writer = [IO.StreamWriter]::new([Console]::OpenStandardOutput(), [Text.UTF8Encoding]::new($false))
$writer.AutoFlush = $true
# Use the installed .NET Framework's WPF assemblies directly. A name-only
# Add-Type can spend the entire input deadline searching for a module.
$wpf = [IO.Path]::Combine([Runtime.InteropServices.RuntimeEnvironment]::GetRuntimeDirectory(), 'WPF')
$references = foreach ($lib in 'WindowsBase', 'UIAutomationTypes', 'UIAutomationClient') {
  $file = [IO.Path]::Combine($wpf, $lib + '.dll')
  [void][Reflection.Assembly]::LoadFrom($file)
  $file
}
Import-Module -Name ([IO.Path]::Combine($PSHOME, 'Modules', 'Microsoft.PowerShell.Utility', 'Microsoft.PowerShell.Utility.psd1'))
Add-Type -ReferencedAssemblies $references -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Windows;
using System.Windows.Automation;

public sealed class ControlInfo {
  public string id, role, name;
  public double x, y, width, height;

  public bool Same(ControlInfo other) {
    return other != null && id == other.id && role == other.role && name == other.name &&
      x == other.x && y == other.y && width == other.width && height == other.height;
  }
}

public sealed class MaskBox {
  public double x, y, width, height;
}

public sealed class FocusInfo {
  public bool editable, readOnly, isPassword, sensitive;
  public string role, name, reason;
}

public sealed class ActiveWindow {
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern int GetWindowThreadProcessId(IntPtr window, out int pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr window);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr window);
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr window, int flags);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Pixel point);
  struct Pixel { public int x, y; }

  public string window;
  public List<ControlInfo> controls = new List<ControlInfo>();
  public List<string> texts = new List<string>();
  public List<MaskBox> masks = new List<MaskBox>();
  public FocusInfo focused;
  readonly IntPtr handle;
  readonly int owner, self;
  readonly AutomationElement root;
  readonly CacheRequest cache = new CacheRequest();
  readonly TreeWalker walker = TreeWalker.ControlViewWalker;
  readonly Stopwatch timer = Stopwatch.StartNew();
  int remaining = 768;
  AutomationElement target;

  static string Identity(AutomationElement element, string prefix) {
    int[] id = element.GetRuntimeId();
    if (id == null || id.Length == 0) throw new InvalidOperationException();
    using (var sha = SHA256.Create()) {
      var bytes = Encoding.UTF8.GetBytes(prefix + ":" + String.Join(".", id));
      return BitConverter.ToString(sha.ComputeHash(bytes)).Replace("-", "").ToLowerInvariant();
    }
  }

  static bool HasSensitiveKeyword(string s) {
    if (String.IsNullOrWhiteSpace(s)) return false;
    string v = s.Trim().ToLowerInvariant();
    return v.Contains("password") || v.Contains("passcode") || v.Contains("passwd") ||
      v.Contains("pwd") || v.Contains("secret") || v.Contains("api key") ||
      v.Contains("apikey") || v.Contains("api_key") || v.Contains("api-key") ||
      v.Contains("private key") || v.Contains("access token") || v.Contains("auth token") ||
      v.Contains("bearer") || v.Contains("verification code") || v.Contains("security code") ||
      v.Contains("credit card") || v.Contains("card number") || v.Contains("card num") ||
      v.Contains("bank account") || v.Contains("pin code") || v.Contains("ssn") ||
      v.Contains("2fa") || v.Contains("totp") ||
      v.Contains("otp") || v.Contains("cvv") || v.Contains("cvc") ||
      v.Contains("密码") || v.Contains("口令") || v.Contains("密钥") ||
      v.Contains("私钥") || v.Contains("验证码") || v.Contains("安全码") ||
      v.Contains("卡号") || v.Contains("银行卡");
  }

  public ActiveWindow(int self) {
    this.self = self;
    // PER_MONITOR_AWARE_V2 keeps the native hit test in UIA physical pixels.
    if (SetThreadDpiAwarenessContext(new IntPtr(-4)) == IntPtr.Zero)
      throw new InvalidOperationException();
    handle = GetForegroundWindow();
    GetWindowThreadProcessId(handle, out owner);
    if (self <= 0 || owner == self || owner <= 0 || !Active()) throw new InvalidOperationException();
    root = AutomationElement.FromHandle(handle);
    if (root.Current.ProcessId == self || root.Current.IsPassword || root.Current.IsOffscreen)
      throw new InvalidOperationException();
    using (var app = Process.GetProcessById(owner))
      window = Identity(root, owner + ":" + app.StartTime.Ticks + ":" + handle);
    cache.Add(AutomationElement.ControlTypeProperty);
    cache.Add(AutomationElement.ProcessIdProperty);
    cache.Add(AutomationElement.IsPasswordProperty);
    cache.Add(AutomationElement.IsOffscreenProperty);
    cache.Add(AutomationElement.IsEnabledProperty);
    cache.Add(AutomationElement.BoundingRectangleProperty);
    cache.Add(AutomationElement.HelpTextProperty);
    cache.Add(AutomationElement.NativeWindowHandleProperty);
  }

  int listItemsSeen = 0;

  public bool Active() {
    int pid;
    return handle != IntPtr.Zero && GetForegroundWindow() == handle &&
      GetWindowThreadProcessId(handle, out pid) != 0 && pid == owner &&
      IsWindowVisible(handle) && IsWindowEnabled(handle) && !IsIconic(handle);
  }

  bool IsSensitiveField(AutomationElement element, AutomationElement.AutomationElementInformation info) {
    if (info.IsPassword) return true;
    if (info.ControlType != ControlType.Edit &&
        info.ControlType != ControlType.Document &&
        info.ControlType != ControlType.ComboBox)
      return false;
    if (HasSensitiveKeyword(info.HelpText)) return true;
    try {
      if (HasSensitiveKeyword(element.Current.Name)) return true;
      if (HasSensitiveKeyword(element.Current.AutomationId)) return true;
      var labeledBy = element.GetCurrentPropertyValue(AutomationElement.LabeledByProperty) as AutomationElement;
      if (labeledBy != null && HasSensitiveKeyword(labeledBy.Current.Name)) return true;
    } catch {}
    return false;
  }

  bool Allowed(AutomationElement element) {
    var info = element.Cached;
    var type = info.ControlType;
    if (info.ProcessId <= 0 || info.ProcessId == self || !info.IsEnabled || info.IsPassword || info.IsOffscreen ||
        type == ControlType.Spinner) return false;
    if (type == ControlType.Window) {
      int hwndVal = info.NativeWindowHandle;
      return hwndVal == 0 || GetAncestor(new IntPtr(hwndVal), 2 /* GA_ROOT */) == handle;
    }
    return true;
  }

  static string Role(ControlType type) {
    if (type == ControlType.Button) return "button";
    if (type == ControlType.Hyperlink) return "link";
    if (type == ControlType.CheckBox) return "checkbox";
    if (type == ControlType.TabItem) return "tab";
    if (type == ControlType.RadioButton) return "radio";
    if (type == ControlType.MenuItem) return "menuitem";
    if (type == ControlType.Edit) return "input";
    if (type == ControlType.ComboBox) return "combobox";
    if (type == ControlType.ListItem) return "listitem";
    return null;
  }

  AutomationElement Hit(int x, int y) {
    var hwnd = WindowFromPoint(new Pixel { x = x, y = y });
    if (hwnd == IntPtr.Zero || GetAncestor(hwnd, 2 /* GA_ROOT */) != handle) return null;
    var element = AutomationElement.FromPoint(new Point(x, y));
    // A button's caption or icon can be the deepest element at its center.
    for (int i = 0; i < 4 && element != null; i++) {
      var type = element.Current.ControlType;
      if (type != ControlType.Text && type != ControlType.Image) return element;
      element = walker.GetParent(element);
    }
    return null;
  }

  ControlInfo Read(AutomationElement element) {
    var info = element.Cached;
    string role = Role(info.ControlType);
    var box = info.BoundingRectangle;
    if (role == null || box.IsEmpty || box.Width < 1 || box.Height < 1) return null;
    int x = checked((int)Math.Floor(box.X + box.Width / 2));
    int y = checked((int)Math.Floor(box.Y + box.Height / 2));
    var hit = Hit(x, y);
    if (hit == null || !Automation.Compare(element, hit)) return null;
    if (role == "button" && (bool)element.GetCurrentPropertyValue(AutomationElement.IsTogglePatternAvailableProperty))
      role = "switch";
    if (role == "listitem") {
      if (listItemsSeen >= 32) return null;
    }
    // Never cache Name across the tree or inspect text/value patterns.
    string name = null;
    if (role == "input" || role == "combobox") {
      var labeledBy = element.GetCurrentPropertyValue(AutomationElement.LabeledByProperty) as AutomationElement;
      if (labeledBy != null) name = labeledBy.Current.Name;
      if (String.IsNullOrWhiteSpace(name)) name = info.HelpText;
      if (String.IsNullOrWhiteSpace(name)) name = element.Current.Name;
      if (String.IsNullOrWhiteSpace(name) || name.Length > 96)
        name = role == "input" ? "Text input" : "Dropdown";
    } else {
      name = element.Current.Name;
    }
    if (String.IsNullOrWhiteSpace(name) || name.Length > 96) return null;
    if (role == "listitem") listItemsSeen++;
    return new ControlInfo {
      id = Identity(element, info.ProcessId.ToString()), role = role, name = name,
      x = box.X, y = box.Y, width = box.Width, height = box.Height
    };
  }

  bool Done() {
    return remaining <= 0 || timer.ElapsedMilliseconds >= 600 || controls.Count >= 96;
  }

  public void Walk() {
    if (IsPasswordManagerProcess(owner)) {
      focused = new FocusInfo { editable = false, readOnly = false, isPassword = false, sensitive = true, role = null, name = null, reason = "password_manager" };
      return;
    }
    try {
      if (HasSensitiveKeyword(root.Current.Name)) {
        focused = new FocusInfo { editable = false, readOnly = false, isPassword = false, sensitive = true, role = null, name = null, reason = "sensitive_window" };
        return;
      }
    } catch {}
    Visit(root, 0);
    if (timer.ElapsedMilliseconds < 500) {
      focused = ProbeFocus();
    }
  }

  public FocusInfo ProbeFocus() {
    var info = new FocusInfo { editable = false, readOnly = false, isPassword = false, sensitive = false, role = null, name = null, reason = "unknown" };
    if (IsPasswordManagerProcess(owner)) {
      info.sensitive = true;
      info.reason = "password_manager";
      return info;
    }
    try {
      if (HasSensitiveKeyword(root.Current.Name)) {
        info.sensitive = true;
        info.reason = "sensitive_window";
        return info;
      }
    } catch {}
    try {
      var el = AutomationElement.FocusedElement;
      if (el == null) { info.reason = "no_focus"; return info; }
      var cur = el.Current;
      if (cur.ProcessId <= 0 || cur.ProcessId == self || cur.IsOffscreen) {
        info.reason = "other_process";
        return info;
      }
      if (cur.ProcessId != owner) {
        int fHwnd = cur.NativeWindowHandle;
        bool embeddedInRoot = fHwnd != 0 && GetAncestor(new IntPtr(fHwnd), 2 /* GA_ROOT */) == handle;
        if (!embeddedInRoot) {
          info.reason = "other_process";
          return info;
        }
        if (IsPasswordManagerProcess(cur.ProcessId)) {
          info.sensitive = true;
          info.reason = "password_manager";
          return info;
        }
      }
      var ct = cur.ControlType;
      string ctName = ct != null ? ct.ProgrammaticName : "";
      if (ct == ControlType.Document) info.role = "document";
      else if (ct == ControlType.Edit) info.role = "input";
      else if (ct == ControlType.ComboBox) info.role = "combobox";
      else if (ct == ControlType.Button) info.role = "button";
      else if (ct == ControlType.ListItem) info.role = "listitem";
      else if (ct == ControlType.TabItem) info.role = "tab";
      else if (ct == ControlType.Text) info.role = "text";
      else if (ct == ControlType.Pane) info.role = "pane";
      else if (ct == ControlType.Window) info.role = "window";
      else info.role = ctName.Replace("ControlType.", "").ToLowerInvariant();

      info.isPassword = cur.IsPassword;
      info.sensitive = IsSensitiveField(el, cur);
      // Least-privilege: never send raw focused control Name (may hold emails/user text/titles).
      info.name = null;
      if (!cur.IsEnabled) { info.reason = "disabled"; return info; }

      bool isEditRole = ct == ControlType.Edit || ct == ControlType.Document || ct == ControlType.ComboBox;
      bool isTextRole = ct == ControlType.Text;
      bool hasTextPat = false;
      bool hasValuePat = false;
      bool isReadOnly = false;
      object pat;
      try {
        if (el.TryGetCurrentPattern(ValuePattern.Pattern, out pat)) {
          hasValuePat = true;
          isReadOnly = ((ValuePattern)pat).Current.IsReadOnly;
        }
      } catch {}
      try {
        if (el.TryGetCurrentPattern(TextPattern.Pattern, out pat)) {
          hasTextPat = true;
        }
      } catch {}
      info.readOnly = isReadOnly;
      if (isReadOnly) { info.reason = "read_only"; return info; }
      // Do not treat generic containers (e.g. WPS launcher ControlType.Group exposing ValuePattern) as editable.
      if (isEditRole || (isTextRole && hasTextPat)) {
        info.editable = true;
        info.reason = hasTextPat ? "text_pattern" : (hasValuePat ? "value_pattern" : "edit_role");
      } else {
        info.reason = "non_editable";
      }
    } catch {
      info.reason = "probe_error";
    }
    return info;
  }

  void Visit(AutomationElement parent, int depth) {
    if (depth >= 32 || Done()) return;
    var parentType = parent.Current.ControlType;
    bool parentIsControl =
      parentType == ControlType.Button ||
      parentType == ControlType.Hyperlink ||
      parentType == ControlType.MenuItem ||
      parentType == ControlType.TabItem ||
      parentType == ControlType.ListItem;
    var node = walker.GetFirstChild(parent, cache);
    while (node != null && !Done()) {
      remaining--;
      var nodeInfo = node.Cached;
      if (nodeInfo.ProcessId > 0 && nodeInfo.ProcessId != self && !nodeInfo.IsOffscreen && masks.Count < 32) {
        if (IsSensitiveField(node, nodeInfo)) {
          var mbox = nodeInfo.BoundingRectangle;
          if (!mbox.IsEmpty && mbox.Width >= 2 && mbox.Height >= 2) {
            masks.Add(new MaskBox { x = mbox.X, y = mbox.Y, width = mbox.Width, height = mbox.Height });
          }
        }
      }
      if (Allowed(node)) {
        if (!parentIsControl && texts.Count < 4 && nodeInfo.ControlType == ControlType.Text) {
          string txt = node.Current.Name;
          if (!String.IsNullOrWhiteSpace(txt)) {
            txt = txt.Trim();
            if (txt.Length > 220) txt = txt.Substring(0, 220);
            if (!texts.Contains(txt)) texts.Add(txt);
          }
        }
        var row = Read(node);
        if (row != null) controls.Add(row);
        Visit(node, depth + 1);
      }
      if (Done()) return;
      node = walker.GetNextSibling(node, cache);
    }
  }

  public void Probe(int x, int y) {
    var hit = Hit(x, y);
    if (hit == null) return;
    var node = hit.GetUpdatedCache(cache);
    var ancestor = node;
    for (int depth = 0; depth < 32 && ancestor != null; depth++) {
      if (!Allowed(ancestor)) return;
      ancestor = walker.GetParent(ancestor, cache);
      if (ancestor != null && Automation.Compare(ancestor, root)) {
        var row = Read(node);
        object pattern;
        if (row != null && (row.role != "button" ||
            node.TryGetCurrentPattern(InvokePattern.Pattern, out pattern))) {
          target = node;
          controls.Add(row);
        }
        return;
      }
    }
  }

  static bool IsPasswordManagerProcess(int pid) {
    try {
      using (var p = Process.GetProcessById(pid)) {
        string n = (p.ProcessName ?? "").Trim().ToLowerInvariant();
        return n.Contains("1password") || n.Contains("bitwarden") || n.Contains("keepass") ||
          n.Contains("lastpass") || n.Contains("dashlane") || n.Contains("enpass") ||
          n.Contains("nordpass") || n.Contains("roboform") || n.Contains("keychain") ||
          n.Contains("credential") || n.Contains("keeper") || n.Contains("protonpass") ||
          n.Contains("proton pass") || n.Contains("authy") || n.Contains("yubico") ||
          n.Contains("veracrypt") || n.Contains("logonui") || n.Contains("credentialuibroker");
      }
    } catch {
      return false;
    }
  }

  public string ReadText(int maxChars, out string role, out int charCount, out bool truncated, out string blockedReason) {
    role = null;
    charCount = 0;
    truncated = false;
    blockedReason = null;
    if (!Active()) {
      blockedReason = "inactive";
      return null;
    }
    if (IsPasswordManagerProcess(owner)) {
      blockedReason = "password_manager";
      return null;
    }
    try {
      if (HasSensitiveKeyword(root.Current.Name)) {
        blockedReason = "sensitive_window";
        return null;
      }
    } catch {}

    int limit = maxChars < 200 ? 200 : (maxChars > 8000 ? 8000 : maxChars);
    AutomationElement bestEl = null;
    string bestRole = null;
    string bestText = null;
    int bestRank = -1;
    bool sawSensitive = false;
    var queue = new Queue<AutomationElement>();
    var depths = new Queue<int>();
    queue.Enqueue(root);
    depths.Enqueue(0);
    int visited = 0;

    while (queue.Count > 0 && visited < 512 && timer.ElapsedMilliseconds < 700) {
      var cur = queue.Dequeue();
      int depth = depths.Dequeue();
      visited++;
      AutomationElement.AutomationElementInformation curInfo;
      try { curInfo = cur.Current; } catch { continue; }
      if (curInfo.ProcessId <= 0 || curInfo.ProcessId == self || curInfo.IsOffscreen) continue;
      if (curInfo.IsPassword) { sawSensitive = true; continue; }

      var ct = curInfo.ControlType;
      if (ct == ControlType.Document || ct == ControlType.Edit) {
        if (IsSensitiveField(cur, curInfo)) {
          sawSensitive = true;
          continue;
        }
        string extracted = ExtractElementText(cur, limit + 1);
        if (!String.IsNullOrEmpty(extracted)) {
          int rank = (ct == ControlType.Document ? 1000000 : 0) + Math.Min(extracted.Length, 999999);
          if (rank > bestRank) {
            bestRank = rank;
            bestEl = cur;
            bestRole = ct == ControlType.Document ? "document" : "input";
            bestText = extracted;
          }
        }
        // Still descend only shallowly for embedded documents.
        if (ct == ControlType.Document && depth < 12) {
          var child = walker.GetFirstChild(cur);
          while (child != null && visited < 512) {
            queue.Enqueue(child);
            depths.Enqueue(depth + 1);
            child = walker.GetNextSibling(child);
          }
        }
        continue;
      }

      if (depth < 24) {
        var child = walker.GetFirstChild(cur);
        while (child != null && visited < 512) {
          queue.Enqueue(child);
          depths.Enqueue(depth + 1);
          child = walker.GetNextSibling(child);
        }
      }
    }

    if (bestEl == null || String.IsNullOrEmpty(bestText)) {
      blockedReason = sawSensitive ? "sensitive_field" : "empty";
      return null;
    }
    if (bestText.Length > limit) {
      truncated = true;
      charCount = bestText.Length;
      bestText = bestText.Substring(0, limit);
    } else {
      charCount = bestText.Length;
    }
    role = bestRole;
    return bestText;
  }

  static string ExtractElementText(AutomationElement el, int maxChars) {
    object pat;
    try {
      if (el.TryGetCurrentPattern(TextPattern.Pattern, out pat)) {
        var tp = (TextPattern)pat;
        if (tp.DocumentRange != null) {
          string t = tp.DocumentRange.GetText(maxChars);
          if (!String.IsNullOrEmpty(t)) return t;
        }
      }
    } catch {}
    try {
      if (el.TryGetCurrentPattern(ValuePattern.Pattern, out pat)) {
        string v = ((ValuePattern)pat).Current.Value;
        if (!String.IsNullOrEmpty(v)) {
          return v.Length > maxChars ? v.Substring(0, maxChars) : v;
        }
      }
    } catch {}
    return null;
  }

  public bool Press() {
    object pattern;
    if (target == null || controls.Count != 1 || controls[0].role != "button" ||
        !target.TryGetCurrentPattern(InvokePattern.Pattern, out pattern)) return false;
    var current = target.GetUpdatedCache(cache);
    if (!Allowed(current) || !controls[0].Same(Read(current)) ||
        !current.Current.IsEnabled || !Active()) return false;
    ((InvokePattern)pattern).Invoke();
    return true;
  }
}
'@
while ($null -ne ($line = [Console]::ReadLine())) {
  if ([String]::IsNullOrWhiteSpace($line)) { continue }
  $request = $null
  $view = $null
  try {
    $request = ConvertFrom-Json -InputObject $line
    $view = [ActiveWindow]::new($request.self)
    if ($request.focused) {
      $f = $view.ProbeFocus()
      if (!$view.Active()) {
        $writer.WriteLine('{"error":"inactive"}')
        continue
      }
      $resp = [ordered]@{
        ok = $true
        window = $view.window
        focused = $f
      }
      $writer.WriteLine((ConvertTo-Json -InputObject $resp -Depth 3 -Compress))
      continue
    }
    if ($request.readText) {
      $role = $null
      $charCount = 0
      $truncated = $false
      $blockedReason = $null
      $maxChars = if ($request.maxChars) { [int]$request.maxChars } else { 4000 }
      $txt = $view.ReadText($maxChars, [ref]$role, [ref]$charCount, [ref]$truncated, [ref]$blockedReason)
      if (!$view.Active()) {
        $writer.WriteLine('{"error":"inactive"}')
        continue
      }
      $resp = [ordered]@{
        ok = ($null -ne $txt)
        window = $view.window
        role = $role
        charCount = $charCount
        truncated = $truncated
        blockedReason = $blockedReason
        text = $txt
      }
      $writer.WriteLine((ConvertTo-Json -InputObject $resp -Depth 3 -Compress))
      continue
    }
    if ($request.window) {
      if ($request.window -cne $view.window) {
        $writer.WriteLine('{"error":"window_mismatch"}')
        continue
      }
      $view.Probe($request.x, $request.y)
    } else {
      $view.Walk()
    }
    if (!$view.Active()) {
      $writer.WriteLine('{"error":"inactive"}')
      continue
    }
    $writer.WriteLine((ConvertTo-Json -InputObject $view -Depth 4 -Compress))
  } catch {
    $writer.WriteLine('{"error":"failed"}')
    continue
  }
  if ($request -and $request.press) {
    $ack = [Console]::ReadLine()
    if ($null -eq $ack) { break }
    if ($ack -ceq 'invoke') {
      try {
        $writer.WriteLine(($view.Press().ToString().ToLowerInvariant()))
      } catch {
        $writer.WriteLine('false')
      }
    } else {
      $writer.WriteLine('false')
    }
  }
}
`;

const roles = new Set([
  "button",
  "link",
  "tab",
  "checkbox",
  "radio",
  "menuitem",
  "switch",
  "input",
  "combobox",
  "listitem",
]);
const token = (value) =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

function item(value) {
  if (!value) return null;
  const { id, name, role, x, y, width, height } = value;
  if (
    !token(id) ||
    !roles.has(role) ||
    !cleanName(name) ||
    ![x, y, width, height].every(
      (n) => Number.isFinite(n) && Math.abs(n) <= 1_000_000,
    ) ||
    width < 1 ||
    height < 1
  )
    return null;
  return { id, name, role, x, y, width, height };
}

function maskItem(value) {
  if (!value) return null;
  const { x, y, width, height } = value;
  if (
    ![x, y, width, height].every(
      (n) => Number.isFinite(n) && Math.abs(n) <= 1_000_000,
    ) ||
    width < 1 ||
    height < 1
  )
    return null;
  return { x, y, width, height };
}

function focusData(value) {
  if (!value || typeof value !== "object") return null;
  return {
    editable: Boolean(value.editable),
    readOnly: Boolean(value.readOnly),
    isPassword: Boolean(value.isPassword),
    sensitive: Boolean(value.sensitive),
    role: typeof value.role === "string" && value.role ? value.role.slice(0, 32) : null,
    reason: typeof value.reason === "string" && value.reason ? value.reason.slice(0, 32) : "unknown",
  };
}

function snapshotData(value) {
  if (
    !token(value?.window) ||
    !Array.isArray(value.controls) ||
    value.controls.length > 96
  )
    return null;
  const controls = value.controls.map(item).filter(Boolean);
  if (new Set(controls.map((c) => c.id)).size !== controls.length) return null;
  const texts = Array.isArray(value.texts)
    ? value.texts
        .filter((t) => typeof t === "string" && t.trim())
        .slice(0, 4)
    : [];
  const masks = Array.isArray(value.masks)
    ? value.masks.map(maskItem).filter(Boolean).slice(0, 32)
    : [];
  const out = { window: value.window, controls, texts, masks };
  const focused = focusData(value.focused);
  if (focused) out.focused = focused;
  return out;
}

function sameTarget(reply, window, expected) {
  if (
    reply?.window !== window ||
    !Array.isArray(reply.controls) ||
    reply.controls.length !== 1
  )
    return false;
  const current = item(reply.controls[0]);
  return (
    current &&
    Object.keys(expected).every((key) => current[key] === expected[key])
  );
}

function openHelper(start) {
  const { SystemRoot = "C:\\Windows", TEMP, TMP } = process.env;
  const dir = path.join(SystemRoot, "System32", "WindowsPowerShell", "v1.0");
  return start(
    path.join(dir, "powershell.exe"),
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Mta", "-Command", script],
    {
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "ignore"],
      cwd: dir,
      env: {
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
      },
    },
  );
}

function createAdapter(start = process.platform === "win32" && spawn) {
  let daemon = null;
  let activeCancel = null;
  let lastStatus = "idle";

  function dispose() {
    const current = daemon;
    daemon = null;
    if (activeCancel) {
      const fn = activeCancel;
      activeCancel = null;
      fn();
    }
    if (current?.child && current.child.exitCode === null) {
      try {
        current.child.kill();
      } catch {}
    }
  }

  function ensureDaemon() {
    if (daemon && daemon.child.exitCode === null && !daemon.dead) return daemon;
    const child = openHelper(start);
    const state = {
      child,
      buffer: "",
      queue: [],
      waiter: null,
      dead: false,
    };
    const failDaemon = () => {
      if (state.dead) return;
      state.dead = true;
      if (daemon === state) daemon = null;
      const w = state.waiter;
      state.waiter = null;
      if (w) w.reject(Error("helper_closed"));
      try {
        if (child.exitCode === null) child.kill();
      } catch {}
    };
    child.once("error", failDaemon);
    child.once("close", failDaemon);
    child.stdin.on("error", failDaemon);
    child.stdout.on("error", failDaemon);
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      if (state.dead) return;
      state.buffer += chunk;
      if (state.buffer.length > 96 * 1024) {
        failDaemon();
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
        } catch {
          failDaemon();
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

  function nextLine(state) {
    if (state.dead) return Promise.reject(Error("helper_closed"));
    if (state.queue.length > 0) return Promise.resolve(state.queue.shift());
    return new Promise((resolve, reject) => {
      state.waiter = { resolve, reject };
    });
  }

  async function run(method, options) {
    const { window, control, signal, check, maxChars } = options ?? {};
    const reading = method === "snapshot",
      readingText = method === "readText",
      probingFocus = method === "focused",
      press = method === "press";
    const failure = reading || readingText || probingFocus ? null : false;
    if (!start || signal?.aborted) {
      lastStatus = signal?.aborted ? "aborted" : "error";
      return failure;
    }
    if (activeCancel) dispose();

    const request = { self: process.pid };
    let expected;
    if (probingFocus) {
      request.focused = true;
    } else if (readingText) {
      request.readText = true;
      const n = Number(maxChars);
      request.maxChars = Number.isFinite(n)
        ? Math.max(200, Math.min(8000, Math.trunc(n)))
        : 4000;
    } else if (!reading) {
      expected = item(control);
      if (!token(window) || !expected || (press && expected.role !== "button")) {
        lastStatus = "error";
        return false;
      }
      request.window = window;
      request.x = Math.floor(expected.x + expected.width / 2);
      request.y = Math.floor(expected.y + expected.height / 2);
      request.press = press;
    }

    const timeout = 1850;
    const deadline = performance.now() + timeout;
    let abortedOrTimedOut = false;
    let state;
    try {
      state = ensureDaemon();
    } catch {
      lastStatus = "error";
      return failure;
    }

    return new Promise((resolve) => {
      let settled = false;
      const finish = (value, killHelper = false, status = "ok") => {
        if (settled) return;
        settled = true;
        lastStatus = status;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (activeCancel === onAbort) activeCancel = null;
        if (killHelper) dispose();
        else state.setIdle?.(true);
        resolve(value);
      };
      state.setIdle?.(false);
      const onTimeout = () => {
        abortedOrTimedOut = true;
        finish(failure, true, "timeout");
      };
      const onAbort = () => {
        abortedOrTimedOut = true;
        finish(failure, true, "aborted");
      };
      activeCancel = onAbort;
      const timer = setTimeout(onTimeout, timeout);
      timer.unref?.();
      signal?.addEventListener("abort", onAbort, { once: true });

      (async () => {
        try {
          state.child.stdin.write(JSON.stringify(request) + "\n");
          const reply = await nextLine(state);
          if (settled || abortedOrTimedOut || signal?.aborted) {
            return finish(failure, true, "aborted");
          }
          if (!reply || typeof reply !== "object" || reply.error) {
            return finish(failure, false, "error");
          }
          if (reading) {
            const snap = snapshotData(reply);
            if (!snap) return finish(null, false, "error");
            return finish(snap, false, snap.controls.length > 0 ? "ok" : "empty");
          }
          if (probingFocus) {
            const f = focusData(reply.focused);
            return finish(
              f ? { ok: true, window: typeof reply.window === "string" ? reply.window : null, ...f } : null,
              false,
              f ? "ok" : "empty",
            );
          }
          if (readingText) {
            const safeText = typeof reply.text === "string" ? reply.text : "";
            const ok = Boolean(reply.ok && safeText.length > 0);
            return finish(
              {
                ok,
                window: typeof reply.window === "string" ? reply.window : null,
                role: typeof reply.role === "string" ? reply.role : null,
                charCount: Number.isFinite(reply.charCount) ? reply.charCount : safeText.length,
                truncated: Boolean(reply.truncated),
                blockedReason:
                  typeof reply.blockedReason === "string" ? reply.blockedReason : null,
                text: safeText,
              },
              false,
              ok ? "ok" : "empty",
            );
          }
          const matched = Boolean(sameTarget(reply, window, expected));
          if (!press) {
            return finish(matched, false, matched ? "ok" : "empty");
          }
          if (!matched) {
            state.child.stdin.write("cancel\n");
            await nextLine(state);
            return finish(false, false, "empty");
          }
          if (check && (await check()) === false) {
            if (!settled && !state.dead) {
              state.child.stdin.write("cancel\n");
              await nextLine(state);
            }
            return finish(false, false, "aborted");
          }
          if (settled || signal?.aborted || performance.now() >= deadline) {
            return finish(false, true, "timeout");
          }
          state.child.stdin.write("invoke\n");
          const ack = await nextLine(state);
          return finish(ack === true, false, ack === true ? "ok" : "error");
        } catch {
          return finish(failure, true, "error");
        }
      })();
    });
  }

  return {
    snapshot: (options) => run("snapshot", options),
    readText: (options) => run("readText", options),
    focused: (options) => run("focused", options),
    matches: (options) => run("matches", options),
    press: (options) => run("press", options),
    getLastStatus: () => lastStatus,
    dispose,
    close: dispose,
  };
}

module.exports = { createAdapter, snapshotData, ...createAdapter() };
