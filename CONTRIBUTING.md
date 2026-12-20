# Contributing to GuiHand

Thank you for your interest in contributing to **GuiHand**! We welcome bug reports, security hardening, documentation improvements, and feature pull requests.

> **Security issues:** Please do **not** open a public issue or PR for security vulnerabilities. Follow [SECURITY.md](./SECURITY.md) and submit a private GitHub Security Advisory instead.

---

## Development Setup

### Prerequisites

- **Node.js `>= 22.0.0`**
- **npm** (use `npm.cmd` in Windows PowerShell if script execution policy blocks `npm.ps1`)
- Chrome / Chromium (optional, for testing the bundled extension in `extension/`)
- Orca (optional, for testing the native sidebar plugin in `src/`)

### Install & Run Tests

```bash
git clone https://github.com/bshx2024/guihand.git
cd guihand
npm install
npm test
```

If you are developing the Orca plugin (`src/`):

```bash
orca plugin validate . --json
orca plugin check . --json
orca plugin test . --json
```

---

## Project Structure

- `bin/guihand.js` — CLI & MCP stdio entrypoint
- `app/headless/` — MCP server, policy engine, audit logger, Chrome bridge server & browser/desktop drivers
- `app/native/` — Chrome Native Messaging host, IPC protocol & installer
- `app/gateway/` — Multi-provider LLM gateway client, config, OS keychain & agent config sync
- `app/controls/` — OS-specific UI Automation (Windows / macOS / Linux)
- `extension/` — Manifest V3 Chrome extension (service worker, sidepanel, `_locales`)
- `src/` — Orca native plugin (`worker.ts`, `panel.tsx`, `protocol.ts`)
- `test/` — Node.js built-in test runner (`node --test`) unit & security test suites

---

## Pull Request Guidelines

1. **Keep changes focused** — one logical change per PR.
2. **Preserve security guardrails**:
   - Never commit real API keys, pairing tokens, personal paths, or credentials.
   - Validate and bound all external inputs (URLs, IPC/WS payloads, file paths, timeouts).
   - Keep `child_process` calls shell-free (`execFile` / `spawn` with argument arrays, never `shell: true`).
   - Keep destructive/sensitive operations behind policy/confirmation checks and redact sensitive data in logs and `audit.log`.
3. **Add or update tests** in `test/` for any bug fix or behavior change, and ensure `npm test` passes.
4. **Version parity** — if bumping versions, keep `package.json`, `package-lock.json`, `orca-plugin.json`, and `extension/manifest.json` in sync (verified by CI).
5. **Use clear commit messages** (Conventional Commits style preferred, e.g. `feat:`, `fix:`, `security:`, `docs:`, `chore:`).

---

## Code of Conduct

By participating in this project, you agree to abide by the [Code of Conduct](./CODE_OF_CONDUCT.md).
