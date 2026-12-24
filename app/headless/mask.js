// Zero-dependency sensitive field coordinate projection and pure-Node PNG
// black-box masking so password / API-key inputs never reach vision models.
const zlib = require("node:zlib");

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const INVISIBLE_FORMAT_RE =
  /[\p{Cf}\u00ad\u034f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/gu;

const SENSITIVE_FIELD_RE =
  /(?:password|passcode|passwd|pwd|secret|api[ _-]?key|private[ _-]?key|access[ _-]?token|auth[ _-]?token|refresh[ _-]?token|client[ _-]?secret|\bbearer\b|verification[ _-]?code|security[ _-]?code|\botp\b|one[ _-]?time|\b2fa\b|\btotp\b|\bcvv\b|\bcvc\b|\bpin\b|\bssn\b|card[ _-]?num|cc[ _-]?num|credit[ _-]?card|\bsk-[a-z0-9_-]{8,}|\bgh[pousr]_[a-z0-9]{8,}|\bxox[baprs]-|密码|口令|密钥|私钥|验证码|安全码|卡号|身份证|助记词|恢复码)/iu;

let crcTable = null;
function computeCrc32(buf) {
  if (typeof zlib.crc32 === "function") return zlib.crc32(buf) >>> 0;
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) {
        c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = crcTable[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function isSensitiveFieldName(name) {
  if (typeof name !== "string") return false;
  const norm = name.normalize("NFKC").replace(INVISIBLE_FORMAT_RE, "");
  return SENSITIVE_FIELD_RE.test(norm);
}

function sanitizeRect(rect) {
  if (!rect || typeof rect !== "object") return null;
  const x = Number(rect.x);
  const y = Number(rect.y);
  const width = Number(rect.width ?? rect.w);
  const height = Number(rect.height ?? rect.h);
  if (
    ![x, y, width, height].every(
      (n) => Number.isFinite(n) && Math.abs(n) <= 1_000_000,
    ) ||
    width < 1 ||
    height < 1
  )
    return null;
  return { x, y, width, height };
}

function extractMaskRects(snapshot) {
  if (!snapshot || typeof snapshot !== "object") return [];
  const out = [];
  const seen = new Set();
  const push = (candidate) => {
    if (out.length >= 128) return;
    const clean = sanitizeRect(candidate);
    if (!clean) return;
    const key = `${Math.round(clean.x)},${Math.round(clean.y)},${Math.round(clean.width)},${Math.round(clean.height)}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(clean);
  };

  if (Array.isArray(snapshot.masks)) {
    for (const m of snapshot.masks) push(m);
  }
  if (Array.isArray(snapshot.controls)) {
    for (const c of snapshot.controls) {
      if (!c || typeof c !== "object") continue;
      if (
        c.isPassword === true ||
        ((c.role === "input" || c.role === "combobox") &&
          isSensitiveFieldName(c.name))
      ) {
        push(c);
      }
    }
  }
  return out;
}

function computeCropPixels(crop, width, height) {
  const left = Math.min(width - 1, Math.max(0, Math.floor((width * crop.x) / 1000)));
  const top = Math.min(height - 1, Math.max(0, Math.floor((height * crop.y) / 1000)));
  return {
    x: left,
    y: top,
    width: Math.max(1, Math.min(width - left, Math.floor((width * crop.w) / 1000))),
    height: Math.max(1, Math.min(height - top, Math.floor((height * crop.h) / 1000))),
  };
}

// Project screen-space mask rectangles onto a monitor frame or crop region.
function projectMasksToCapture(maskRects, captureBounds, crop = null, pad = 2) {
  if (!Array.isArray(maskRects) || !maskRects.length || !captureBounds) return [];
  const bw = Number(captureBounds.width);
  const bh = Number(captureBounds.height);
  const bx = Number(captureBounds.x) || 0;
  const by = Number(captureBounds.y) || 0;
  if (!(bw > 0 && bh > 0)) return [];

  const sub = crop ? computeCropPixels(crop, bw, bh) : { x: 0, y: 0, width: bw, height: bh };
  const areaLeft = bx + sub.x;
  const areaTop = by + sub.y;
  const areaRight = areaLeft + sub.width;
  const areaBottom = areaTop + sub.height;

  const projected = [];
  for (const raw of maskRects) {
    const m = sanitizeRect(raw);
    if (!m) continue;
    const left = Math.max(areaLeft, m.x - pad);
    const top = Math.max(areaTop, m.y - pad);
    const right = Math.min(areaRight, m.x + m.width + pad);
    const bottom = Math.min(areaBottom, m.y + m.height + pad);
    if (right <= left || bottom <= top) continue;
    const relX = Math.max(0, Math.floor(left - areaLeft));
    const relY = Math.max(0, Math.floor(top - areaTop));
    const relW = Math.min(sub.width - relX, Math.max(1, Math.ceil(right - areaLeft) - relX));
    const relH = Math.min(sub.height - relY, Math.max(1, Math.ceil(bottom - areaTop) - relY));
    if (relW <= 0 || relH <= 0) continue;
    projected.push({
      x: relX,
      y: relY,
      width: relW,
      height: relH,
      fx: relX / sub.width,
      fy: relY / sub.height,
      fw: relW / sub.width,
      fh: relH / sub.height,
    });
  }
  return projected;
}

function scaleMasksToPixels(projectedMasks, pixelWidth, pixelHeight) {
  if (!Array.isArray(projectedMasks) || !projectedMasks.length) return [];
  if (!(pixelWidth > 0 && pixelHeight > 0)) return [];
  const out = [];
  for (const m of projectedMasks) {
    if (!m || typeof m !== "object") continue;
    let x, y, width, height;
    if (
      [m.fx, m.fy, m.fw, m.fh].every((n) => typeof n === "number" && Number.isFinite(n))
    ) {
      x = Math.max(0, Math.floor(m.fx * pixelWidth));
      y = Math.max(0, Math.floor(m.fy * pixelHeight));
      width = Math.min(pixelWidth - x, Math.max(1, Math.ceil(m.fw * pixelWidth)));
      height = Math.min(pixelHeight - y, Math.max(1, Math.ceil(m.fh * pixelHeight)));
    } else {
      const clean = sanitizeRect(m);
      if (!clean) continue;
      x = Math.max(0, Math.min(pixelWidth - 1, Math.floor(clean.x)));
      y = Math.max(0, Math.min(pixelHeight - 1, Math.floor(clean.y)));
      width = Math.min(pixelWidth - x, Math.max(1, Math.ceil(clean.width)));
      height = Math.min(pixelHeight - y, Math.max(1, Math.ceil(clean.height)));
    }
    if (width > 0 && height > 0) out.push({ x, y, width, height });
  }
  return out;
}

function sanitizePixelMasks(masks, maxDim = 32768) {
  if (!Array.isArray(masks) || !masks.length) return [];
  const out = [];
  for (const m of masks.slice(0, 32)) {
    const clean = sanitizeRect(m);
    if (!clean) continue;
    const x = Math.max(0, Math.min(maxDim, Math.round(clean.x)));
    const y = Math.max(0, Math.min(maxDim, Math.round(clean.y)));
    const width = Math.max(1, Math.min(maxDim, Math.round(clean.width)));
    const height = Math.max(1, Math.min(maxDim, Math.round(clean.height)));
    out.push({ x, y, width, height });
  }
  return out;
}

function isPngBuffer(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 33 && buf.subarray(0, 8).equals(PNG_SIG);
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

const COLOR_BPP = { 0: 1, 2: 3, 4: 2, 6: 4 };

function decodePng(buf) {
  if (!isPngBuffer(buf)) return null;
  let offset = 8;
  let width = 0,
    height = 0,
    bitDepth = 0,
    colorType = -1,
    interlace = 0;
  let ihdrData = null;
  const idats = [];

  while (offset + 8 <= buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.toString("ascii", offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > buf.length) return null;
    if (type === "IHDR") {
      if (len < 13) return null;
      ihdrData = Buffer.from(buf.subarray(dataStart, dataEnd));
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      bitDepth = buf[dataStart + 8];
      colorType = buf[dataStart + 9];
      interlace = buf[dataStart + 12];
    } else if (type === "IDAT") {
      idats.push(buf.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }

  const bpp = COLOR_BPP[colorType];
  if (
    !ihdrData ||
    !bpp ||
    bitDepth !== 8 ||
    interlace !== 0 ||
    !(width > 0 && height > 0) ||
    width > 16384 ||
    height > 16384 ||
    !idats.length
  ) {
    return null;
  }

  let raw;
  const stride = width * bpp;
  const maxOutputLength = height * (stride + 1);
  if (maxOutputLength > 256 * 1024 * 1024) return null;
  try {
    raw = zlib.inflateSync(Buffer.concat(idats), { maxOutputLength });
  } catch {
    return null;
  }

  if (raw.length < maxOutputLength) return null;
  const pixels = Buffer.allocUnsafe(height * stride);

  for (let y = 0; y < height; y++) {
    const srcRow = y * (stride + 1);
    const filter = raw[srcRow];
    const dstRow = y * stride;
    const prevRow = (y - 1) * stride;
    for (let i = 0; i < stride; i++) {
      const byte = raw[srcRow + 1 + i];
      const a = i >= bpp ? pixels[dstRow + i - bpp] : 0;
      const b = y > 0 ? pixels[prevRow + i] : 0;
      const c = y > 0 && i >= bpp ? pixels[prevRow + i - bpp] : 0;
      let val;
      if (filter === 0) val = byte;
      else if (filter === 1) val = (byte + a) & 0xff;
      else if (filter === 2) val = (byte + b) & 0xff;
      else if (filter === 3) val = (byte + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) val = (byte + paethPredictor(a, b, c)) & 0xff;
      else return null;
      pixels[dstRow + i] = val;
    }
  }

  return { width, height, colorType, bpp, pixels, ihdrData };
}

function makePngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.allocUnsafe(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.allocUnsafe(4);
  crcBuf.writeUInt32BE(computeCrc32(crcInput), 0);
  return Buffer.concat([lenBuf, crcInput, crcBuf]);
}

function encodePngFromDecoded({ width, height, colorType, bpp, pixels, ihdrData }) {
  const ihdr =
    ihdrData && ihdrData.length === 13
      ? ihdrData
      : (() => {
          const b = Buffer.alloc(13);
          b.writeUInt32BE(width, 0);
          b.writeUInt32BE(height, 4);
          b[8] = 8;
          b[9] = colorType ?? 6;
          return b;
        })();
  const stride = width * bpp;
  const scanlines = Buffer.allocUnsafe(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const dst = y * (stride + 1);
    scanlines[dst] = 0; // Filter 0 (None)
    pixels.copy(scanlines, dst + 1, y * stride, (y + 1) * stride);
  }
  const compressed = zlib.deflateSync(scanlines);
  return Buffer.concat([
    PNG_SIG,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", compressed),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
}

// Crop a PNG buffer to a 0-1000 normalized rectangle (preserves color type & bit depth).
function cropPngBuffer(buf, crop) {
  if (!isPngBuffer(buf) || !crop || typeof crop !== "object") return null;
  const decoded = decodePng(buf);
  if (!decoded) return null;
  const { width, height, colorType, bpp, pixels, ihdrData } = decoded;
  const rect = computeCropPixels(crop, width, height);
  const srcStride = width * bpp;
  const dstStride = rect.width * bpp;
  const outPixels = Buffer.allocUnsafe(rect.height * dstStride);
  for (let y = 0; y < rect.height; y++) {
    const srcStart = (rect.y + y) * srcStride + rect.x * bpp;
    pixels.copy(outPixels, y * dstStride, srcStart, srcStart + dstStride);
  }
  const nextIhdr = Buffer.from(ihdrData);
  nextIhdr.writeUInt32BE(rect.width, 0);
  nextIhdr.writeUInt32BE(rect.height, 4);
  return {
    buffer: encodePngFromDecoded({
      width: rect.width,
      height: rect.height,
      colorType,
      bpp,
      pixels: outPixels,
      ihdrData: nextIhdr,
    }),
    pixelRect: rect,
    sourceWidth: width,
    sourceHeight: height,
  };
}

function encodePngRgba(width, height, rgbaBuffer) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bitDepth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const pixels = Buffer.from(rgbaBuffer);
  return encodePngFromDecoded({ width, height, bpp: 4, pixels, ihdrData: ihdr });
}

function maskPngBuffer(buf, rects) {
  if (!Array.isArray(rects) || !rects.length) return buf;
  if (!isPngBuffer(buf)) {
    throw Error("Refused to return unmasked non-PNG image when sensitive regions require masking.");
  }
  const decoded = decodePng(buf);
  if (!decoded) {
    throw Error("Refused to return unmasked PNG image: unsupported PNG encoding for masking.");
  }
  const { width, height, colorType, bpp, pixels } = decoded;
  const hasAlpha = colorType === 4 || colorType === 6;
  const pixelRects = scaleMasksToPixels(rects, width, height);
  if (!pixelRects.length) {
    throw Error("Refused to return unmasked PNG image: projected mask regions produced no pixel rects.");
  }

  const stride = width * bpp;
  for (const r of pixelRects) {
    const x0 = Math.max(0, Math.min(width, r.x));
    const y0 = Math.max(0, Math.min(height, r.y));
    const x1 = Math.max(x0, Math.min(width, r.x + r.width));
    const y1 = Math.max(y0, Math.min(height, r.y + r.height));
    for (let y = y0; y < y1; y++) {
      const row = y * stride;
      for (let x = x0; x < x1; x++) {
        const idx = row + x * bpp;
        for (let c = 0; c < bpp; c++) {
          pixels[idx + c] = hasAlpha && c === bpp - 1 ? 255 : 0;
        }
      }
    }
  }
  return encodePngFromDecoded(decoded);
}

module.exports = {
  isSensitiveFieldName,
  extractMaskRects,
  projectMasksToCapture,
  scaleMasksToPixels,
  sanitizePixelMasks,
  isPngBuffer,
  decodePng,
  encodePngRgba,
  cropPngBuffer,
  maskPngBuffer,
};
