# Security Policy / 安全策略

## Supported Versions / 支持版本

| Version | Supported | Notes |
| --- | --- | --- |
| `>= 0.1.1` | Yes | OS keychain storage, Native Messaging IPC, policy confirmation & audit log |
| `< 0.1.1` | No | Upgrade immediately to `>= 0.1.1` |

---

## Reporting a Vulnerability / 报告安全漏洞

**Please do NOT report security vulnerabilities through public GitHub issues, discussions, or pull requests.**
**请勿通过公开的 GitHub Issue、Discussion 或 PR 披露可利用的安全漏洞。**

Instead, please report vulnerabilities privately via **GitHub Private Vulnerability Reporting**:

- **Submit an advisory**: https://github.com/bshx2024/guihand/security/advisories/new

Please include:
1. Affected version, operating system, and MCP host / Chrome version.
2. Step-by-step reproduction or proof-of-concept (PoC).
3. Impact assessment (what boundary is crossed: local web page -> bridge, prompt injection -> unconfirmed high-risk action, secret exposure, etc.).

**Response timeline / 响应承诺**:
- **Acknowledgement**: within **72 hours**.
- **Triage & remediation plan**: within **7 days**.
- **Coordinated disclosure**: credit will be given in the GitHub Security Advisory after a patched version is published.

---

## Security Model & Guardrails / 安全架构与边界

GuiHand gives coding agents native desktop and Chrome automation capabilities on the user's workstation. Because GUI automation operates with the logged-in user's session, GuiHand enforces defense-in-depth controls across four layers:

1. **Secret Storage (`app/gateway/keychain.js`)**
   - API keys and local bridge secrets are stored in the **OS Keychain** (Windows Credential Manager / macOS Keychain / Linux `secret-tool`), never in plaintext `gateway.json` and never exposed over local HTTP endpoints.
   - Headless fallback files (when `GUIHAND_KEYCHAIN=0` or no keyring daemon is available) are created with `0600` user-only permissions inside `~/.guihand/`.

2. **Authenticated Local Transport (`app/native/`, `app/headless/bridge-auth.js`)**
   - **Primary (`native`)**: Chrome Native Messaging (`com.guihand.bridge`) restricts invocation via `allowed_origins` pinned to the extension ID, communicating with MCP workers over a per-user Windows Named Pipe / `0600` Unix Domain Socket using mutual per-install token authentication.
   - **Fallback (`ws`)**: Binds strictly to `127.0.0.1`, validates `Host` and `Origin` against an explicit `chrome-extension://<id>` allowlist (rejecting web origins and DNS rebinding), and requires a 256-bit pairing token compared with `crypto.timingSafeEqual`.

3. **Least-Privilege Chrome Extension (`extension/manifest.json`, `extension/background.js`)**
   - Ships with `optional_host_permissions` (`http://*/*`, `https://*/*`) disabled by default; users explicitly grant and can one-click revoke web access in the GuiHand sidepanel.
   - Privileged URLs (`chrome://`, `chrome-extension://`, `edge://`, `about:`, `view-source:`, `file://`, `javascript:`, `data:`, and Chrome Web Store) and remote extension reload actions are hard-blocked.

4. **Policy Enforcement, Human Confirmation & Audit Log (`app/headless/policy.js`, `app/headless/audit.js`)**
   - Configurable scope policy (`~/.guihand/policy.json`) supports `allowDomains`, `blockDomains`, `confirmDomains`, `allowApps`, and `blockApps`.
   - High-risk operations (destructive/payment/submit/auth UI controls, system/terminal apps, sensitive keyboard shortcuts) require explicit human confirmation via MCP `elicitation/create` or a single-use, 5-minute argument-bound confirmation token, failing closed when declined.
   - Every MCP tool call and policy decision (`allowed`, `blocked`, `declined`, `error`) is recorded to `~/.guihand/audit.log` (`0600`, 5 MB rotation) with typed text, secrets, tokens, and URL query strings automatically redacted.

---

## Privacy, Telemetry & Network Disclosure / 隐私与网络外联声明

