# GuiHand 用户使用指南

**[guihand.com](https://guihand.com)** · 由 **[Apivale](https://apivale.com)** 提供默认网关支持 · **[English README](./README.md)**

**GuiHand** 为 CLI 与 IDE 编程助手（Orca、Claude Code、Codex、OpenCode、Antigravity、Cursor 等）提供低 Token 消耗的**原生桌面 GUI 操控（`desktop_*`）**、**已登录态 Chrome 后台自动化（`browser_*`）**，以及一键多协议 **AI 模型网关（`llm_*`）**。

---

## 一、环境准备

1. **Node.js `>= 20.0.0`**：在终端运行 `node -v` 确认版本。
2. **源码运行需安装依赖**：如果是从源码克隆仓库，先在项目根目录执行一次：
   ```sh
   npm install
   ```
   （用于安装原生 FFI 依赖 `koffi`。）

---

## 二、第 1 步：将 GuiHand 接入你的 AI 编程客户端

### 方式 A：在 Orca 中使用（推荐）
1. 在 Orca 插件市场启用 **GuiHand**。
2. 启用后会自动注册 `guihand` MCP 工具、右侧边栏面板、底部状态栏指示器以及终端启动环境变量钩子。

### 方式 B：Claude Code
在终端运行：
```sh
claude mcp add guihand -- npx -y guihand
```

### 方式 C：Cursor / Antigravity / Windsurf / Cline
在对应客户端的 MCP 配置文件（如 `mcp_config.json` 或 `.mcp.json`）中添加：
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
如果你希望直接指向本地源码目录运行：
```json
{
  "mcpServers": {
    "guihand": {
      "command": "node",
      "args": ["/path/to/guihand/bin/guihand.js"]
    }
  }
}
```

### 方式 D：Codex CLI（`~/.codex/config.toml`）
```toml
[mcp_servers.guihand]
command = "npx"
args = ["-y", "guihand"]
```

---

## 三、第 2 步：安装并验证 Chrome 扩展（启用 `browser_*` 能力）

> 如果你只需要操控桌面软件（`desktop_*`），可以跳过本步；如需让 Agent 读写 Chrome 网页或操作已登录页面，请按以下步骤加载扩展：

1. 在 Chrome（或 Edge / Chromium 内核浏览器）地址栏打开 `chrome://extensions/`。
2. 打开右上角的 **开发者模式（Developer mode）**。
3. 点击左上角 **加载已解压的扩展程序（Load unpacked）**，选择本项目下的 [`extension/`](./extension) 文件夹。
   - *如果你是通过 `npx -y guihand` 安装、本地没有克隆源码*：先让 AI 客户端调用一次 `browser_status`，复制返回的 `extensionPath` 目录路径即可直接加载（或从 GitHub 仓库下载 [`extension/`](./extension) 目录）。
4. 点击浏览器右上角扩展图标打开 **GuiHand 侧边栏**：
   - 当 Agent 首次调用任意 `browser_*` 工具时，GuiHand 会自动在本地 `127.0.0.1:3010` 启动（或复用）WebSocket 桥接服务。
   - 连接成功后，侧边栏右上角状态徽章会变为绿色 **已连接**（本地 Bridge 显示 `127.0.0.1:3010 (在线)`）。
5. **验证连通性**：在你的 AI 客户端中提问：
   > “调用 `browser_status` 检查浏览器桥接状态，并列出我当前打开的标签页。”

---

## 四、第 3 步：在 Orca 中一键配置第三方 AI 模型网关（可选）

1. 点击 Orca 右侧边栏的 **⚡ 闪电图标（`AI 模型网关`）**。
2. 保持默认推荐的 **`⭐ Apivale 聚合网关 (推荐)`**（也可切换为 DeepSeek、OpenRouter、本地 Ollama 或自定义兼容接口）：
   - 点击 **获取 Apivale 密钥**（`https://apivale.com/keys`）复制 `sk-...` 密钥；
   - 点击 **余额与充值**（`https://apivale.com/wallet`）随时查看额度。
3. 粘贴密钥并选择模型（默认置顶：`deepseek-v4.1-flash`、`glm-5.3-flash`、`qwen3.8-max`），点击 **一键激活并验证连接**。
4. 激活后可同时驱动三端：
   - **Orca 终端与主对话代理（Codex / Claude Code / OpenCode）**：自动注入 `OPENAI_BASE_URL=https://apivale.com/v1` 与 `ANTHROPIC_BASE_URL=https://apivale.com`。
   - **MCP 工具（`llm_chat` / `llm_status`）**：支持在任意 MCP 客户端中调用第三方模型，并可附带桌面截图进行多模态视觉分析（`includeScreenshot: true`）。
   - **Chrome 扩展侧边栏**：在侧边栏点击 **🔄 同步**，即可自动拉取本地配置用于网页伴侣问答。

---

## 五、常用指令示例

配置完成后，你可以直接用自然语言让 Agent 完成操作：

- **读取桌面窗口与控件**：
  > “帮我看看当前打开了哪些桌面窗口，把微信切到前台并读取输入框位置。”
- **读取当前网页内容（不抢占焦点）**：
  > “读取我当前 Chrome 激活标签页的正文内容，总结核心要点。”
- **后台静默打开网页并操作**：
  > “在后台新开一个标签页访问 `https://example.com`，提取页面里的可交互按钮并点击提交。”
- **桌面截图多模态分析**：
  > “截取当前屏幕弹窗区域，调用 `llm_chat` 帮我分析这个报错提示的意思。”

---

## 六、常见问题排查

1. **提示 `浏览器插件未连接` / `Browser bridge unreachable`**
   - 确认已在 `chrome://extensions/` 加载并启用了 `extension/` 目录。
   - 若电脑休眠唤醒后断连，可在 `chrome://extensions/` 中点击 GuiHand 卡片上的 **刷新** 按钮，或在侧边栏点击右上角 **未连接** 徽章重试。
   - 检查本地 `3010` 端口是否被其他程序占用。
2. **提示 `Cannot find module 'koffi'`**
   - 在项目根目录运行 `npm install`，并确保 Node.js 版本 `>= 20.0.0`。
3. **macOS 下无法读取窗口控件或截图空白**
   - 请在「系统设置 → 隐私与安全性」中为终端 / IDE 开启 **辅助功能（Accessibility）** 和 **屏幕录制（Screen Recording）** 权限。

---

## 七、暴露的 MCP 工具清单（`guihand`）

### 桌面 GUI 操控（`desktop_*`）
- `desktop_windows` — **零截图窗口与软件启动器**：列出所有显示器上的已打开窗口（自动脱敏标题中的密钥/隐私信息），原地聚焦任意窗口而不打乱多屏布局（支持 `moveToPrimary: true`），或安全启动桌面 / 开始菜单 `.lnk` 快捷方式（如 `豆包`、`微信`，自动拦截卸载程序）并在一次调用内返回其 UIA 控件树。
- `desktop_controls` — 读取当前前台窗口在其所在显示器上的可见交互控件（`button`、`input`、`combobox`、`link`、`tab`、`radio`、`checkbox`、`menuitem`、`switch`，以及通过 `query` 或 `role="listitem"` 按需读取列表项），返回 `0–1000` 归一化坐标，零图像 Token 消耗且绝不回传输入框内已键入的文本。
- `desktop_click_control` — 按 `index` 或唯一 `name` 触发控件：按钮支持原生 UIA 调用（`native: true`）且不移动物理鼠标；输入框等控件执行多屏坐标校验后点击。
- `desktop_act` — 单次批量执行 1–8 步桌面动作（`open`、`move`、`click`、`double_click`、`right_click`、`scroll`、`press` 含 `f1`–`f12`、`type`、`paste` 原子 UTF-16 剪贴板粘贴、`wait` 自定义毫秒），支持显式 `window` 焦点锁定、跨屏坐标防漂移与人工接管保护。
- `desktop_screenshot` — 截取主屏（`<= 1440px` JPEG）或无损 PNG 局部裁切区域（`crop`，`0–1000` 坐标）。
- `desktop_status` — 返回屏幕边界、鼠标指针坐标、运行平台及 `open` 允许的应用/目录白名单。

### Chrome 浏览器桥接（`browser_*`）
- `browser_status` — 检查本地 `3010` 桥接模式（`embedded` / `external`）、随包扩展目录路径（`extensionPath`）、当前 WebSocket 连接数与并发状态。
- `browser_read` — 读取当前激活或后台 Chrome 标签页（`tabId`）：`mode="content"`（Markdown 正文）、`mode="elements"`（精简 DOM 选择器）、`mode="tabs"`（标签页列表）或 `mode="screenshot"`。
- `browser_act` — 单次批量执行 1–8 步浏览器操作（`create_tab`、`close_tab`、`navigate`、`wait`、`click`、`type`、`scroll`、`keypress`），自动传递 `tabId` 并支持操作后顺带 `read`。

### 第三方大模型网关（`llm_*`）
- `llm_status` — 查看当前激活的网关供应商、脱敏密钥状态、置顶及可用模型（`refreshModels: true` 可实时拉取 `/v1/models`）。
- `llm_chat` — 调用已配置的网关模型（或通过 `model` 临时覆盖），支持通过 `includeScreenshot: true` 附带桌面截图或局部 `crop` 进行多模态视觉分析。

---

## 八、验证与测试

```sh
node --test test/headless-mcp.test.js
orca plugin validate . --json
orca plugin check . --json
orca plugin test . --json
```
