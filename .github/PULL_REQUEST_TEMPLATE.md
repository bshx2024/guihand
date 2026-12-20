## Summary / 变更说明

<!-- Briefly describe what this PR changes and why. -->

## Security Checklist / 安全自查

- [ ] No API keys, pairing tokens, personal paths, or credentials are included in code, tests, or fixtures.
- [ ] Any new external inputs (URLs, CLI/MCP args, IPC/WS payloads, file paths) are validated and bounded.
- [ ] Sensitive or destructive operations remain gated by policy/confirmation checks and redacted in audit logs.
- [ ] Unit & security tests pass locally (`npm test`).
