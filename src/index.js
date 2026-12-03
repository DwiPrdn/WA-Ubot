import http from "http";
import crypto from "crypto";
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
  jidNormalizedUser,
  normalizeMessageContent,
} from "@whiskeysockets/baileys";

import {
  LOCKED_BASE_DIR,
  enforceBinaryLocation,
  useEncryptedVaultAuthState,
  wipeVault,
} from "./vault.js";
import {
  handleUserbotMessage,
  addSyncedContacts,
  handleStatusRevokeSync,
  isTrackedStoryId,
  handleAntiDeleteCache,
  handleAntiDeleteRevoke,
  cacheRecentMediaMessage,
  updatePhoneStatusPrivacy,
  getPhoneStatusPrivacy,
} from "./userbot.js";
import { sendNativeStickerPack } from "./stickerPack.js";
import { installSoundStickerProtoPatch, cacheRecentSoundSticker } from "./soundSticker.js";

enforceBinaryLocation();
dotenv.config({ path: path.join(LOCKED_BASE_DIR, ".env") });
installSoundStickerProtoPatch();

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
    defaultQueryTimeoutMs: 90_000,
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
  const origRelay = sock.relayMessage.bind(sock);
  sock.relayMessage = async (jid, message, opts = {}) => {
    const msgId = await origRelay(jid, message, opts);
    if (msgId) rememberSentMessage({ key: { remoteJid: jid, id: msgId, fromMe: true }, message });
    return msgId;
  };

  // Log server-side ACK errors (especially on status@broadcast) for instant diagnostics
  sock.ws.on("CB:ack,class:message", (node) => {
    if (node?.attrs?.error) {
      console.warn("[WA ACK ERROR]", JSON.stringify(node.attrs));
    }
  });

  activeSock = sock;
  sock.ev.on("creds.update", saveCreds);

  // Sync WhatsApp Phone Status Privacy (ALLOW_LIST / DENY_LIST / CONTACTS / CLOSE_FRIENDS)
  const mapStatusPrivacyMode = (rawMode) => {
    if (rawMode === 0 || String(rawMode).toUpperCase() === "ALLOW_LIST") return "ALLOW_LIST";
    if (rawMode === 1 || String(rawMode).toUpperCase() === "DENY_LIST") return "DENY_LIST";
    if (rawMode === 3 || String(rawMode).toUpperCase() === "CLOSE_FRIENDS") return "CLOSE_FRIENDS";
    return "CONTACTS";
  };

  const resolveStatusPrivacyJids = async (rawJids) => {
    const out = [];
    const seen = new Set();
    for (const raw of rawJids || []) {
      if (!raw || typeof raw !== "string") continue;
      let j = raw;
      try {
        if (j.endsWith("@lid") && sock.signalRepository?.lidMapping?.getPNForLID) {
          const pn = await sock.signalRepository.lidMapping.getPNForLID(jidNormalizedUser(j));
          if (pn) j = pn;
        }
      } catch {}
      const norm = jidNormalizedUser(j);
      if (/^[1-9]\d{7,14}@s\.whatsapp\.net$/.test(norm) && !seen.has(norm)) {
        seen.add(norm);
        out.push(norm);
      }
    }
    return out;
  };

  sock.ev.on("settings.update", async ({ setting, value }) => {
    if (setting !== "statusPrivacy" || !value) return;
    try {
      const mode = mapStatusPrivacyMode(value.mode);
      const rawList = Array.isArray(value.userJid) ? value.userJid : [];
      const jids = await resolveStatusPrivacyJids(rawList);
      updatePhoneStatusPrivacy({
        mode,
        jids,
        rawCount: rawList.length,
        inferredDefault: false,
      });
      console.log(`🔒 [Story Privacy] Tersinkron dari HP: mode=${mode} (${jids.length}/${rawList.length} kontak)`);
    } catch (err) {
      console.warn("[Story Privacy] Gagal proses settings.update:", err?.message || err);
    }
  });

  let privacySyncInFlight = null;
  const syncStatusPrivacyFromPhone = async () => {
    if (privacySyncInFlight) return privacySyncInFlight;
    privacySyncInFlight = (async () => {
      if (typeof sock.resyncAppState !== "function") {
        throw new Error("resyncAppState tidak tersedia pada socket Baileys.");
      }
      const beforeTs = getPhoneStatusPrivacy()?.syncedAt || 0;
      const cols = ["regular_low", "regular", "regular_high", "critical_unblock_low"];
      try {
        await state.keys.set({
          "app-state-sync-version": {
            regular_low: null,
            regular: null,
            regular_high: null,
            critical_unblock_low: null,
          },
        });
      } catch {}
      await sock.resyncAppState(cols, true);
      // Give async settings.update LID resolution a brief beat to settle
      await new Promise((r) => setTimeout(r, 600));
      const after = getPhoneStatusPrivacy();
      if (after && after.syncedAt > beforeTs) {
        return { ok: true, foundInAppState: true, privacy: after };
      }
      // No statusPrivacy mutation in App State => WhatsApp default "CONTACTS" (Kontak Saya)
      const fallback = updatePhoneStatusPrivacy({
        mode: after?.mode || "CONTACTS",
        jids: after?.jids || [],
        rawCount: after?.rawCount || 0,
        inferredDefault: !after?.syncedAt,
      });
      return { ok: true, foundInAppState: false, privacy: fallback };
    })().finally(() => {
      privacySyncInFlight = null;
    });
    return privacySyncInFlight;
  };
  sock._syncPhoneStatusPrivacy = syncStatusPrivacyFromPhone;

  // Fast incremental delta refresh right before Story upload (zero commands needed!)
  let lastQuickPrivacyRefresh = 0;
  sock._quickRefreshPhonePrivacy = async () => {
    if (typeof sock.resyncAppState !== "function") return;
    if (privacySyncInFlight) return privacySyncInFlight.catch(() => {});
    const now = Date.now();
    if (now - lastQuickPrivacyRefresh < 25_000) return;
    lastQuickPrivacyRefresh = now;
    try {
      await Promise.race([
        sock.resyncAppState(["regular_low"], false),
        new Promise((r) => setTimeout(r, 2500)),
      ]);
      await new Promise((r) => setTimeout(r, 150));
    } catch {
      // non-fatal, fall back to cached phoneStatusPrivacy
    }
  };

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

      // Auto-sync WhatsApp Phone Status Privacy on every connect (stays synced with phone without commands!)
      if (!pairOnly) {
        setTimeout(() => {
          if (shuttingDown || activeSock !== sock) return;
          const hasCache = Boolean(getPhoneStatusPrivacy()?.syncedAt);
          const runner = hasCache
            ? sock._quickRefreshPhonePrivacy().then(() => ({ privacy: getPhoneStatusPrivacy() }))
            : syncStatusPrivacyFromPhone();
          runner
            .then((r) => {
              const p = r?.privacy;
              console.log(
                `🔒 [Story Privacy] Auto-sync siap: mode=${p?.mode || "CONTACTS"} (${(p?.jids || []).length} kontak)`
              );
            })
            .catch((e) => console.warn("[Story Privacy] Auto-sync dilewati:", e?.message || e));
        }, 4500);
      }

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
    // Helper: scan raw binary node attrs/children for any tracked ubot Story ID
    const collectTrackedIdsFromNode = (node, found = new Set()) => {
      if (!node || typeof node !== "object") return found;
      if (node.attrs && typeof node.attrs === "object") {
        for (const v of Object.values(node.attrs)) {
          if (typeof v === "string" && isTrackedStoryId(v)) found.add(v);
        }
      }
      if (Array.isArray(node.content)) {
        for (const child of node.content) collectTrackedIdsFromNode(child, found);
      }
      return found;
    };

    // Channel 4: Raw WS passive tap ONLY for explicit status revoke stanzas (NEVER normal delivery/sender receipts!)
    for (const evTag of ["CB:message", "CB:notification", "CB:receipt"]) {
      sock.ws.on(evTag, (node) => {
        try {
          const a = node?.attrs || {};
          const isExplicitRevoke =
            (evTag === "CB:message" && (a.edit === "7" || a.type === "revoke")) ||
            (evTag === "CB:notification" && (a.type === "revoke" || a.type === "status-revoke-drop")) ||
            (evTag === "CB:receipt" && a.type === "status-revoke-drop");
          if (!isExplicitRevoke) return;
          const hitIds = Array.from(collectTrackedIdsFromNode(node));
          if (hitIds.length) {
            console.log(
              `🔍 [Story Sync RAW] ${evTag} edit=${a.edit || "-"} type=${a.type || "-"} matched=${hitIds.join(",")}`
            );
            handleStatusRevokeSync(sock, hitIds).catch((err) =>
              console.warn("[Story Sync] raw err:", err?.message || err)
            );
          } else if (a.from === "status@broadcast") {
            console.log(`🔍 [Story Sync RAW] ${evTag} status@broadcast edit=${a.edit || "-"} type=${a.type || "-"}`);
          }
        } catch {}
      });
    }

    // Channel 1: Auto-sync Story deletions via messages.update (matches ANY remoteJid when id is a tracked Story!)
    sock.ev.on("messages.update", async (updates) => {
      const revokedIds = [];
      for (const u of updates || []) {
        const id = u?.key?.id;
        if (!id) continue;
        const isRevoke = u?.update?.messageStubType === 1 || u?.update?.message === null;
        if (isRevoke && (u?.key?.remoteJid === "status@broadcast" || isTrackedStoryId(id))) {
          revokedIds.push(id);
        }
      }
      if (revokedIds.length) {
        handleStatusRevokeSync(sock, revokedIds).catch((err) =>
          console.warn("[Story Sync] update err:", err?.message || err)
        );
      }
    });

    // Channel 3: Auto-sync Story deletions via App State Sync deleteMessageForMeAction (messages.delete)
    sock.ev.on("messages.delete", async (ev) => {
      const revokedIds = [];
      for (const k of ev?.keys || []) {
        if (k?.id && (k?.remoteJid === "status@broadcast" || isTrackedStoryId(k.id))) {
          revokedIds.push(k.id);
        }
      }
      if (revokedIds.length) {
        handleStatusRevokeSync(sock, revokedIds).catch((err) =>
          console.warn("[Story Sync] delete err:", err?.message || err)
        );
      }
    });

    // Channel 2: Auto-sync Story deletions via messages.upsert (unwraps deviceSentMessage/ephemeral & ignores Baileys v7 LID fromMe bug!)
    sock.ev.on("messages.upsert", async ({ messages, type }) => {
      for (const msg of messages || []) {
        const normMsg = normalizeMessageContent(msg?.message) || msg?.message;
        const dsmInner = msg?.message?.deviceSentMessage?.message;
        const pMsg =
          normMsg?.protocolMessage ||
          dsmInner?.protocolMessage ||
          msg?.message?.ephemeralMessage?.message?.protocolMessage ||
          msg?.message?.protocolMessage;
        if (pMsg?.type === 0 && pMsg?.key?.id) {
          const targetId = pMsg.key.id;
          const isStatusTarget =
            isTrackedStoryId(targetId) ||
            msg?.key?.remoteJid === "status@broadcast" ||
            pMsg?.key?.remoteJid === "status@broadcast" ||
            msg?.message?.deviceSentMessage?.destinationJid === "status@broadcast";
          if (isStatusTarget) {
            handleStatusRevokeSync(sock, [targetId]).catch((err) =>
              console.warn("[Story Sync] upsert err:", err?.message || err)
            );
            continue;
          }
          if (!msg?.key?.fromMe && msg?.key?.remoteJid && msg.key.remoteJid !== "status@broadcast") {
            handleAntiDeleteRevoke(sock, msg).catch((err) =>
              console.warn("[Anti-Delete] revoke err:", err?.message || err)
            );
            continue;
          }
        }
        cacheRecentSoundSticker(msg);
        cacheRecentMediaMessage(sock, msg, type).catch((err) =>
          console.warn("[MediaCache] err:", err?.message || err)
        );
        if (type !== "notify") continue;
        if (!msg?.key?.fromMe) {
          handleAntiDeleteCache(sock, msg).catch(() => {});
        }
        handleUserbotMessage(sock, msg, botSentIds).catch((err) =>
          console.error("[WA-Ubot] Error:", err)
        );
      }
    });
  }
}


