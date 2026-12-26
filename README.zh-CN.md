# GuiHand — 安全又灵巧的 Agent 双手，为省 Token 而设计

**[guihand.com](https://guihand.com)** · **[安全架构](https://guihand.com/security)** · **[安全策略](./SECURITY.md)** · **[English README](./README.md)** · **[变更日志](./CHANGELOG.md)**

**适配 Claude Code · Codex · Cursor · T3 Code · OpenCode · Antigravity · Orca**

**安全又灵巧的 Agent 双手，为省 Token 而设计。** 一行轻量 MIT 开源 MCP（`npx -y guihand`），直连你已登录的 Chrome（后台标签不抢焦点）与原生桌面软件：**不注入全局 CLI hooks**、密码自动涂黑、高风险先确认、按 `Esc` 立刻急停。

1. **原生桌面操控（`desktop_*`）**：无需安装 Chrome 扩展即可直接运行。提供零截图窗口列表、多屏 UIA 控件树、8×8 增量脏矩形截图（节省视觉 token）、敏感字段黑块遮罩、`dryRun: true` 预览、人工接管保护与 `Esc` 急停。
2. **已登录态 Chrome 操控（`browser_*`）**：配套 Chrome 扩展（[`extension/`](./extension)）+ Native Messaging 原生通道（`com.guihand.bridge`，**默认零 TCP 端口**；可选 `127.0.0.1:3010` 回环 HMAC WebSocket fallback），支持 `active: false` 后台隔离标签页；随时可通过 `--uninstall-native-host` 或 `--revoke-all` 干净清理。
3. **可选：内置 AI 模型网关（`llm_*` 与侧边栏面板）**：支持零成本 BYO Key（OpenAI / Anthropic / DeepSeek / OpenRouter / Ollama），也支持接入 **[GuiHand 官方网关](https://guihand.com/settings/apikeys)**（`gh_live_` 纯哈希密钥），开箱用于多模态截图视觉分析。

> **平台支持说明：** 独立 MCP 支持 Windows、macOS、Linux（**Windows UIA 控件树最为完整**）；可选的 GuiHand 桌面端 ADE（基于 Orca）当前优先支持 **Windows x64**（macOS / Linux 敬请期待）。
>
> **信任边界与干净卸载：** 独立 `npx -y guihand` **不注入全局 CLI hooks、零遥测、免账号、无广告匹配**。仅在显式执行 `--install-native-host` 时注册 Chrome/Edge 原生通信宿主（可用 `--uninstall-native-host` 卸载）；可选的模型网关配置同步（`agent-sync`）默认不触发，且带自动备份与一键还原。独立的 GuiHand 桌面端 ADE 继承自 Orca 桌面架构（含其可选的 agent 状态 hooks 与广告赞助免费层），详见 [安全架构](https://guihand.com/security) 与 [SECURITY.md](./SECURITY.md)。

---

## 一、环境准备

1. **Node.js `>= 22.0.0`**：在终端运行 `node -v` 确认版本。
2. **源码运行需安装依赖**：如果是从源码克隆仓库，先在项目根目录执行一次：
   ```sh
   npm install
   ```
   （用于安装原生 FFI 依赖 `koffi`。）

### 30 秒只读首测（零副作用）

完成第 1 步接入后，先用只读指令验证连通性（不会点击或输入任何内容）：

> `调用 desktop_windows 列出我当前打开的窗口（不要点击任何按钮）。`

执行动作前也可给 `desktop_act` / `desktop_click_control` 传入 `dryRun: true` 预览风险与目标坐标。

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
4. **连接扩展与本机 GuiHand**（首次必做，二选一）：

   **方式一（推荐）：安装原生通道 Native Messaging，免配对**
   ```bash
   # 本地已 git clone 的源码根目录
   node bin/guihand.js --install-native-host

   # 或全局安装后（Windows PowerShell 请用 npm.cmd）
   npm install -g guihand
   guihand --install-native-host
   ```
   - 然后在 `chrome://extensions/` 点 GuiHand 的 ↻ **重新加载**，侧边栏徽章显示 **已连接(原生)** 即完成。
   - 原理：由 Chrome 自己拉起本机 Host，只有固定扩展 ID `kepfjbkcdcgilloopieldieookkpmaon` 能连接；Host 与 MCP 服务通过仅当前用户可访问的 Named Pipe / Unix Socket 通信，双向 HMAC 认证，**不占用任何 TCP 端口、无需令牌**，其他程序无法抢占或冒充。
   - 卸载：`guihand --uninstall-native-host`。移动或升级 GuiHand 后请重新运行安装命令（启动器记录的是当前安装路径，不建议用 `npx` 缓存目录安装）。

   **方式二（备选）：令牌配对（WebSocket `127.0.0.1:3010`）**
   - 在终端运行以下命令之一获取本机配对令牌（保存在系统钥匙串：Windows 凭据管理器 / macOS Keychain / Linux Secret Service）：
     ```bash
     # Windows PowerShell（避免默认策略拦截 npx.ps1）
     npx.cmd -y guihand --pair-token

     # macOS / Linux / Windows CMD
     npx -y guihand --pair-token

     # 本地已 git clone 的源码根目录
     node bin/guihand.js --pair-token
     ```
   - 点击浏览器右上角扩展图标打开 **GuiHand 侧边栏**，复制终端输出的最后一行令牌字符串，粘贴到输入框并点击 **🔑 配对**。
   - 只有持有该令牌的客户端才能操控浏览器；任何网页请求都会被直接拒绝（校验 Origin / Host），且 Bridge 绝不向浏览器暴露任何大模型 API Key。请像密码一样保管该令牌。
5. 确认侧边栏右上角状态徽章：
   - **已连接(原生)**（绿色）：原生通道已建立（推荐状态）。
   - **已配对(待机)**（绿色）：令牌已就绪；当 Agent 首次调用 `browser_*` 工具时会自动拉起 `127.0.0.1:3010` 并切换为 **已连接**。
   - **已连接**（绿色）：扩展与本地 Bridge 已实时连通。
   - **连接中** / **未配对** / **令牌无效**：正在握手重连、尚未完成第 4 步配对，或令牌不一致。
6. **在 AI 客户端中发送指令验证**：
   > `列出我当前打开的 Chrome 标签页`（或：`调用 browser_status 检查浏览器桥接状态`）

---

## 四、第 3 步：在 Orca 中一键配置第三方 AI 模型网关（可选）

1. 点击 Orca 右侧边栏的 **⚡ 闪电图标（`AI 模型网关`）**。
2. 保持默认推荐的 **`⭐ GuiHand 官方网关 (推荐)`**（也可切换为 DeepSeek、OpenRouter、本地 Ollama 或自定义兼容接口）：
   - 点击 **获取 GuiHand 密钥**（`https://guihand.com/settings/apikeys`）创建 `gh_live_...` 密钥；
   - 点击 **余额与充值**（`https://guihand.com/pricing`）随时查看额度。
3. 粘贴密钥并选择模型（默认置顶：`deepseek-v4.1-flash`、`glm-5.3-flash`、`qwen3.8-max`），点击 **一键激活并验证连接**。
4. 激活后可同时驱动两端（Chrome 扩展仅负责本地配对与 DOM 桥接，不接触任何 API Key）：
   - **终端与主对话代理（Codex / Claude Code / OpenCode）**：自动注入 `OPENAI_BASE_URL=https://api.guihand.com/v1` 与 `ANTHROPIC_BASE_URL=https://api.guihand.com`。
   - **MCP 工具（`llm_chat` / `llm_status`）**：支持在任意 MCP 客户端中调用第三方模型，并可附带桌面截图进行多模态视觉分析（`includeScreenshot: true`）。

---

## 四（可选）、一键唤起「实时语音 / 视觉座舱」（`--cockpit`）

无需额外安装臃肿客户端或申请第二把密钥，直接复用上面已配置的模型网关与 `GuiHand` 安全底座：

```bash
# 本地源码根目录
npm run cockpit

# 或通过 npx / 全局命令一键弹出迷你独立小窗
npx -y guihand --cockpit
```

- **两段式本地开口即打断（VAD）**：人声频段滤波（`300Hz–3400Hz`），`~140ms` 疑似开口软暂停（过滤敲键盘杂音后自动无缝恢复）、`≥300ms` 确认说话毫秒级打断旧动作并录入新指令；支持网关 `/v1/audio/transcriptions` 转写、浏览器辅助听写与底部文字输入三通道。
- **观测锚定流式动作 + 双端穿透瞄准框**：逐行流式吐出指令，跨窗口切换强制锚定最新 `snapshotId` 防盲狙；Windows 桌面渲染鼠标全穿透、不抢焦点且**对截图自动隐身**（`WDA_EXCLUDEFROMCAPTURE`）的瞄准框，Chrome 网页内同步渲染 DOM 瞄准框。
- **100% 走底层安全安检**：仅绑定本机回环随机端口 + 一次性启动票据置换 `HttpOnly; SameSite=Strict` 会话与 CSRF 令牌（绝不暴露 API Key）；遇高危操作自动弹出确认卡（支持点击或直接语音说“确认 / 取消”）。
- **手机扫码无线语音遥控（`📱 手机` / `--lan`）*[实验性 / 已冻结]***：默认禁用并隐藏按钮（需显式设置 `GUIHAND_ALLOW_LAN=1` 才会显示 `📱 手机` 按钮或允许 `--lan`）。日常推荐直接使用 **Orca 桌面/手机端自带语音输入** 调用 GuiHand MCP 底座（零额外端口与证书弹窗）；该局域网扫码模式仅保留供同 Wi-Fi 离线实验使用（90 秒一次性 SVG 二维码、限 1 台手机在线、支持一键踢出并关端口）。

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
   - 徽章显示 **未配对** / **令牌无效** 时，重新运行 `npx -y guihand --pair-token` 并粘贴令牌。可设置环境变量 `GUIHAND_EXTENSION_IDS=<扩展ID>`，额外允许你自己构建的扩展（默认只允许官方固定 ID）。
- 传输方式可用 `GUIHAND_TRANSPORT=auto|native|ws` 指定（默认 `auto`：优先原生通道，不可用时回退令牌 WebSocket）。
- 大模型 API Key 保存在系统钥匙串中，旧版 `~/.guihand/gateway.json` 里的明文 Key 会在首次读取时自动迁移并从文件中抹除；无钥匙串环境（如无桌面的 Linux）回退为 `~/.guihand/.secrets.json`（0600）。
2. **提示 `Cannot find module 'koffi'`**
   - 在项目根目录运行 `npm install`，并确保 Node.js 版本 `>= 22.0.0`。
3. **macOS 下无法读取窗口控件或截图空白**
   - 请在「系统设置 → 隐私与安全性」中为终端 / IDE 开启 **辅助功能（Accessibility）** 和 **屏幕录制（Screen Recording）** 权限。

---

## 七、暴露的 MCP 工具清单（`guihand`）

### 桌面 GUI 操控（`desktop_*`）
- `desktop_windows` — **零截图窗口与软件启动器**：列出所有显示器上的已打开窗口（自动脱敏标题中的密钥/隐私信息），原地聚焦任意窗口而不打乱多屏布局（支持 `moveToPrimary: true`），或安全启动桌面 / 开始菜单 `.lnk` 快捷方式（如 `豆包`、`微信`，自动拦截卸载程序）并在一次调用内返回其 UIA 控件树。
- `desktop_controls` — 读取当前前台窗口在其所在显示器上的可见交互控件（`button`、`input`、`combobox`、`link`、`tab`、`radio`、`checkbox`、`menuitem`、`switch`，以及通过 `query` 或 `role="listitem"` 按需读取列表项），返回 `0–1000` 归一化坐标，零图像 Token 消耗且绝不回传输入框内已键入的文本。
- `desktop_click_control` — 按 `index` 或唯一 `name` 触发控件：按钮支持原生 UIA 调用（`native: true`）且不移动物理鼠标；输入框等控件执行多屏坐标校验后点击。支持 `dryRun: true` 预演与 `waitForChange: true` 自适应等待 UI 更新。
- `desktop_act` — 单次批量执行 1–8 步桌面动作（`open`、`move`、`click`、`double_click`、`right_click`、`scroll`、`press` 含 `f1`–`f12`、`type`、`paste` 原子 UTF-16 剪贴板粘贴、`wait` 自定义毫秒），支持显式 `window` 焦点锁定、跨屏坐标防漂移、人工接管保护、`dryRun: true` 零副作用预演（返回坐标轨迹、命中控件与策略风险）以及 `waitForChange: true` 控件树变更等待。
- `desktop_screenshot` — 截取活动/主屏（`<= 1440px` JPEG）或无损 PNG 局部裁切区域（`crop`，`0–1000` 坐标），自动对密码/密钥等敏感输入框涂黑遮罩，并支持 `ifChanged: true` 画面未变时跳过回传图像以节省 Token。
- `desktop_status` — 返回屏幕边界、鼠标指针坐标、运行平台及 `open` 允许的应用/目录白名单。

### Chrome 浏览器桥接（`browser_*`）
- `browser_status` — 检查本地 `3010` 桥接模式（`embedded` / `external`）、随包扩展目录路径（`extensionPath`）、当前 WebSocket 连接数与并发状态。
- `browser_read` — 读取当前激活或后台 Chrome 标签页（`tabId`）：`mode="content"`（Markdown 正文）、`mode="elements"`（精简 DOM 选择器）、`mode="tabs"`（标签页列表）或 `mode="screenshot"`。
- `browser_act` — 单次批量执行 1–8 步浏览器操作（`create_tab`、`close_tab`、`navigate`、`wait`、`click`、`type`、`scroll`、`keypress`），自动传递 `tabId` 并支持操作后顺带 `read`。

### 第三方大模型网关（`llm_*`）
- `llm_status` — 查看当前激活的网关供应商、脱敏密钥状态、置顶及可用模型（`refreshModels: true` 可实时拉取 `/v1/models`）。
- `llm_chat` — 调用已配置的网关模型（或通过 `model` 临时覆盖），支持通过 `includeScreenshot: true` 附带桌面截图或局部 `crop` 进行多模态视觉分析。

---

## 安全护栏

- **截图敏感字段自动遮罩**：`desktop_screenshot`、动作后截图以及 `llm_chat(includeScreenshot: true)` 会自动识别当前窗口内的密码框与密钥/验证码敏感输入框，在编码前以纯黑矩形遮罩（服务端强制开启，模型无法关闭）。
- **物理 `Esc` 全局急停与 `dryRun` 预演**：动作执行期间（含 `wait` 等待中）单击物理 `Esc` 立即中止当前动作批次；600ms 内双击 `Esc`（`Esc×2`）立即取消所有在途请求并进入急停闭锁状态，后续任何写操作必须先经人工确认才可恢复。`desktop_act` 与 `desktop_click_control` 均支持 `dryRun: true` 预演落点控件与风险而不产生任何实际输入。
- **高危操作人工确认**：向密码/卡号/验证码等字段输入、点击支付/删除/转账/发送类控件、危险组合键（`alt+f4`、`shift+delete`、`win+r` 等）、启动命令行工具，或在 `confirmDomains` 域名上操作时，均需确认。若 MCP 客户端支持 elicitation，GuiHand 会直接弹窗询问你；否则工具返回 `CONFIRMATION_REQUIRED` 和一次性令牌（5 分钟有效，绑定完全相同的参数），Agent 必须先征得你同意才能带令牌重试。
- **范围策略**：可选的 `~/.guihand/policy.json`（或 `GUIHAND_POLICY=<路径>`）。只允许打开 `http`/`https` 网址；策略文件格式错误时服务拒绝启动（失败即关闭）。

  ```json
  {
    "confirm": "sensitive",
    "browser": { "allowDomains": [], "blockDomains": ["mybank.com"], "confirmDomains": ["github.com"] },
    "desktop": { "allowApps": [], "blockApps": ["regedit"] }
  }
  ```
  `"confirm": "off"` 或 `GUIHAND_CONFIRM=off` 可关闭确认（不推荐）。
- **本地审计日志**：每次工具调用写入 `~/.guihand/audit.log`（JSONL，仅本人可读，5 MB 轮转）。输入/粘贴的文本、提示词、URL 查询参数和令牌均已脱敏。`GUIHAND_AUDIT=0` 关闭，`GUIHAND_AUDIT=<路径>` 改位置。
- **最小扩展权限**：扩展安装时不再拥有网页访问权限，需在侧边栏点击「授予网页访问权限」（可随时撤销）。扩展自身还会拒绝 `chrome://`、扩展页、`file://`、`javascript:` 和 Chrome 应用商店，并只接受固定白名单内的远程动作。

---

## 八、验证与测试

```sh
node --test test/headless-mcp.test.js
orca plugin validate . --json
orca plugin check . --json
orca plugin test . --json
```
