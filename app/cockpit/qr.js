// Zero-dependency ISO/IEC 18004 QR Code SVG generator (Byte mode, EC Level L,
// Versions 1–5, up to 106 UTF-8 bytes — plenty for http://<lanIp>:<port>/m/<ticket>).

// Version table for EC Level L (all Versions 1..5 use a single RS block):
// [size, dataCodewords, ecCodewords, alignmentCenters]
const VERSIONS_L = [
  null,
  { v: 1, size: 21, dataBytes: 19, ecBytes: 7, align: [] },
  { v: 2, size: 25, dataBytes: 34, ecBytes: 10, align: [6, 18] },
  { v: 3, size: 29, dataBytes: 55, ecBytes: 15, align: [6, 22] },
  { v: 4, size: 33, dataBytes: 80, ecBytes: 20, align: [6, 26] },
  { v: 5, size: 37, dataBytes: 108, ecBytes: 26, align: [6, 30] },
];

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const root = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

function rsRemainder(data, ecLen) {
  const gen = rsGeneratorPoly(ecLen);
  const rem = new Uint8Array(ecLen);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecLen - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecLen; j++) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return rem;
}

function pickVersion(byteLen) {
  for (let v = 1; v <= 5; v++) {
    // 4-bit mode + 8-bit length + byteLen*8 <= dataBytes*8
    if (byteLen + 2 <= VERSIONS_L[v].dataBytes) return VERSIONS_L[v];
  }
  throw Error(`QR payload too long (${byteLen} bytes; max 106).`);
}

function buildDataCodewords(payloadBytes, dataBytes) {
  const bits = [];
  const pushBits = (val, count) => {
    for (let i = count - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };
  pushBits(0b0100, 4); // Byte mode
  pushBits(payloadBytes.length, 8);
  for (const b of payloadBytes) pushBits(b, 8);

  const maxBits = dataBytes * 8;
  const term = Math.min(4, maxBits - bits.length);
  pushBits(0, term);
  while (bits.length % 8 !== 0) bits.push(0);

  const out = new Uint8Array(dataBytes);
  let idx = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let b = 0; b < 8; b++) byte = (byte << 1) | bits[i + b];
    out[idx++] = byte;
  }
  const pads = [0xec, 0x11];
  let p = 0;
  while (idx < dataBytes) out[idx++] = pads[p++ & 1];
  return out;
}

function computeFormatBits(ecIndicator, maskPattern) {
  const data = ((ecIndicator & 0b11) << 3) | (maskPattern & 0b111);
  let rem = data << 10;
  for (let i = 14; i >= 10; i--) {
    if ((rem >>> i) & 1) rem ^= 0x537 << (i - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function encodeQrMatrix(text) {
  const payload = Buffer.from(String(text), "utf8");
  const ver = pickVersion(payload.length);
  const { size, dataBytes, ecBytes, align } = ver;

  const dataCw = buildDataCodewords(payload, dataBytes);
  const ecCw = rsRemainder(dataCw, ecBytes);
  const allCw = new Uint8Array(dataBytes + ecBytes);
  allCw.set(dataCw, 0);
  allCw.set(ecCw, dataBytes);

  const modules = Array.from({ length: size }, () => new Uint8Array(size));
  const reserved = Array.from({ length: size }, () => new Uint8Array(size));

  const setFunc = (r, c, dark) => {
    if (r < 0 || c < 0 || r >= size || c >= size) return;
    modules[r][c] = dark ? 1 : 0;
    reserved[r][c] = 1;
  };

  const placeFinder = (top, left) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const onBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const inCore = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        setFunc(top + dr, left + dc, inOuter && (onBorder || inCore));
      }
    }
  };

  placeFinder(0, 0);
  placeFinder(0, size - 7);
  placeFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  // Alignment patterns
  for (const ar of align) {
    for (const ac of align) {
      if (reserved[ar][ac]) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFunc(ar + dr, ac + dc, dist !== 1);
        }
      }
    }
  }

  // Dark module & reserve format info slots
  setFunc(size - 8, 8, true);
  for (let i = 0; i < 9; i++) {
    if (!reserved[8][i]) reserved[8][i] = 1;
    if (!reserved[i][8]) reserved[i][8] = 1;
  }
  for (let i = 0; i < 8; i++) {
    reserved[8][size - 1 - i] = 1;
    reserved[size - 1 - i][8] = 1;
  }

  // Zig-zag data placement + Mask 0 ((r + c) % 2 === 0)
  let bitIdx = 0;
  const totalBits = allCw.length * 8;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const c = right - dx;
        if (reserved[r][c]) continue;
        let bit = 0;
        if (bitIdx < totalBits) {
          bit = (allCw[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1;
          bitIdx++;
        }
        if ((r + c) % 2 === 0) bit ^= 1; // Mask pattern 0
        modules[r][c] = bit;
      }
    }
    upward = !upward;
  }

  // Write format bits (Level L = 0b01, Mask 0 = 0b000)
  const fmt = computeFormatBits(0b01, 0);
  const fmtBit = (i) => ((fmt >>> i) & 1) === 1;

  for (let i = 0; i <= 5; i++) setFunc(8, i, fmtBit(14 - i));
  setFunc(8, 7, fmtBit(8));
  setFunc(8, 8, fmtBit(7));
  setFunc(7, 8, fmtBit(6));
  for (let i = 9; i < 15; i++) setFunc(14 - i, 8, fmtBit(14 - i));

  for (let i = 0; i < 8; i++) setFunc(8, size - 1 - i, fmtBit(i));
  for (let i = 8; i < 15; i++) setFunc(size - 15 + i, 8, fmtBit(i));

  return { size, modules, version: ver.v };
}

function renderQrSvg(text, { margin = 3 } = {}) {
  const { size, modules } = encodeQrMatrix(text);
  const view = size + margin * 2;
  const paths = [];
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (modules[r][c]) {
        paths.push(`M${c + margin} ${r + margin}h1v1h-1z`);
      }
    }
  }
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${view} ${view}" shape-rendering="crispEdges">` +
    `<rect width="${view}" height="${view}" fill="#ffffff"/>` +
    `<path d="${paths.join("")}" fill="#0b1120"/>` +
    `</svg>`
  );
}

module.exports = {
  encodeQrMatrix,
  renderQrSvg,
};
