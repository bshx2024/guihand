// Zero-dependency pure-Node ASN.1 DER X.509 v3 self-signed TLS certificate
// generator (RSA-2048 + SHA-256 + SubjectAltName for private LAN IPv4).
// Persists generated certificates in stateDir (0600) so mobile browsers only
// need to accept the local self-signed certificate once across restarts.
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { hardenWindowsAcl, writePrivateFileAtomic } = require("../headless/fs-security");

function derLen(len) {
  if (len < 128) return Buffer.from([len]);
  const bytes = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag, content) {
  const body = Buffer.isBuffer(content) ? content : Buffer.concat(content);
  return Buffer.concat([Buffer.from([tag]), derLen(body.length), body]);
}

const derSeq = (...items) => derTag(0x30, items);
const derSet = (...items) => derTag(0x31, items);
const derOctet = (buf) => derTag(0x04, buf);
const derNull = () => Buffer.from([0x05, 0x00]);
const derBool = (v) => Buffer.from([0x01, 0x01, v ? 0xff : 0x00]);
const derUtf8 = (str) => derTag(0x0c, Buffer.from(String(str), "utf8"));
const derBitStr = (buf, unusedBits = 0) =>
  derTag(0x03, Buffer.concat([Buffer.from([unusedBits]), buf]));
const derCtxExplicit = (num, inner) => derTag(0xa0 | (num & 0x1f), inner);
const derCtxImplicit = (num, rawBuf) => derTag(0x80 | (num & 0x1f), rawBuf);

function derInt(numOrBuf) {
  let buf;
  if (Buffer.isBuffer(numOrBuf)) {
    buf = numOrBuf;
  } else {
    let n = BigInt(numOrBuf);
    if (n === 0n) buf = Buffer.from([0]);
    else {
      const bytes = [];
      while (n > 0n) {
        bytes.unshift(Number(n & 0xffn));
        n >>= 8n;
      }
      buf = Buffer.from(bytes);
    }
  }
  let start = 0;
  while (start < buf.length - 1 && buf[start] === 0 && (buf[start + 1] & 0x80) === 0) {
    start++;
  }
  buf = buf.subarray(start);
  if (buf[0] & 0x80) {
    buf = Buffer.concat([Buffer.from([0x00]), buf]);
  }
  return derTag(0x02, buf);
}

function derOid(oidStr) {
  const parts = oidStr.split(".").map(Number);
  const out = [parts[0] * 40 + parts[1]];
  for (let i = 2; i < parts.length; i++) {
    let v = parts[i];
    if (v === 0) {
      out.push(0);
      continue;
    }
    const stack = [];
    while (v > 0) {
      stack.unshift(v & 0x7f);
      v >>>= 7;
    }
    for (let j = 0; j < stack.length - 1; j++) stack[j] |= 0x80;
    out.push(...stack);
  }
  return derTag(0x06, Buffer.from(out));
}

function derUtcTime(date) {
  const pad = (n) => String(n).padStart(2, "0");
  const yy = pad(date.getUTCFullYear() % 100);
  const mm = pad(date.getUTCMonth() + 1);
  const dd = pad(date.getUTCDate());
  const hh = pad(date.getUTCHours());
  const mi = pad(date.getUTCMinutes());
  const ss = pad(date.getUTCSeconds());
  return derTag(0x17, Buffer.from(`${yy}${mm}${dd}${hh}${mi}${ss}Z`, "ascii"));
}

function ipv4ToBuffer(ip) {
  const parts = String(ip).trim().split(".").map(Number);
  if (
    parts.length !== 4 ||
    parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)
  ) {
    return null;
  }
  return Buffer.from(parts);
}

function buildName(cn) {
  // RelativeDistinguishedName: CN (2.5.4.3) + O (2.5.4.10)
  return derSeq(
    derSet(derSeq(derOid("2.5.4.10"), derUtf8("GuiHand Local Security"))),
    derSet(derSeq(derOid("2.5.4.3"), derUtf8(cn))),
  );
}

function toPem(label, derBuf) {
  const b64 = derBuf.toString("base64");
  const lines = b64.match(/.{1,64}/g) || [];
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
}

