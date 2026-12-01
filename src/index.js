import path from "path";
import dotenv from "dotenv";
import pino from "pino";
import NodeCache from "node-cache";
import qrcode from "qrcode-terminal";
import {
  makeWASocket,
  DisconnectReason,
  fetchLatestWaWebVersion,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  Browsers,
} from "@whiskeysockets/baileys";

import {
  LOCKED_BASE_DIR,
  enforceBinaryLocation,
  useEncryptedVaultAuthState,
  wipeVault,
} from "./vault.js";
import { handleUserbotMessage, addSyncedContacts, handleStatusRevokeSync } from "./userbot.js";

enforceBinaryLocation();
dotenv.config({ path: path.join(LOCKED_BASE_DIR, ".env") });

const argv = process.argv.slice(2);
let cliPairPhone = "";
let pairOnly = false;
let forceQr = false;
let freshPair = false;

for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--pair" && argv[i + 1]) cliPairPhone = argv[++i].replace(/\D+/g, "");
  else if (argv[i] === "--pair-only") pairOnly = true;
  else if (argv[i] === "--qr") forceQr = true;
  else if (argv[i] === "--fresh") freshPair = true;
}

if (freshPair) wipeVault();

const TARGET_PAIR_PHONE = cliPairPhone || (process.env.WA_PHONE_NUMBER || "").replace(/\D+/g, "");
const BOT_NAME = (process.env.BOT_NAME || "WA Userbot").trim();
const logger = pino({ level: process.env.WA_LOG_LEVEL || "warn" });
const msgRetryCounterCache = new NodeCache({ stdTTL: 600, checkperiod: 120 });

// Bounded set of bot-sent IDs (loop guard) + full WAMessage cache for getMessage() Signal retry!
// Crucial so your own primary phone NEVER gets stuck on "Waiting for this message..."!
const botSentIds = new Set();
const sentMsgStore = new Map(); // msgId -> proto.IMessage

function rememberSentMessage(sent) {
  const id = sent?.key?.id;
  if (!id) return;
  botSentIds.add(id);
  if (botSentIds.size > 1000) {
    const first = botSentIds.values().next().value;
    if (first) botSentIds.delete(first);
  }
  if (sent.message) {
    sentMsgStore.set(id, sent.message);
    if (sentMsgStore.size > 500) {
      const oldest = sentMsgStore.keys().next().value;
      if (oldest) sentMsgStore.delete(oldest);
    }
  }
}

let activeSock = null;
let flushVaultFn = null;
let shuttingDown = false;
let reconnectAttempt = 0;
let cachedWaVersion = null;

function formatPairingCode(code) {
  const clean = String(code || "").replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  return clean.length === 8 ? `${clean.slice(0, 4)}-${clean.slice(4)}` : clean;
}

async function resolveWaVersion() {
  try {
    const live = await fetchLatestWaWebVersion({});
    if (Array.isArray(live?.version) && live.version.length === 3) return live.version;
  } catch {}
  try {
    const fallback = await fetchLatestBaileysVersion();
    if (Array.isArray(fallback?.version) && fallback.version.length === 3) return fallback.version;
  } catch {}
  return [2, 3000, 1056616254];
}

