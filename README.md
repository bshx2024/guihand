# GuiHand — Native GUI Hands & AI Gateway for Coding Agents

[![CI](https://github.com/bshx2024/guihand/actions/workflows/ci.yml/badge.svg)](https://github.com/bshx2024/guihand/actions/workflows/ci.yml)
[![Security](https://github.com/bshx2024/guihand/actions/workflows/security.yml/badge.svg)](https://github.com/bshx2024/guihand/actions/workflows/security.yml)
[![npm version](https://img.shields.io/npm/v/guihand.svg)](https://www.npmjs.com/package/guihand)
[![Node.js >= 22](https://img.shields.io/badge/node-%3E%3D22.0.0-brightgreen.svg)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

**[guihand.com](https://guihand.com)** · Powered by **[Apivale](https://apivale.com)** · **[中文使用指南 (Chinese Guide)](./README.zh-CN.md)** · **[Security Policy](./SECURITY.md)** · **[Changelog](./CHANGELOG.md)**

**GuiHand** gives CLI & IDE coding agents (Orca, T3 Code, Claude Code, Codex, OpenCode, Antigravity, Cursor) silky-smooth, token-efficient **native GUI hands** across Desktop OS applications and your logged-in Chrome browser — plus a one-click multi-protocol **AI Model Gateway**:

1. **AI Model Gateway (`AI Model Gateway` sidebar panel + status bar + launch hook)** — Pre-configured with **[Apivale](https://apivale.com)** (unified OpenAI `/v1` + native Claude Code Anthropic `/v1/messages` cross-protocol gateway), while also supporting DeepSeek, OpenRouter, local Ollama, and any custom OpenAI/Anthropic-compatible endpoint.
2. **Native Desktop Automation (`desktop_*`)** — Multi-monitor UI Automation (UIA) control tree, dialog prompt extraction, cropped screen capture, and verified native input driver with human-takeover protection.
3. **Chrome DOM Automation (`browser_*`)** — Bundled Chrome extension ([`extension/`](./extension)) + zero-dependency `3010` WebSocket bridge with isolated background tabs (`active: false`) and automatic port detection/reuse.

---

## Step-by-Step User Guide

### Prerequisites

- **Node.js `>= 22.0.0`** on `PATH` (check with `node -v`).
- **From source**: run `npm install` once inside the repository to install the native FFI dependency (`koffi`).

---

### Step 1: Connect GuiHand MCP to Your Coding Agent

#### Option A: Orca Plugin (Recommended for Orca users)
1. Install / enable **GuiHand** in Orca's Plugins Manager.
2. GuiHand automatically registers its MCP server (`guihand`), sidebar panel, status bar indicator, and `agent.launch.before` hook.

#### Option B: Claude Code
```sh
claude mcp add guihand -- npx -y guihand
```

#### Option C: Cursor / Antigravity / Windsurf / Cline (`mcp_config.json` or `.mcp.json`)
Add `guihand` to your MCP client configuration file:
```json
{
  "mcpServers": {
    "guihand": {
      "command": "npx",
      "args": ["-y", "guihand"]
    }
  }
}
```
If running from a local clone instead of `npx`:
```json
{
  "mcpServers": {
    "guihand": {
      "command": "node",
      "args": ["/absolute/path/to/guihand/bin/guihand.js"]
    }
  }
}
```

#### Option D: Codex CLI (`~/.codex/config.toml`)
```toml
[mcp_servers.guihand]
command = "npx"
args = ["-y", "guihand"]
```

---

### Step 2: Install & Verify the Chrome Extension (for `browser_*` tools)

1. Open `chrome://extensions/` in Chrome (or Edge / Chromium).
2. Enable **Developer mode** (top-right toggle).
3. Click **Load unpacked** and select this repository's [`extension/`](./extension) folder.
   - *Using `npx -y guihand` without cloning?* Ask your agent to run `browser_status` first and copy the returned `extensionPath` directory, or clone/download [`extension/`](./extension) from the repository.
4. **Connect the extension to GuiHand** (one-time, pick one):

   **Option 1 (recommended): Native Messaging host — no pairing needed**
   ```bash
   # From a local git clone
   node bin/guihand.js --install-native-host

   # Or after a global install (use npm.cmd in Windows PowerShell)
   npm install -g guihand
   guihand --install-native-host
   ```
   - Then click ↻ **Reload** on GuiHand in `chrome://extensions/`; the badge shows **Connected (Native)**.
   - Chrome itself launches the host and only the pinned extension ID `kepfjbkcdcgilloopieldieookkpmaon` may connect. The host talks to MCP servers over a per-user Named Pipe / Unix socket with mutual HMAC authentication — **no TCP port, no token**, nothing for other programs to squat on or impersonate.
   - Uninstall with `guihand --uninstall-native-host`. Re-run the install command after moving or upgrading GuiHand (avoid installing from the transient `npx` cache).

   **Option 2 (fallback): token pairing over WebSocket `127.0.0.1:3010`**
   - Print your local pairing token (stored in the OS keychain: Windows Credential Manager / macOS Keychain / Linux Secret Service) using one of:
     ```bash
     # macOS / Linux / Windows CMD
     npx -y guihand --pair-token

     # Windows PowerShell (if script execution policy blocks npx.ps1)
     npx.cmd -y guihand --pair-token

     # From a local git clone
     node bin/guihand.js --pair-token
     ```
   - Open the GuiHand Chrome sidepanel, paste the printed token line into the input box, and click **🔑 Pair**.
   - Only clients holding this token can drive your browser. Web pages are always refused (Origin/Host checks), and the bridge never exposes your LLM API keys. Treat the token like a password.
5. Check the sidepanel badge:
   - **Connected (Native)** (green): Native Messaging channel is up (recommended).
   - **Paired (Standby)** (blue): Paired and ready — GuiHand auto-starts the local bridge on `127.0.0.1:3010` on the first `browser_*` call.
   - **Connected** (green): Extension is actively connected to the running local bridge.
   - **Connecting** / **Unpaired** / **Invalid Token**: Extension is reconnecting, missing step 4, or using an outdated token.
6. **Verify in your coding agent** by sending:
   > `List my open Chrome tabs` (or `Run browser_status`)

---

### Step 3: 1-Click Third-Party AI Models in Orca (Optional)

1. Click the **⚡ lightning icon (`AI Model Gateway`)** on Orca's right sidebar (or click the bottom status bar indicator).
2. Keep the default recommended provider **`⭐ Apivale Gateway (Recommended)`** (or switch to DeepSeek, OpenRouter, Ollama, or Custom Endpoint):
   - Click **Get Apivale Key** (`https://apivale.com/keys`) to copy your `sk-...` key;
   - Click **Balance & Top Up** (`https://apivale.com/wallet`) anytime to check quota or top up.
3. Paste your `sk-...` key, pick a model (top pinned defaults: `deepseek-v4.1-flash`, `glm-5.3-flash`, `qwen3.8-max`), and click **Activate & Verify Connection**.
4. **One key powers both agent surfaces automatically** (the Chrome extension never touches your API key):
   - **Orca Terminal & Main Chat Agents (`Codex` / `Claude Code` / `OpenCode`)**: `agent.launch.before` automatically injects `OPENAI_BASE_URL=https://apivale.com/v1` and `ANTHROPIC_BASE_URL=https://apivale.com` (no trailing `/v1`, preventing `/v1/v1/messages` 404s) into local terminal launches. Click **Sync as Orca Default Engine** to write local default configs with automatic backup and 1-click **Restore Previous Config**.
   - **Any Agent / Bot via MCP (`llm_chat` & `llm_status`)**: Call third-party models (including multimodal desktop screenshot analysis via `includeScreenshot: true`) from inside Antigravity, Bots, or any MCP client.

---

### Usage Examples

Try asking your connected coding agent:
- **Desktop app control**: *"Open WeChat / Notepad, inspect its controls, and type a message."* (uses `desktop_windows`, `desktop_controls`, `desktop_click_control`, `desktop_act`)
- **Logged-in Chrome reading**: *"Read the active Chrome tab's content without switching my focus."* (uses `browser_read`)
- **Background browser workflow**: *"Open https://example.com in a background tab, click the login button, and summarize the page."* (uses `browser_act` with `active: false` isolated tabs)
- **Visual screen analysis**: *"Take a cropped screenshot of the current error dialog and ask the gateway model what it means."* (uses `llm_chat` with `includeScreenshot: true`)

---

## Exposed MCP Tools (`guihand`)

### Desktop GUI (`desktop_*`)
- `desktop_windows` — **Zero-screenshot window & app launcher**: list open windows across all monitors (with PII/token title redaction), focus any window in place without disturbing multi-monitor layouts (optional `moveToPrimary: true`), or shell-safely launch any Desktop / Start Menu `.lnk` shortcut (e.g. `豆包`, `微信`, automatically blocking `Uninstall / 卸载` shortcuts) and return its UIA controls in one call.
- `desktop_controls` — Read visible interactive controls (`button`, `input`, `combobox`, `link`, `tab`, `radio`, `checkbox`, `menuitem`, `switch`, plus opt-in `listitem` via `query` or `role="listitem"`) in the active foreground window on its current monitor (`0–1000` normalized coordinates, zero image tokens, never reading typed `ValuePattern` text).
- `desktop_click_control` — Activate a control by `index` or unique `name`, using native UIA invocation (`native: true`) for buttons without moving the physical cursor, and verified multi-monitor pointer clicks for inputs and other roles.
- `desktop_act` — Run 1–8 ordered desktop actions (`open`, `move`, `click`, `double_click`, `right_click`, `scroll`, `press` incl. `f1`–`f12`, `type`, `paste` via atomic UTF-16 clipboard + `Ctrl+V`, `wait` with custom `ms`), supporting explicit `window` focus locking, observed-monitor coordinate memory (preventing cross-monitor drift), and human-takeover protection.
- `desktop_screenshot` — Capture the primary display (`<= 1440px` JPEG) or a lossless PNG `crop` region (`0–1000` coordinates).
- `desktop_status` — Return screen bounds, pointer coordinates, platform, and allowed app/folder names for `open`.

### Chrome Browser Bridge (`browser_*`)
- `browser_status` — Check local `3010` bridge mode (`embedded` vs `external`), bundled extension path, active WebSocket connections, and concurrency.
- `browser_read` — Read the active or background Chrome tab (`tabId`): `mode="content"` (Markdown), `mode="elements"` (DOM selectors), `mode="tabs"` (open tabs), or `mode="screenshot"`.
- `browser_act` — Execute 1–8 ordered Chrome actions (`create_tab`, `close_tab`, `navigate`, `wait`, `click`, `type`, `scroll`, `keypress`) in one batch with automatic `tabId` propagation and optional post-action `read`.

### Third-Party LLM Gateway (`llm_*`)
- `llm_status` — Inspect active gateway provider, masked key status, pinned & available models (`refreshModels: true` queries live `/v1/models`).
- `llm_chat` — Query the configured gateway model (or override `model`), optionally attaching a live desktop screenshot or `crop` (`includeScreenshot: true`) for multimodal visual analysis.

---

## Safety Controls

- **Human confirmation for high-risk actions** — typing into password/card/OTP fields, clicking pay/delete/transfer/send-style controls, dangerous key chords (`alt+f4`, `shift+delete`, `win+r`…), launching shells, or acting on `confirmDomains`. If your MCP client supports [elicitation](https://modelcontextprotocol.io/specification/2025-06-18/client/elicitation), GuiHand asks you directly; otherwise the tool returns `CONFIRMATION_REQUIRED` with a single-use token (5 min, bound to the exact arguments) that the agent may only replay after asking you.
- **Scope policy** — optional `~/.guihand/policy.json` (or `GUIHAND_POLICY=<path>`). Only `http`/`https` URLs are ever opened; a malformed policy file makes the server refuse to start (fail closed).

  ```json
  {
    "confirm": "sensitive",
    "browser": { "allowDomains": [], "blockDomains": ["mybank.com"], "confirmDomains": ["github.com"] },
    "desktop": { "allowApps": [], "blockApps": ["regedit"] }
  }
  ```
  `"confirm": "off"` or `GUIHAND_CONFIRM=off` disables confirmations (not recommended).
- **Local audit log** — every tool call is appended to `~/.guihand/audit.log` (JSONL, owner-only, rotated at 5 MB). Typed/pasted text, prompts, URL query strings and tokens are redacted. `GUIHAND_AUDIT=0` disables it, `GUIHAND_AUDIT=<path>` relocates it.
- **Minimal extension permissions** — the extension has no install-time host access: click **Grant web access** in the sidepanel (revocable anytime). The extension itself also refuses `chrome://`, extension pages, `file://`, `javascript:` and the Chrome Web Store, and only accepts a fixed allowlist of remote actions.

---

## Troubleshooting

- **`Browser bridge unreachable` / extension not connected**:
  1. Confirm the extension is loaded from [`extension/`](./extension) in `chrome://extensions/` and enabled.
  2. Click the reload icon on the extension card in `chrome://extensions/` if Chrome just woke from sleep.
  3. Ensure `127.0.0.1:3010` is not blocked by a firewall or occupied by an unrelated process.
  4. If the badge shows **Unpaired** / **Invalid Token**, re-run `npx -y guihand --pair-token` and paste the token again. Optionally set `GUIHAND_EXTENSION_IDS=<extension id>` to additionally allow your own extension build (only the official pinned ID is accepted by default).
  5. Choose the transport with `GUIHAND_TRANSPORT=auto|native|ws` (default `auto`: Native Messaging first, token WebSocket fallback).
- **API key storage**: LLM API keys are stored in the OS keychain. Plaintext keys in legacy `~/.guihand/gateway.json` are migrated and scrubbed automatically on first read; without a keychain (e.g. headless Linux) GuiHand falls back to `~/.guihand/.secrets.json` (0600).
- **`Cannot find module 'koffi'`**: Run `npm install` in the repository root with Node.js `>= 22.0.0`.
- **macOS permissions**: Grant **Accessibility** and **Screen Recording** permissions to your terminal / IDE if desktop automation cannot inspect or click windows.

---

## Validation & Testing

```sh
npm test
```

For Orca plugin validation (requires Orca CLI):

```sh
orca plugin validate . --json
orca plugin check . --json
orca plugin test . --json
```

---

## Contributing, Security & License

- **Security**: See [SECURITY.md](./SECURITY.md) for our threat model and private vulnerability reporting process.
- **Contributing**: See [CONTRIBUTING.md](./CONTRIBUTING.md) and our [Code of Conduct](./CODE_OF_CONDUCT.md).
- **Changelog**: See [CHANGELOG.md](./CHANGELOG.md) and [GitHub Releases](https://github.com/bshx2024/guihand/releases).
- **License**: Released under the [MIT License](./LICENSE).
