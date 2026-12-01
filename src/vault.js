import fs from "fs";
import path from "path";
import os from "os";
import crypto from "crypto";
import { fileURLToPath } from "url";
import { initAuthCreds, BufferJSON, proto } from "@whiskeysockets/baileys";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const LOCKED_BASE_DIR = fs.realpathSync(
  process.env.WA_UBOT_LOCKED_DIR || path.resolve(__dirname, "..")
);
export const LOCKED_VAULT_DIR = path.join(LOCKED_BASE_DIR, "vault");
export const LOCKED_VAULT_FILE = path.join(LOCKED_VAULT_DIR, "wa_session.enc");
export const LOCKED_PEPPER_FILE = path.join(LOCKED_VAULT_DIR, ".pepper");

const MAGIC = Buffer.from("WAV2", "ascii");
let _cachedPepper = null;

// Per-installation random 32-byte secret material (stored 0600 in vault/.pepper, never committed to Git)
function getVaultPepper({ createIfMissing = false } = {}) {
  if (_cachedPepper) return _cachedPepper;

  const envPepper = (process.env.VAULT_PEPPER || "").trim();
  if (envPepper) {
    _cachedPepper = /^[0-9a-fA-F]{64}$/.test(envPepper)
      ? Buffer.from(envPepper, "hex")
      : crypto.createHash("sha256").update(envPepper, "utf8").digest();
    return _cachedPepper;
  }

  if (fs.existsSync(LOCKED_PEPPER_FILE)) {
    const lst = fs.lstatSync(LOCKED_PEPPER_FILE);
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw new VaultTamperError("SECURITY LOCK: File vault/.pepper tidak valid atau symlink!");
    }
    const raw = fs.readFileSync(LOCKED_PEPPER_FILE, "utf8").trim();
    if (!/^[0-9a-fA-F]{64}$/.test(raw)) {
      throw new VaultTamperError("SECURITY LOCK: Format vault/.pepper rusak!");
    }
    _cachedPepper = Buffer.from(raw, "hex");
    return _cachedPepper;
  }

  if (!createIfMissing) {
    throw new VaultTamperError(
      "SECURITY LOCK: Installation pepper (vault/.pepper) hilang! Akses vault ditolak."
    );
  }

  fs.mkdirSync(LOCKED_VAULT_DIR, { recursive: true, mode: 0o700 });
  const fresh = crypto.randomBytes(32);
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_TRUNC |
    (fs.constants.O_NOFOLLOW || 0);
  const fd = fs.openSync(LOCKED_PEPPER_FILE, flags, 0o600);
  try {
    fs.fchmodSync(fd, 0o600);
    fs.writeSync(fd, fresh.toString("hex") + "\n");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  _cachedPepper = fresh;
  return _cachedPepper;
}

const SEALED_SOURCE_FILES = [
  "src/vault.js",
  "src/storyHd.js",
  "src/stickerPack.js",
  "src/userbot.js",
  "src/index.js",
];

export class VaultTamperError extends Error {
  constructor(msg) {
    super(msg);
    this.name = "VaultTamperError";
  }
}

export function enforceBinaryLocation() {
  const cur = fs.realpathSync(__filename);
  if (!(cur === LOCKED_BASE_DIR || cur.startsWith(LOCKED_BASE_DIR + path.sep))) {
    throw new VaultTamperError(
      "SECURITY LOCK: Script WA Userbot terdeteksi dipindahkan/dicopy keluar dari direktori resmi!"
    );
  }
}

function getMachineId() {
  for (const p of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
    try {
      const v = fs.readFileSync(p, "utf8").trim();
      if (v) return v;
    } catch {
      // try next
    }
  }
  return crypto.createHash("sha256").update(os.hostname()).digest("hex");
}

export function computeCodeIntegrityHash() {
  const h = crypto.createHash("sha256");
  for (const rel of SEALED_SOURCE_FILES) {
    const abs = path.join(LOCKED_BASE_DIR, rel);
    if (!fs.existsSync(abs)) {
      throw new VaultTamperError(`SECURITY LOCK: File inti hilang (${rel})!`);
    }
    h.update(rel);
    h.update(":");
    h.update(fs.readFileSync(abs));
    h.update("\n");
  }
  return h.digest("hex");
}