function generateSelfSignedCert({
  ip = "127.0.0.1",
  commonName = `GuiHand Cockpit (${ip})`,
  days = 365,
} = {}) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });

  const spkiDer = publicKey.export({ type: "spki", format: "der" });
  const keyPem = privateKey.export({ type: "pkcs8", format: "pem" });

  // sha256WithRSAEncryption (1.2.840.113549.1.1.11)
  const sigAlg = derSeq(derOid("1.2.840.113549.1.1.11"), derNull());

  const serial = crypto.randomBytes(16);
  serial[0] &= 0x7f;
  if (serial[0] === 0) serial[0] = 1;

  const now = Date.now();
  const notBefore = new Date(now - 24 * 3600 * 1000);
  const notAfter = new Date(now + days * 24 * 3600 * 1000);

  const sanEntries = [
    derCtxImplicit(2, Buffer.from("localhost", "ascii")),
    derCtxImplicit(7, Buffer.from([127, 0, 0, 1])),
  ];
  const ipBuf = ipv4ToBuffer(ip);
  if (ipBuf && ip !== "127.0.0.1") {
    sanEntries.push(derCtxImplicit(7, ipBuf));
  }

  const extBasicConstraints = derSeq(
    derOid("2.5.29.19"),
    derBool(true),
    derOctet(derSeq()), // CA:FALSE
  );
  // KeyUsage: digitalSignature (bit 0) | keyEncipherment (bit 2) -> 0b10100000 = 0xa0 (5 unused bits)
  const extKeyUsage = derSeq(
    derOid("2.5.29.15"),
    derBool(true),
    derOctet(derBitStr(Buffer.from([0xa0]), 5)),
  );
  // ExtKeyUsage: serverAuth (1.3.6.1.5.5.7.3.1)
  const extExtendedKeyUsage = derSeq(
    derOid("2.5.29.37"),
    derOctet(derSeq(derOid("1.3.6.1.5.5.7.3.1"))),
  );
  const extSan = derSeq(
    derOid("2.5.29.17"),
    derOctet(derSeq(...sanEntries)),
  );

  const issuerAndSubject = buildName(commonName);
  const tbs = derSeq(
    derCtxExplicit(0, derInt(2)), // v3
    derInt(serial),
    sigAlg,
    issuerAndSubject,
    derSeq(derUtcTime(notBefore), derUtcTime(notAfter)),
    issuerAndSubject,
    spkiDer,
    derCtxExplicit(
      3,
      derSeq(
        extBasicConstraints,
        extKeyUsage,
        extExtendedKeyUsage,
        extSan,
      ),
    ),
  );

  const signature = crypto.sign("sha256", tbs, privateKey);
  const certDer = derSeq(tbs, sigAlg, derBitStr(signature, 0));
  const certPem = toPem("CERTIFICATE", certDer);
  const fingerprint = crypto
    .createHash("sha256")
    .update(certDer)
    .digest("hex")
    .slice(0, 16)
    .toUpperCase();

  return {
    ip,
    key: keyPem,
    cert: certPem,
    fingerprint,
    expiresAt: notAfter.getTime(),
  };
}

function hardenWindowsFileAcl(filePath, opts = {}) {
  return hardenWindowsAcl(filePath, { ...opts, isDir: false });
}

function loadOrCreateLanTlsCert({ ip, stateDir } = {}) {
  const targetIp = String(ip || "127.0.0.1").trim();
  const cacheFile = stateDir
    ? path.join(stateDir, "cockpit-lan-tls.json")
    : null;

  if (cacheFile) {
    try {
      if (fs.existsSync(cacheFile)) {
        const stored = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
        if (
          stored &&
          stored.ip === targetIp &&
          typeof stored.key === "string" &&
          typeof stored.cert === "string" &&
          Number(stored.expiresAt) > Date.now() + 7 * 24 * 3600 * 1000
        ) {
          // Validate with Node's X509Certificate parser before reusing
          const x509 = new crypto.X509Certificate(stored.cert);
          if (x509.checkIP(targetIp)) {
            hardenWindowsFileAcl(cacheFile);
            return stored;
          }
        }
      }
    } catch {}
  }

  const generated = generateSelfSignedCert({ ip: targetIp });
  if (cacheFile) {
    try {
      writePrivateFileAtomic(cacheFile, JSON.stringify(generated, null, 2));
    } catch {}
  }
  return generated;
}

module.exports = {
  generateSelfSignedCert,
  hardenWindowsFileAcl,
  loadOrCreateLanTlsCert,
};
