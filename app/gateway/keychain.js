// Zero-dependency OS Keychain / Credential Manager integration:
// - Windows: Win32 Credential Manager (advapi32.dll via koffi, DPAPI-encrypted)
// - macOS:   Keychain (/usr/bin/security -i via stdin so secrets never appear in ps)
// - Linux:   Secret Service / libsecret (secret-tool via stdin)
// Falls back to an isolated 0600 file store only on headless Linux or custom test stateDirs.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { writePrivateFileAtomic, assertNotSymlink } = require("../headless/fs-security");

const CRED_TYPE_GENERIC = 1;
const CRED_PERSIST_LOCAL_MACHINE = 2;
const CRED_MAX_BYTES = 2560;
const SERVICE_NAME = "guihand";

let winCredBindings = null;

function getWinCredBindings() {
  if (winCredBindings) return winCredBindings;
  const ffi = require("koffi");
  const advapi = ffi.load("advapi32.dll");
  const FILETIME = ffi.struct("GUIHAND_KC_FILETIME", {
    dwLowDateTime: "uint32",
    dwHighDateTime: "uint32",
  });
  const CREDENTIALW = ffi.struct("GUIHAND_KC_CREDENTIALW", {
    Flags: "uint32",
    Type: "uint32",
    TargetName: "void *",
    Comment: "void *",
    LastWritten: FILETIME,
    CredentialBlobSize: "uint32",
    CredentialBlob: "void *",
    Persist: "uint32",
    AttributeCount: "uint32",
    Attributes: "void *",
    TargetAlias: "void *",
    UserName: "void *",
  });
  winCredBindings = {
    ffi,
    CREDENTIALW,
    CredWriteW: advapi.func(
      "bool __stdcall CredWriteW(GUIHAND_KC_CREDENTIALW *Credential, uint32 Flags)",
    ),
    CredReadW: advapi.func(
      "bool __stdcall CredReadW(str16 TargetName, uint32 Type, uint32 Flags, _Out_ GUIHAND_KC_CREDENTIALW **Credential)",
    ),
    CredDeleteW: advapi.func(
      "bool __stdcall CredDeleteW(str16 TargetName, uint32 Type, uint32 Flags)",
    ),
    CredFree: advapi.func("void __stdcall CredFree(void *Buffer)"),
  };
  return winCredBindings;
}

function createWin32Keychain(servicePrefix = SERVICE_NAME) {
  const targetFor = (account) => `${servicePrefix}:${account}`;
  return {
    backend: "win32-credman",
    isAvailable() {
      try {
        getWinCredBindings();
        return true;
      } catch {
        return false;
      }
    },
    get(account) {
      const { ffi, CREDENTIALW, CredReadW, CredFree } = getWinCredBindings();
      const outPtr = [null];
      const ok = CredReadW(targetFor(account), CRED_TYPE_GENERIC, 0, outPtr);
      if (!ok || !outPtr[0]) return null;
      try {
        const decoded = ffi.decode(outPtr[0], CREDENTIALW);
        const size = Number(decoded.CredentialBlobSize) || 0;
        if (size <= 0 || !decoded.CredentialBlob) return "";
        const bytes = ffi.decode(
          decoded.CredentialBlob,
          ffi.array("uint8", size),
        );
        return Buffer.from(bytes).toString("utf8");
      } finally {
        CredFree(outPtr[0]);
      }
    },
    set(account, secret) {
      const value = String(secret ?? "");
      if (!value) {
        this.delete(account);
        return true;
      }
      const blob = Buffer.from(value, "utf8");
      if (blob.length > CRED_MAX_BYTES) {
        throw Error(`Secret exceeds Windows Credential Manager limit (${CRED_MAX_BYTES} bytes).`);
      }
      const { CredWriteW } = getWinCredBindings();
      const targetBuf = Buffer.from(targetFor(account) + "\0", "utf16le");
      const userBuf = Buffer.from(SERVICE_NAME + "\0", "utf16le");
      const ok = CredWriteW(
        {
          Flags: 0,
          Type: CRED_TYPE_GENERIC,
          TargetName: targetBuf,
          Comment: null,
          LastWritten: { dwLowDateTime: 0, dwHighDateTime: 0 },
          CredentialBlobSize: blob.length,
          CredentialBlob: blob,
          Persist: CRED_PERSIST_LOCAL_MACHINE,
          AttributeCount: 0,
          Attributes: null,
          TargetAlias: null,
          UserName: userBuf,
        },
        0,
      );
      if (!ok) throw Error("CredWriteW failed to store secret in Windows Credential Manager.");
      return true;
    },
    delete(account) {
      const { CredDeleteW } = getWinCredBindings();
      CredDeleteW(targetFor(account), CRED_TYPE_GENERIC, 0);
      return true;
    },
  };
}

