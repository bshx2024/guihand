# Changelog

All notable changes to **GuiHand** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.2.0] - 2026-12-21

### Added
- Voice & Visual Cockpit (`--cockpit`, `app/cockpit/`) with streaming JSONL orchestration, two-stage WebAudio VAD barge-in, AudioWorklet capture, instant zero-LLM voice commands, click-through Windows aim overlay (`WDA_EXCLUDEFROMCAPTURE`), optional local offline STT (`faster-whisper` / SenseVoice), and M2 full-duplex Realtime support (OpenAI Realtime & Gemini Live).
- Opt-in private-LAN mobile QR voice remote (`--lan`, requires `GUIHAND_ALLOW_LAN=1`) with self-signed TLS, 90-second single-use ticket, 1-device lock, and instant port shutdown on revoke.
- Persistent UIA (Windows) / AT-SPI (Linux) worker-isolated daemons, sensitive-field black-box screenshot masking (`app/headless/mask.js`), change-gated screenshots (`ifChanged`), adaptive UIA settle (`waitForChange`), `dryRun` previews, and physical Esc / Esc×2 emergency stop (`app/headless/emergency-stop.js`).
- `desktop_controls(readText=true)` UIA text reading wrapped in `<untrusted_screen_text>`, tiered paste verification, and per-window UIA timeout circuit breaker.
- Enterprise security helpers: `confirmMode: "strict"`, `strictTaint` session taint tracking, SHA-256 hash-chained audit logs (`verifyAuditLog`), shared private FS/ACL utilities (`app/headless/fs-security.js`), and randomized Windows IPC pipe suffix (`ipc-id`).
- GitHub Actions CodeQL SAST workflow (`.github/workflows/codeql.yml`) with pinned commit SHAs and `security-extended` queries.

### Security
- Made `maskPngBuffer` fail closed on non-PNG/unsupported PNG inputs when sensitive regions require masking, and unconditionally blocked screenshots of visible sensitive windows across the target monitor.
- Hardened `desktop.blockApps` / `desktop.allowApps` checks against substring and unlocked foreground bypasses, re-verified `browser_act` tab URLs after `navigate`/`create_tab` to prevent redirect TOCTOU, and made `launchSafeShortcut` fail closed on unverified `.lnk` targets, dangerous args, and root escapes.
- Enforced 4 KB pre-auth frame limits and connection caps on Bridge WebSocket and Native IPC servers, rate limits and queue caps on `/api/transcribe` and local STT, and `lowConfidence` retention against punctuation edits.
- Restricted custom AI gateway base URLs to `https://` or loopback `http://`, enforced absolute system tool paths and launcher escaping on Windows/POSIX, allowlisted `restoreLocalAgentConfigs` paths, expanded audit log redaction, gated mobile cockpit from approving high-risk confirmations, restricted CGNAT binding to VPN interfaces, and unified `sender.id` validation in Chrome extension `onMessage`.

## [0.1.4] - 2026-12-20

### Added
- Fresh-observation `snapshotId` returned by `desktop_controls` (and post-action control payloads) with optional stale-snapshot rejection in `desktop_click_control`.
- Per-session action budget and rolling 60s rate limit guard (`limits.maxActions` / `limits.maxActionsPerMinute` in `policy.json`, with `GUIHAND_MAX_ACTIONS` and `GUIHAND_MAX_ACTIONS_PER_MINUTE` env overrides).
- Session correlation ID (`session`) stamped on every local audit log entry.
- Actionable fallback hint when `desktop_windows(action='focus')` matches no visible window.
- Community health documentation (`CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `CHANGELOG.md`) and structured GitHub Issue forms (`bug_report.yml`, `feature_request.yml`).
- PR dependency review (`actions/dependency-review-action`) and GitHub Release SLSA build provenance attestations (`actions/attest-build-provenance`).

### Changed
- Synced English UI labels and status badges in `README.md`.
- Added workflow `concurrency` groups and `timeout-minutes` bounds across CI, Security, and Release workflows.

### Security
- Redacted URL query strings from Chrome extension background console logs when creating isolated tabs.

## [0.1.3] - 2026-12-20

### Added
- English-first localization with automatic locale detection and persistent EN / 中文 toggle across the Chrome extension sidepanel and Orca plugin panel.

### Fixed
- Prefixed tarball path for `npm stage publish` and made GitHub Release asset uploads idempotent.

## [0.1.2] - 2026-12-20

### Added
- Automated release workflow with npm OIDC Trusted Publishing (`--provenance`), staged 2FA publish, Chrome extension zip archive, and `SHA256SUMS.txt`.
- Pinned GitHub Action SHAs, `CODEOWNERS`, `dependabot.yml`, `PULL_REQUEST_TEMPLATE.md`, and Gitleaks secret scanning workflow.

### Security
- Hardened TOML config escaping in agent sync, bounded bridge/extension action timeouts, prevented HTTP stack trace exposure, and strengthened `waitForTabLoaded` upper-bound guard for CodeQL.

## [0.1.1] - 2026-12-19

### Security
- OS keychain secret storage (`Windows Credential Manager` / `macOS Keychain` / Linux `secret-tool`) with automatic migration from legacy plaintext config.
- Chrome Native Messaging host (`com.guihand.bridge`) with pinned extension ID and mutual HMAC IPC authentication.
- Scope policy (`policy.json`), human confirmation (MCP elicitation / single-use argument-bound token), and redacted local audit logging (`audit.log`).
- Least-privilege MV3 Chrome extension with `optional_host_permissions`.

[Unreleased]: https://github.com/bshx2024/guihand/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/bshx2024/guihand/compare/v0.1.4...v0.2.0
[0.1.4]: https://github.com/bshx2024/guihand/compare/v0.1.3...v0.1.4
[0.1.3]: https://github.com/bshx2024/guihand/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/bshx2024/guihand/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/bshx2024/guihand/releases/tag/v0.1.1