- **Zero Telemetry / 零遥测**：GuiHand does not collect analytics, usage telemetry, crash reports, or background pings.
- **No Unsolicited Outbound Traffic / 无静默外联**：Desktop (`desktop_*`) and Chrome (`browser_*`) tools operate strictly locally. Outbound HTTPS requests are made **only** when the user explicitly configures an AI gateway API key (or local Ollama endpoint) and invokes `llm_status(refreshModels=true)` / `llm_chat` or clicks model test/refresh in the Orca sidebar.
- **Local State & Windows ACLs / 本地状态目录权限**：On POSIX systems, state and fallback files inside `~/.guihand/` are created with `0700`/`0600` permissions. On Windows, secrets are encrypted via Windows Credential Manager (DPAPI), while `~/.guihand/` files (such as `audit.log` and agent config backups) rely on the user profile directory's NTFS ACL — do **not** set `GUIHAND_STATE_DIR` to a world-readable or shared folder.

---

## Threat Model / 威胁模型

### In Scope / 保护范围
- **Local port squatting & DNS rebinding**: Native Messaging IPC uses Windows Named Pipe DACLs (`SYSTEM` + owner only) + randomized `ipc-id` + mutual HMAC-SHA256 authentication. Legacy WebSocket fallback (`v: 2`) uses mutual HMAC-SHA256 challenge-response, never sends static bearer tokens in plaintext, and refuses silent downgrade after Native Messaging has succeeded.
- **Unintended / prompt-injected actions**: `policy.json` enforces domain/app allowlists & blocklists, `confirmMode: "strict"` disables LLM-visible tokens, `strictTaint` gates mutating actions after reading untrusted web/desktop/screenshot data, and cross-tab `uid` replay / `selector` overrides are blocked.
- **Sensitive data leakage**: Screenshots mask password/API-key/OTP/seed-phrase regions (NFKC + invisible-char normalized) and fail closed when masking cannot complete; password managers are excluded; `audit.log` uses SHA-256 hash-chaining and redacts typed text, queries, and tokens.
- **Mobile/LAN exposure**: Cockpit LAN remote is frozen by default (`GUIHAND_ALLOW_LAN=1` required); mobile sessions cannot approve high-risk actions via HTTP, WS, or voice utterances unless explicitly opted in.

### Out of Scope / 非保护范围
- **Same-user malware / compromised OS account**: GuiHand runs under your OS user session; malware with the same privileges can read `~/.guihand/`, hook input, or delete `audit.log` wholesale (hash-chaining detects silent tampering, not full file deletion). Run high-risk autonomous workflows inside a dedicated low-privilege account or VM.
- **Public internet tunnels**: GuiHand is strictly local-first. **Do NOT** expose GuiHand (or any local GUI automation bridge) directly to the public internet via Tailscale Funnel / quick tunnels guarded only by a single Bearer Token.

---

## Incident Response & Security CLI / 应急响应与自检命令

- `npx guihand --doctor` — checks secret backend (`win32-credman` / Keychain / `file-0600`), stale `bridge-token`, randomized `ipc-id`, `policy.json` posture, and `GUIHAND_ALLOW_LAN` flags.
- `npx guihand --rotate-tokens` — rotates `bridge_token`, `ipc_secret`, and `ipc-id`, and removes legacy plaintext `bridge-token` files.
- `npx guihand --revoke-all` — deletes all local bridge/IPC tokens, TLS certificates, and removes Native Messaging host registration.

If you suspect token leakage:
1. Run `npx guihand --revoke-all` (or `--rotate-tokens` to re-key immediately).
2. Click **Revoke (撤销)** in the GuiHand Chrome sidepanel and reload the extension.
3. Inspect `~/.guihand/audit.log` for unexpected tool invocations.

---

## Hardening Recommendations for Users / 用户加固建议

- Restrict allowed websites and desktop applications in `~/.guihand/policy.json` when running autonomous workflows.
- Click **Revoke (撤销)** in the GuiHand Chrome sidepanel when browser automation is not actively needed.
- Periodically review `~/.guihand/audit.log` to audit agent tool invocations.
- Keep `~/.guihand/` (or any custom `GUIHAND_STATE_DIR`) inside a private user-only directory, especially if you use one-click agent config sync (which stores a local backup of prior `~/.codex/`, `~/.claude/`, and `~/.config/opencode/` config files).
