#!/usr/bin/env node
// Exports a clean, production-only bundled plugin directory and exact Orca
// `orca-plugin-tree-v1` SHA-256 contentHash for resources/plugins/launch/guihand/.
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const OUT_ROOT = path.join(ROOT, "dist", "bundled");
const PLUGIN_OUT = path.join(OUT_ROOT, "guihand");
const ENTRY_OUT = path.join(OUT_ROOT, "bundled-entry.json");

const MAX_PLUGIN_FILES = 2_000;
const MAX_PLUGIN_TOTAL_BYTES = 50 * 1024 * 1024;
const INCLUDE_FILES = [
  "orca-plugin.json",
  "package.json",
  "LICENSE",
  "README.md",
  "README.zh-CN.md",
];
const INCLUDE_DIRS = ["bin", "app", "extension", "src"];
const SKIP_FILE_RE = /\.(?:test|check)\.(?:[cm]?js|tsx?)$/i;

function writeUint64BE(hash, n) {
  const buf = Buffer.allocUnsafe(8);
  buf.writeBigUInt64BE(BigInt(n));
  hash.update(buf);
}

function copyFiltered(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      copyFiltered(srcPath, dstPath);
    } else if (entry.isFile()) {
      if (SKIP_FILE_RE.test(entry.name)) continue;
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

function copyKoffiForTarget(nodeModulesSrc, nodeModulesDst, target = `${process.platform}-${process.arch}`) {
  const koffiSrc = path.join(nodeModulesSrc, "koffi");
  const koffiDst = path.join(nodeModulesDst, "koffi");
  if (fs.existsSync(koffiSrc)) {
    fs.mkdirSync(koffiDst, { recursive: true });
    for (const entry of fs.readdirSync(koffiSrc, { withFileTypes: true })) {
      const srcPath = path.join(koffiSrc, entry.name);
      const dstPath = path.join(koffiDst, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.name === "vendor" || entry.name === "doc") continue;
      if (entry.isDirectory()) copyFiltered(srcPath, dstPath);
      else if (entry.isFile()) fs.copyFileSync(srcPath, dstPath);
    }
  }
  const koromixDir = path.join(nodeModulesSrc, "@koromix");
  if (fs.existsSync(koromixDir)) {
    const pkgName = `koffi-${target}`;
    const targetSrc = path.join(koromixDir, pkgName);
    if (fs.existsSync(targetSrc)) {
      copyFiltered(targetSrc, path.join(nodeModulesDst, "@koromix", pkgName));
    }
  }
}

// Matches Orca's src/main/plugins/artifacts/plugin-content-hash.ts (orca-plugin-tree-v1).
function hashPluginTreeSync(root) {
  const files = [];
  let entries = 0;
  let totalBytes = 0;

  function collect(dir) {
    const items = fs.readdirSync(dir, { withFileTypes: true });
    items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const item of items) {
      if (dir === root && item.name === ".git") continue;
      const full = path.join(dir, item.name);
      const st = fs.lstatSync(full);
      entries += 1;
      if (entries > MAX_PLUGIN_FILES) {
        throw new Error(`plugin exceeds ${MAX_PLUGIN_FILES}-entry limit`);
      }
      if (st.isSymbolicLink()) {
        throw new Error(`symlink not allowed in plugin content: ${path.relative(root, full)}`);
      }
      if (st.isDirectory()) collect(full);
      else if (st.isFile()) {
        totalBytes += st.size;
        if (totalBytes > MAX_PLUGIN_TOTAL_BYTES) {
          throw new Error(`plugin exceeds ${MAX_PLUGIN_TOTAL_BYTES}-byte limit`);
        }
        files.push({ full, size: st.size });
      }
    }
  }

  collect(root);
  const hash = crypto.createHash("sha256");
  hash.update("orca-plugin-tree-v1\0");
  for (const file of files) {
    const rel = path.relative(root, file.full).replaceAll("\\", "/");
    writeUint64BE(hash, Buffer.byteLength(rel, "utf8"));
    hash.update(rel, "utf8");
    writeUint64BE(hash, file.size);
    hash.update(fs.readFileSync(file.full));
  }
  return { hash: hash.digest("hex"), fileCount: files.length, totalBytes };
}

function buildBundledPlugin({ publisher = "guihand", includeNodeModules = true, target } = {}) {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "orca-plugin.json"), "utf8"));
  fs.rmSync(PLUGIN_OUT, { recursive: true, force: true });
  fs.mkdirSync(PLUGIN_OUT, { recursive: true });

  for (const file of INCLUDE_FILES) {
    const src = path.join(ROOT, file);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(PLUGIN_OUT, file));
  }
  for (const dir of INCLUDE_DIRS) {
    const src = path.join(ROOT, dir);
    if (fs.existsSync(src)) copyFiltered(src, path.join(PLUGIN_OUT, dir));
  }

  if (includeNodeModules) {
    copyKoffiForTarget(
      path.join(ROOT, "node_modules"),
      path.join(PLUGIN_OUT, "node_modules"),
      target,
    );
  }

  const hashed = hashPluginTreeSync(PLUGIN_OUT);
  const pluginKey = `${publisher}.${manifest.id}`;
  const entry = {
    pluginKey,
    path: manifest.id,
    version: manifest.version,
    contentHash: hashed.hash,
    fileCount: hashed.fileCount,
    totalBytes: hashed.totalBytes,
  };

  fs.mkdirSync(OUT_ROOT, { recursive: true });
  fs.writeFileSync(ENTRY_OUT, JSON.stringify(entry, null, 2) + "\n", "utf8");
  return { outDir: PLUGIN_OUT, entryPath: ENTRY_OUT, entry };
}

if (require.main === module) {
  const result = buildBundledPlugin();
  process.stdout.write(JSON.stringify(result.entry, null, 2) + "\n");
}

module.exports = {
  hashPluginTreeSync,
  buildBundledPlugin,
};