async function connectWhatsApp() {
  const { state, saveCreds, flushVault } = await useEncryptedVaultAuthState();
  flushVaultFn = flushVault;

  if (!cachedWaVersion) {
    cachedWaVersion = await resolveWaVersion();
    console.log(`🌐 Menggunakan WA Web v${cachedWaVersion.join(".")} (Baileys v7 LID-native)`);
  }

  const sock = makeWASocket({
    version: cachedWaVersion,
    logger,
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger),
    },
    browser: Browsers.ubuntu("Chrome"),
    printQRInTerminal: false,
    markOnlineOnConnect: false,
    syncFullHistory: false,
    msgRetryCounterCache,
    generateHighQualityLinkPreview: false,
    getMessage: async (key) => {
      if (!key?.id) return undefined;
      return sentMsgStore.get(key.id) || undefined;
    },
  });

  const origSend = sock.sendMessage.bind(sock);
  sock.sendMessage = async (...args) => {
    const sent = await origSend(...args);
    rememberSentMessage(sent);
    return sent;
  };

  // Log server-side ACK errors (especially on status@broadcast) for instant diagnostics
  sock.ws.on("CB:ack,class:message", (node) => {
    if (node?.attrs?.error) {
      console.warn("[WA ACK ERROR]", JSON.stringify(node.attrs));
    }
  });

  activeSock = sock;
  sock.ev.on("creds.update", saveCreds);

  // Sync contacts for HD 1:1 Story statusJidList
  sock.ev.on("messaging-history.set", ({ contacts = [], chats = [] }) => {
    addSyncedContacts([
      ...contacts.map((c) => c.phoneNumber || c.id),
      ...chats.map((c) => c.id),
    ]);
  });
  sock.ev.on("contacts.upsert", (contacts) =>
    addSyncedContacts(contacts.map((c) => c.phoneNumber || c.id))
  );
  sock.ev.on("contacts.update", (contacts) =>
    addSyncedContacts(contacts.map((c) => c.phoneNumber || c.id))
  );
  sock.ev.on("chats.upsert", (chats) => addSyncedContacts(chats.map((c) => c.id)));

  let pairingRequested = false;

  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr && !state.creds.registered && !forceQr && TARGET_PAIR_PHONE) {
      if (!pairingRequested && !shuttingDown) {
        pairingRequested = true;
        try {
          const code = await sock.requestPairingCode(TARGET_PAIR_PHONE);
          const pretty = formatPairingCode(code);
          console.log("\n========================================================");
          console.log(`  🔐 KODE PAIRING WA USERBOT (8 DIGIT):  ${pretty}`);
          console.log("========================================================");
          console.log(`  Nomor target : +${TARGET_PAIR_PHONE}`);
          console.log("  1. Buka WhatsApp -> Titik Tiga (⋮) -> Perangkat Tertaut");
          console.log("  2. Tautkan Perangkat -> Tautkan dengan nomor telepon saja");
          console.log(`  3. Masukkan kode: ${pretty}`);
          console.log("========================================================\n");
          console.log("⏳ Menunggu konfirmasi dari HP kamu...");
        } catch (err) {
          console.error("[Pairing] Gagal request pairing code:", err.message);
        }
      }
      return;
    }

    if (qr && (forceQr || !TARGET_PAIR_PHONE)) {
      console.log("\n📱 Scan QR Code ini di WhatsApp -> Perangkat Tertaut:\n");
      qrcode.generate(qr, { small: true });
    }

    if (connection === "open") {
      reconnectAttempt = 0;
      flushVault();
      console.log(`\n✅ [${BOT_NAME}] Terhubung ke WhatsApp sebagai: ${sock.user?.id}`);
      console.log("🔒 Sesi 100% terenkripsi AES-256-GCM + Path/Inode/CodeHash Lock (0 file plaintext di disk!)\n");

      if (pairOnly) {
        console.log("⏳ Menyelesaikan sinkronisasi awal & mengunci vault (4 detik)...");
        setTimeout(() => {
          try { flushVault(); } catch {}
          console.log("✅ Selesai! Jalankan service 24/7: sudo systemctl enable --now wa-ubot.service");
          shuttingDown = true;
          try { sock.end(undefined); } catch {}
          process.exit(0);
        }, 4000);
      }
    }

    if (connection === "close") {
      activeSock = null;
      if (shuttingDown) return;

      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const errMsg = lastDisconnect?.error?.message || "Connection closed";

      if (statusCode === DisconnectReason.loggedOut) {
        console.error("\n❌ Sesi WA Userbot logout (401). Pair ulang dengan: ./pair.sh --fresh 628xxx\n");
        process.exit(1);
      }
      if (statusCode === DisconnectReason.restartRequired) {
        console.log("🔄 Pairing diterima! Menyambungkan ulang sesi terenkripsi...");
        setTimeout(() => {
          if (!shuttingDown) connectWhatsApp().catch((e) => console.error("[WA] Reconnect error:", e));
        }, 600);
        return;
      }
      if (statusCode === 405) cachedWaVersion = null;

      reconnectAttempt += 1;
      const delayMs = Math.min(15000, 2000 * reconnectAttempt);
      console.warn(`[WA] Koneksi terputus (code=${statusCode || "?"}: ${errMsg}). Reconnect dalam ${delayMs / 1000}s...`);
      setTimeout(() => {
        if (!shuttingDown) connectWhatsApp().catch((e) => console.error("[WA] Reconnect error:", e));
      }, delayMs);
    }
  });

  if (!pairOnly) {
    // Auto-sync Story deletions made on primary phone -> revoke from companion device too
    sock.ev.on("messages.update", async (updates) => {
      const revokedIds = [];
      for (const u of updates || []) {
        if (
          u?.key?.remoteJid === "status@broadcast" &&
          u?.key?.id &&
          (u?.update?.messageStubType === 1 || u?.update?.message === null)
        ) {
          revokedIds.push(u.key.id);
        }
      }
      if (revokedIds.length) {
        handleStatusRevokeSync(sock, revokedIds).catch((err) =>
          console.warn("[Story Sync] update err:", err?.message || err)
        );
      }
    });

    sock.ev.on("messages.upsert", async ({ messages, type }) => {
      for (const msg of messages || []) {
        // Catch raw status@broadcast REVOKE protocolMessage regardless of notify/append
        const pMsg = msg?.message?.protocolMessage;
        if (
          msg?.key?.remoteJid === "status@broadcast" &&
          msg?.key?.fromMe &&
          pMsg?.type === 0 &&
          pMsg?.key?.id
        ) {
          handleStatusRevokeSync(sock, [pMsg.key.id]).catch((err) =>
            console.warn("[Story Sync] upsert err:", err?.message || err)
          );
          continue;
        }
        if (type !== "notify") continue;
        handleUserbotMessage(sock, msg, botSentIds).catch((err) =>
          console.error("[WA-Ubot] Error:", err)
        );
      }
    });
  }
}

function gracefulExit(sig) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n🛑 Menerima ${sig}, mengunci vault & mematikan ${BOT_NAME}...`);
  try { flushVaultFn?.(); } catch {}
  try { activeSock?.end(undefined); } catch {}
  process.exit(0);
}

process.on("SIGINT", () => gracefulExit("SIGINT"));
process.on("SIGTERM", () => gracefulExit("SIGTERM"));

console.log(`🛡️ Memulai ${BOT_NAME} (Baileys v7 + Encrypted Vault + HD 1:1 Story)...`);
connectWhatsApp().catch((err) => {
  console.error("❌ Fatal Error:", err.message || err);
  process.exit(1);
});