function escapeSecurityArg(value) {
  return `"${String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function createMacKeychain(serviceName = SERVICE_NAME) {
  return {
    backend: "macos-keychain",
    isAvailable() {
      return fs.existsSync("/usr/bin/security");
    },
    get(account) {
      try {
        const out = execFileSync(
          "/usr/bin/security",
          ["find-generic-password", "-s", serviceName, "-a", String(account), "-w"],
          { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 3000 },
        );
        return out.replace(/\r?\n$/, "");
      } catch {
        return null;
      }
    },
    set(account, secret) {
      const value = String(secret ?? "");
      if (!value) {
        this.delete(account);
        return true;
      }
      if (/[\r\n]/.test(value)) {
        throw Error("Secret must not contain newline characters.");
      }
      // Interactive stdin mode prevents `-w <secret>` from ever appearing in `ps`.
      const cmd = `add-generic-password -U -s ${escapeSecurityArg(serviceName)} -a ${escapeSecurityArg(account)} -w ${escapeSecurityArg(value)}\n`;
      execFileSync("/usr/bin/security", ["-i"], {
        input: cmd,
        encoding: "utf8",
        stdio: ["pipe", "pipe", "pipe"],
        timeout: 3000,
      });
      return true;
    },
    delete(account) {
      try {
        execFileSync(
          "/usr/bin/security",
          ["delete-generic-password", "-s", serviceName, "-a", String(account)],
          { stdio: ["ignore", "pipe", "pipe"], timeout: 3000 },
        );
      } catch {}
      return true;
    },
  };
}

function createLinuxKeychain(serviceName = SERVICE_NAME) {
  let availableCache = null;
  return {
    backend: "linux-libsecret",
    isAvailable() {
      if (availableCache !== null) return availableCache;
      if (!process.env.DBUS_SESSION_BUS_ADDRESS) {
        availableCache = false;
        return false;
      }
      try {
        execFileSync("secret-tool", ["--version"], {
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 1500,
        });
        availableCache = true;
      } catch {
        availableCache = false;
      }
      return availableCache;
    },
    get(account) {
      try {
        const out = execFileSync(
          "secret-tool",
          ["lookup", "service", serviceName, "account", String(account)],
          { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 3000 },
        );
        return out.replace(/\r?\n$/, "");
      } catch {
        return null;
      }
    },
    set(account, secret) {
      const value = String(secret ?? "");
      if (!value) {
        this.delete(account);
        return true;
      }
      execFileSync(
        "secret-tool",
        [
          "store",
          "--label=GuiHand",
          "service",
          serviceName,
          "account",
          String(account),
        ],
        {
          input: value,
          encoding: "utf8",
          stdio: ["pipe", "pipe", "pipe"],
          timeout: 3000,
        },
      );
      return true;
    },
    delete(account) {
      try {
        execFileSync(
          "secret-tool",
          ["clear", "service", serviceName, "account", String(account)],
          { stdio: ["ignore", "pipe", "pipe"], timeout: 3000 },
        );
      } catch {}
      return true;
    },
  };
}

function createFileSecretStore(stateDir) {
  const file = path.join(stateDir, ".secrets.json");
  function readAll() {
    try {
      assertNotSymlink(file);
      if (!fs.existsSync(file)) return {};
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? parsed
        : {};
    } catch {
      return {};
    }
  }
  function writeAll(map) {
    writePrivateFileAtomic(file, JSON.stringify(map, null, 2));
  }
  return {
    backend: "file-0600",
    isAvailable: () => true,
    get(account) {
      const all = readAll();
      return typeof all[account] === "string" ? all[account] : null;
    },
    set(account, secret) {
      const all = readAll();
      const value = String(secret ?? "");
      if (value) all[account] = value;
      else delete all[account];
      writeAll(all);
      return true;
    },
    delete(account) {
      const all = readAll();
      if (account in all) {
        delete all[account];
        writeAll(all);
      }
      return true;
    },
  };
}

function createOsKeychain({
  platform = process.platform,
  servicePrefix = SERVICE_NAME,
} = {}) {
  if (platform === "win32") return createWin32Keychain(servicePrefix);
  if (platform === "darwin") return createMacKeychain(servicePrefix);
  if (platform === "linux") return createLinuxKeychain(servicePrefix);
  return {
    backend: "unsupported",
    isAvailable: () => false,
    get: () => null,
    set: () => false,
    delete: () => false,
  };
}

function isRealDefaultStateDir(stateDir) {
  if (!stateDir) return false;
  if (process.env.GUIHAND_KEYCHAIN === "0") return false;
  if (process.env.GUIHAND_KEYCHAIN === "1") return true;
  if (process.env.GUIHAND_STATE_DIR || process.env.OPENSKY_STATE_DIR) {
    return false;
  }
  return path.resolve(stateDir) === path.resolve(path.join(os.homedir(), ".guihand"));
}

// Selects OS Keychain for the real ~/.guihand directory and an isolated 0600
// secret store for custom test stateDirs (so tests never pollute user keychains).
function createSecretStore({
  stateDir = path.join(os.homedir(), ".guihand"),
  osKeychain,
} = {}) {
  const fallback = createFileSecretStore(stateDir);
  const nativeStore = osKeychain || (isRealDefaultStateDir(stateDir) ? createOsKeychain() : null);

  if (!nativeStore || !nativeStore.isAvailable()) {
    return fallback;
  }

  let lastBackend = nativeStore.backend;
  return {
    get backend() {
      return lastBackend;
    },
    get(account) {
      let nativeOk = false;
      try {
        const val = nativeStore.get(account);
        nativeOk = true;
        if (val !== null && val !== undefined) {
          lastBackend = nativeStore.backend;
          return val;
        }
      } catch {
        nativeOk = false;
      }
      // Only fall back to file store when OS keychain itself errored/unavailable,
      // never resurrect a key that was explicitly deleted from the keychain.
      if (!nativeOk) {
        lastBackend = fallback.backend;
        return fallback.get(account);
      }
      return null;
    },
    set(account, secret) {
      try {
        nativeStore.set(account, secret);
        lastBackend = nativeStore.backend;
        // Ensure no stale plaintext copy remains in fallback file
        fallback.delete(account);
        return true;
      } catch {
        lastBackend = fallback.backend;
        return fallback.set(account, secret);
      }
    },
    delete(account) {
      try {
        nativeStore.delete(account);
      } catch {}
      fallback.delete(account);
      return true;
    },
  };
}

module.exports = {
  createOsKeychain,
  createFileSecretStore,
  createSecretStore,
  isRealDefaultStateDir,
};