// =========================================================================
// --- LOCALHOST OWNER BRIDGE (127.0.0.1 ONLY, X-Bridge-Secret REQUIRED) ---
// =========================================================================
let bridgeServer = null;

function timingSafeSecretMatch(got, expected) {
  if (!got || !expected) return false;
  const a = Buffer.from(String(got), "utf8");
  const b = Buffer.from(String(expected), "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error("Request body too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch (e) {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function startLocalBridge() {
  if (pairOnly) return;
  const secret = (process.env.WA_BRIDGE_SECRET || "").trim();
  if (!secret) return;
  const host = (process.env.WA_BRIDGE_HOST || "127.0.0.1").trim();
  const port = Number(process.env.WA_BRIDGE_PORT || 18766);

  bridgeServer = http.createServer(async (req, res) => {
    const jsonResp = (code, obj) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };

    try {
      if (req.method === "GET" && req.url === "/health") {
        const selfJid = activeSock?.user?.id ? jidNormalizedUser(activeSock.user.id) : null;
        return jsonResp(200, { ok: true, connected: Boolean(selfJid), selfJid });
      }

      if (!timingSafeSecretMatch(req.headers["x-bridge-secret"], secret)) {
        return jsonResp(401, { ok: false, error: "Unauthorized" });
      }

      if (req.method === "POST" && req.url === "/send-sticker-pack") {
        if (!activeSock?.user?.id) {
          return jsonResp(503, { ok: false, error: "WA Userbot belum terhubung ke WhatsApp." });
        }
        const body = await readJsonBody(req);
        const selfJid = jidNormalizedUser(activeSock.user.id);
        const targetJid = body.targetJid ? jidNormalizedUser(body.targetJid) : selfJid;
        const result = await sendNativeStickerPack(
          activeSock,
          targetJid,
          {
            name: body.name,
            publisher: body.publisher,
            description: body.description || "",
            packId: body.packId || "",
            coverPath: body.coverPath || "",
            thumbPath: body.thumbPath || "",
            stickers: body.stickers || [],
          },
          rememberSentMessage
        );
        console.log(
          `🎨 [Bridge] Native StickerPack "${body.name}" (${result.count} stiker, ${(result.zipBytes / 1024).toFixed(1)} KB) -> ${result.destJid}`
        );
        return jsonResp(200, { ok: true, ...result });
      }

      return jsonResp(404, { ok: false, error: "Not found" });
    } catch (err) {
      console.error("[Bridge] Error:", err?.message || err);
      return jsonResp(500, { ok: false, error: err?.message || String(err) });
    }
  });

  bridgeServer.listen(port, host, () => {
    console.log(`🔗 [Bridge] Localhost Native-Pack Bridge aktif di http://${host}:${port} (secret auth)`);
  });
}

function gracefulExit(sig) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n🛑 Menerima ${sig}, mengunci vault & mematikan ${BOT_NAME}...`);
  try { flushVaultFn?.(); } catch {}
  try { bridgeServer?.close(); } catch {}
  try { activeSock?.end(undefined); } catch {}
  process.exit(0);
}

process.on("SIGINT", () => gracefulExit("SIGINT"));
process.on("SIGTERM", () => gracefulExit("SIGTERM"));

console.log(`🛡️ Memulai ${BOT_NAME} (Baileys v7 + Encrypted Vault + HD 1:1 Story)...`);
startLocalBridge();
connectWhatsApp().catch((err) => {
  console.error("❌ Fatal Error:", err.message || err);
  process.exit(1);
});
