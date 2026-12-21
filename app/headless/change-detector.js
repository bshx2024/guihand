// Lightweight UIA snapshot diffing and change-gated screenshot fingerprinting.
const crypto = require("node:crypto");
const { isPngBuffer, decodePng } = require("./mask");

const GRID = 8;

function computePngLumaGrid(buf) {
  const decoded = decodePng(buf);
  if (!decoded) return null;
  const { width, height, colorType, bpp, pixels } = decoded;
  const grid = new Float32Array(GRID * GRID);
  const stride = width * bpp;

  for (let gy = 0; gy < GRID; gy++) {
    const y0 = Math.floor((gy * height) / GRID);
    const y1 = Math.max(y0 + 1, Math.floor(((gy + 1) * height) / GRID));
    for (let gx = 0; gx < GRID; gx++) {
      const x0 = Math.floor((gx * width) / GRID);
      const x1 = Math.max(x0 + 1, Math.floor(((gx + 1) * width) / GRID));
      let sum = 0;
      let count = 0;
      // Sample at most ~16 points per cell for sub-millisecond speed on large frames.
      const stepY = Math.max(1, Math.floor((y1 - y0) / 4));
      const stepX = Math.max(1, Math.floor((x1 - x0) / 4));
      for (let y = y0; y < y1 && y < height; y += stepY) {
        const row = y * stride;
        for (let x = x0; x < x1 && x < width; x += stepX) {
          const idx = row + x * bpp;
          let luma;
          if (colorType === 0 || colorType === 4) {
            luma = pixels[idx];
          } else {
            luma =
              0.299 * pixels[idx] +
              0.587 * pixels[idx + 1] +
              0.114 * pixels[idx + 2];
          }
          sum += luma;
          count++;
        }
      }
      grid[gy * GRID + gx] = count > 0 ? sum / count : 0;
    }
  }
  return grid;
}

function computeFrameDigest(bufferOrBase64, mimeType = "") {
  const buf = Buffer.isBuffer(bufferOrBase64)
    ? bufferOrBase64
    : Buffer.from(String(bufferOrBase64 || ""), "base64");
  const hash = crypto.createHash("sha256").update(buf).digest("hex").slice(0, 12);
  const luma =
    mimeType === "image/png" && isPngBuffer(buf) ? computePngLumaGrid(buf) : null;
  return { hash, bytes: buf.length, luma };
}

function framesChanged(
  prev,
  next,
  { meanThreshold = 0.5, maxBlockThreshold = 3.0, minChangedBlocks = 1 } = {},
) {
  if (!prev || !next) return true;
  if (prev.hash === next.hash) return false;
  if (prev.luma && next.luma && prev.luma.length === next.luma.length) {
    let totalDiff = 0;
    let maxDiff = 0;
    let changedBlocks = 0;
    for (let i = 0; i < prev.luma.length; i++) {
      const d = Math.abs(prev.luma[i] - next.luma[i]);
      totalDiff += d;
      if (d > maxDiff) maxDiff = d;
      if (d >= maxBlockThreshold) changedBlocks++;
    }
    const meanDiff = totalDiff / prev.luma.length;
    return (
      (maxDiff >= maxBlockThreshold && changedBlocks >= minChangedBlocks) ||
      meanDiff >= meanThreshold
    );
  }
  return true;
}

function controlCounts(entries) {
  const counts = new Map();
  if (!Array.isArray(entries)) return counts;
  for (const e of entries) {
    const item = e?.item || e;
    if (!item) continue;
    const key = `${item.role || ""}:${item.name || ""}`;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return counts;
}

function diffSnapshots(prevSnap, nextSnap) {
  const prevId = prevSnap?.id || null;
  const nextId = nextSnap?.id || null;
  const prevCounts = controlCounts(prevSnap?.entries);
  const nextCounts = controlCounts(nextSnap?.entries);
  let addedCount = 0;
  let removedCount = 0;
  const allKeys = new Set([...prevCounts.keys(), ...nextCounts.keys()]);
  for (const key of allKeys) {
    const delta = (nextCounts.get(key) || 0) - (prevCounts.get(key) || 0);
    if (delta > 0) addedCount += delta;
    else if (delta < 0) removedCount += -delta;
  }
  const prevTexts = JSON.stringify(prevSnap?.texts || []);
  const nextTexts = JSON.stringify(nextSnap?.texts || []);
  const dialogChanged = prevTexts !== nextTexts;
  const changed =
    prevId === null ? Boolean(nextId) : prevId !== nextId || dialogChanged;
  return {
    changed,
    previousSnapshotId: prevId,
    snapshotId: nextId,
    addedCount,
    removedCount,
    dialogChanged,
  };
}

module.exports = {
  computeFrameDigest,
  framesChanged,
  diffSnapshots,
};
