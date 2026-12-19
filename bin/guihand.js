#!/usr/bin/env node
const { main } = require("../app/headless/mcp");

main().then((code) => process.stdout.write("", () => process.exit(code)));
