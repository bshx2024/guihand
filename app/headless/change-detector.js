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
  return { grid, width, height };
}

function computeFrameDigest(bufferOrBase64, mimeType = "") {
  const buf = Buffer.isBuffer(bufferOrBase64)
    ? bufferOrBase64
    : Buffer.from(String(bufferOrBase64 || ""), "base64");
  const hash = crypto.createHash("sha256").update(buf).digest("hex").slice(0, 12);
  const gridInfo =
    mimeType === "image/png" && isPngBuffer(buf) ? computePngLumaGrid(buf) : null;
  return {
    hash,
    bytes: buf.length,
    luma: gridInfo?.grid || null,
    width: gridInfo?.width || 0,
    height: gridInfo?.height || 0,
  };
}

// FlashCUA-inspired frame-delta dirty-rect detector over the 8x8 luma grid.
// Returns a normalized 0-1000 bounding box when a subset of cells changed;
// falls back to crop=null on first frame, resolution mismatch, or large changes.
function computeDirtyRegion(
  prev,
  next,
  { maxBlockThreshold = 3.0, padCells = 0, maxChangedAreaRatio = 0.7 } = {},
) {
  if (!prev || !next) {
    return { changed: true, changedBlocks: 0, areaRatio: 1, crop: null, reason: "no_previous_frame" };
  }
  if (prev.hash === next.hash) {
    return { changed: false, changedBlocks: 0, areaRatio: 0, crop: null, reason: "identical_hash" };
  }
  if (
    !prev.luma ||
    !next.luma ||
    prev.luma.length !== GRID * GRID ||
    next.luma.length !== GRID * GRID
  ) {
    return { changed: true, changedBlocks: 0, areaRatio: 1, crop: null, reason: "no_luma_grid" };
  }
  if (
    prev.width &&
    next.width &&
    (prev.width !== next.width || prev.height !== next.height)
  ) {
    return { changed: true, changedBlocks: 0, areaRatio: 1, crop: null, reason: "size_mismatch" };
  }

  let minGx = GRID;
  let minGy = GRID;
  let maxGx = -1;
  let maxGy = -1;
  let changedBlocks = 0;

  for (let gy = 0; gy < GRID; gy++) {
    for (let gx = 0; gx < GRID; gx++) {
      const i = gy * GRID + gx;
      if (Math.abs(prev.luma[i] - next.luma[i]) >= maxBlockThreshold) {
        changedBlocks++;
        if (gx < minGx) minGx = gx;
        if (gy < minGy) minGy = gy;
        if (gx > maxGx) maxGx = gx;
        if (gy > maxGy) maxGy = gy;
      }
    }
  }

  if (changedBlocks === 0) {
    return { changed: false, changedBlocks: 0, areaRatio: 0, crop: null, reason: "below_threshold" };
  }

  const pad = Math.max(0, Math.floor(padCells));
  const gx0 = Math.max(0, minGx - pad);
  const gy0 = Math.max(0, minGy - pad);
  const gx1 = Math.min(GRID - 1, maxGx + pad);
  const gy1 = Math.min(GRID - 1, maxGy + pad);

  const x = Math.floor((gx0 * 1000) / GRID);
  const y = Math.floor((gy0 * 1000) / GRID);
  const x2 = Math.ceil(((gx1 + 1) * 1000) / GRID);
  const y2 = Math.ceil(((gy1 + 1) * 1000) / GRID);
  const w = Math.max(1, Math.min(1000 - x, x2 - x));
  const h = Math.max(1, Math.min(1000 - y, y2 - y));
  const areaRatio = Number(((w * h) / 1_000_000).toFixed(4));

  if (areaRatio > maxChangedAreaRatio) {
    return { changed: true, changedBlocks, areaRatio, crop: null, reason: "area_exceeds_threshold" };
  }

  return {
    changed: true,
    changedBlocks,
    areaRatio,
    crop: { x, y, w, h },
    reason: "dirty_rect",
  };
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
  GRID,
  computeFrameDigest,
  computeDirtyRegion,
  framesChanged,
  diffSnapshots,
};
