# Changelog

All notable changes to **GuiHand** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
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

[Unreleased]: https://github.com/bshx2024/guihand/compare/v0.1.3...HEAD
[0.1.3]: https://github.com/bshx2024/guihand/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/bshx2024/guihand/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/bshx2024/guihand/releases/tag/v0.1.1