function buildBindingContext(vaultPath, dev, ino, codeHash) {
  const mid = getMachineId();
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : "0";
  const canonical = fs.realpathSync(vaultPath);
  return Buffer.from(
    [MAGIC.toString("ascii"), mid, uid, canonical, `${dev}:${ino}`, codeHash].join("|"),
    "utf8"
  );
}

function deriveKey(salt, bindingCtx, pepper) {
  const material = Buffer.concat([pepper, Buffer.from("||"), bindingCtx]);
  return crypto.scryptSync(material, salt, 32, { N: 16384, r: 8, p: 1 });
}

function computeAad(bindingCtx, pepper) {
  return crypto
    .createHash("sha256")
    .update(Buffer.concat([Buffer.from("AAD:"), pepper, Buffer.from(":"), bindingCtx]))
    .digest();
}

export function hardenPermissions() {
  for (const d of [
    LOCKED_BASE_DIR,
    LOCKED_VAULT_DIR,
    path.join(LOCKED_BASE_DIR, "data"),
    path.join(LOCKED_BASE_DIR, "tmp"),
  ]) {
    try {
      if (fs.existsSync(d)) fs.chmodSync(d, 0o700);
    } catch {
      // ignore
    }
  }
  try {
    const envP = path.join(LOCKED_BASE_DIR, ".env");
    if (fs.existsSync(envP)) fs.chmodSync(envP, 0o600);
  } catch {
    // ignore
  }
}

