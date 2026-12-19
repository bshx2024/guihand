# GuiHand — Native GUI Hands & AI Gateway for Coding Agents

**[guihand.com](https://guihand.com)** · Powered by **[Apivale](https://apivale.com)** · **[中文使用指南 (Chinese Guide)](./README.zh-CN.md)**

**GuiHand** gives CLI & IDE coding agents (Orca, T3 Code, Claude Code, Codex, OpenCode, Antigravity, Cursor) silky-smooth, token-efficient **native GUI hands** across Desktop OS applications and your logged-in Chrome browser — plus a one-click multi-protocol **AI Model Gateway**:

1. **AI Model Gateway (`AI 模型网关` sidebar panel + status bar + launch hook)** — Pre-configured with **[Apivale](https://apivale.com)** (unified OpenAI `/v1` + native Claude Code Anthropic `/v1/messages` cross-protocol gateway), while also supporting DeepSeek, OpenRouter, local Ollama, and any custom OpenAI/Anthropic-compatible endpoint.
2. **Native Desktop Automation (`desktop_*`)** — Multi-monitor UI Automation (UIA) control tree, dialog prompt extraction, cropped screen capture, and verified native input driver with human-takeover protection.
3. **Chrome DOM Automation (`browser_*`)** — Bundled Chrome extension ([`extension/`](./extension)) + zero-dependency `3010` WebSocket bridge with isolated background tabs (`active: false`) and automatic port detection/reuse.

---

## Step-by-Step User Guide

### Prerequisites

- **Node.js `>= 20.0.0`** on `PATH` (check with `node -v`).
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
4. Click the **GuiHand** extension icon (or open the Chrome Side Panel) to inspect the connection badge:
   - When an agent calls any `browser_*` tool, GuiHand auto-starts the local WebSocket bridge on `127.0.0.1:3010` (or reuses an existing bridge on port `3010`).
   - Once connected, the sidepanel badge turns green (**已连接** / `127.0.0.1:3010 (在线)`).
5. **Verify**: Ask your agent to run `browser_status` or `"List my open Chrome tabs"`.

---

### Step 3: 1-Click Third-Party AI Models in Orca (Optional)

1. Click the **⚡ lightning icon (`AI 模型网关`)** on Orca's right sidebar (or click the bottom status bar indicator).
2. Keep the default recommended provider **`⭐ Apivale 聚合网关 (推荐)`** (or switch to DeepSeek, OpenRouter, Ollama, or Custom Base URL):
   - Click **获取 Apivale 密钥** (`https://apivale.com/keys`) to copy your `sk-...` key;
   - Click **余额与充值** (`https://apivale.com/wallet`) anytime to check quota or top up.
3. Paste your `sk-...` key, pick a model (top pinned defaults: `deepseek-v4.1-flash`, `glm-5.3-flash`, `qwen3.8-max`), and click **一键激活并验证连接**.
4. **One key powers three surfaces automatically:**
   - **Orca Terminal & Main Chat Agents (`Codex` / `Claude Code` / `OpenCode`)**: `agent.launch.before` automatically injects `OPENAI_BASE_URL=https://apivale.com/v1` and `ANTHROPIC_BASE_URL=https://apivale.com` (no trailing `/v1`, preventing `/v1/v1/messages` 404s) into local terminal launches. Click **同步为 Orca 默认引擎** to write local default configs with automatic backup and 1-click **恢复原默认配置**.
   - **Any Agent / Bot via MCP (`llm_chat` & `llm_status`)**: Call third-party models (including multimodal desktop screenshot analysis via `includeScreenshot: true`) from inside Antigravity, Bots, or any MCP client.
   - **Bundled Chrome Extension**: Automatically receives `{ baseUrl, model, apiKey }` from `http://127.0.0.1:3010/api/codex-config` (click **🔄 同步** in the extension sidepanel).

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

## Troubleshooting

- **`浏览器插件未连接` / `Browser bridge unreachable`**:
  1. Confirm the extension is loaded from [`extension/`](./extension) in `chrome://extensions/` and enabled.
  2. Click the reload icon on the extension card in `chrome://extensions/` if Chrome just woke from sleep.
  3. Ensure `127.0.0.1:3010` is not blocked by a firewall or occupied by an unrelated process.
- **`Cannot find module 'koffi'`**: Run `npm install` in the repository root with Node.js `>= 20.0.0`.
- **macOS permissions**: Grant **Accessibility** and **Screen Recording** permissions to your terminal / IDE if desktop automation cannot inspect or click windows.

---

## Validation & Testing

```sh
node --test test/headless-mcp.test.js
orca plugin validate . --json
orca plugin check . --json
orca plugin test . --json
```