export function vaultExists() {
  enforceBinaryLocation();
  try {
    const st = fs.lstatSync(LOCKED_VAULT_FILE);
    return st.isFile() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

export function writeEncryptedVaultObj(obj) {
  enforceBinaryLocation();
  fs.mkdirSync(LOCKED_VAULT_DIR, { recursive: true, mode: 0o700 });
  hardenPermissions();

  try {
    const lst = fs.lstatSync(LOCKED_VAULT_FILE);
    if (lst.isSymbolicLink()) {
      throw new VaultTamperError("SECURITY LOCK: File vault tidak boleh berupa symlink!");
    }
  } catch (err) {
    if (err instanceof VaultTamperError) throw err;
  }

  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_TRUNC |
    (fs.constants.O_NOFOLLOW || 0);

  const fd = fs.openSync(LOCKED_VAULT_FILE, flags, 0o600);
  try {
    fs.fchmodSync(fd, 0o600);
    const st = fs.fstatSync(fd);
    const realPath = fs.realpathSync(LOCKED_VAULT_FILE);
    if (realPath !== LOCKED_VAULT_FILE) {
      throw new VaultTamperError("SECURITY LOCK: Path vault tidak cocok dengan lokasi resmi!");
    }

    const codeHash = computeCodeIntegrityHash();
    const bindingCtx = buildBindingContext(realPath, st.dev, st.ino, codeHash);
    const salt = crypto.randomBytes(16);
    const nonce = crypto.randomBytes(12);
    const pepper = getVaultPepper({ createIfMissing: true });
    const key = deriveKey(salt, bindingCtx, pepper);
    const aad = computeAad(bindingCtx, pepper);

    const plaintext = Buffer.from(JSON.stringify(obj, BufferJSON.replacer), "utf8");
    const cipher = crypto.createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(aad);
    const enc = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();

    const blob = Buffer.concat([MAGIC, salt, nonce, tag, enc]);
    fs.writeSync(fd, blob, 0, blob.length, 0);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function readEncryptedVaultObj(vaultPath = LOCKED_VAULT_FILE) {
  enforceBinaryLocation();
  if (!fs.existsSync(vaultPath)) return null;

  const lst = fs.lstatSync(vaultPath);
  if (lst.isSymbolicLink()) {
    throw new VaultTamperError("SECURITY LOCK: Symlink vault ditolak!");
  }
  const realTarget = fs.realpathSync(vaultPath);
  if (realTarget !== LOCKED_VAULT_FILE) {
    throw new VaultTamperError(
      `SECURITY LOCK: Vault WA terdeteksi dipindahkan/dicopy ke lokasi lain (${realTarget})! Akses ditolak.`
    );
  }

  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  const fd = fs.openSync(realTarget, flags);
  let raw;
  let st;
  try {
    st = fs.fstatSync(fd);
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
      throw new VaultTamperError("SECURITY LOCK: Pemilik file vault tidak cocok dengan UID aktif!");
    }
    raw = fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }

  if (raw.length < 4 + 16 + 12 + 16 + 2 || !raw.subarray(0, 4).equals(MAGIC)) {
    throw new VaultTamperError("SECURITY LOCK: Format vault rusak atau dimodifikasi!");
  }

  const salt = raw.subarray(4, 20);
  const nonce = raw.subarray(20, 32);
  const tag = raw.subarray(32, 48);
  const enc = raw.subarray(48);

  const codeHash = computeCodeIntegrityHash();
  const bindingCtx = buildBindingContext(realTarget, st.dev, st.ino, codeHash);
  const pepper = getVaultPepper({ createIfMissing: false });
  const key = deriveKey(salt, bindingCtx, pepper);
  const aad = computeAad(bindingCtx, pepper);

  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, nonce);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    const pt = Buffer.concat([decipher.update(enc), decipher.final()]);
    return JSON.parse(pt.toString("utf8"), BufferJSON.reviver);
  } catch {
    throw new VaultTamperError(
      "SECURITY LOCK: Dekripsi Vault WA GAGAL! File session dicopy (inode berubah), dipindahkan, atau script dimodifikasi."
    );
  }
}

export function wipeVault() {
  enforceBinaryLocation();
  try {
    if (fs.existsSync(LOCKED_VAULT_FILE)) fs.unlinkSync(LOCKED_VAULT_FILE);
  } catch {
    // ignore
  }
}

export function getVaultStatus() {
  enforceBinaryLocation();
  const exists = vaultExists();
  let vInfo = {};
  if (exists) {
    const st = fs.lstatSync(LOCKED_VAULT_FILE);
    vInfo = {
      mode: "0" + (st.mode & 0o777).toString(8),
      inode: st.ino,
      size: st.size,
    };
  }
  const dirMode = "0" + (fs.lstatSync(LOCKED_BASE_DIR).mode & 0o777).toString(8);
  return {
    lockedDir: LOCKED_BASE_DIR,
    dirMode,
    exists,
    vault: vInfo,
    cipher: "AES-256-GCM + Scrypt (N=16384)",
    bindings: "CanonicalPath + Inode(dev:ino) + MachineID + UID + SHA256(CodeIntegrity)",
    codeHashShort: computeCodeIntegrityHash().slice(0, 16),
  };
}

/**
 * 100% In-Memory Baileys Auth State backed strictly by AES-256-GCM encrypted wa_session.enc.
 * ZERO plaintext creds.json or pre-key files EVER touch disk!
 */
export async function useEncryptedVaultAuthState() {
  enforceBinaryLocation();
  hardenPermissions();

  let store = readEncryptedVaultObj(LOCKED_VAULT_FILE);
  if (!store || typeof store !== "object") {
    store = { creds: initAuthCreds(), keys: {} };
  }
  if (!store.creds) store.creds = initAuthCreds();
  if (!store.keys || typeof store.keys !== "object") store.keys = {};

  let flushTimer = null;
  let dirty = false;

  const flushNow = () => {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (!dirty && vaultExists()) return;
    dirty = false;
    writeEncryptedVaultObj(store);
  };

  const scheduleFlush = (immediate = false) => {
    dirty = true;
    if (immediate) {
      flushNow();
      return;
    }
    if (flushTimer) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      try {
        flushNow();
      } catch (err) {
        console.error("[Vault] Flush error:", err.message);
      }
    }, 350);
  };

  return {
    state: {
      creds: store.creds,
      keys: {
        get: async (type, ids) => {
          const out = {};
          const bucket = store.keys[type] || {};
          for (const id of ids) {
            let val = bucket[id] ?? null;
            if (type === "app-state-sync-key" && val) {
              val = proto.Message.AppStateSyncKeyData.fromObject(val);
            }
            out[id] = val;
          }
          return out;
        },
        set: async (data) => {
          for (const category of Object.keys(data)) {
            if (!store.keys[category]) store.keys[category] = {};
            for (const id of Object.keys(data[category])) {
              const val = data[category][id];
              if (val) store.keys[category][id] = val;
              else delete store.keys[category][id];
            }
          }
          scheduleFlush(false);
        },
      },
    },
    saveCreds: async () => {
      scheduleFlush(true);
    },
    flushVault: flushNow,
  };
}
