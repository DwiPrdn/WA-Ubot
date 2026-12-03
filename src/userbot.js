import dotenv from "dotenv";
import fs from "fs";
import path from "path";
import os from "os";
import { execFile } from "child_process";
import { promisify } from "util";
import { downloadMediaMessage, jidNormalizedUser } from "@whiskeysockets/baileys";
import { LOCKED_BASE_DIR, getVaultStatus } from "./vault.js";
import {
  fmtBytes,
  probeMedia,
  prepareHdStoryVideos,
  prepareHdStoryImage,
  publishHdStory,
  revokeHdStory,
  STORY_MAX_SLIDE_SEC,
} from "./storyHd.js";
import {
  getSoundStickerMeta,
  resolveSoundStickerTarget,
  downloadSoundStickerAudio,
  extractSoundStickerOgg,
  sendSoundSticker,
  parseSoundRangeArgs,
  formatSecMMSS,
} from "./soundSticker.js";

const execFileAsync = promisify(execFile);

const DATA_DIR = path.join(LOCKED_BASE_DIR, "data");
const TMP_DIR = path.join(LOCKED_BASE_DIR, "tmp");
fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
fs.mkdirSync(TMP_DIR, { recursive: true, mode: 0o700 });

const START_TIME = Date.now();
const TEMP_MUTE = new Map();
const AFK_COOLDOWN = new Map();

// Interactive multi-media Story picker, SWM 10-song picker, SWM Music Preview & Sound Sticker Mix sessions
const STORY_PICKER_SESSIONS = new Map(); // botMsgId -> { chatJid, workDir, items, sourceLabel, defaultCaption, createdAt }
const SWM_PICKER_SESSIONS = new Map(); // botMsgId -> { chatJid, mediaPath, mediaKind, workDir, query, results, opts, storyCaption, createdAt }
const SWM_PREVIEW_SESSIONS = new Map(); // audioMsgId & confirmMsgId -> { msgIds, chatJid, mediaPath, mediaKind, audioPath, coverPath, musicTitle, musicArtist, musicDuration, opts, storyCaption, workDir, pickerQuery, pickerResults, createdAt }
const SWM_RENDER_SESSIONS = new Map(); // previewVideoMsgId -> { msgId, chatJid, mediaPath, mediaKind, audioPath, coverPath, lyricsJsonPath, musicTitle, musicArtist, musicDuration, opts, storyCaption, workDir, pickerQuery, pickerResults, rendered, createdAt }
const SOUND_MIX_SESSIONS = new Map(); // botMsgId -> { chatJid, need, visualPath, visualKind, visualStart, visualDur, audioPath, audioStart, audioDur, packName, author, workDir, createdAt }
const PICKER_TTL_MS = 15 * 60 * 1000;
const SOUND_MIX_TTL_MS = 10 * 60 * 1000;

function deleteSwmPreviewSession(sess, { removeWorkDir = false } = {}) {
  if (!sess) return;
  for (const k of sess.msgIds || []) {
    SWM_PREVIEW_SESSIONS.delete(k);
  }
  if (removeWorkDir && sess.workDir) {
    fs.rmSync(sess.workDir, { recursive: true, force: true });
  }
}

function deleteSwmRenderSession(sess, { removeWorkDir = false } = {}) {
  if (!sess) return;
  if (sess.msgId) {
    SWM_RENDER_SESSIONS.delete(sess.msgId);
  }
  if (removeWorkDir && sess.workDir) {
    fs.rmSync(sess.workDir, { recursive: true, force: true });
  }
}

setInterval(() => {
  const now = Date.now();
  for (const [id, sess] of STORY_PICKER_SESSIONS.entries()) {
    if (now - sess.createdAt > PICKER_TTL_MS) {
      STORY_PICKER_SESSIONS.delete(id);
      if (sess.workDir) fs.rmSync(sess.workDir, { recursive: true, force: true });
    }
  }
  for (const [id, sess] of SWM_PICKER_SESSIONS.entries()) {
    if (now - sess.createdAt > PICKER_TTL_MS) {
      SWM_PICKER_SESSIONS.delete(id);
      if (sess.workDir) fs.rmSync(sess.workDir, { recursive: true, force: true });
    }
  }
  for (const [, sess] of SWM_PREVIEW_SESSIONS.entries()) {
    if (now - sess.createdAt > PICKER_TTL_MS) {
      deleteSwmPreviewSession(sess, { removeWorkDir: true });
    }
  }
  for (const [, sess] of SWM_RENDER_SESSIONS.entries()) {
    if (now - sess.createdAt > PICKER_TTL_MS) {
      deleteSwmRenderSession(sess, { removeWorkDir: true });
    }
  }
  for (const [id, sess] of SOUND_MIX_SESSIONS.entries()) {
    if (now - sess.createdAt > SOUND_MIX_TTL_MS) {
      SOUND_MIX_SESSIONS.delete(id);
      if (sess.workDir) fs.rmSync(sess.workDir, { recursive: true, force: true });
    }
  }
}, 2 * 60 * 1000).unref();

function loadJson(name, fallback) {
  const p = path.join(DATA_DIR, name);
  try {
    if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    // ignore
  }
  return structuredClone(fallback);
}

function saveJson(name, val) {
  const p = path.join(DATA_DIR, name);
  const tmp = `${p}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(val, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, p);
}

dotenv.config({ path: path.join(LOCKED_BASE_DIR, ".env") });

export function getTier() {
  const raw = (process.env.UBOT_TIER || "lite").trim().toLowerCase();
  return ["lite", "full", "owner"].includes(raw) ? raw : "lite";
}
export const UBOT_TIER = getTier();
function isFullTier() {
  const t = getTier();
  return t === "full" || t === "owner";
}
function isOwnerTier() {
  return getTier() === "owner";
}
function tierLockedMsg(featureName) {
  const adminContact = (process.env.UBOT_ADMIN_CONTACT || "").trim();
  const contactHint = adminContact
    ? ` Hubungi admin (${adminContact}) untuk upgrade instan tanpa pairing ulang.`
    : " Ketik `/ubot` di bot utama untuk upgrade instan tanpa pairing ulang.";
  return `🔒 *${featureName}* khusus paket *FULL*.\n• Paket aktif kamu: \`${getTier().toUpperCase()}\`${contactHint}`;
}

const cfg = loadJson("config.json", {
  afk: null, // { reason, since }
  afkCooldownSec: 15,
  pmguard: false,
  maxPmWarns: 5,
  aiStyle: "",
  storyMode: "sync", // "sync" | "all" | "except" | "custom"
  storyModeExplicit: false,
  storyCustomList: [],
  storyExceptList: [],
  phoneStatusPrivacy: null, // { mode: "CONTACTS"|"DENY_LIST"|"ALLOW_LIST"|"CLOSE_FRIENDS", jids: [], rawCount: 0, inferredDefault: bool, syncedAt: ms }
  swmLyrics: false,
  swmLyricStyle: "classic", // "classic" | "kinetic" | "typewriter" | "scroll"
  antidel: false,
});
// Auto-upgrade legacy default "all" -> "sync" (phone Status Privacy) unless user explicitly chose a mode
if (!cfg.storyModeExplicit && (!cfg.storyMode || cfg.storyMode === "all")) {
  cfg.storyMode = "sync";
  saveJson("config.json", cfg);
}
if (!Array.isArray(cfg.storyExceptList)) cfg.storyExceptList = [];
if (!cfg.swmLyricStyle) cfg.swmLyricStyle = "classic";
const VALID_PN_JID_RE = /^[1-9]\d{7,14}@s\.whatsapp\.net$/;
const pmWhitelist = new Set(loadJson("pm_whitelist.json", []));
const spamTracker = loadJson("spam_tracker.json", {});
const _loadedContacts = loadJson("contacts.json", []);
const syncedContacts = new Set(
  (Array.isArray(_loadedContacts) ? _loadedContacts : [])
    .map((j) => (typeof j === "string" ? jidNormalizedUser(j) : ""))
    .filter((j) => VALID_PN_JID_RE.test(j))
);
if (Array.isArray(_loadedContacts) && syncedContacts.size !== _loadedContacts.length) {
  saveJson("contacts.json", Array.from(syncedContacts));
}
const STORY_TTL_MS = 24 * 60 * 60 * 1000;
let recentStories = loadJson("recent_stories.json", []);
const selfRevokedStoryIds = new Set();

function pruneRecentStories() {
  const now = Date.now();
  const before = recentStories.length;
  recentStories = (recentStories || [])
    .filter((s) => s && Array.isArray(s.keys) && s.keys.length > 0 && now - (s.createdAt || 0) < STORY_TTL_MS)
    .slice(-40);
  if (recentStories.length !== before) saveJson("recent_stories.json", recentStories);
}
pruneRecentStories();

function recordPublishedStory({ keys = [], recipients = [], summaryMsgId = "", caption = "", label = "" }) {
  const cleanKeys = keys
    .filter((k) => k?.id)
    .map((k) => ({
      remoteJid: "status@broadcast",
      fromMe: true,
      id: k.id,
      participant: k.participant || undefined,
    }));
  if (!cleanKeys.length) return;
  pruneRecentStories();
  recentStories.push({
    id: cleanKeys[0].id,
    keys: cleanKeys,
    recipients: Array.from(new Set(recipients.filter((j) => typeof j === "string" && j.endsWith("@s.whatsapp.net")))),
    summaryMsgId: summaryMsgId || "",
    caption: String(caption || "").slice(0, 80),
    label: String(label || "").slice(0, 80),
    createdAt: Date.now(),
  });
  saveJson("recent_stories.json", recentStories);
}

export function isTrackedStoryId(id) {
  if (!id || typeof id !== "string" || selfRevokedStoryIds.has(id)) return false;
  pruneRecentStories();
  return recentStories.some((s) => Array.isArray(s.keys) && s.keys.some((k) => k?.id === id));
}

/**
 * Dual PN + LID Status revoke so BOTH PN-keyed and LID-native WhatsApp 2026
 * recipient phones reliably remove the Story (without touching storyHd.js!).
 */
async function revokeStoryEverywhere(sock, keys = [], recipients = []) {
  const r = await revokeHdStory(sock, keys, recipients);
  const selfLid = sock.user?.lid ? jidNormalizedUser(sock.user.lid) : "";
  if (selfLid && selfLid.endsWith("@lid") && Array.isArray(keys) && keys.length) {
    const selfJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : "";
    const aud = new Set();
    if (selfJid && VALID_PN_JID_RE.test(selfJid)) aud.add(selfJid);
    for (const j of recipients || []) {
      if (typeof j === "string") {
        const norm = jidNormalizedUser(j);
        if (VALID_PN_JID_RE.test(norm)) aud.add(norm);
      }
    }
    const cleanRecs = Array.from(aud);
    for (const k of keys) {
      if (!k?.id) continue;
      try {
        await new Promise((res) => setTimeout(res, 250));
        await sock.sendMessage(
          "status@broadcast",
          {
            delete: {
              remoteJid: "status@broadcast",
              fromMe: true,
              id: k.id,
              participant: selfLid,
            },
          },
          { broadcast: true, statusJidList: cleanRecs }
        );
      } catch (err) {
        console.warn(`[Story Revoke LID] ${k.id}:`, err?.message || err);
      }
    }
  }
  return r;
}

/**
 * Auto-sync when user deletes a ubot-uploaded Story from primary phone:
 * Mirrors the REVOKE (both PN & LID participant keys) from this companion device
 * across the exact original statusJidList so recipients & other accounts also remove it.
 */
export async function handleStatusRevokeSync(sock, revokedIds = []) {
  pruneRecentStories();
  if (!revokedIds.length || !recentStories.length) return;
  let changed = false;

  for (const rid of revokedIds) {
    if (!rid || selfRevokedStoryIds.has(rid)) continue;
    const entry = recentStories.find((s) => s.keys.some((k) => k.id === rid));
    if (!entry) continue;

    selfRevokedStoryIds.add(rid);
    if (selfRevokedStoryIds.size > 300) {
      const first = selfRevokedStoryIds.values().next().value;
      if (first) selfRevokedStoryIds.delete(first);
    }

    const targetKey = entry.keys.find((k) => k.id === rid);
    try {
      const r = await revokeStoryEverywhere(sock, [targetKey], entry.recipients);
      console.log(
        `🗑️ [Story Sync] Hapus SW dari HP (${rid}) -> auto-revoke (PN+LID) ke ${r.recipientsCount} kontak selesai!`
      );
    } catch (err) {
      console.warn(`[Story Sync] Gagal auto-revoke ${rid}:`, err?.message || err);
    }

    entry.keys = entry.keys.filter((k) => k.id !== rid);
    changed = true;
  }

  if (changed) {
    recentStories = recentStories.filter((s) => s.keys.length > 0);
    saveJson("recent_stories.json", recentStories);
  }
}

// =========================================================================
// --- ANTI-DELETE CACHE & REVOKE FORWARDER (OPT-IN, FULL/OWNER ONLY) ---
// =========================================================================
const ANTI_DEL_CACHE = new Map(); // msgId -> { jid, senderJid, senderNum, pushName, isGroup, text, mediaKind, mediaBuf, mediaMime, fileName, ts }
const ANTI_DEL_MAX_ITEMS = 300;
const ANTI_DEL_MAX_MEDIA_ITEMS = 30;
const ANTI_DEL_MAX_MEDIA_BYTES = 8 * 1024 * 1024;
const ANTI_DEL_TTL_MS = 20 * 60 * 1000;

setInterval(() => {
  const now = Date.now();
  for (const [id, entry] of ANTI_DEL_CACHE.entries()) {
    if (now - entry.ts > ANTI_DEL_TTL_MS) ANTI_DEL_CACHE.delete(id);
  }
}, 5 * 60 * 1000).unref();

function _extractMediaByteLen(rawMsg) {
  const m = unwrap(rawMsg);
  const node = m.imageMessage || m.videoMessage || m.audioMessage || m.stickerMessage || m.documentMessage;
  if (!node) return 0;
  const fl = node.fileLength;
  if (typeof fl === "number") return fl;
  if (fl && typeof fl.toNumber === "function") return fl.toNumber();
  return Number(fl || 0);
}

export async function handleAntiDeleteCache(sock, msg) {
  if (!isFullTier() || !cfg.antidel) return;
  const id = msg?.key?.id;
  const jid = msg?.key?.remoteJid;
  if (!id || !jid || msg.key.fromMe || jid === "status@broadcast" || jid.endsWith("@newsletter")) return;
  if (msg?.message?.protocolMessage) return;

  const isGroup = jid.endsWith("@g.us");
  const senderJid = isGroup ? msg.key.participant || jid : jid;
  const senderNum = jidToNum(msg.key.participantPn || msg.key.senderPn || senderJid);
  const text = getText(msg.message);
  const desc = describeMedia(msg.message);
  if (!text && !desc) return;

  let mediaBuf = null;
  let soundAudioBuf = null;
  let soundEmoji = "";
  let soundSeconds = 0;
  if (desc) {
    const fLen = _extractMediaByteLen(msg.message);
    if (fLen <= ANTI_DEL_MAX_MEDIA_BYTES) {
      // Count existing media buffers in cache to bound RAM strictly
      let mediaCount = 0;
      for (const e of ANTI_DEL_CACHE.values()) {
        if (e.mediaBuf) mediaCount++;
      }
      if (mediaCount >= ANTI_DEL_MAX_MEDIA_ITEMS) {
        for (const e of ANTI_DEL_CACHE.values()) {
          if (e.mediaBuf) {
            e.mediaBuf = null;
            e.soundAudioBuf = null;
            break;
          }
        }
      }
      try {
        const buf = await downloadMediaMessage(msg, "buffer", {}, {
          logger: sock.logger,
          reuploadRequest: sock.updateMediaMessage,
        });
        if (buf && buf.length > 0 && buf.length <= ANTI_DEL_MAX_MEDIA_BYTES) {
          mediaBuf = buf;
        }
        if (desc.kind === "sticker") {
          const sMeta = getSoundStickerMeta(msg.message);
          if (sMeta) {
            const aBuf = await downloadSoundStickerAudio(sock, { key: msg.key, ...sMeta }).catch(() => null);
            if (aBuf && aBuf.length > 0 && aBuf.length <= 960 * 1024) {
              soundAudioBuf = aBuf;
              soundEmoji = sMeta.emoji || "🎵";
              soundSeconds = sMeta.seconds || 3;
            }
          }
        }
      } catch {
        // ignore media download hiccup; text/caption still preserved
      }
    }
  }

  ANTI_DEL_CACHE.set(id, {
    jid,
    senderJid,
    senderNum,
    pushName: msg.pushName || "",
    isGroup,
    text,
    mediaKind: desc?.kind || "",
    mediaMime: desc?.mime || "",
    fileName: desc?.fileName || "file",
    mediaBuf,
    soundAudioBuf,
    soundEmoji,
    soundSeconds,
    ts: Date.now(),
  });

  if (ANTI_DEL_CACHE.size > ANTI_DEL_MAX_ITEMS) {
    const oldest = ANTI_DEL_CACHE.keys().next().value;
    if (oldest) ANTI_DEL_CACHE.delete(oldest);
  }
}

export async function handleAntiDeleteRevoke(sock, msg) {
  if (!isFullTier() || !cfg.antidel) return;
  const revokedId = (msg?.message?.ephemeralMessage?.message?.protocolMessage || msg?.message?.protocolMessage)?.key?.id;
  if (!revokedId || !ANTI_DEL_CACHE.has(revokedId)) return;

  const entry = ANTI_DEL_CACHE.get(revokedId);
  ANTI_DEL_CACHE.delete(revokedId);

  const selfJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : "";
  if (!selfJid) return;

  let chatLabel = entry.isGroup ? `Grup (\`${entry.jid}\`)` : "Chat Pribadi";
  if (entry.isGroup) {
    try {
      const gm = await sock.groupMetadata(entry.jid);
      if (gm?.subject) chatLabel = `Grup *${gm.subject}*`;
    } catch {
      // ignore
    }
  }

  const who = entry.pushName
    ? `${entry.pushName} (+${entry.senderNum || "?"})`
    : `+${entry.senderNum || "?"}`;
  const header =
    `🕵️ *Anti-Delete Terdeteksi!*\n` +
    `• *Pengirim:* ${who}\n` +
    `• *Lokasi:* ${chatLabel}` +
    (entry.text ? `\n\n💬 *Isi Pesan:*\n${entry.text}` : "");

  if (entry.mediaBuf) {
    if (entry.mediaKind === "image") {
      await sock.sendMessage(selfJid, { image: entry.mediaBuf, caption: header });
      return;
    }
    if (entry.mediaKind === "video") {
      await sock.sendMessage(selfJid, { video: entry.mediaBuf, mimetype: "video/mp4", caption: header });
      return;
    }
    if (entry.mediaKind === "audio") {
      await sock.sendMessage(selfJid, { text: header });
      await sock.sendMessage(selfJid, { audio: entry.mediaBuf, mimetype: entry.mediaMime || "audio/ogg", ptt: true });
      return;
    }
    if (entry.mediaKind === "sticker") {
      await sock.sendMessage(selfJid, { text: header });
      if (entry.soundAudioBuf) {
        await sendSoundSticker(sock, selfJid, entry.mediaBuf, entry.soundAudioBuf, {
          emoji: entry.soundEmoji || "🎵",
          seconds: entry.soundSeconds || 3,
        });
      } else {
        await sock.sendMessage(selfJid, { sticker: entry.mediaBuf });
      }
      return;
    }
    await sock.sendMessage(selfJid, {
      document: entry.mediaBuf,
      mimetype: entry.mediaMime || "application/octet-stream",
      fileName: entry.fileName || "deleted_file",
      caption: header,
    });
    return;
  }

  await sock.sendMessage(selfJid, { text: header });
}

export function addSyncedContacts(jids = []) {
  let added = 0;
  for (const raw of jids) {
    if (!raw || typeof raw !== "string") continue;
    const norm = jidNormalizedUser(raw);
    if (VALID_PN_JID_RE.test(norm) && !syncedContacts.has(norm)) {
      syncedContacts.add(norm);
      added++;
    }
  }
  if (added > 0) saveJson("contacts.json", Array.from(syncedContacts));
}

export function getPhoneStatusPrivacy() {
  return cfg.phoneStatusPrivacy || null;
}

export function updatePhoneStatusPrivacy({ mode = "CONTACTS", jids = [], rawCount = 0, inferredDefault = false } = {}) {
  const cleanJids = [];
  const seen = new Set();
  for (const raw of jids || []) {
    if (!raw || typeof raw !== "string") continue;
    const norm = jidNormalizedUser(raw);
    if (VALID_PN_JID_RE.test(norm) && !seen.has(norm)) {
      seen.add(norm);
      cleanJids.push(norm);
    }
  }
  const upperMode = ["ALLOW_LIST", "DENY_LIST", "CONTACTS", "CLOSE_FRIENDS"].includes(String(mode).toUpperCase())
    ? String(mode).toUpperCase()
    : "CONTACTS";
  cfg.phoneStatusPrivacy = {
    mode: upperMode,
    jids: cleanJids,
    rawCount: Number(rawCount || cleanJids.length),
    inferredDefault: Boolean(inferredDefault),
    syncedAt: Date.now(),
  };
  saveJson("config.json", cfg);
  return cfg.phoneStatusPrivacy;
}

function formatPhonePrivacyModeIndo(p) {
  if (!p) return "Belum tersinkron (default: Kontak saya)";
  const n = (p.jids || []).length;
  if (p.mode === "DENY_LIST") return `Kontak saya kecuali ${n} orang`;
  if (p.mode === "ALLOW_LIST") return `Hanya bagikan dengan ${n} orang`;
  if (p.mode === "CLOSE_FRIENDS") return `Teman Dekat (${n} orang)`;
  return p.inferredDefault ? "Kontak saya (default HP)" : "Kontak saya";
}

function formatStoryPrivacyBadge() {
  return `🔄 Sinkron HP: ${formatPhonePrivacyModeIndo(cfg.phoneStatusPrivacy)}`;
}

async function ensureFreshStoryPrivacy(sock) {
  if (typeof sock?._quickRefreshPhonePrivacy === "function") {
    await sock._quickRefreshPhonePrivacy().catch(() => {});
  }
}

function getStoryRecipients(selfJid) {
  const selfNorm = selfJid ? jidNormalizedUser(selfJid) : "";
  let rawList = [];

  if (cfg.phoneStatusPrivacy) {
    const p = cfg.phoneStatusPrivacy;
    if (p.mode === "ALLOW_LIST" || p.mode === "CLOSE_FRIENDS") {
      rawList = [selfNorm, ...(p.jids || [])];
    } else if (p.mode === "DENY_LIST") {
      const denySet = new Set((p.jids || []).map((j) => jidNormalizedUser(j)));
      rawList = [selfNorm, ...Array.from(syncedContacts).filter((j) => !denySet.has(jidNormalizedUser(j)))];
    } else {
      rawList = [selfNorm, ...Array.from(syncedContacts)];
    }
  } else {
    rawList = [selfNorm, ...Array.from(syncedContacts)];
  }

  const valid = [];
  const seen = new Set();
  for (const j of rawList) {
    if (!j || typeof j !== "string") continue;
    const norm = jidNormalizedUser(j);
    if (VALID_PN_JID_RE.test(norm) && !seen.has(norm)) {
      seen.add(norm);
      valid.push(norm);
    }
  }
  return valid;
}

const LYRIC_STYLE_MAP = {
  "1": "classic",
  classic: "classic",
  apple: "classic",
  fade: "classic",
  default: "classic",
  "2": "kinetic",
  kinetic: "kinetic",
  bold: "kinetic",
  pop: "kinetic",
  caps: "kinetic",
  "3": "typewriter",
  typewriter: "typewriter",
  ketik: "typewriter",
  type: "typewriter",
  terminal: "typewriter",
  "4": "scroll",
  scroll: "scroll",
  roll: "scroll",
  carousel: "scroll",
  slide: "scroll",
};

const LYRIC_STYLE_LABELS = {
  classic: "1: Classic (Fade 3 Baris)",
  kinetic: "2: Kinetic (Bold Pop Kata)",
  typewriter: "3: Typewriter (Ketik + Kursor)",
  scroll: "4: Scroll (Carousel Naik)",
};

function normalizeLyricStyle(raw) {
  return LYRIC_STYLE_MAP[String(raw || "").trim().toLowerCase()] || null;
}

function getEffectiveLyricStyle(raw) {
  return normalizeLyricStyle(raw) || normalizeLyricStyle(cfg.swmLyricStyle) || "classic";
}

function formatLyricStyleShort(style) {
  const k = getEffectiveLyricStyle(style);
  return LYRIC_STYLE_LABELS[k] || LYRIC_STYLE_LABELS.classic;
}

function cleanDigits(raw) {
  let d = String(raw || "").replace(/\D+/g, "");
  if (d.startsWith("0")) d = "62" + d.slice(1);
  return d;
}

function jidToNum(jid) {
  return String(jid || "").split("@")[0].split(":")[0].replace(/\D+/g, "");
}

function fmtDur(sec) {
  const d = Math.max(0, Math.floor(sec));
  if (d < 60) return `${d} detik`;
  const m = Math.floor(d / 60);
  if (m < 60) return `${m} menit`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  if (h < 24) return `${h} jam ${rm} menit`;
  return `${Math.floor(h / 24)} hari ${h % 24} jam`;
}

/**
 * Parse flexible media picker replies like:
 * "1", "2 Caption keren", "1-3", "1, 3, 5 Liburan!", "1 and 4", "all", "all My Caption"
 * Returns { indices: number[], captionOverride: string }
 */
function parsePickerSelection(rawText, maxLen) {
  const trimmed = String(rawText || "").trim();
  if (!trimmed || maxLen <= 0) return { indices: [], captionOverride: "" };

  const allMatch = trimmed.match(/^(?:all|semua|\*)(?:\s+([\s\S]*))?$/i);
  if (allMatch) {
    return {
      indices: Array.from({ length: maxLen }, (_, i) => i),
      captionOverride: (allMatch[1] || "").trim(),
    };
  }

  // Consume leading selection expression (digits, ranges, commas, "and"/"dan")
  const selMatch = trimmed.match(
    /^(\d+(?:\s*[-~:]\s*\d+)?(?:\s*(?:,|&|\+|;|\band\b|\bdan\b|\bsama\b)\s*\d+(?:\s*[-~:]\s*\d+)?)*)(?:\s+([\s\S]*))?$/i
  );
  if (!selMatch) return { indices: [], captionOverride: "" };

  const expr = selMatch[1]
    .replace(/\b(and|dan|sama)\b/gi, ",")
    .replace(/[&+;\s]+/g, ",")
    .replace(/,+/g, ",")
    .replace(/^,|,$/g, "");
  const captionOverride = (selMatch[2] || "").trim();

  const picked = new Set();
  for (const part of expr.split(",")) {
    if (!part) continue;
    const rm = part.match(/^(\d+)[-~:](\d+)$/);
    if (rm) {
      let a = parseInt(rm[1], 10);
      let b = parseInt(rm[2], 10);
      if (a > b) [a, b] = [b, a];
      for (let i = Math.max(1, a); i <= Math.min(maxLen, b); i++) picked.add(i - 1);
      continue;
    }
    if (/^\d+$/.test(part)) {
      const n = parseInt(part, 10);
      if (n >= 1 && n <= maxLen) picked.add(n - 1);
    }
  }
  return { indices: Array.from(picked).sort((a, b) => a - b), captionOverride };
}

function unwrap(rawMsg) {
  let m = rawMsg;
  for (let i = 0; i < 4 && m; i++) {
    if (m.ephemeralMessage?.message) m = m.ephemeralMessage.message;
    else if (m.deviceSentMessage?.message) m = m.deviceSentMessage.message;
    else if (m.viewOnceMessage?.message) m = m.viewOnceMessage.message;
    else if (m.viewOnceMessageV2?.message) m = m.viewOnceMessageV2.message;
    else if (m.viewOnceMessageV2Extension?.message) m = m.viewOnceMessageV2Extension.message;
    else if (m.documentWithCaptionMessage?.message) m = m.documentWithCaptionMessage.message;
    else break;
  }
  return m || {};
}

function getText(rawMsg) {
  const m = unwrap(rawMsg);
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    ""
  ).trim();
}

function getCtx(rawMsg) {
  const m = unwrap(rawMsg);
  return (
    m.extendedTextMessage?.contextInfo ||
    m.imageMessage?.contextInfo ||
    m.videoMessage?.contextInfo ||
    m.audioMessage?.contextInfo ||
    m.documentMessage?.contextInfo ||
    m.stickerMessage?.contextInfo ||
    null
  );
}

function describeMedia(rawMsg) {
  const m = unwrap(rawMsg);
  if (m.videoMessage) return { kind: "video", mime: m.videoMessage.mimetype || "video/mp4", fileName: "video.mp4" };
  if (m.imageMessage) return { kind: "image", mime: m.imageMessage.mimetype || "image/jpeg", fileName: "image.jpg" };
  if (m.stickerMessage) return { kind: "sticker", mime: m.stickerMessage.mimetype || "image/webp", fileName: "sticker.webp" };
  if (m.audioMessage) return { kind: "audio", mime: m.audioMessage.mimetype || "audio/ogg", fileName: "audio.ogg" };
  if (m.documentMessage) {
    const mime = (m.documentMessage.mimetype || "application/octet-stream").toLowerCase();
    const fn = m.documentMessage.fileName || "file.bin";
    let kind = "document";
    if (mime.startsWith("video/") || /\.(mp4|mov|mkv|webm|m4v|avi|gif)$/i.test(fn)) kind = "video";
    else if (mime.startsWith("image/") || /\.(jpg|jpeg|png|webp|heic)$/i.test(fn)) kind = "image";
    else if (mime.startsWith("audio/") || /\.(mp3|ogg|opus|m4a|wav|aac|flac)$/i.test(fn)) kind = "audio";
    return { kind, isDocument: true, mime, fileName: fn };
  }
  return null;
}

// Lightweight metadata-only cache (0 bytes media download) so replies never fail on stripped quotes
const RECENT_MEDIA_CACHE = new Map(); // msgId -> { msg, desc, caption, ts }
const RECENT_MEDIA_MAX = 300;
const MEDIA_CACHE_TTL_MS = 2 * 60 * 60 * 1000;

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of RECENT_MEDIA_CACHE.entries()) {
    if (now - v.ts > MEDIA_CACHE_TTL_MS) RECENT_MEDIA_CACHE.delete(k);
  }
}, 10 * 60 * 1000).unref();

export async function cacheRecentMediaMessage(_sock, msg) {
  const id = msg?.key?.id;
  const jid = msg?.key?.remoteJid;
  if (!id || !jid || !msg?.message || jid === "status@broadcast" || jid.endsWith("@newsletter")) return;
  if (msg.message.protocolMessage) return;

  const desc = describeMedia(msg.message);
  if (!desc) return;
  const uMsg = unwrap(msg.message);
  const node = uMsg.imageMessage || uMsg.videoMessage || uMsg.audioMessage || uMsg.documentMessage || uMsg.stickerMessage || {};
  if (!RECENT_MEDIA_CACHE.has(id) || node.url || node.directPath) {
    RECENT_MEDIA_CACHE.set(id, { msg: { key: msg.key, message: uMsg }, desc, caption: getText(msg.message), ts: Date.now() });
    if (RECENT_MEDIA_CACHE.size > RECENT_MEDIA_MAX) {
      const oldest = RECENT_MEDIA_CACHE.keys().next().value;
      if (oldest) RECENT_MEDIA_CACHE.delete(oldest);
    }
  }
}

async function downloadMediaFromSelfOrReply(
  sock,
  msg,
  workDir,
  { allowSelf = true, allowQuoted = true, namePrefix = "" } = {}
) {
  let target = null;
  let desc = allowSelf ? describeMedia(msg.message) : null;
  let cachedCaption = "";

  if (desc) {
    target = { key: msg.key, message: unwrap(msg.message) };
  } else if (allowQuoted) {
    const ctx = getCtx(msg.message);
    const stanzaId = ctx?.stanzaId || "";

    // 1. Hit from recent media metadata cache (preserves real url/directPath/mediaKey!)
    if (stanzaId && RECENT_MEDIA_CACHE.has(stanzaId)) {
      const rec = RECENT_MEDIA_CACHE.get(stanzaId);
      target = rec.msg;
      desc = rec.desc;
      cachedCaption = rec.caption || "";
    } else if (ctx?.quotedMessage) {
      // 3. Fallback to quotedMessage itself
      desc = describeMedia(ctx.quotedMessage);
      if (desc) {
        target = {
          key: {
            remoteJid: msg.key.remoteJid,
            id: stanzaId,
            participant: ctx.participant,
            fromMe: false,
          },
          message: unwrap(ctx.quotedMessage),
        };
      }
    }
  }
  if (!target || !desc) return null;

  let buf = null;
  let lastErr = null;
  for (let i = 1; i <= 2; i++) {
    try {
      buf = await downloadMediaMessage(target, "buffer", {}, {
        logger: sock.logger,
        reuploadRequest: sock.updateMediaMessage,
      });
      if (buf && buf.length) break;
    } catch (err) {
      lastErr = err;
      if (i < 2 && /\b(500|502|503|504|timeout|ECONNRESET)\b/i.test(String(err?.message || ""))) {
        await new Promise((r) => setTimeout(r, 1500));
        continue;
      }
      throw err;
    }
  }
  if (!buf || !buf.length) {
    if (lastErr) throw lastErr;
    return null;
  }

  const safeName = `${namePrefix}${path.basename(desc.fileName).replace(/[^\w.\-() ]+/g, "_").slice(0, 80)}`;
  const outPath = path.join(workDir, safeName);
  fs.writeFileSync(outPath, buf);
  return { filePath: outPath, cachedCaption, ...desc };
}

// =========================================================================
// --- INTEGRATED 13-PLATFORM NATIVE SCRAPER FOR STORY HD 1:1 ---
// =========================================================================

const SCRAPER_URL_RE =
  /https?:\/\/(?:[\w-]+\.)?(?:tiktok\.com|vm\.tiktok\.com|vt\.tiktok\.com|instagram\.com|instagr\.am|ig\.me|ddinstagram\.com|youtube\.com|youtu\.be|x\.com|twitter\.com|threads\.net|threads\.com|reddit\.com|redd\.it|pinterest\.com|pin\.it|bsky\.app|facebook\.com|fb\.watch|capcut\.com|capcutshare\.com|soundcloud\.com|snd\.sc|spotify\.com|spotify\.link|spoti\.fi|pixiv\.net|pximg\.net)\/[^\s<>()]+/i;

const STORY_RES_RE = /^\s*(4k|2160p?|1440p?|1080p?|720p?|480p?|360p?)\b\s*/i;

async function callSharedScraperWorker(url, resolution = "1080") {
  const host = (process.env.WORKER_HOST || "127.0.0.1").trim();
  const port = (process.env.WORKER_PORT || "18765").trim();
  const secret = (process.env.WORKER_SECRET || "").trim();
  const base = `http://${host}:${port}`;
  const headers = { "Content-Type": "application/json" };
  if (secret) headers["X-Worker-Secret"] = secret;

  const res = await fetch(`${base}/download`, {
    method: "POST",
    headers,
    body: JSON.stringify({ url, resolution }),
    signal: AbortSignal.timeout(240000),
  });
  const data = await res.json();
  return { base, headers, data };
}

async function cleanupSharedWorker(base, headers, jobDir) {
  if (!jobDir) return;
  try {
    await fetch(`${base}/cleanup`, {
      method: "POST",
      headers,
      body: JSON.stringify({ paths: [jobDir] }),
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    // ignore
  }
}

async function downloadUrlForStory(url, workDir, resolution = "1080") {
  const low = url.toLowerCase();

  // 1. Direct media URL (.mp4/.mov/.mkv/.jpg/.png/.webp)
  if (/\.(mp4|mov|mkv|jpg|jpeg|png|webp)(\?|$)/i.test(low)) {
    const res = await fetch(url, { signal: AbortSignal.timeout(90000) });
    if (!res.ok) throw new Error(`Download HTTP ${res.status}`);
    const ext = (low.match(/\.(mp4|mov|mkv|jpg|jpeg|png|webp)/i) || [".mp4"])[0];
    const out = path.join(workDir, `dl_url${ext}`);
    fs.writeFileSync(out, Buffer.from(await res.arrayBuffer()));
    return {
      items: [{ filePath: out, kind: /\.(jpg|jpeg|png|webp)$/i.test(ext) ? "image" : "video" }],
      sourceLabel: "Direct HD URL",
    };
  }

  // 2. Integrated 13-platform native scraper engine (shared with plendes-wa + unified cookies!)
  if (SCRAPER_URL_RE.test(url)) {
    let workerCall = null;
    try {
      workerCall = await callSharedScraperWorker(url, resolution);
    } catch (err) {
      console.warn("[WA-Ubot] Shared scraper engine unreachable, fallback yt-dlp:", err.message);
    }

    if (workerCall) {
      const { base, headers, data } = workerCall;
      try {
        if (!data?.success) {
          throw new Error(data?.error || "Scraper gagal mengunduh tautan.");
        }
        const rawFiles = (data.data?.files || []).filter((f) => f && fs.existsSync(f));
        if (!rawFiles.length) {
          throw new Error("Media tidak ditemukan pada tautan tersebut.");
        }

        const items = [];
        for (let i = 0; i < Math.min(rawFiles.length, 20); i++) {
          const src = rawFiles[i];
          const ext = path.extname(src).toLowerCase();
          const isVid = /\.(mp4|mov|mkv|webm)$/i.test(ext);
          const isImg = /\.(jpg|jpeg|png|webp)$/i.test(ext);
          if (!isVid && !isImg) continue;
          const dst = path.join(workDir, `scraped_${i}${ext}`);
          fs.copyFileSync(src, dst);
          items.push({ filePath: dst, kind: isVid ? "video" : "image" });
        }

        if (!items.length) {
          throw new Error("Tautan hanya menghasilkan audio/file non-visual yang tidak bisa dijadikan Story.");
        }

        const plat = (data.platform || "scraper").toUpperCase();
        return {
          items,
          sourceLabel: `Bot Scraper (${plat} • Shared Cookies)`,
        };
      } finally {
        if (data?.job_dir) await cleanupSharedWorker(base, headers, data.job_dir);
      }
    }
  }

  // 3. Fallback yt-dlp using the SAME shared cookies directory
  const outTpl = path.join(workDir, "yt_story.%(ext)s");
  const sharedYtCookie = path.join(DATA_DIR, "cookies", "cookies.txt");
  const ytArgs = [
    "-m", "yt_dlp",
    "--no-playlist",
    "-f", "bestvideo[vcodec^=avc1]+bestaudio[ext=m4a]/bestvideo+bestaudio/best",
    "--merge-output-format", "mp4",
    ...(fs.existsSync(sharedYtCookie) && fs.statSync(sharedYtCookie).size > 0 ? ["--cookies", sharedYtCookie] : []),
    "-o", outTpl,
    url,
  ];
  await execFileAsync("/usr/local/bin/radp-worker", ytArgs, { timeout: 180000 });
  const files = fs.readdirSync(workDir).filter((f) => f.startsWith("yt_story."));
  if (!files.length) throw new Error("Gagal mengunduh video dari URL.");
  return {
    items: [{ filePath: path.join(workDir, files[0]), kind: "video" }],
    sourceLabel: "yt-dlp Fallback",
  };
}

/**
 * Publish one or more media items (mixed videos & photos) to Story HD 1:1.
 */
async function uploadStoryItems(sock, jid, msg, items, { caption = "", sourceLabel = "", isDocument = false, workDir, recipients }) {
  const statusMsg = await sock.sendMessage(
    jid,
    { text: `🎬 Mengupload *${items.length}* media ke Story WA HD 1:1...` },
    { quoted: msg }
  );

  let totalSlides = 0;
  let recCount = recipients.length;
  let actualRecipients = recipients;
  const allKeys = [];
  const details = [];

  for (let idx = 0; idx < items.length; idx++) {
    const it = items[idx];
    const itemCaption =
      items.length > 1
        ? caption
          ? `${caption} (${idx + 1}/${items.length})`
          : `(${idx + 1}/${items.length})`
        : caption;

    if (it.kind === "video") {
      const onProg = async (progressTxt) => {
        await sock.sendMessage(jid, { text: progressTxt, edit: statusMsg.key });
      };
      const prep = await prepareHdStoryVideos(
        it.filePath,
        path.join(workDir, `v_${idx}`),
        STORY_MAX_SLIDE_SEC,
        onProg
      );
      const res = await publishHdStory(sock, {
        kind: "video",
        slides: prep.slides,
        caption: itemCaption,
        statusJidList: recipients,
        onProgress: onProg,
      });
      totalSlides += res.count;
      recCount = res.recipientsCount;
      if (Array.isArray(res.recipients)) actualRecipients = res.recipients;
      if (Array.isArray(res.keys)) allKeys.push(...res.keys);
      const s0 = prep.slides[0];
      details.push(`🎬 \`${s0.width}×${s0.height}@${s0.fps || "?"}fps\` • \`${s0.sizeStr}\` (${prep.modeLabel})`);
    } else if (it.kind === "image") {
      const prep = await prepareHdStoryImage(it.filePath, path.join(workDir, `i_${idx}`));
      const res = await publishHdStory(sock, {
        kind: "image",
        imagePath: prep.filePath,
        caption: itemCaption,
        statusJidList: recipients,
      });
      totalSlides += res.count;
      recCount = res.recipientsCount;
      if (Array.isArray(res.recipients)) actualRecipients = res.recipients;
      if (Array.isArray(res.keys)) allKeys.push(...res.keys);
      details.push(`🖼️ \`${prep.sizeStr}\` (${prep.modeLabel})`);
    }

    if (idx + 1 < items.length) {
      await new Promise((r) => setTimeout(r, 1400));
    }
  }

  const summary =
    `✅ *Story HD 1:1 Terpublikasi!*\n\n` +
    details.slice(0, 8).map((d, i) => (details.length > 1 ? `• Slide ${i + 1}: ${d}` : `• ${d}`)).join("\n") +
    `\n• *Total Slide:* ${totalSlides}  •  *Penerima:* ${recCount} kontak` +
    `\n• *Privasi:* ${formatStoryPrivacyBadge()}` +
    (isDocument
      ? `\n• *Sumber:* Dokumen Asli (Zero WA Pre-compression! 🔥)`
      : sourceLabel
        ? `\n• *Sumber:* ${sourceLabel}`
        : "");

  await sock.sendMessage(jid, { text: summary, edit: statusMsg.key });
  recordPublishedStory({
    keys: allKeys,
    recipients: actualRecipients,
    summaryMsgId: statusMsg?.key?.id || "",
    caption,
    label: details[0] || `${totalSlides} slide`,
  });
}


// =========================================================================
// --- SHARED WORKER HELPERS (.s STIKER, .toimg, .dl, .swm AUTO-MUSIK) ---
// =========================================================================

function _getWorkerConn() {
  const host = (process.env.WORKER_HOST || "127.0.0.1").trim();
  const port = (process.env.WORKER_PORT || "18765").trim();
  const secret = (process.env.WORKER_SECRET || "").trim();
  const base = `http://${host}:${port}`;
  const headers = { "Content-Type": "application/json" };
  if (secret) headers["X-Worker-Secret"] = secret;
  return { base, headers };
}

async function callSharedStickerWorker(payload, timeoutMs = 120000) {
  const { base, headers } = _getWorkerConn();
  const res = await fetch(`${base}/sticker/make`, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await res.json();
  return { base, headers, data };
}

async function buildStickerWebpBuffer(
  filePath,
  mediaKind,
  { packName, author, startOffset = 0, maxDuration = 6, workDir }
) {
  let workerCleanup = null;
  let webpBuf = null;
  const safeMaxDur = Math.max(1, Math.min(6, Number(maxDuration) || 6));
  try {
    try {
      const { base, headers, data } = await callSharedStickerWorker({
        file_path: filePath,
        mode: "sticker",
        pack_name: packName,
        author,
        start_offset: startOffset,
        max_duration: safeMaxDur,
      });
      if (data?.job_dir) workerCleanup = { base, headers, jobDir: data.job_dir };
      if (data?.success && data?.file_path && fs.existsSync(data.file_path)) {
        webpBuf = fs.readFileSync(data.file_path);
      }
    } catch {
      // fallback pure FFmpeg below
    }

    if (!webpBuf && mediaKind === "sticker") {
      webpBuf = fs.readFileSync(filePath);
    }
    if (!webpBuf) {
      const outWebp = path.join(workDir, `fallback_${Date.now()}.webp`);
      const ffArgs =
        mediaKind === "video"
          ? [
              "-y", "-hide_banner", "-loglevel", "error",
              ...(startOffset > 0 ? ["-ss", String(startOffset)] : []),
              "-i", filePath, "-t", String(safeMaxDur),
              "-vf", "scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000,fps=15",
              "-vcodec", "libwebp", "-lossless", "0", "-q:v", "65", "-loop", "0", "-an",
              outWebp,
            ]
          : [
              "-y", "-hide_banner", "-loglevel", "error",
              "-i", filePath,
              "-vf", "scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000",
              "-vcodec", "libwebp", "-lossless", "0", "-q:v", "85",
              outWebp,
            ];
      await execFileAsync("ffmpeg", ffArgs, { timeout: 60000 });
      webpBuf = fs.readFileSync(outWebp);
    }
    return webpBuf;
  } finally {
    if (workerCleanup) {
      await cleanupSharedWorker(workerCleanup.base, workerCleanup.headers, workerCleanup.jobDir);
    }
  }
}

async function callSharedMusicWorker(query, platform = "youtube", timeoutMs = 180000) {
  const { base, headers } = _getWorkerConn();
  const res = await fetch(`${base}/music`, {
    method: "POST",
    headers,
    body: JSON.stringify({ query, platform, format: "mp3" }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await res.json();
  return { base, headers, data };
}

async function callSharedYtSearchWorker(query, limit = 10, timeoutMs = 30000) {
  const { base, headers } = _getWorkerConn();
  const res = await fetch(`${base}/music/yt_search`, {
    method: "POST",
    headers,
    body: JSON.stringify({ query, limit }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await res.json();
  return data;
}

function formatSwmPickerMenuText(query, results, opts, storyCaption = "") {
  const activeFlags = [];
  if (opts.music_card) activeFlags.push("Kartu Musik");
  if (opts.show_lyrics === true) activeFlags.push(`Lirik ON (${formatLyricStyleShort(opts.lyric_style)})`);
  else if (opts.show_lyrics === false) activeFlags.push("Lirik OFF");
  if (opts.music_start > 0) activeFlags.push(`mulai ${formatSecMMSS(opts.music_start)}`);
  if (opts.duration) activeFlags.push(`dur ${opts.duration}s`);
  if (opts.keep_orig_audio) activeFlags.push("suara asli pelan");
  if (storyCaption) activeFlags.push(`caption "${storyCaption.slice(0, 30)}"`);

  const lines = [
    `🎵 *Pilih Lagu untuk Story WA:* _${query}_`,
    ...(activeFlags.length ? [`⚙️ Opsi awal: _${activeFlags.join(" • ")}_`] : []),
    "",
  ];
  results.forEach((item, i) => {
    const title = String(item.title || "Untitled").replace(/\*/g, "").slice(0, 78);
    const uploader = String(item.uploader || "YouTube").replace(/\*/g, "").slice(0, 42);
    const dur = item.duration || "??:??";
    lines.push(`*${i + 1}.* ${title}`);
    lines.push(`   👤 ${uploader}  •  ⏱️ ${dur}`);
  });
  lines.push(
    "",
    `💡 *Balas nomor 1–${results.length}* _(reply atau ketik langsung)_ untuk dengar *preview lagu full* dulu!`,
    `_(Opsional sekalian opsi: mis. \`1 card kinetic\`, \`2 0:45-1:05 scroll | Caption\`, atau \`0\` batal)_`
  );
  return lines.join("\n");
}

function parseSwmPreviewReply(
  rawText,
  currentOpts,
  currentCaption,
  { isExplicitReply = false, musicDuration = 0 } = {}
) {
  const trimmed = String(rawText || "").trim();
  if (!trimmed) return { action: "ignore" };
  if (/^(?:0|batal|cancel|stop|gak|nggak|enggak|ga|no)$/i.test(trimmed)) {
    return { action: "cancel" };
  }
  if (/^(?:ganti|back|kembali|ulang|pilih|list)$/i.test(trimmed)) {
    return { action: "back" };
  }

  const [leftPart, ...capParts] = trimmed.split("|");
  const hasPipe = capParts.length > 0;
  let nextCaption = currentCaption || "";
  if (hasPipe) {
    const rawCap = capParts.join("|").trim();
    nextCaption = /^(?:-|clear|hapus|kosong)$/i.test(rawCap) ? "" : rawCap;
  }

  const nextOpts = { ...currentOpts };
  let work = String(leftPart || "").trim();
  // Normalize Indonesian range & timestamp phrasing (e.g. "0:45 ke 1:05", "mulai dari detik 45", "dari 0:45")
  work = work.replace(
    /(\d{1,2}:\d{2}|\d{1,3}s?)\s*(?:-|–|—|ke|sampai|sd|s\/d|to)\s*(\d{1,2}:\d{2}|\d{1,3}s?)/gi,
    "$1-$2"
  );
  work = work.replace(/\b(?:mulai\s+)?(?:dari\s+)?detik\s+(\d{1,3})\b/gi, "start=$1s");
  work = work.replace(/\bdari\s+(\d{1,2}:\d{2})\b/gi, "start=$1");

  const tokens = work.split(/\s+/).filter(Boolean);
  const parseSec = (s) => {
    const mmss = String(s).match(/^(\d{1,2}):(\d{2})$/);
    if (mmss) return parseInt(mmss[1], 10) * 60 + parseInt(mmss[2], 10);
    const sec = String(s).match(/^(\d{1,3})s?$/i);
    if (sec) return parseInt(sec[1], 10);
    return null;
  };

  let matchedCount = hasPipe ? 1 : 0;
  const unknownTokens = [];
  let explicitStartSet = false;

  for (const tok of tokens) {
    const low = tok.toLowerCase();
    if (/^(?:ok|oke|okay|gas|gass|ya|iya|y|yes|lanjut|upload|aplot|uplod|uploud|post|posting|publish|fix|jadi|mantap|mulai|go|send|kirim|confirm|konfirmasi)$/.test(low)) {
      matchedCount++;
      continue;
    }
    if (/^(?:card|kartu|musiccard|pakai_?kartu)$/.test(low)) {
      nextOpts.music_card = true;
      matchedCount++;
      continue;
    }
    if (/^(?:nocard|no_?card|tanpa_?kartu|off_?card|-card)$/.test(low)) {
      nextOpts.music_card = false;
      matchedCount++;
      continue;
    }
    if (/^(?:lirik|lyric|lyrics|pakai_?lirik|on_?lirik)$/.test(low)) {
      nextOpts.show_lyrics = true;
      matchedCount++;
      continue;
    }
    if (/^(?:nolirik|no_?lirik|nolyric|no_?lyric|nolyrics|tanpa_?lirik|off_?lirik|-lirik|-lyric)$/.test(low)) {
      nextOpts.show_lyrics = false;
      matchedCount++;
      continue;
    }
    const styleKV = low.match(/^(?:style|anim|animasi|gaya|lirik|lyric)[=:]([a-z0-9]+)$/);
    if (styleKV && normalizeLyricStyle(styleKV[1])) {
      nextOpts.lyric_style = normalizeLyricStyle(styleKV[1]);
      nextOpts.show_lyrics = true;
      matchedCount++;
      continue;
    }
    if (/^(?:classic|apple|kinetic|pop|typewriter|ketik|terminal|scroll|roll|carousel)$/.test(low)) {
      nextOpts.lyric_style = normalizeLyricStyle(low);
      nextOpts.show_lyrics = true;
      matchedCount++;
      continue;
    }
    if (/^(?:orig|mix|ori)$/.test(low)) {
      nextOpts.keep_orig_audio = true;
      matchedCount++;
      continue;
    }
    if (/^(?:noorig|no_?orig|mute|tanpa_?orig|-orig)$/.test(low)) {
      nextOpts.keep_orig_audio = false;
      matchedCount++;
      continue;
    }
    const durM = low.match(/^(?:dur|durasi|d)[=:](\d{1,2})s?$/);
    if (durM) {
      nextOpts.duration = Math.min(60, Math.max(5, parseInt(durM[1], 10)));
      matchedCount++;
      continue;
    }
    const rangeM = tok.match(/^(\d{1,2}:\d{2}|\d{1,3}s?)-(\d{1,2}:\d{2}|\d{1,3}s?)$/i);
    if (rangeM) {
      const s = parseSec(rangeM[1]);
      const e = parseSec(rangeM[2]);
      if (s !== null && e !== null && e > s) {
        nextOpts.music_start = s;
        nextOpts.duration = Math.min(60, Math.max(5, e - s));
        explicitStartSet = true;
        matchedCount++;
        continue;
      }
    }
    const stM = low.match(/^(?:start[=:]|mulai[=:]|@)(\d{1,2}:\d{2}|\d{1,3}s?)$/);
    if (stM) {
      const s = parseSec(stM[1]);
      if (s !== null) {
        nextOpts.music_start = s;
        explicitStartSet = true;
        matchedCount++;
        continue;
      }
    }
    if (/^\d{1,2}:\d{2}$/.test(tok) || /^\d{1,3}s$/i.test(tok)) {
      const s = parseSec(tok);
      if (s !== null) {
        nextOpts.music_start = s;
        explicitStartSet = true;
        matchedCount++;
        continue;
      }
    }
    if (isExplicitReply && /^\d{1,3}$/.test(tok)) {
      const s = parseInt(tok, 10);
      if (s >= 0 && s <= 600) {
        nextOpts.music_start = s;
        explicitStartSet = true;
        matchedCount++;
        continue;
      }
    }
    unknownTokens.push(tok);
  }

  if (unknownTokens.length > 0 || matchedCount === 0) {
    return { action: isExplicitReply ? "invalid" : "ignore" };
  }

  if (explicitStartSet && musicDuration > 3 && nextOpts.music_start >= Math.max(0, musicDuration - 2)) {
    return {
      action: "out_of_range",
      requestedStart: nextOpts.music_start,
      musicDuration,
    };
  }

  return {
    action: "confirm",
    opts: nextOpts,
    storyCaption: nextCaption,
  };
}

async function prepareSwmMusicPreview(
  sock,
  jid,
  msg,
  {
    mediaPath,
    mediaKind,
    musicTarget,
    musicTitleHint = "",
    musicArtistHint = "",
    opts,
    storyCaption = "",
    workDir,
    pickerQuery = "",
    pickerResults = null,
    origPickerRestore = null,
    existingStatusMsg = null,
  }
) {
  const reply = (txt) => sock.sendMessage(jid, { text: txt }, { quoted: msg });
  let musicCleanup = null;
  let statusMsg = existingStatusMsg || null;
  let keepWorkDir = false;
  try {
    const labelTitle = musicTitleHint || opts.music_query || musicTarget;
    const dlTxt =
      `⏳ *Mengunduh preview lagu full...*\n` +
      `• *Lagu:* _${labelTitle}_\n` +
      `_Nanti kamu bisa dengerin dulu audionya & konfirmasi mulai dari detik berapa sebelum Story diupload._`;
    if (statusMsg?.key) {
      await sock.sendMessage(jid, { text: dlTxt, edit: statusMsg.key }).catch(async () => {
        statusMsg = await reply(dlTxt);
      });
    } else {
      statusMsg = await reply(dlTxt);
    }

    const mCall = await callSharedMusicWorker(musicTarget, "youtube");
    if (mCall.data?.job_dir) musicCleanup = { base: mCall.base, headers: mCall.headers, jobDir: mCall.data.job_dir };
    if (!mCall.data?.success || !(mCall.data?.data?.files || []).length) {
      throw new Error(mCall.data?.error || "Lagu tidak ditemukan.");
    }
    const mInfo = mCall.data.data;
    const rawAudioPath = mInfo.files.find((f) => fs.existsSync(f));
    if (!rawAudioPath) throw new Error("File audio tidak ditemukan di server.");

    // Copy audio & cover into local workDir so shared worker temp dir can be cleaned immediately
    const ext = (path.extname(rawAudioPath) || ".mp3").toLowerCase();
    const localAudioPath = path.join(workDir, `preview_audio_${Date.now()}${ext}`);
    fs.copyFileSync(rawAudioPath, localAudioPath);

    let localCoverPath = "";
    if (mInfo.thumb && fs.existsSync(mInfo.thumb)) {
      const cExt = (path.extname(mInfo.thumb) || ".jpg").toLowerCase();
      localCoverPath = path.join(workDir, `preview_cover_${Date.now()}${cExt}`);
      fs.copyFileSync(mInfo.thumb, localCoverPath);
    }

    const finalTitle = mInfo.title || musicTitleHint || opts.music_query || "Music";
    const finalArtist = mInfo.artist || musicArtistHint || mCall.data.source || "Music";
    let musicDuration = Number(mInfo.duration || 0);
    if (!musicDuration || !Number.isFinite(musicDuration)) {
      const probed = await probeMedia(localAudioPath).catch(() => ({ duration: 0 }));
      musicDuration = Number(probed.duration || 0);
    }

    const audioMime =
      ext === ".m4a" || ext === ".mp4"
        ? "audio/mp4"
        : ext === ".ogg" || ext === ".opus"
        ? "audio/ogg; codecs=opus"
        : "audio/mpeg";
    const safeFileName = `${finalTitle}`.replace(/[^\w\s-]/g, "").trim().slice(0, 60) || "preview_music";

    const audioSent = await sock.sendMessage(
      jid,
      {
        audio: { url: localAudioPath },
        mimetype: audioMime,
        ptt: false,
        fileName: `${safeFileName}${ext}`,
      },
      { quoted: msg }
    );

    // Non-blocking LRCLIB synced lyrics lookup (fast <1s; cached in workDir for instant render!)
    // Only pass queryHint when downloaded track title itself is missing/generic (prevents wrong-song fallback!)
    const lyricsQueryHint = !finalTitle || /^(?:music|untitled)$/i.test(finalTitle.trim()) ? (opts.music_query || pickerQuery || "") : "";
    const lyricsJsonPath = path.join(workDir, `lyrics_${Date.now()}.json`);
    const lyricsMeta = await fetchSyncedLyricsToJson(
      finalTitle,
      finalArtist,
      musicDuration,
      lyricsQueryHint,
      lyricsJsonPath
    );
    const hasSyncedLyrics = Boolean(lyricsMeta && lyricsMeta.non_empty_count > 0 && fs.existsSync(lyricsJsonPath));
    const lyricsOn = opts.show_lyrics === true;

    let effectiveStart = Math.max(0, Number(opts.music_start) || 0);
    let startWarning = "";
    if (musicDuration > 3 && effectiveStart >= Math.max(0, musicDuration - 2)) {
      startWarning = `\n⚠️ _Detik awal (${formatSecMMSS(effectiveStart)}) melebihi durasi lagu, otomatis direset ke \`0:00\`._`;
      effectiveStart = 0;
      opts = { ...opts, music_start: 0 };
    }

    const durLabel = musicDuration > 0 ? formatSecMMSS(musicDuration) : "";
    const storyDurDesc = opts.duration
      ? `\`${opts.duration} detik\``
      : mediaKind === "image"
      ? "`15 detik` _(default foto)_"
      : "_ikuti durasi video (maks 60 dtk)_";
    const estEnd =
      opts.duration && musicDuration > 0
        ? ` → \`${formatSecMMSS(Math.min(musicDuration, effectiveStart + opts.duration))}\``
        : mediaKind === "image" && musicDuration > 0
        ? ` → \`${formatSecMMSS(Math.min(musicDuration, effectiveStart + 15))}\``
        : "";

    const effStyleLabel = formatLyricStyleShort(opts.lyric_style);
    const matchedTag = lyricsMeta?.matched_label ? `${lyricsMeta.matched_label} • ` : "";
    let lyricsStatusLine;
    if (lyricsOn && hasSyncedLyrics) {
      lyricsStatusLine = `• *Lirik Sinkron:* ON 🎤 — *${effStyleLabel}* _(${matchedTag}${lyricsMeta.non_empty_count} baris)_`;
    } else if (lyricsOn && !hasSyncedLyrics) {
      lyricsStatusLine = `• *Lirik Sinkron:* ON 🎤 — *${effStyleLabel}* _(Auto-AI Gemini 3.5 saat render 🤖)_`;
    } else if (hasSyncedLyrics) {
      lyricsStatusLine = `• *Lirik Sinkron:* OFF _(tersedia ✅ ${matchedTag}gaya: ${effStyleLabel}, tambah \`lirik\` buat nyalain!)_`;
    } else {
      lyricsStatusLine = `• *Lirik Sinkron:* OFF _(Auto-AI Gemini 3.5 siap 🤖 — tambah \`lirik\` buat nyalain!)_`;
    }

    let lyricSnippetLine = "";
    if (hasSyncedLyrics && Array.isArray(lyricsMeta.lines)) {
      const snip = getLyricsSnippetLines(lyricsMeta.lines, effectiveStart, 1);
      if (snip.length) {
        lyricSnippetLine = `• *Lirik @ ${formatSecMMSS(effectiveStart)}:* _"${snip[0].text.slice(0, 68)}"_`;
      }
    }

    const confirmLines = [
      `🎧 *Preview Lagu Full Siap!*`,
      "",
      `• *Judul:* ${finalTitle}`,
      `• *Artis:* ${finalArtist}${durLabel ? `  •  ⏱️ \`${durLabel}\`` : ""}`,
      `• *Mulai dari:* \`${formatSecMMSS(effectiveStart)}\`${estEnd}`,
      `• *Durasi Story:* ${storyDurDesc}`,
      `• *Kartu Musik:* ${opts.music_card ? "ON ✨" : "OFF"}${opts.keep_orig_audio ? "  •  *Suara Asli:* ON" : ""}`,
      lyricsStatusLine,
      ...(lyricSnippetLine ? [lyricSnippetLine] : []),
      `• *Privasi SW:* ${formatStoryPrivacyBadge()}`,
      ...(storyCaption ? [`• *Caption:* _${storyCaption.slice(0, 60)}_`] : []),
      ...(startWarning ? [startWarning.trim()] : []),
      "",
      `💡 *Dengerin dulu audionya di atas biar pas cari detik reff-nya!*`,
      `Kalau udah cocok, balas pesan ini _(atau ketik langsung)_:`,
      `• \`ok\` / \`gas\` — render *preview video* dulu pakai setting di atas`,
      `• \`0:45\` atau \`0:45-1:05\` — ganti detik mulai / potong lalu render preview`,
      `• Opsi: \`card\`/\`nocard\`, \`lirik\`/\`nolirik\`, \`style=1..4\` (\`classic\`/\`kinetic\`/\`ketik\`/\`scroll\`), \`dur=20\`, \`orig\`, \`| Caption\``,
      `  _(Contoh: \`0:52 card kinetic | Lagi santai\` atau \`gas scroll\`)_`,
      ...(pickerResults?.length ? [`• \`ganti\` — balik pilih dari ${pickerResults.length} lagu tadi`] : []),
      `• \`0\` / \`batal\` — batalkan`,
    ];

    const confirmSent = await sock.sendMessage(
      jid,
      { text: confirmLines.join("\n") },
      { quoted: audioSent || msg }
    );

    // Quietly remove the temporary downloading message so chat stays clean
    if (statusMsg?.key) {
      await sock.sendMessage(jid, { delete: statusMsg.key }).catch(() => {});
    }

    const msgIds = [audioSent?.key?.id, confirmSent?.key?.id].filter(Boolean);
    if (msgIds.length) {
      keepWorkDir = true;
      const previewSess = {
        msgIds,
        chatJid: jid,
        mediaPath,
        mediaKind,
        audioPath: localAudioPath,
        coverPath: localCoverPath,
        lyricsJsonPath: hasSyncedLyrics ? lyricsJsonPath : "",
        musicTitle: finalTitle,
        musicArtist: finalArtist,
        musicDuration,
        opts: { ...opts },
        storyCaption,
        workDir,
        pickerQuery,
        pickerResults,
        createdAt: Date.now(),
      };
      for (const id of msgIds) {
        SWM_PREVIEW_SESSIONS.set(id, previewSess);
      }
    }
    return;
  } catch (err) {
    console.error("[WA-Ubot .swm preview] Error:", err?.message || err);
    // If came from 10-song picker, restore picker session so user can immediately pick another track!
    if (origPickerRestore?.key && origPickerRestore?.sess) {
      keepWorkDir = true;
      SWM_PICKER_SESSIONS.set(origPickerRestore.key, origPickerRestore.sess);
    }
    const failTxt =
      `❌ *Gagal mengunduh preview lagu:* ${err.message}` +
      (origPickerRestore?.key ? `\n\n_💡 Balas nomor lagu lain dari daftar di atas, atau \`0\` untuk batal._` : "");
    if (statusMsg?.key) {
      return sock.sendMessage(jid, { text: failTxt, edit: statusMsg.key }).catch(() => reply(failTxt));
    }
    return reply(failTxt);
  } finally {
    if (musicCleanup) {
      await cleanupSharedWorker(musicCleanup.base, musicCleanup.headers, musicCleanup.jobDir);
    }
    if (!keepWorkDir && workDir) {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  }
}

function _swmRenderOptsEqual(a = {}, b = {}) {
  return (
    (Number(a.music_start) || 0) === (Number(b.music_start) || 0) &&
    (a.duration ? Number(a.duration) : null) === (b.duration ? Number(b.duration) : null) &&
    Boolean(a.music_card) === Boolean(b.music_card) &&
    Boolean(a.show_lyrics) === Boolean(b.show_lyrics) &&
    getEffectiveLyricStyle(a.lyric_style) === getEffectiveLyricStyle(b.lyric_style) &&
    Boolean(a.keep_orig_audio) === Boolean(b.keep_orig_audio)
  );
}

async function renderSwmVideoPreviewFromLocal(
  sock,
  jid,
  msg,
  selfJid,
  {
    mediaPath,
    mediaKind,
    audioPath,
    coverPath = "",
    lyricsJsonPath = "",
    musicTitle,
    musicArtist,
    musicDuration = 0,
    opts,
    storyCaption = "",
    workDir,
    pickerQuery = "",
    pickerResults = null,
  }
) {
  const reply = (txt) => sock.sendMessage(jid, { text: txt }, { quoted: msg });
  let statusMsg = null;
  let keepWorkDir = false;
  try {
    // Clean any previous rendered artifacts in workDir (keep media/audio/cover/lyrics cache intact!)
    for (const oldName of ["sw_music_hd.mp4", "sw_lyrics.ass", "sw_lyrics_scrim.png", "card.png", "swm_thumb.jpg"]) {
      const oldP = path.join(workDir, oldName);
      if (fs.existsSync(oldP)) fs.rmSync(oldP, { force: true });
    }

    const startTxt = opts.music_start ? ` (mulai ${formatSecMMSS(opts.music_start)})` : " (mulai 0:00)";
    const durTxt = opts.duration ? ` • ${opts.duration}s` : "";
    const effStyle = getEffectiveLyricStyle(opts.lyric_style);
    const hasCachedLrc = Boolean(lyricsJsonPath && fs.existsSync(lyricsJsonPath));
    const extras = [];
    if (opts.music_card) extras.push("Kartu Musik");
    if (opts.show_lyrics) extras.push(hasCachedLrc ? `Lirik ${effStyle} 🎤` : `Lirik ${effStyle} Auto-AI 🤖`);
    statusMsg = await reply(
      `🎬 *Merender Preview Story WA HD + Musik...*\n` +
      `• *Lagu:* _${musicTitle}_${startTxt}${durTxt}${extras.length ? ` + ${extras.join(" + ")}` : ""}\n` +
      `⏳ _${opts.show_lyrics && !hasCachedLrc ? "Transkrip lirik via Gemini 3.5 & render 1080×1920 HQ..." : "Merender 1080×1920 HQ..."}_`
    );

    const rendered = await renderStoryWithMusic({
      srcPath: mediaPath,
      kind: mediaKind,
      audioPath,
      musicTitle: musicTitle || "Music",
      musicArtist: musicArtist || "Music",
      coverPath: coverPath && fs.existsSync(coverPath) ? coverPath : "",
      lyricsJsonPath: lyricsJsonPath && fs.existsSync(lyricsJsonPath) ? lyricsJsonPath : "",
      musicDuration: Number(musicDuration || 0),
      musicStart: opts.music_start,
      durationSec: opts.duration,
      musicCard: opts.music_card,
      showLyrics: Boolean(opts.show_lyrics),
      lyricStyle: effStyle,
      keepOrigAudio: opts.keep_orig_audio,
      workDir,
    });

    const pubTags = [];
    if (opts.music_card) pubTags.push("Kartu");
    if (rendered.hasLyrics) pubTags.push(`Lirik ${effStyle} ${rendered.lyricsSource === "ai" ? "🤖" : "🎤"}`);
    else if (opts.show_lyrics) pubTags.push("Lirik: tidak terdeteksi vokal");

    const previewLines = [
      `🎬 *Preview Hasil Story WA HD + Musik* _(belum diupload)_`,
      ``,
      `• *Format:* \`${rendered.width}×${rendered.height}@${rendered.fps}fps\` (${rendered.seconds}s • \`${rendered.sizeStr}\`)`,
      `• *Musik:* 🎵 ${musicTitle} — _${musicArtist}_ (\`${formatSecMMSS(opts.music_start || 0)}\`)${pubTags.length ? ` (+ ${pubTags.join(" + ")})` : ""}`,
      ...(storyCaption ? [`• *Caption:* _${storyCaption.slice(0, 120)}_`] : []),
      `• *Privasi:* ${formatStoryPrivacyBadge()}`,
      ``,
      `Cek dulu videonya di atas! Kalau udah oke, balas _(atau ketik langsung)_:`,
      `• \`ok\` / \`gas\` / \`upload\` — langsung upload ke Story WA!`,
      `• \`0:50\` / \`0:50-1:10\` / \`lirik\` / \`nolirik\` / \`style=1..4\` / \`card\` / \`nocard\` / \`| Caption\` — edit & render ulang`,
      ...(pickerResults?.length ? [`• \`ganti\` — balik pilih dari ${pickerResults.length} lagu tadi`] : []),
      `• \`0\` / \`batal\` — batalkan`,
    ];

    const previewVideoSent = await sock.sendMessage(
      jid,
      {
        video: { url: rendered.filePath },
        mimetype: "video/mp4",
        jpegThumbnail: rendered.thumb,
        caption: previewLines.join("\n"),
      },
      { quoted: msg }
    );

    if (statusMsg?.key) {
      await sock.sendMessage(jid, { delete: statusMsg.key }).catch(() => {});
    }

    const previewMsgId = previewVideoSent?.key?.id || "";
    if (previewMsgId) {
      keepWorkDir = true;
      SWM_RENDER_SESSIONS.set(previewMsgId, {
        msgId: previewMsgId,
        chatJid: jid,
        mediaPath,
        mediaKind,
        audioPath,
        coverPath,
        lyricsJsonPath,
        musicTitle,
        musicArtist,
        musicDuration,
        opts: { ...opts },
        storyCaption,
        workDir,
        pickerQuery,
        pickerResults,
        rendered,
        createdAt: Date.now(),
      });
    }
    return;
  } catch (err) {
    console.error("[WA-Ubot .swm render preview] Error:", err?.message || err);
    const failTxt = `❌ *Gagal Render Preview SW + Musik:* ${err.message}`;
    if (statusMsg?.key) {
      return sock.sendMessage(jid, { text: failTxt, edit: statusMsg.key }).catch(() => reply(failTxt));
    }
    return reply(failTxt);
  } finally {
    if (!keepWorkDir && workDir) {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  }
}

async function publishRenderedSwmStory(sock, jid, msg, selfJid, sess, { storyCaption = sess.storyCaption } = {}) {
  const reply = (txt) => sock.sendMessage(jid, { text: txt }, { quoted: msg });
  let statusMsg = null;
  const { rendered, musicTitle, musicArtist, opts, workDir } = sess;
  try {
    if (!rendered?.filePath || !fs.existsSync(rendered.filePath)) {
      throw new Error("File hasil render sudah kedaluwarsa, silakan ulangi `.swm`.");
    }
    const effStyle = getEffectiveLyricStyle(opts.lyric_style);
    statusMsg = await reply(`🚀 *Mengupload Story WA HD + Musik (${rendered.sizeStr})...*`);
    const onProg = async (progressTxt) => {
      if (statusMsg?.key) {
        await sock.sendMessage(jid, { text: progressTxt, edit: statusMsg.key }).catch(() => {});
      }
    };

    await ensureFreshStoryPrivacy(sock);
    const recipients = getStoryRecipients(selfJid);
    let pub = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        pub = await publishHdStory(sock, {
          kind: "video",
          slides: [rendered],
          caption: storyCaption || "",
          statusJidList: recipients,
          onProgress: onProg,
        });
        break;
      } catch (pubErr) {
        const errStr = String(pubErr?.message || pubErr || "");
        if (attempt === 1 && /Timed Out|408|ETIMEDOUT|ECONNRESET|socket/i.test(errStr)) {
          console.warn(`[WA-Ubot .swm] Upload timeout/transient error (${errStr}), retrying once...`);
          await onProg(`⏳ *Koneksi WA melambat, mengulang upload Story (${rendered.sizeStr})...*`);
          await new Promise((r) => setTimeout(r, 2000));
          continue;
        }
        throw pubErr;
      }
    }

    recordPublishedStory({
      keys: pub.keys || [],
      recipients: pub.recipients || recipients,
      summaryMsgId: statusMsg?.key?.id || "",
      caption: storyCaption || "",
      label: `🎵 ${musicTitle}`,
    });

    const pubTags = [];
    if (opts.music_card) pubTags.push("Kartu");
    if (rendered.hasLyrics) pubTags.push(`Lirik ${effStyle} ${rendered.lyricsSource === "ai" ? "🤖" : "🎤"}`);

    return sock.sendMessage(jid, {
      text:
        `✅ *Story WA HD + Musik Terpublikasi!*\n\n` +
        `• *Format:* 🎬 \`${rendered.width}×${rendered.height}@${rendered.fps}fps\` (${rendered.seconds}s • \`${rendered.sizeStr}\`)\n` +
        `• *Musik:* 🎵 ${musicTitle} — _${musicArtist}_ (\`${formatSecMMSS(opts.music_start || 0)}\`)${pubTags.length ? ` (+ ${pubTags.join(" + ")})` : ""}\n` +
        `• *Penerima:* ${pub.recipientsCount} kontak\n` +
        `• *Privasi:* ${formatStoryPrivacyBadge()}`,
      edit: statusMsg.key,
    });
  } catch (err) {
    console.error("[WA-Ubot .swm upload] Error:", err?.message || err);
    const failTxt = `❌ *Gagal Upload SW + Musik:* ${err.message}`;
    if (statusMsg?.key) {
      return sock.sendMessage(jid, { text: failTxt, edit: statusMsg.key }).catch(() => reply(failTxt));
    }
    return reply(failTxt);
  } finally {
    if (workDir) fs.rmSync(workDir, { recursive: true, force: true });
  }
}

async function renderMusicCardPng(title, artist, coverPath, outPng) {
  const pyCode = `
import os, sys
sys.path.insert(0, "/home/whyuxxx/ig-story")
from media_pipeline import render_music_card_png
render_music_card_png(sys.argv[1], sys.argv[2], sys.argv[3] or None, sys.argv[4])
`;
  try {
    await execFileAsync(
      "/usr/local/bin/radp-worker",
      ["-c", pyCode, title || "Music", artist || "", coverPath || "", outPng],
      { timeout: 25000 }
    );
    return fs.existsSync(outPng) ? outPng : null;
  } catch {
    return null;
  }
}

function getLyricsSnippetLines(lines, startSec, maxLines = 1) {
  if (!Array.isArray(lines) || !lines.length) return [];
  const nonEmpty = lines.filter((x) => String(x?.text || "").trim());
  if (!nonEmpty.length) return [];
  let idx = 0;
  for (let i = 0; i < nonEmpty.length; i++) {
    if (Number(nonEmpty[i].t) <= startSec + 1.5) {
      idx = i;
    } else {
      if (i === 0) idx = 0;
      else if (startSec - Number(nonEmpty[i - 1].t) > 7.0) idx = i;
      break;
    }
  }
  return nonEmpty.slice(idx, idx + maxLines);
}

async function fetchSyncedLyricsToJson(title, artist, durationSec, queryHint, outJson) {
  const pyCode = `
import json, sys
sys.path.insert(0, "/home/whyuxxx/ig-story")
from media_pipeline import fetch_synced_lyrics
res = fetch_synced_lyrics(sys.argv[1], sys.argv[2], float(sys.argv[3] or 0), sys.argv[4], timeout=8.0)
if res:
    with open(sys.argv[5], "w", encoding="utf-8") as f:
        json.dump(res, f, ensure_ascii=False)
    tn = str(res.get("track_name") or "").strip()
    an = str(res.get("artist_name") or "").strip()
    matched_label = tn if (not an or tn.lower().startswith(an.lower())) else f"{an} - {tn}"
    print(json.dumps({
        "ok": True,
        "non_empty_count": res.get("non_empty_count", 0),
        "matched_label": matched_label[:52],
        "lines": res.get("lines", []),
    }, ensure_ascii=False))
else:
    print(json.dumps({"ok": False}))
`;
  try {
    const { stdout } = await execFileAsync(
      "/usr/local/bin/radp-worker",
      ["-c", pyCode, title || "", artist || "", String(durationSec || 0), queryHint || "", outJson],
      { timeout: 14000, maxBuffer: 2 * 1024 * 1024 }
    );
    const parsed = JSON.parse(String(stdout || "{}").trim() || "{}");
    return parsed.ok ? parsed : null;
  } catch {
    return null;
  }
}

async function buildLyricsOverlayAssets(
  lyricsJsonPath,
  startSec,
  durationSec,
  hasMusicCard,
  workDir,
  lyricStyle = "classic",
  audioPath = "",
  musicTitle = "",
  musicArtist = ""
) {
  const hasLrcFile = Boolean(lyricsJsonPath && fs.existsSync(lyricsJsonPath));
  const hasAudioFile = Boolean(audioPath && fs.existsSync(audioPath));
  if (!hasLrcFile && !hasAudioFile) return null;
  const outAss = path.join(workDir, "sw_lyrics.ass");
  const outScrim = path.join(workDir, "sw_lyrics_scrim.png");
  const pyCode = `
import json, os, sys
sys.path.insert(0, "/home/whyuxxx/ig-story")
from media_pipeline import (
    generate_lyrics_ass,
    render_lyrics_scrim_png,
    ffmpeg_escape_filter_path,
    transcribe_clip_lyrics_gemini,
    _FONTS_DIR,
)
lrc_json = sys.argv[1]
start_sec = float(sys.argv[2])
dur_sec = float(sys.argv[3])
has_card = sys.argv[4] == "1"
out_ass = sys.argv[5]
out_scrim = sys.argv[6]
style_name = sys.argv[7] if len(sys.argv) > 7 else "classic"
audio_path = sys.argv[8] if len(sys.argv) > 8 else ""
work_dir = sys.argv[9] if len(sys.argv) > 9 else os.path.dirname(out_ass)
title_hint = sys.argv[10] if len(sys.argv) > 10 else ""
artist_hint = sys.argv[11] if len(sys.argv) > 11 else ""

lines = []
source = ""
if lrc_json and os.path.isfile(lrc_json):
    try:
        with open(lrc_json, "r", encoding="utf-8") as f:
            data = json.load(f)
        lines = data.get("lines") or []
        if lines:
            source = "lrclib"
    except Exception:
        lines = []

if not lines and audio_path and os.path.isfile(audio_path):
    ai_res = transcribe_clip_lyrics_gemini(
        audio_path,
        start_sec,
        dur_sec,
        work_dir,
        title_hint=title_hint,
        artist_hint=artist_hint,
    )
    if ai_res and ai_res.get("lines"):
        lines = ai_res["lines"]
        source = "ai"

ass_p = generate_lyrics_ass(lines, start_sec, dur_sec, out_ass, has_music_card=has_card, style=style_name) if lines else None
if not ass_p:
    print(json.dumps({"ok": False}))
else:
    scrim_p = render_lyrics_scrim_png(out_scrim, has_music_card=has_card)
    print(json.dumps({
        "ok": True,
        "source": source,
        "ass": ass_p,
        "scrim": scrim_p,
        "esc_ass": ffmpeg_escape_filter_path(ass_p),
        "esc_fontsdir": ffmpeg_escape_filter_path(_FONTS_DIR),
    }))
`;
  try {
    const { stdout } = await execFileAsync(
      "/usr/local/bin/radp-worker",
      [
        "-c",
        pyCode,
        hasLrcFile ? lyricsJsonPath : "",
        String(startSec || 0),
        String(durationSec || 15),
        hasMusicCard ? "1" : "0",
        outAss,
        outScrim,
        String(lyricStyle || "classic"),
        hasAudioFile ? audioPath : "",
        workDir,
        String(musicTitle || ""),
        String(musicArtist || ""),
      ],
      { timeout: 45000 }
    );
    const parsed = JSON.parse(String(stdout || "{}").trim() || "{}");
    return parsed.ok ? parsed : null;
  } catch {
    return null;
  }
}

async function _prepareExifPhotoBase(srcPath, outJpg) {
  const pyCode = `
import sys
sys.path.insert(0, "/home/whyuxxx/ig-story")
from media_pipeline import render_story_photo_hd
render_story_photo_hd(sys.argv[1], sys.argv[2])
`;
  try {
    await execFileAsync("/usr/local/bin/radp-worker", ["-c", pyCode, srcPath, outJpg], { timeout: 30000 });
    return fs.existsSync(outJpg) ? outJpg : null;
  } catch {
    return null;
  }
}

async function _probeVideoRotation(srcPath) {
  try {
    const { stdout } = await execFileAsync(
      "ffprobe",
      ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=side_data_list:stream_tags=rotate", "-of", "json", srcPath],
      { timeout: 15000 }
    );
    const j = JSON.parse(stdout || "{}");
    const st = (j.streams || [])[0] || {};
    for (const sd of st.side_data_list || []) {
      if (sd && sd.rotation !== undefined) return Math.abs(parseInt(sd.rotation, 10) || 0);
    }
    if (st.tags?.rotate) return Math.abs(parseInt(st.tags.rotate, 10) || 0);
  } catch {
    // ignore
  }
  return 0;
}

async function makeStoryThumbBuffer(videoPath, outJpg) {
  try {
    await execFileAsync(
      "ffmpeg",
      [
        "-y", "-hide_banner", "-loglevel", "error",
        "-ss", "0.3", "-i", videoPath,
        "-vframes", "1",
        "-vf", "scale='min(480,iw)':-2",
        "-q:v", "4",
        outJpg,
      ],
      { timeout: 15000 }
    );
    if (fs.existsSync(outJpg)) return fs.readFileSync(outJpg);
  } catch {
    // optional
  }
  return undefined;
}

async function renderStoryWithMusic({
  srcPath,
  kind,
  audioPath,
  musicTitle,
  musicArtist,
  coverPath,
  lyricsJsonPath = "",
  musicDuration = 0,
  musicStart = 0,
  durationSec = null,
  musicCard = false,
  showLyrics = false,
  lyricStyle = "classic",
  keepOrigAudio = false,
  workDir,
}) {
  const W = 1080;
  const H = 1920;
  const outMp4 = path.join(workDir, "sw_music_hd.mp4");

  // Safely clamp musicStart so timestamps beyond song length never cause empty-audio FFmpeg failure
  let safeStart = Math.max(0, Number(musicStart) || 0);
  const mDur = Number(musicDuration) || 0;
  if (mDur > 0 && safeStart >= Math.max(0, mDur - 3)) {
    safeStart = 0;
  }

  const cardPng = musicCard
    ? await renderMusicCardPng(musicTitle, musicArtist, coverPath, path.join(workDir, "card.png"))
    : null;

  if (kind === "image") {
    let targetDur = Math.min(59.5, Math.max(5, Number(durationSec) || 15));
    if (mDur > 0) {
      targetDur = Math.min(targetDur, Math.max(3, mDur - safeStart));
    }
    const fadeOut = Math.max(0, targetDur - 1.0);
    const afilter = `afade=t=in:st=0:d=0.5,afade=t=out:st=${fadeOut.toFixed(2)}:d=1.0`;

    const lyricsAssets = showLyrics
      ? await buildLyricsOverlayAssets(
          lyricsJsonPath,
          safeStart,
          targetDur,
          Boolean(cardPng),
          workDir,
          lyricStyle,
          audioPath,
          musicTitle,
          musicArtist
        )
      : null;

    // Pre-render EXIF-transposed crisp 1080x1920 base frame via Pillow (never sideways on phone JPEGs!)
    const preJpg = await _prepareExifPhotoBase(srcPath, path.join(workDir, "base_frame.jpg"));
    const imgIn = preJpg || srcPath;
    const photoFps = lyricsAssets && lyricStyle === "scroll" ? 60 : 30;

    const args = [
      "-y", "-hide_banner", "-loglevel", "error",
      "-loop", "1", "-framerate", String(photoFps), "-t", targetDur.toFixed(2), "-i", imgIn,
      "-ss", safeStart.toFixed(2), "-t", targetDur.toFixed(2), "-i", audioPath,
    ];

    let nextIdx = 2;
    const fparts = [];
    let vLabel = "[0:v]";
    if (!preJpg) {
      fparts.push(
        `[0:v]split=2[bg0][fg0];` +
        `[bg0]scale=${W}:${H}:force_original_aspect_ratio=increase:flags=bilinear,crop=${W}:${H},boxblur=26:4,eq=brightness=-0.08:saturation=1.08[bg];` +
        `[fg0]scale=${W}:${H}:force_original_aspect_ratio=decrease:flags=lanczos[fg];` +
        `[bg][fg]overlay=(W-w)/2:(H-h)/2,fps=${photoFps},setsar=1[vbase]`
      );
      vLabel = "[vbase]";
    }
    if (lyricsAssets?.scrim && fs.existsSync(lyricsAssets.scrim)) {
      args.push("-i", lyricsAssets.scrim);
      fparts.push(`${vLabel}[${nextIdx}:v]overlay=0:0:format=auto[vsc]`);
      vLabel = "[vsc]";
      nextIdx++;
    }
    if (cardPng) {
      args.push("-i", cardPng);
      fparts.push(`${vLabel}[${nextIdx}:v]overlay=(W-w)/2:H-h-180:format=auto[vcd]`);
      vLabel = "[vcd]";
      nextIdx++;
    }
    if (lyricsAssets?.esc_ass) {
      fparts.push(`${vLabel}ass=filename='${lyricsAssets.esc_ass}':fontsdir='${lyricsAssets.esc_fontsdir}'[vly]`);
      vLabel = "[vly]";
    }
    fparts.push(`${vLabel}scale=in_range=full:out_range=tv:out_color_matrix=bt709,format=yuv420p[vfinal]`);
    fparts.push(`[1:a]${afilter}[aout]`);
    const fc = fparts.join(";");

    args.push(
      "-filter_complex", fc,
      "-map", "[vfinal]", "-map", "[aout]",
      "-c:v", "libx264", "-preset", photoFps >= 60 ? "veryfast" : "fast", "-crf", "18",
      "-maxrate", "6M", "-bufsize", "12M",
      "-profile:v", "high", "-level", "4.1", "-pix_fmt", "yuv420p",
      "-color_range", "tv", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709",
      "-r", String(photoFps), "-g", String(photoFps * 2),
      "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2",
      "-movflags", "+faststart", "-shortest",
      outMp4
    );
    await execFileAsync("ffmpeg", args, { timeout: 180000 });
    const sizeBytes = fs.statSync(outMp4).size;
    const thumb = await makeStoryThumbBuffer(outMp4, path.join(workDir, "swm_thumb.jpg"));
    return {
      filePath: outMp4,
      width: W,
      height: H,
      fps: photoFps,
      seconds: Math.max(1, Math.round(targetDur)),
      sizeBytes,
      sizeStr: fmtBytes(sizeBytes),
      thumb,
      hasLyrics: Boolean(lyricsAssets?.ass),
      lyricsSource: lyricsAssets?.source || "",
    };
  }

  // Video + Music (respects 90/270 phone rotation, preserves up to 60fps, fixes hasAudio via meta.aCodec!)
  const meta = await probeMedia(srcPath);
  const rot = await _probeVideoRotation(srcPath);
  let dispW = meta.width || 1080;
  let dispH = meta.height || 1920;
  if (rot === 90 || rot === 270) [dispW, dispH] = [dispH, dispW];

  const hasAudio = Boolean(meta.aCodec);
  let targetFps = (meta.fps || 30) >= 48 ? 60 : 30;
  let targetDur = Math.min(59.5, Math.max(3, Number(durationSec) || meta.duration || 15));
  if (mDur > 0) {
    targetDur = Math.min(targetDur, Math.max(3, mDur - safeStart));
  }
  const fadeOut = Math.max(0, targetDur - 1.0);
  const ratio = dispW / Math.max(dispH, 1);

  const lyricsAssets = showLyrics
    ? await buildLyricsOverlayAssets(
        lyricsJsonPath,
        safeStart,
        targetDur,
        Boolean(cardPng),
        workDir,
        lyricStyle,
        audioPath,
        musicTitle,
        musicArtist
      )
    : null;
  if (lyricsAssets && lyricStyle === "scroll") targetFps = 60;

  const vBase =
    ratio >= 0.48 && ratio <= 0.64
      ? `[0:v]scale=${W}:${H}:force_original_aspect_ratio=increase:flags=lanczos,crop=${W}:${H},fps=${targetFps},setsar=1[vbase]`
      : `[0:v]split=2[bg0][fg0];` +
        `[bg0]scale=${W}:${H}:force_original_aspect_ratio=increase:flags=bilinear,crop=${W}:${H},boxblur=26:4,eq=brightness=-0.08:saturation=1.08[bg];` +
        `[fg0]scale=${W}:${H}:force_original_aspect_ratio=decrease:flags=lanczos[fg];` +
        `[bg][fg]overlay=(W-w)/2:(H-h)/2,fps=${targetFps},setsar=1[vbase]`;

  const args = [
    "-y", "-hide_banner", "-loglevel", "error",
    "-t", targetDur.toFixed(2), "-i", srcPath,
    "-ss", safeStart.toFixed(2), "-t", targetDur.toFixed(2), "-i", audioPath,
  ];
  const parts = [vBase];
  let vLabel = "[vbase]";
  let nextIdx = 2;
  if (lyricsAssets?.scrim && fs.existsSync(lyricsAssets.scrim)) {
    args.push("-i", lyricsAssets.scrim);
    parts.push(`${vLabel}[${nextIdx}:v]overlay=0:0:format=auto[vsc]`);
    vLabel = "[vsc]";
    nextIdx++;
  }
  if (cardPng) {
    args.push("-i", cardPng);
    parts.push(`${vLabel}[${nextIdx}:v]overlay=(W-w)/2:H-h-180:format=auto[vov]`);
    vLabel = "[vov]";
    nextIdx++;
  }
  if (lyricsAssets?.esc_ass) {
    parts.push(`${vLabel}ass=filename='${lyricsAssets.esc_ass}':fontsdir='${lyricsAssets.esc_fontsdir}'[vly]`);
    vLabel = "[vly]";
  }
  parts.push(`${vLabel}format=yuv420p[vfinal]`);

  const mFade = `[1:a]afade=t=in:st=0:d=0.5,afade=t=out:st=${fadeOut.toFixed(2)}:d=1.0`;
  if (keepOrigAudio && hasAudio) {
    parts.push(`[0:a]volume=0.30[oa]`);
    parts.push(`${mFade},volume=1.0[ma]`);
    parts.push(`[oa][ma]amix=inputs=2:duration=first:dropout_transition=2[afinal]`);
  } else {
    parts.push(`${mFade}[afinal]`);
  }

  args.push(
    "-filter_complex", parts.join(";"),
    "-map", "[vfinal]", "-map", "[afinal]",
    "-c:v", "libx264", "-preset", targetFps >= 60 ? "veryfast" : "fast", "-crf", "18",
    "-maxrate", "6M", "-bufsize", "12M",
    "-profile:v", "high", "-level", "4.1", "-pix_fmt", "yuv420p",
    "-color_range", "tv", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709",
    "-r", String(targetFps), "-g", String(targetFps * 2),
    "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2",
    "-movflags", "+faststart", "-shortest",
    outMp4
  );
  await execFileAsync("ffmpeg", args, { timeout: 240000 });
  const sizeBytes = fs.statSync(outMp4).size;
  const thumb = await makeStoryThumbBuffer(outMp4, path.join(workDir, "swm_thumb.jpg"));
  return {
    filePath: outMp4,
    width: W,
    height: H,
    fps: targetFps,
    seconds: Math.max(1, Math.round(targetDur)),
    sizeBytes,
    sizeStr: fmtBytes(sizeBytes),
    thumb,
    hasLyrics: Boolean(lyricsAssets?.ass),
    lyricsSource: lyricsAssets?.source || "",
  };
}

// =========================================================================
// --- STANDALONE IG-STORY HD BRIDGE (.igs / .igstat / .igrm) ---
// =========================================================================

function parseIgStoryArgs(raw, { extractSourceUrl = false } = {}) {
  const tokens = String(raw || "").trim().split(/\s+/).filter(Boolean);
  let source_url = "";
  let close_friends = false;
  let music_card = false;
  let show_lyrics = null; // tri-state: null = follow cfg.swmLyrics, true/false = explicit override
  let lyric_style = null; // null = follow cfg.swmLyricStyle
  let keep_orig_audio = false;
  let duration = null;
  let music_start = 0;
  let slide = 1;
  let resolution = "1080";
  const queryParts = [];

  const parseTime = (s) => {
    const mmss = String(s).match(/^(\d{1,2}):(\d{2})$/);
    if (mmss) return parseInt(mmss[1], 10) * 60 + parseInt(mmss[2], 10);
    const secOnly = String(s).match(/^(\d{1,3})s?$/i);
    if (secOnly) return parseInt(secOnly[1], 10);
    return null;
  };

  for (const tok of tokens) {
    const low = tok.toLowerCase();
    if (extractSourceUrl && !source_url && /^https?:\/\//i.test(tok)) {
      source_url = tok.replace(/[.,!?;:'")\]}]+$/, "");
      continue;
    }
    if (low === "cf" || low === "closefriends" || low === "besties") {
      close_friends = true;
      continue;
    }
    if (low === "card" || low === "musiccard" || low === "kartu") {
      music_card = true;
      continue;
    }
    if (low === "nocard" || low === "tanpakartu" || low === "-card") {
      music_card = false;
      continue;
    }
    if (low === "lirik" || low === "lyric" || low === "lyrics") {
      show_lyrics = true;
      continue;
    }
    if (low === "nolirik" || low === "nolyric" || low === "nolyrics" || low === "tanpalirik" || low === "-lirik" || low === "-lyric") {
      show_lyrics = false;
      continue;
    }
    const styleKV = low.match(/^(?:style|anim|animasi|gaya)[=:]([a-z0-9]+)$/);
    if (styleKV && normalizeLyricStyle(styleKV[1])) {
      lyric_style = normalizeLyricStyle(styleKV[1]);
      if (show_lyrics === null) show_lyrics = true;
      continue;
    }
    if (/^(?:classic|kinetic|typewriter|ketik|scroll|carousel)$/.test(low)) {
      lyric_style = normalizeLyricStyle(low);
      if (show_lyrics === null) show_lyrics = true;
      continue;
    }
    if (low === "orig" || low === "mix") {
      keep_orig_audio = true;
      continue;
    }
    const slM = low.match(/^(?:slide[=:]|#)(\d{1,2})$/);
    if (slM) {
      slide = Math.min(20, Math.max(1, parseInt(slM[1], 10)));
      continue;
    }
    if (extractSourceUrl && /^(?:4k|2160p?|1440p?|1080p?|720p?)$/.test(low)) {
      resolution = low === "4k" ? "2160" : low.replace("p", "");
      continue;
    }
    const durM = low.match(/^dur[=:](\d{1,2})s?$/);
    if (durM) {
      duration = Math.min(60, Math.max(5, parseInt(durM[1], 10)));
      continue;
    }
    const stM = low.match(/^(?:start[=:]|@)(\d{1,2}:\d{2}|\d{1,3}s?)$/);
    if (stM) {
      const parsed = parseTime(stM[1]);
      if (parsed !== null) {
        music_start = parsed;
        continue;
      }
    }
    const rangeM = tok.match(/^(\d{1,2}:\d{2})[-–](\d{1,2}:\d{2})$/);
    if (rangeM) {
      const s = parseTime(rangeM[1]);
      const e = parseTime(rangeM[2]);
      if (s !== null && e !== null && e > s) {
        music_start = s;
        duration = Math.min(60, Math.max(5, e - s));
        continue;
      }
    }
    if (/^\d{1,2}:\d{2}$/.test(tok)) {
      const parsed = parseTime(tok);
      if (parsed !== null) {
        music_start = parsed;
        continue;
      }
    }
    queryParts.push(tok);
  }

  return {
    source_url,
    close_friends,
    music_card,
    show_lyrics,
    lyric_style,
    keep_orig_audio,
    duration,
    music_start,
    slide,
    resolution,
    music_query: queryParts.join(" ").trim(),
  };
}

async function callIgBridge(endpoint, { method = "GET", body = null, timeoutMs = 240000 } = {}) {
  const base = (process.env.IG_BRIDGE_URL || "http://127.0.0.1:18767").replace(/\/+$/, "");
  const secret = (process.env.IG_BRIDGE_SECRET || "").trim();
  const headers = { "X-IG-Bridge-Secret": secret };
  const opts = { method, headers, signal: AbortSignal.timeout(timeoutMs) };
  if (body !== null) {
    headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(`${base}${endpoint}`, opts);
  } catch (err) {
    throw new Error(`Service IG-Story tidak terjangkau (${err.message}). Cek: systemctl status ig-story`);
  }
  const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `IG Bridge HTTP ${res.status}`);
  }
  return data;
}

function buildHelpText(rawTopic = "") {
  const tier = getTier();
  const topic = String(rawTopic || "").trim().toLowerCase();

  // --- SUB-GUIDE 1: STORY WA & MUSIK (.help sw) ---
  if (/^(?:sw|story|swm|musik|music|lirik|lyric|swlyric)$/.test(topic)) {
    const canMusic = tier !== "lite";
    return (
      `🎬 *PANDUAN LENGKAP: STORY WA JERNIH${canMusic ? " & MUSIK" : ""}*\n\n` +
      `1️⃣ *Upload Foto/Video Anti Buram:*\n` +
      `• Kirim foto/video dari galeri sebagai *Dokumen* ke *Chat Sendiri*, lalu isi caption \`.sw Halo!\`\n` +
      `• Atau kirim fotonya dulu, lalu *reply* pakai \`.sw\`.\n` +
      `• *Story Tulisan:* ketik \`.sw Lagi santai nih\`.\n` +
      (canMusic
        ? `• *Langsung dari Link Sosmed:* ketik \`.sw <link TikTok/IG/YT/X>\` — otomatis unduh tanpa watermark & langsung jadi Story!\n\n` +
          `2️⃣ *Story + Musik & Lirik Otomatis (\`.swm\`):*\n` +
          `• Kirim foto/video pakai caption: \`.swm bernadya untungnya\`\n` +
          `  *(bisa juga paste link Spotify / YouTube)*\n` +
          `• *Langkahnya super gampang:*\n` +
          `  1. Pilih nomor lagu (*1–10*) yang muncul\n` +
          `  2. Dengerin *preview lagu full* yang dikirim bot\n` +
          `  3. Ketik \`ok\` (atau pilih detik dulu, misal \`0:45\` atau \`0:45-1:05\`)\n` +
          `  4. Bot kirim *preview video hasil jadinya* dulu biar kamu bisa tonton!\n` +
          `  5. Kalau udah cocok, ketik \`ok\` / \`gas\` buat langsung upload ke Story WA!\n\n` +
          `✨ *Opsi tambahan saat balas preview (bebas digabung):*\n` +
          `• \`0:45\` → mulai musik dari detik 0:45\n` +
          `• \`0:45-1:05\` → potong musik dari 0:45 sampai 1:05\n` +
          `• \`card\` / \`nocard\` → tampilkan / sembunyikan kartu judul lagu\n` +
          `• \`lirik\` / \`nolirik\` → nyalain / matiin lirik sinkron\n` +
          `• \`style=1..4\` → ganti animasi lirik (\`1\` classic, \`2\` kinetic, \`3\` ketik, \`4\` scroll)\n` +
          `• \`dur=20\` → atur durasi foto jadi 20 detik (maks 60)\n` +
          `• \`orig\` → pertahankan suara asli video pelan-pelan\n` +
          `• \`| Caption kamu\` → tambah caption di Story\n` +
          `  _Contoh: \`0:52 card scroll | Lagi nyantai\`_\n\n` +
          `🎤 *Atur Lirik Default:*\n` +
          `• \`.swlyric on\` / \`off\` — nyalain atau matiin lirik otomatis\n` +
          `• \`.swlyric 1\` / \`2\` / \`3\` / \`4\` — pilih gaya animasi lirik favoritmu\n\n`
        : `\n`) +
      `🔄 *Privasi & Hapus Story:*\n` +
      `Nggak perlu setting apa-apa! Privasi (siapa yang bisa lihat) & hapus Story otomatis ngikutin WhatsApp di HP kamu.\n\n` +
      `⬅️ _Ketik \`.help\` untuk kembali ke menu utama._`
    );
  }

  // --- SUB-GUIDE 2: STIKER & STIKER BERSUARA (.help stiker) ---
  if (/^(?:s|stiker|sticker|sa|audio|toimg)$/.test(topic)) {
    return (
      `🎨 *PANDUAN LENGKAP: STIKER & STIKER BERSUARA*\n\n` +
      `1️⃣ *Stiker Biasa & Stiker Gerak (\`.s\`):*\n` +
      `• Kirim foto / video / GIF pakai caption \`.s\` *(atau reply pesannya pakai \`.s\`)*.\n` +
      `• *Ganti nama pack & pembuat:* \`.s Koleksi Gw | Namamu\`\n` +
      `• *Potong bagian video:* \`.s 0:05-0:10\` _(maksimal 6 detik biar halus!)_\n` +
      `• *Ambil stiker orang:* reply stiker pakai \`.s Nama Pack | Namamu\` *(kalau stikernya bersuara, suaranya otomatis ikut terjaga!)*\n\n` +
      `2️⃣ *Stiker Bersuara (\`.sa\`):*\n` +
      `• *Dari Video langsung:* kirim/reply video pakai \`.sa\` (bisa potong detik: \`.sa 0:05-0:12\`).\n` +
      `• *Gabung Foto/Stiker + Suara VN/Lagu (2 cara gampang):*\n` +
      `  👉 *Cara 1:* reply *Audio / VN* pakai \`.sa\`, lalu ikuti petunjuk bot untuk kirim Foto/Video-nya.\n` +
      `  👉 *Cara 2:* reply *Foto / Stiker* pakai \`.sa\` *(atau Video pakai \`.sa mix\`)*, lalu balas dengan Audio / VN-nya.\n\n` +
      `3️⃣ *Ubah Stiker Jadi Foto (\`.toimg\`):*\n` +
      `• Reply stiker apa saja lalu ketik \`.toimg\` → langsung jadi gambar PNG!\n\n` +
      `⬅️ _Ketik \`.help\` untuk kembali ke menu utama._`
    );
  }

  // --- SUB-GUIDE 3: PRIVASI, AFK, ANTI-DELETE & GRUP (.help privasi) ---
  if (/^(?:privasi|privacy|afk|pm|pmguard|antidel|antidelete|grup|group)$/.test(topic)) {
    const canAntiDel = tier !== "lite";
    return (
      `🕵️ *PANDUAN LENGKAP: PRIVASI, AFK & GRUP*\n\n` +
      (canAntiDel
        ? `1️⃣ *Anti-Delete Pesan (\`.antidel\`):*\n` +
          `• \`.antidel on\` — Kalau ada orang hapus chat/foto/video/VN/stiker, aslinya langsung diselamatkan & dikirim ke *Chat Sendiri*!\n` +
          `• \`.antidel off\` — Matikan fitur Anti-Delete.\n` +
          `• \`.antidel\` — Cek apakah sedang aktif.\n\n`
        : ``) +
      `💤 *Mode AFK / Auto-Balas (\`.afk\`):*\n` +
      `• \`.afk Lagi di jalan\` — Kalau ada yang chat atau mention kamu, bot otomatis membalas alasanmu.\n` +
      `• Begitu kamu kirim chat apa pun lagi, AFK langsung mati otomatis.\n` +
      `• \`.afkcd 30\` — Atur jeda balas AFK di chat pribadi (dalam detik, \`0\` = balas tiap pesan).\n\n` +
      `🛡️ *Anti-Spam Chat Baru (\`.pmguard\`):*\n` +
      `• \`.pmguard on\` / \`off\` — Saring orang baru yang belum kamu izinkan (spam 5x otomatis diblokir).\n` +
      `• \`.approve\` — Ketik di chat orang tersebut buat mengizinkan.\n` +
      `• \`.disapprove\` — Cabut izinnya.\n` +
      `• \`.list\` — Lihat daftar kontak yang diizinkan.\n\n` +
      `👥 *Bantuan Chat & Grup:*\n` +
      `• \`.del\` — Reply pesan lalu ketik \`.del\` untuk menghapus pesan.\n` +
      `• \`.hidetag Halo semuanya!\` — Panggil semua anggota grup secara rapi (tanpa daftar @ panjang).\n` +
      `• \`.tagall Halo!\` — Panggil semua anggota grup lengkap dengan daftar nama.\n` +
      `• \`.kick\` — Reply/mention anggota yang mau dikeluarkan *(khusus admin grup)*.\n\n` +
      `⬅️ _Ketik \`.help\` untuk kembali ke menu utama._`
    );
  }

  // --- SUB-GUIDE 4: IG STORY (OWNER ONLY - .help ig) ---
  if (tier === "owner" && /^(?:ig|igs|igstory)$/.test(topic)) {
    return (
      `📸 *PANDUAN INSTAGRAM STORY HD (OWNER)*\n\n` +
      `• \`.igs\` — Reply/kirim foto, video, atau link sosmed untuk upload HD 1080×1920 ke IG Story.\n` +
      `• *Opsi tambahan (bebas digabung):*\n` +
      `  👉 \`cf\` — upload khusus *Close Friends*\n` +
      `  👉 \`card\` — tampilkan kartu musik\n` +
      `  👉 \`lirik\` / \`nolirik\` / \`style=1..4\` — lirik sinkron\n` +
      `  👉 \`dur=20\` / \`orig\` / \`slide=2\` / \`<judul lagu> 0:45\`\n` +
      `  _Contoh: \`.igs cf card bernadya untungnya 0:45\`_\n` +
      `• \`.igstat\` — Cek status akun & kuota IG Story (\`.igstat live\` untuk cek real-time).\n` +
      `• \`.igrm\` / \`.iglist\` — Lihat atau hapus IG Story aktif.\n\n` +
      `⬅️ _Ketik \`.help\` untuk kembali ke menu utama._`
    );
  }

  // --- MENU 1: PAKET LITE ---
  if (tier === "lite") {
    return (
      `✨ *PANDUAN USERBOT WA*  \`[PAKET LITE]\`\n\n` +
      `📌 *Cara Pakai (Gampang Banget!):*\n` +
      `• Semua perintah pakai titik \`.\` di depan (bisa ketik \`.help\` atau \`.menu\`).\n` +
      `• Cukup ketik di *Chat Sendiri* (chat ke nomor sendiri) biar rapi — cuma kamu yang bisa pakai!\n\n` +
      `🎬 *1. STORY WA JERNIH (ANTI BURAM)*\n` +
      `• \`.sw\` — Upload foto/video biar Story WA nggak pecah!\n` +
      `  _Caranya: kirim foto/video sebagai *Dokumen* ke Chat Sendiri + caption \`.sw Halo!\` (atau reply dokumennya pakai \`.sw\`)._\n` +
      `• \`.sw Lagi santai nih\` — Bikin Story tulisan.\n` +
      `  🔄 _Privasi & hapus Story otomatis ngikutin HP kamu._\n\n` +
      `🎨 *2. STIKER INSTAN & STIKER BERSUARA*\n` +
      `• \`.s\` — Reply/kirim foto, video, atau GIF langsung jadi stiker halus!\n` +
      `• \`.sa\` — Bikin *Stiker Bersuara* 🔊 dari video, atau gabung foto + VN/lagu.\n` +
      `• \`.toimg\` — Reply stiker buat dibalikin jadi foto biasa.\n` +
      `  👉 _Mau kasih nama pack / potong detik? Ketik \`.help stiker\`_\n\n` +
      `💤 *3. AFK & ANTI-SPAM*\n` +
      `• \`.afk Lagi tidur\` — Balas otomatis pas sibuk (langsung mati pas kamu chat lagi).\n` +
      `• \`.pmguard on\` / \`off\` — Saring chat dari nomor baru biar bebas spam.\n` +
      `  👉 _Pengaturan lengkapnya: ketik \`.help privasi\`_\n\n` +
      `👥 *4. CHAT & GRUP*\n` +
      `• \`.del\` — Reply pesan buat hapus cepat.\n` +
      `• \`.hidetag Halo!\` • \`.tagall Halo!\` • \`.kick\` — Khusus di grup.\n\n` +
      `📖 *Panduan Detail:* \`.help sw\` • \`.help stiker\` • \`.help privasi\`\n` +
      `🚀 _Mau Story + Musik & Lirik, Download TikTok/IG/YT tanpa watermark & Anti-Delete? Upgrade ke paket *FULL* via \`/ubot\` di bot utama!_`
    );
  }

  // --- MENU 2: PAKET FULL ---
  if (tier === "full") {
    return (
      `🔥 *PANDUAN USERBOT WA*  \`[PAKET FULL]\`\n\n` +
      `📌 *Cara Pakai (Gampang Banget!):*\n` +
      `• Semua perintah pakai titik \`.\` di depan (bisa juga ketik \`.menu\`).\n` +
      `• Cukup ketik di *Chat Sendiri* (chat ke nomor sendiri) biar rapi — cuma kamu yang bisa pakai!\n\n` +
      `🎬 *1. STORY WA JERNIH (ANTI BURAM)*\n` +
      `• \`.sw\` — Upload foto/video biar Story WA nggak pecah!\n` +
      `  _Caranya: kirim foto/video sebagai *Dokumen* ke Chat Sendiri + caption \`.sw Halo!\` (atau reply dokumennya pakai \`.sw\`)._\n` +
      `• \`.sw <link TikTok/IG/YT>\` — Ambil video sosmed tanpa watermark & langsung jadi Story!\n` +
      `• \`.sw Lagi santai nih\` — Bikin Story tulisan.\n\n` +
      `🎵 *2. STORY WA + MUSIK & LIRIK OTOMATIS*\n` +
      `• \`.swm <judul lagu>\` — Tambah musik + lirik keren ke foto/video kamu!\n` +
      `  _Contoh: kirim foto pakai caption \`.swm bernadya untungnya\`_\n` +
      `  _Alurnya simpel: pilih lagu (1–10) → dengar lagunya → cek *preview video* dulu → cocok baru ketik \`ok\` buat upload!_\n` +
      `• \`.swlyric\` — Nyalain/matiin lirik & pilih 4 gaya animasi lirik.\n` +
      `  🔄 _Privasi & hapus Story otomatis ngikutin HP kamu._\n` +
      `  👉 _Trik atur detik, kartu musik & lirik: ketik \`.help sw\`_\n\n` +
      `🎨 *3. STIKER INSTAN & STIKER BERSUARA*\n` +
      `• \`.s\` — Reply/kirim foto, video, atau GIF langsung jadi stiker halus!\n` +
      `• \`.sa\` — Bikin *Stiker Bersuara* 🔊 dari video, atau gabung foto + VN/lagu.\n` +
      `• \`.toimg\` — Reply stiker buat dibalikin jadi foto biasa.\n` +
      `  👉 _Cara kasih nama pack, potong detik & gabung suara: ketik \`.help stiker\`_\n\n` +
      `📥 *4. DOWNLOAD SOSMED TANPA WATERMARK*\n` +
      `• \`.dl <link>\` — Download video/foto/lagu dari TikTok, IG, YouTube, X, Pinterest, FB, Threads, Spotify, dll langsung ke chat!\n` +
      `  _Bisa juga reply pesan yang ada link-nya lalu ketik \`.dl\`._\n\n` +
      `🕵️ *5. ANTI-DELETE, AFK & ANTI-SPAM*\n` +
      `• \`.antidel on\` / \`off\` — Kalau orang hapus chat/foto/VN, isinya otomatis dikirim ke Chat Sendiri!\n` +
      `• \`.afk Lagi tidur\` — Balas otomatis pas sibuk (langsung mati pas kamu chat lagi).\n` +
      `• \`.pmguard on\` / \`off\` — Saring chat nomor baru biar bebas spam.\n` +
      `  👉 _Panduan lengkapnya: ketik \`.help privasi\`_\n\n` +
      `👥 *6. CHAT & GRUP*\n` +
      `• \`.del\` — Reply pesan buat hapus cepat.\n` +
      `• \`.hidetag Halo!\` • \`.tagall Halo!\` • \`.kick\` — Khusus di grup.\n\n` +
      `📖 *Panduan Detail:* \`.help sw\` • \`.help stiker\` • \`.help privasi\`\n` +
      `💡 _Cek masa aktif / perpanjang sewa: chat bot utama dengan \`/mybot\` atau \`/ubot\`._`
    );
  }

  // --- MENU 3: OWNER ---
  return (
    `🛡️ *PANDUAN USERBOT WA*  \`[OWNER]\`\n\n` +
    `📌 *Cara Pakai:* Semua perintah pakai titik \`.\` di depan (bisa ketik \`.help\` atau \`.menu\`).\n\n` +
    `🎬 *1. STORY WA JERNIH & AUTO MUSIK*\n` +
    `• \`.sw\` — Upload foto/video/dokumen anti buram (4K 120fps), tulisan, atau \`.sw <link sosmed>\`.\n` +
    `• \`.swm <judul lagu>\` — Story WA HD + Musik + Lirik (pilih 10 lagu → preview audio → *preview video* → ketik \`ok\` langsung upload!).\n` +
    `• \`.swlyric\` — Toggle lirik & pilih 4 animasi (\`1\` classic, \`2\` kinetic, \`3\` ketik, \`4\` scroll).\n` +
    `  🔄 _Privasi & hapus Story otomatis sinkron dengan HP._\n\n` +
    `📸 *2. INSTAGRAM STORY HD (AKUN 2ND)*\n` +
    `• \`.igs\` — Upload foto/video/link ke IG Story HD (+ \`cf\`, \`card\`, musik & lirik).\n` +
    `• \`.igstat\` • \`.igrm\` — Cek status/kuota & hapus IG Story aktif.\n\n` +
    `🎨 *3. STIKER & DOWNLOAD SOSMED*\n` +
    `• \`.s\` — Foto/Video/GIF/Stiker → stiker WA halus.\n` +
    `• \`.sa\` — Bikin *Stiker Bersuara* 🔊 (dari video atau gabung foto + VN/audio).\n` +
    `• \`.toimg\` — Stiker → gambar PNG.\n` +
    `• \`.dl <link>\` — Download TikTok/IG/YT/X/Spotify/dll tanpa watermark.\n\n` +
    `🕵️ *4. ANTI-DELETE, AFK & PRIVASI*\n` +
    `• \`.antidel on\` / \`off\` • \`.afk <alasan>\` • \`.pmguard on\` / \`off\`\n\n` +
    `🧰 *5. GRUP & SISTEM*\n` +
    `• \`.del\` • \`.hidetag <teks>\` • \`.tagall <teks>\` • \`.kick\`\n` +
    `• \`.ping\` • \`.info\` • \`.id\` • \`.secstatus\`\n\n` +
    `📖 *Panduan Detail:* \`.help sw\` • \`.help stiker\` • \`.help privasi\` • \`.help ig\``
  );
}

export async function handleUserbotMessage(sock, msg, botSentIds) {
  try {
    if (!msg?.message || !msg?.key?.remoteJid) return;
    const jid = msg.key.remoteJid;
    if (jid === "status@broadcast" || jid.endsWith("@newsletter")) return;
    if (msg.key.fromMe && botSentIds.has(msg.key.id)) return;

    const isGroup = jid.endsWith("@g.us");
    const selfJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : "";
    const senderJid = isGroup ? msg.key.participant || jid : jid;

    // Collect real @s.whatsapp.net contacts automatically for HD Story statusJidList
    const candidatePn = msg.key.participantPn || msg.key.senderPn || (!isGroup ? jid : msg.key.participant);
    if (candidatePn && candidatePn.endsWith("@s.whatsapp.net")) addSyncedContacts([candidatePn]);

    const text = getText(msg.message);
    const ctx = getCtx(msg.message);

    // =====================================================================
    // --- INCOMING MESSAGES (FROM OTHERS): AFK & OPTIONAL PM GUARD ---
    // =====================================================================
    if (!msg.key.fromMe) {
      const senderNum = jidToNum(msg.key.participantPn || msg.key.senderPn || senderJid);
      const isWhite = pmWhitelist.has(senderNum);
      const isMuted = TEMP_MUTE.has(senderNum) && Date.now() < TEMP_MUTE.get(senderNum);

      if (cfg.afk) {
        const dur = fmtDur((Date.now() - cfg.afk.since) / 1000);
        if (!isGroup) {
          const cdSec = Math.max(0, Number(cfg.afkCooldownSec ?? 15));
          const inCd = cdSec > 0 && AFK_COOLDOWN.has(senderNum) && Date.now() < AFK_COOLDOWN.get(senderNum);
          if (!inCd) {
            if (cdSec > 0) AFK_COOLDOWN.set(senderNum, Date.now() + cdSec * 1000);
            await sock.sendMessage(
              jid,
              { text: `💤 *Lagi AFK nih — Alasan:* ${cfg.afk.reason}\n⏳ _(Sejak ${dur} yang lalu)_` },
              { quoted: msg }
            );
          }
          return;
        }
        const myNums = new Set([jidToNum(selfJid), jidToNum(sock.user?.lid || "")].filter(Boolean));
        const mentioned = (ctx?.mentionedJid || []).some((m) => myNums.has(jidToNum(m)));
        const repliedToMe = ctx?.participant && myNums.has(jidToNum(ctx.participant));
        if (mentioned || repliedToMe) {
          await sock.sendMessage(
            jid,
            { text: `💤 *Lagi AFK — Alasan:* ${cfg.afk.reason}\n⏳ _(Sejak ${dur} yang lalu)_` },
            { quoted: msg }
          );
        }
        return;
      }

      if (!isGroup && cfg.pmguard && !isWhite && senderNum && senderNum !== jidToNum(selfJid)) {
        const c = (spamTracker[senderNum] || 0) + 1;
        spamTracker[senderNum] = c;
        saveJson("spam_tracker.json", spamTracker);
        if (c >= (cfg.maxPmWarns || 5)) {
          await sock.sendMessage(jid, { text: "🚫 *Limit chat PM tercapai. Nomor diblokir otomatis.*" }, { quoted: msg });
          try { await sock.updateBlockStatus(jid, "block"); } catch {}
          return;
        }
        if (!isMuted) {
          await sock.sendMessage(
            jid,
            { text: `🙏 *PM Guard Aktif.* Mohon tunggu balasan / approve dulu ya.\n⏳ Status: *${c}/${cfg.maxPmWarns || 5}*` },
            { quoted: msg }
          );
        }
      }
      return;
    }

    // =====================================================================
    // --- OUTGOING MESSAGES (FROM YOURSELF): SELF-BOT COMMANDS ---
    // =====================================================================
    const reply = (txt) => sock.sendMessage(jid, { text: txt }, { quoted: msg });

    // Check if replying to an active 2-step Sound Sticker Mix session (works even for media-only VN/Audio/Sticker replies!)
    if (ctx?.stanzaId && SOUND_MIX_SESSIONS.has(ctx.stanzaId) && (!text || !text.startsWith("."))) {
      const sess = SOUND_MIX_SESSIONS.get(ctx.stanzaId);
      const low = String(text || "").trim().toLowerCase();
      if (["cancel", "batal", "stop", "0"].includes(low)) {
        SOUND_MIX_SESSIONS.delete(ctx.stanzaId);
        if (sess.workDir) fs.rmSync(sess.workDir, { recursive: true, force: true });
        return reply("❌ Pembuatan stiker bersuara dibatalkan.");
      }

      const step2Dir = path.join(os.tmpdir(), `stk_mix2_${Date.now()}_${Math.floor(Math.random() * 1e4)}`);
      fs.mkdirSync(step2Dir, { recursive: true, mode: 0o700 });
      try {
        const repMedia = await downloadMediaFromSelfOrReply(sock, msg, step2Dir, {
          allowSelf: true,
          allowQuoted: false,
          namePrefix: "s2_",
        });
        const repSoundMeta =
          repMedia?.kind === "sticker"
            ? resolveSoundStickerTarget(msg, { allowSelf: true, allowQuoted: false })
            : null;
        const r2 = parseSoundRangeArgs(text || "", { defaultAudioDur: sess.audioDur || 10, maxAudioDur: 20 });
        const [p2, a2] = r2.restText ? r2.restText.split("|").map((s) => (s || "").trim()) : ["", ""];
        const packName = p2 || sess.packName || process.env.BOT_NAME || "WA Userbot";
        const author = a2 || sess.author || "HD Sticker";

        if (sess.need === "audio") {
          if (!repMedia || (!["audio", "video"].includes(repMedia.kind) && !repSoundMeta)) {
            return reply(
              "🔊 Reply pesan bot tadi dengan *Audio / Voice Note / Video* (atau *Stiker Bersuara*) untuk suaranya!\n" +
              "_Opsional tambah detik di caption video/dokumen mis. `0:10-0:18`, atau ketik `batal`._"
            );
          }
          SOUND_MIX_SESSIONS.delete(ctx.stanzaId);
          try {
            const webpBuf = await buildStickerWebpBuffer(sess.visualPath, sess.visualKind, {
              packName,
              author,
              startOffset: sess.visualStart || 0,
              maxDuration: sess.visualDur || 6,
              workDir: step2Dir,
            });
            let oggBuf = null;
            let oggSec = 3;
            let emoji = "🎵";
            if (repSoundMeta) {
              oggBuf = await downloadSoundStickerAudio(sock, repSoundMeta);
              oggSec = repSoundMeta.seconds || 3;
              emoji = repSoundMeta.emoji || "🎵";
            } else {
              const aStart = r2.hasRange || r2.startOffset > 0 ? r2.startOffset : (sess.audioStart || 0);
              const aDur = r2.hasRange || /dur/i.test(text || "") ? r2.audioDur : (sess.audioDur || 10);
              const oggRes = await extractSoundStickerOgg(repMedia.filePath, path.join(step2Dir, "sound.ogg"), {
                startOffset: aStart,
                maxSec: aDur,
              });
              if (!oggRes?.oggBuf?.length) {
                return reply("❌ Media sumber suara tidak memiliki trek audio yang bisa diambil.");
              }
              oggBuf = oggRes.oggBuf;
              oggSec = oggRes.seconds;
            }
            return await sendSoundSticker(sock, jid, webpBuf, oggBuf, { quoted: msg, emoji, seconds: oggSec });
          } finally {
            if (sess.workDir) fs.rmSync(sess.workDir, { recursive: true, force: true });
          }
        }

        // sess.need === "visual"
        if (!repMedia || !["image", "sticker", "video"].includes(repMedia.kind)) {
          return reply(
            "🎨 Reply pesan bot tadi dengan *Foto / Stiker / Video / GIF* untuk visual stikernya!\n" +
            "_Opsional tambah potongan detik video di caption mis. `0:02-0:06 Pack | Author`, atau ketik `batal`._"
          );
        }
        SOUND_MIX_SESSIONS.delete(ctx.stanzaId);
        try {
          const vStart = r2.hasRange || r2.startOffset > 0 ? r2.visualStart : 0;
          const vDur = r2.hasRange ? r2.visualDur : Math.min(6, sess.audioDur || 6);
          const webpBuf = await buildStickerWebpBuffer(repMedia.filePath, repMedia.kind, {
            packName,
            author,
            startOffset: vStart,
            maxDuration: vDur,
            workDir: step2Dir,
          });
          const oggRes = await extractSoundStickerOgg(sess.audioPath, path.join(step2Dir, "sound.ogg"), {
            startOffset: sess.audioStart || 0,
            maxSec: sess.audioDur || 10,
          });
          if (!oggRes?.oggBuf?.length) {
            return reply("❌ Audio tersimpan tidak bisa diproses.");
          }
          return await sendSoundSticker(sock, jid, webpBuf, oggRes.oggBuf, {
            quoted: msg,
            emoji: "🎵",
            seconds: oggRes.seconds,
          });
        } finally {
          if (sess.workDir) fs.rmSync(sess.workDir, { recursive: true, force: true });
        }
      } catch (err) {
        return reply(`❌ *Gagal gabung stiker audio:* ${err.message}`);
      } finally {
        fs.rmSync(step2Dir, { recursive: true, force: true });
      }
    }

    // Check if replying to (or directly answering in same chat) an active .swm Rendered Video Preview confirmation!
    let swmRenderSess = null;
    let swmRenderExplicit = false;
    if (text && !text.startsWith(".")) {
      if (ctx?.stanzaId && SWM_RENDER_SESSIONS.has(ctx.stanzaId)) {
        swmRenderSess = SWM_RENDER_SESSIONS.get(ctx.stanzaId);
        swmRenderExplicit = true;
      } else if (!ctx?.stanzaId && SWM_RENDER_SESSIONS.size > 0) {
        let latestSess = null;
        let latestTs = 0;
        for (const s of SWM_RENDER_SESSIONS.values()) {
          if (s.chatJid === jid && s.createdAt > latestTs) {
            latestTs = s.createdAt;
            latestSess = s;
          }
        }
        let newerOtherExists = false;
        for (const p of SWM_PREVIEW_SESSIONS.values()) {
          if (p.chatJid === jid && p.createdAt > latestTs) { newerOtherExists = true; break; }
        }
        if (!newerOtherExists) {
          for (const p of SWM_PICKER_SESSIONS.values()) {
            if (p.chatJid === jid && p.createdAt > latestTs) { newerOtherExists = true; break; }
          }
        }
        if (latestSess && !newerOtherExists) {
          swmRenderSess = latestSess;
          swmRenderExplicit = false;
        }
      }
    }
    if (swmRenderSess) {
      const parsed = parseSwmPreviewReply(text, swmRenderSess.opts, swmRenderSess.storyCaption, {
        isExplicitReply: swmRenderExplicit,
        musicDuration: swmRenderSess.musicDuration,
      });
      if (parsed.action === "cancel") {
        deleteSwmRenderSession(swmRenderSess, { removeWorkDir: true });
        return reply("❌ Upload Story + Musik dibatalkan.");
      }
      if (parsed.action === "back") {
        if (swmRenderSess.pickerResults?.length) {
          deleteSwmRenderSession(swmRenderSess, { removeWorkDir: false });
          for (const p of [
            swmRenderSess.audioPath,
            swmRenderSess.coverPath,
            swmRenderSess.lyricsJsonPath,
            swmRenderSess.rendered?.filePath,
          ]) {
            if (p) fs.rmSync(p, { force: true });
          }
          const menuText = formatSwmPickerMenuText(
            swmRenderSess.pickerQuery || swmRenderSess.opts?.music_query || "Lagu",
            swmRenderSess.pickerResults,
            swmRenderSess.opts,
            swmRenderSess.storyCaption
          );
          const sentBack = await reply(menuText);
          if (sentBack?.key?.id) {
            SWM_PICKER_SESSIONS.set(sentBack.key.id, {
              chatJid: jid,
              mediaPath: swmRenderSess.mediaPath,
              mediaKind: swmRenderSess.mediaKind,
              workDir: swmRenderSess.workDir,
              query: swmRenderSess.pickerQuery || swmRenderSess.opts?.music_query || "Lagu",
              results: swmRenderSess.pickerResults,
              opts: swmRenderSess.opts,
              storyCaption: swmRenderSess.storyCaption,
              createdAt: Date.now(),
            });
          }
          return;
        }
        return reply("⚠️ Lagu ini dari link langsung (bukan daftar 10 lagu). Balas `ok` buat upload, ubah detik/opsi buat render ulang, atau `0` batal.");
      }
      if (parsed.action === "out_of_range") {
        return reply(
          `⚠️ Detik \`${formatSecMMSS(parsed.requestedStart)}\` melebihi durasi lagu (\`${formatSecMMSS(parsed.musicDuration)}\`).\n` +
          `Balas dengan detik yang valid (mis. \`0:45\`), \`ok\` buat upload, atau \`0\` batal.`
        );
      }
      if (parsed.action === "invalid") {
        return reply(
          `⚠️ Perintah belum dikenali. Balas preview video di atas:\n` +
          `• \`ok\` / \`gas\` / \`upload\` — langsung upload ke Story WA\n` +
          `• \`0:45\` / \`0:45-1:05\` / \`lirik\` / \`nolirik\` / \`style=1..4\` / \`card\` / \`| Caption\` — edit & render ulang\n` +
          `${swmRenderSess.pickerResults?.length ? "• `ganti` — pilih ulang dari 10 lagu tadi\n" : ""}` +
          `• \`0\` / \`batal\` — batalkan`
        );
      }
      if (parsed.action === "confirm") {
        deleteSwmRenderSession(swmRenderSess, { removeWorkDir: false });
        const forceRetryLyrics =
          Boolean(parsed.opts.show_lyrics) &&
          !swmRenderSess.rendered?.hasLyrics &&
          /\b(?:lirik|lyric|lyrics)\b/i.test(text);
        if (!forceRetryLyrics && _swmRenderOptsEqual(swmRenderSess.opts, parsed.opts)) {
          return publishRenderedSwmStory(sock, jid, msg, selfJid, swmRenderSess, {
            storyCaption: parsed.storyCaption,
          });
        }
        return renderSwmVideoPreviewFromLocal(sock, jid, msg, selfJid, {
          mediaPath: swmRenderSess.mediaPath,
          mediaKind: swmRenderSess.mediaKind,
          audioPath: swmRenderSess.audioPath,
          coverPath: swmRenderSess.coverPath,
          lyricsJsonPath: swmRenderSess.lyricsJsonPath || "",
          musicTitle: swmRenderSess.musicTitle,
          musicArtist: swmRenderSess.musicArtist,
          musicDuration: swmRenderSess.musicDuration,
          opts: parsed.opts,
          storyCaption: parsed.storyCaption,
          workDir: swmRenderSess.workDir,
          pickerQuery: swmRenderSess.pickerQuery || "",
          pickerResults: swmRenderSess.pickerResults || null,
        });
      }
    }

    // Check if replying to (or directly answering in same chat) an active .swm Full Music Preview confirmation!
    let swmPreviewSess = null;
    let swmPreviewExplicit = false;
    if (text && !text.startsWith(".")) {
      if (ctx?.stanzaId && SWM_PREVIEW_SESSIONS.has(ctx.stanzaId)) {
        swmPreviewSess = SWM_PREVIEW_SESSIONS.get(ctx.stanzaId);
        swmPreviewExplicit = true;
      } else if (!ctx?.stanzaId && SWM_PREVIEW_SESSIONS.size > 0) {
        let latestSess = null;
        let latestTs = 0;
        for (const s of SWM_PREVIEW_SESSIONS.values()) {
          if (s.chatJid === jid && s.createdAt > latestTs) {
            latestTs = s.createdAt;
            latestSess = s;
          }
        }
        // Only match direct non-reply if there isn't a NEWER 10-song picker or rendered video preview in the same chat
        let newerOtherExists = false;
        for (const p of SWM_PICKER_SESSIONS.values()) {
          if (p.chatJid === jid && p.createdAt > latestTs) {
            newerOtherExists = true;
            break;
          }
        }
        if (!newerOtherExists) {
          for (const p of SWM_RENDER_SESSIONS.values()) {
            if (p.chatJid === jid && p.createdAt > latestTs) {
              newerOtherExists = true;
              break;
            }
          }
        }
        if (latestSess && !newerOtherExists) {
          swmPreviewSess = latestSess;
          swmPreviewExplicit = false;
        }
      }
    }
    if (swmPreviewSess) {
      const parsed = parseSwmPreviewReply(text, swmPreviewSess.opts, swmPreviewSess.storyCaption, {
        isExplicitReply: swmPreviewExplicit,
        musicDuration: swmPreviewSess.musicDuration,
      });
      if (parsed.action === "cancel") {
        deleteSwmPreviewSession(swmPreviewSess, { removeWorkDir: true });
        return reply("❌ Upload Story + Musik dibatalkan.");
      }
      if (parsed.action === "back") {
        if (swmPreviewSess.pickerResults?.length) {
          deleteSwmPreviewSession(swmPreviewSess, { removeWorkDir: false });
          if (swmPreviewSess.audioPath) fs.rmSync(swmPreviewSess.audioPath, { force: true });
          if (swmPreviewSess.coverPath) fs.rmSync(swmPreviewSess.coverPath, { force: true });
          if (swmPreviewSess.lyricsJsonPath) fs.rmSync(swmPreviewSess.lyricsJsonPath, { force: true });
          const menuText = formatSwmPickerMenuText(
            swmPreviewSess.pickerQuery || swmPreviewSess.opts?.music_query || "Lagu",
            swmPreviewSess.pickerResults,
            swmPreviewSess.opts,
            swmPreviewSess.storyCaption
          );
          const sentBack = await reply(menuText);
          if (sentBack?.key?.id) {
            SWM_PICKER_SESSIONS.set(sentBack.key.id, {
              chatJid: jid,
              mediaPath: swmPreviewSess.mediaPath,
              mediaKind: swmPreviewSess.mediaKind,
              workDir: swmPreviewSess.workDir,
              query: swmPreviewSess.pickerQuery || swmPreviewSess.opts?.music_query || "Lagu",
              results: swmPreviewSess.pickerResults,
              opts: swmPreviewSess.opts,
              storyCaption: swmPreviewSess.storyCaption,
              createdAt: Date.now(),
            });
          }
          return;
        }
        return reply("⚠️ Lagu ini dari link langsung (bukan daftar 10 lagu). Balas `ok`, ganti detik (mis. `0:45`), atau `0` batal.");
      }
      if (parsed.action === "out_of_range") {
        return reply(
          `⚠️ Detik \`${formatSecMMSS(parsed.requestedStart)}\` melebihi durasi lagu (\`${formatSecMMSS(parsed.musicDuration)}\`).\n` +
          `Balas dengan detik yang valid (mis. \`0:45\`), \`ok\`, atau \`0\` batal.`
        );
      }
      if (parsed.action === "invalid") {
        return reply(
          `⚠️ Perintah belum dikenali. Balas:\n` +
          `• \`ok\` / \`gas\` — render preview video pakai setting saat ini\n` +
          `• \`0:45\` atau \`0:45-1:05 card lirik | Caption\` — ubah detik/opsi & render preview\n` +
          `${swmPreviewSess.pickerResults?.length ? "• `ganti` — pilih ulang dari 10 lagu tadi\n" : ""}` +
          `• \`0\` / \`batal\` — batalkan`
        );
      }
      if (parsed.action === "confirm") {
        deleteSwmPreviewSession(swmPreviewSess, { removeWorkDir: false });
        return renderSwmVideoPreviewFromLocal(sock, jid, msg, selfJid, {
          mediaPath: swmPreviewSess.mediaPath,
          mediaKind: swmPreviewSess.mediaKind,
          audioPath: swmPreviewSess.audioPath,
          coverPath: swmPreviewSess.coverPath,
          lyricsJsonPath: swmPreviewSess.lyricsJsonPath || "",
          musicTitle: swmPreviewSess.musicTitle,
          musicArtist: swmPreviewSess.musicArtist,
          musicDuration: swmPreviewSess.musicDuration,
          opts: parsed.opts,
          storyCaption: parsed.storyCaption,
          workDir: swmPreviewSess.workDir,
          pickerQuery: swmPreviewSess.pickerQuery || "",
          pickerResults: swmPreviewSess.pickerResults || null,
        });
      }
    }

    // Check if replying to (or directly answering in same chat) an active .swm 10-song picker menu!
    let swmSessionKey = null;
    if (text && !text.startsWith(".")) {
      if (ctx?.stanzaId && SWM_PICKER_SESSIONS.has(ctx.stanzaId)) {
        swmSessionKey = ctx.stanzaId;
      } else if (!ctx?.stanzaId && SWM_PICKER_SESSIONS.size > 0) {
        const trimmedQuick = text.trim();
        if (
          /^(?:0|batal|cancel|stop)$/i.test(trimmedQuick) ||
          /^(?:10|[1-9])(?:\s+(?:card|nocard|kartu|lirik|lyric|lyrics|nolirik|nolyric|classic|kinetic|typewriter|ketik|scroll|style[=:]|anim[=:]|orig|mix|dur[=:]|start[=:]|\d{1,2}:\d{2}|\|)[\s\S]*)?$/i.test(trimmedQuick)
        ) {
          let latestKey = null;
          let latestTs = 0;
          for (const [k, s] of SWM_PICKER_SESSIONS.entries()) {
            if (s.chatJid === jid && s.createdAt > latestTs) {
              latestTs = s.createdAt;
              latestKey = k;
            }
          }
          if (latestKey) swmSessionKey = latestKey;
        }
      }
    }
    if (swmSessionKey && SWM_PICKER_SESSIONS.has(swmSessionKey)) {
      const sess = SWM_PICKER_SESSIONS.get(swmSessionKey);
      const rawReply = text.trim();
      if (/^(0|batal|cancel|stop)$/i.test(rawReply)) {
        SWM_PICKER_SESSIONS.delete(swmSessionKey);
        if (sess.workDir) fs.rmSync(sess.workDir, { recursive: true, force: true });
        return reply("❌ Upload Story + Musik dibatalkan.");
      }

      const pickMatch = rawReply.match(/^(\d{1,2})(?:\s+([\s\S]*))?$/);
      const idx = pickMatch ? parseInt(pickMatch[1], 10) : NaN;
      if (!Number.isInteger(idx) || idx < 1 || idx > sess.results.length) {
        return reply(
          `⚠️ Balas dengan angka *1–${sess.results.length}* (opsional tambah opsi, mis. \`1 0:45 card | Caption\`), atau \`0\` untuk batal.`
        );
      }

      SWM_PICKER_SESSIONS.delete(swmSessionKey);
      const picked = sess.results[idx - 1];
      const extraText = (pickMatch[2] || "").trim();
      const mergedOpts = { ...sess.opts };
      let finalCaption = sess.storyCaption || "";

      if (extraText) {
        const [exLeft, ...exCap] = extraText.split("|");
        if (exCap.length) finalCaption = exCap.join("|").trim();
        const exOpts = parseIgStoryArgs(exLeft || "");
        if (exOpts.music_card) mergedOpts.music_card = true;
        if (exOpts.show_lyrics !== null) mergedOpts.show_lyrics = exOpts.show_lyrics;
        if (exOpts.lyric_style) mergedOpts.lyric_style = exOpts.lyric_style;
        if (exOpts.keep_orig_audio) mergedOpts.keep_orig_audio = true;
        if (exOpts.duration !== null) mergedOpts.duration = exOpts.duration;
        if (exOpts.music_start > 0) mergedOpts.music_start = exOpts.music_start;
      }

      const targetUrl = picked.url || `https://www.youtube.com/watch?v=${picked.id}`;
      return prepareSwmMusicPreview(sock, jid, msg, {
        mediaPath: sess.mediaPath,
        mediaKind: sess.mediaKind,
        musicTarget: targetUrl,
        musicTitleHint: picked.title || "",
        musicArtistHint: picked.uploader || "",
        opts: mergedOpts,
        storyCaption: finalCaption,
        workDir: sess.workDir,
        pickerQuery: sess.query || mergedOpts.music_query || "",
        pickerResults: sess.results,
        origPickerRestore: { key: swmSessionKey, sess },
      });
    }

    // Check if replying to an active Multi-Media Story Picker menu!
    if (ctx?.stanzaId && STORY_PICKER_SESSIONS.has(ctx.stanzaId) && text && !text.startsWith(".")) {
      const sess = STORY_PICKER_SESSIONS.get(ctx.stanzaId);
      const low = text.trim().toLowerCase();
      if (["cancel", "batal", "stop", "0"].includes(low)) {
        STORY_PICKER_SESSIONS.delete(ctx.stanzaId);
        if (sess.workDir) fs.rmSync(sess.workDir, { recursive: true, force: true });
        return reply("❌ Upload Story dibatalkan.");
      }

      const { indices, captionOverride } = parsePickerSelection(text, sess.items.length);
      if (!indices.length) {
        return reply(
          `⚠️ Pilihan nggak valid. Balas dengan angka \`1\`–\`${sess.items.length}\`, range (\`1-3\`, \`1, 3\`), \`all\`, atau \`cancel\`.`
        );
      }

      STORY_PICKER_SESSIONS.delete(ctx.stanzaId);
      const chosen = indices.map((i) => sess.items[i]);
      const finalCaption = captionOverride || sess.defaultCaption || "";
      await ensureFreshStoryPrivacy(sock);
      const recipients = getStoryRecipients(selfJid);

      try {
        await uploadStoryItems(sock, jid, msg, chosen, {
          caption: finalCaption,
          sourceLabel: sess.sourceLabel,
          workDir: sess.workDir,
          recipients,
        });
      } catch (err) {
        await reply(`❌ *Gagal Upload Story HD:* ${err.message}`);
      } finally {
        if (sess.workDir) fs.rmSync(sess.workDir, { recursive: true, force: true });
      }
      return;
    }

    // Manual message pauses PM guard 5 min for this chat & auto-disables AFK
    if (!isGroup && !text.startsWith(".")) {
      const targetNum = jidToNum(jid);
      if (targetNum) {
        TEMP_MUTE.set(targetNum, Date.now() + 5 * 60 * 1000);
        if (spamTracker[targetNum]) {
          delete spamTracker[targetNum];
          saveJson("spam_tracker.json", spamTracker);
        }
      }
    }

    if (cfg.afk && !text.toLowerCase().startsWith(".afk")) {
      const dur = fmtDur((Date.now() - cfg.afk.since) / 1000);
      const reason = cfg.afk.reason;
      cfg.afk = null;
      saveJson("config.json", cfg);
      await sock.sendMessage(jid, { text: `✨ *AFK Selesai!* _(Selama ${dur} — ${reason})_` });
    }

    if (!text.startsWith(".")) return;

    const sp = text.match(/^\.([a-zA-Z0-9_]+)(?:\s+([\s\S]*))?$/);
    if (!sp) return;
    const cmd = sp[1].toLowerCase();
    const arg = (sp[2] || "").trim();

    if (cmd === "help" || cmd === "menu") return reply(buildHelpText(arg));

    if (cmd === "ping") {
      const t0 = performance.now();
      const sent = await reply("🏓 Pinging...");
      const ms = (performance.now() - t0).toFixed(1);
      return sock.sendMessage(jid, {
        text: `🏓 *Pong!*\n🚀 Latency: \`${ms} ms\`\n⏱️ Uptime: \`${fmtDur((Date.now() - START_TIME) / 1000)}\``,
        edit: sent.key,
      });
    }

    if (cmd === "info") {
      const totalMem = os.totalmem() / 1024 ** 3;
      const freeMem = os.freemem() / 1024 ** 3;
      const usedMem = totalMem - freeMem;
      const v = getVaultStatus();
      return reply(
        `📊 *WA Userbot System Info*\n\n` +
        `• *OS:* ${os.type()} ${os.release()} (${os.arch()})\n` +
        `• *CPU:* ${os.cpus()[0]?.model || "CPU"} (${os.cpus().length} cores)\n` +
        `• *RAM:* ${usedMem.toFixed(2)} / ${totalMem.toFixed(2)} GB\n` +
        `• *Uptime Bot:* ${fmtDur((Date.now() - START_TIME) / 1000)}\n` +
        `• *Kontak Story Tersinkron:* *${syncedContacts.size}* kontak\n` +
        `• *Mode Story:* \`${cfg.storyMode.toUpperCase()}\`\n` +
        `• *Paket / Tier:* \`${getTier().toUpperCase()}\`\n` +
        `• *Anti-Delete:* ${cfg.antidel ? "🟢 AKTIF" : "⚪ OFF"}\n` +
        `• *PM Guard:* ${cfg.pmguard ? "🟢 AKTIF" : "⚪ OFF"}\n` +
        `• *Vault:* 🔒 \`${v.cipher}\` (Path/Inode/CodeHash Locked)`
      );
    }

    if (cmd === "secstatus") {
      const st = getVaultStatus();
      return reply(
        `🛡️ *STATUS KEAMANAN WA USERBOT*\n\n` +
        `• *Enkripsi Vault:* \`${st.cipher}\`\n` +
        `• *Anti-Copy/Move/Tamper Lock:* \`${st.bindings}\`\n` +
        `• *Code Integrity Seal:* \`${st.codeHashShort}...\`\n` +
        `• *Folder Terikat:* \`${st.lockedDir}\` (\`${st.dirMode}\`)\n` +
        `• *Vault File:* \`${st.exists ? "Aktif" : "Kosong"}\` (mode \`${st.vault.mode || "-"}\`, inode \`${st.vault.inode || "-"}\`, \`${st.vault.size || 0} B\`)\n` +
        `• *Plaintext auth JSON di disk:* \`TIDAK ADA (100% RAM Auth State)\``
      );
    }

    // =====================================================================
    // --- UPLOAD STORY / STATUS WA HD 1:1 (.sw / .story) + MULTI PICKER ---
    // (Privasi & hapus Story otomatis sinkron penuh dengan WhatsApp di HP!)
    // =====================================================================
    if (cmd === "sw" || cmd === "story") {
      const workDir = path.join(TMP_DIR, `story_${Date.now()}_${Math.floor(Math.random() * 1e4)}`);
      fs.mkdirSync(workDir, { recursive: true, mode: 0o700 });
      let keepWorkDirForPicker = false;

      try {
        await ensureFreshStoryPrivacy(sock);
        const recipients = getStoryRecipients(selfJid);
        const directMedia = await downloadMediaFromSelfOrReply(sock, msg, workDir);
        let items = directMedia ? [{ filePath: directMedia.filePath, kind: directMedia.kind }] : [];
        let isDocument = Boolean(directMedia?.isDocument);
        let sourceLabel = "";
        let caption = arg;

        // Check URL in arg OR in quoted text if no direct media
        let urlCandidate = "";
        let restCaption = arg;
        if (!items.length && arg) {
          const tokens = arg.split(/\s+/);
          if (/^https?:\/\//i.test(tokens[0])) {
            urlCandidate = tokens[0];
            restCaption = tokens.slice(1).join(" ").trim();
          }
        }
        if (!items.length && !urlCandidate && ctx?.quotedMessage) {
          const qTxt = getText(ctx.quotedMessage);
          const mUrl = qTxt.match(/https?:\/\/[^\s<>()]+/i);
          if (mUrl) {
            urlCandidate = mUrl[0].replace(/[.,!?;:'")\]}]+$/, "");
            restCaption = arg;
          }
        }

        if (!items.length && urlCandidate) {
          if (!isFullTier()) return reply(tierLockedMsg("Upload Story dari Link 13 Platform"));
          let reqRes = "1080";
          const resM = restCaption.match(STORY_RES_RE);
          if (resM) {
            const rawR = resM[1].toLowerCase().replace("p", "");
            reqRes = rawR === "4k" ? "2160" : rawR;
            restCaption = restCaption.slice(resM[0].length).trim();
          }
          await reply("⏳ Mengunduh media HD lewat Native Scraper Bot (13 Platform) untuk Story 1:1...");
          const dl = await downloadUrlForStory(urlCandidate, workDir, reqRes);
          items = dl.items;
          sourceLabel = dl.sourceLabel;
          caption = restCaption;
        } else if (!items.length && arg) {
          const tokens = arg.split(/\s+/);
          const first = tokens[0];
          const localCap = tokens.slice(1).join(" ").trim();
          if (first.startsWith("/") && fs.existsSync(first) && fs.statSync(first).isFile()) {
            const ext = path.extname(first).toLowerCase();
            items = [{ filePath: first, kind: /\.(jpg|jpeg|png|webp|heic)$/i.test(ext) ? "image" : "video" }];
            caption = localCap;
          } else {
            const res = await publishHdStory(sock, {
              kind: "text",
              text: arg,
              statusJidList: recipients,
            });
            const sentSummary = await reply(
              `✅ *Story Teks terkirim!*\n• *Penerima:* ${res.recipientsCount} kontak\n• *Privasi:* ${formatStoryPrivacyBadge()}`
            );
            recordPublishedStory({
              keys: res.keys || [],
              recipients: res.recipients || recipients,
              summaryMsgId: sentSummary?.key?.id || "",
              caption: arg,
              label: "📝 Story Teks",
            });
            return sentSummary;
          }
        }

        if (!items.length) {
          return reply(
            "🎬 *Upload Story WA HD 1:1*\n\n" +
            "*Cara terbaik (TRUE 1:1 0% Kompresi):*\n" +
            "1. Kirim video/foto asli dari galeri sebagai *Dokumen* ke Chat Sendiri\n" +
            "2. Kasih caption `.sw [caption]` atau reply dokumennya dengan `.sw [caption]`\n\n" +
            "*Cara lain:*\n" +
            "• Reply video/foto/link mana saja dengan `.sw [caption]`\n" +
            "• `.sw https://link-tiktok-ig-yt-x [4k|1080p] [caption]` _(multi-media otomatis muncul menu pilih!)_\n" +
            "• `.sw /path/ke/video.mp4 [caption]`\n" +
            "• `.sw <teks>` untuk Story teks"
          );
        }

        // MULTI-MEDIA PICKER when link has > 1 item!
        if (items.length > 1) {
          const lines = [`🎞️ *Ditemukan ${items.length} media* (${sourceLabel || "Multi-Media"}):`, ""];
          for (let i = 0; i < items.length; i++) {
            const it = items[i];
            if (it.kind === "video") {
              try {
                const m = await probeMedia(it.filePath);
                lines.push(`*${i + 1}.* 🎬 Video (\`${m.width}×${m.height}\` • \`${Math.round(m.duration)}s\` • \`${fmtBytes(m.size)}\`)`);
              } catch {
                lines.push(`*${i + 1}.* 🎬 Video (\`${fmtBytes(fs.statSync(it.filePath).size)}\`)`);
              }
            } else {
              lines.push(`*${i + 1}.* 🖼️ Foto (\`${fmtBytes(fs.statSync(it.filePath).size)}\`)`);
            }
          }
          lines.push(
            "",
            "💡 *Reply pesan ini* untuk pilih media yang mau di-upload ke Story HD 1:1:",
            "• `1` — Upload nomor 1 saja",
            "• `1-3` atau `1, 3` atau `1 and 4` — Upload beberapa slide sekaligus",
            "• `all` — Upload semua slide",
            "• `cancel` — Batal",
            "_(Opsional: tambah caption di belakang, mis. `2 Keren banget!`)_"
          );

          const menuSent = await reply(lines.join("\n"));
          if (menuSent?.key?.id) {
            keepWorkDirForPicker = true;
            STORY_PICKER_SESSIONS.set(menuSent.key.id, {
              chatJid: jid,
              workDir,
              items,
              sourceLabel,
              defaultCaption: caption,
              createdAt: Date.now(),
            });
          }
          return;
        }

        // Single visual media -> upload immediately!
        if (items[0].kind !== "video" && items[0].kind !== "image") {
          return reply("⚠️ Hanya file video, foto, atau teks yang bisa dijadikan Story.");
        }

        await uploadStoryItems(sock, jid, msg, items, {
          caption,
          sourceLabel,
          isDocument,
          workDir,
          recipients,
        });
        return;
      } catch (err) {
        return reply(`❌ *Gagal Upload Story HD:* ${err.message}`);
      } finally {
        if (!keepWorkDirForPicker) {
          fs.rmSync(workDir, { recursive: true, force: true });
        }
      }
    }

    // =====================================================================
    // --- INSTAGRAM STORY HD REMOTE CONTROL (.igs / .igstat / .igrm) ---
    // =====================================================================
    if (isOwnerTier() && (cmd === "igstat" || cmd === "igstatus")) {
      try {
        const live = ["live", "check", "verify"].includes(arg.toLowerCase());
        const st = await callIgBridge(live ? "/health?verify=1" : "/health", { timeoutMs: 25000 });
        const acc = st.logged_in
          ? `🟢 *@${st.username || "?"}* (pk \`${st.user_id || "-"}\`)` +
            (st.live_verified === true ? " • ✅ Verified Live" : st.live_verified === false ? " • ⚠️ Perlu cek sesi" : "")
          : "⚪ *Belum login* (jalankan `cd /home/whyuxxx/ig-story && ./login.sh` di VPS)";
        return reply(
          `📸 *STATUS IG-STORY HD BRIDGE*\n\n` +
          `• *Akun IG:* ${acc}\n` +
          `• *Proxy:* ${st.proxy_enabled ? "🌐 Aktif" : "⚪ Direct VPS"}\n` +
          `• *Vault:* ${st.vault?.exists ? `🔒 AES-256-GCM (inode ${st.vault.inode})` : "⚪ Kosong"}\n` +
          `• *Upload Hari Ini:* *${st.uploads_today ?? 0}x* (cooldown ${st.cooldown_sec ?? 20}s)\n` +
          `• *Uptime Service:* ${fmtDur(st.uptime_sec || 0)}` +
          (st.error ? `\n• *Catatan:* _${st.error}_` : "")
        );
      } catch (err) {
        return reply(`❌ *IG Status Error:* ${err.message}`);
      }
    }

    if (isOwnerTier() && (cmd === "igrm" || cmd === "iglist")) {
      try {
        const sub = arg.toLowerCase();
        if (cmd === "iglist" || sub === "list") {
          const data = await callIgBridge("/story/list", { timeoutMs: 30000 });
          if (!data.stories?.length) {
            return reply(`ℹ️ Tidak ada Story IG aktif di *@${data.username || "?"}*.`);
          }
          const lines = [`📸 *Story IG Aktif (@${data.username}):*`, ""];
          for (const s of data.stories) {
            const ico = s.media_type === "video" ? "🎬 Video" : "🖼️ Foto";
            lines.push(`*${s.index}.* ${ico} — _${s.taken_at || "?"}_ (pk \`${s.pk}\`)`);
          }
          lines.push("", "_Hapus: `.igrm <nomor>` atau `.igrm` (hapus Story terbaru)_");
          return reply(lines.join("\n"));
        }

        const idxPayload = !sub || sub === "last" || sub === "latest"
          ? { index: "last" }
          : /^\d+$/.test(sub)
            ? { index: parseInt(sub, 10) }
            : { story_pk: arg.trim() };

        const res = await callIgBridge("/story/delete", {
          method: "POST",
          body: idxPayload,
          timeoutMs: 30000,
        });
        return reply(`🗑️ *Story IG berhasil dihapus!*\n• *Akun:* @${res.username || "?"}\n• *Story PK:* \`${res.deleted_pk}\``);
      } catch (err) {
        return reply(`❌ *Gagal Hapus/List IG Story:* ${err.message}`);
      }
    }

    if (isOwnerTier() && (cmd === "igs" || cmd === "igstory")) {
      const workDir = path.join(os.tmpdir(), `ig_wa_${Date.now()}_${Math.floor(Math.random() * 1e4)}`);
      fs.mkdirSync(workDir, { recursive: true, mode: 0o700 });
      try {
        const media = await downloadMediaFromSelfOrReply(sock, msg, workDir);
        const hasVisualMedia = Boolean(media && (media.kind === "image" || media.kind === "video"));
        const opts = parseIgStoryArgs(arg, { extractSourceUrl: !hasVisualMedia });

        if (!hasVisualMedia && !opts.source_url && ctx?.quotedMessage) {
          const qTxt = getText(ctx.quotedMessage);
          const mUrl = qTxt.match(/https?:\/\/[^\s<>()]+/i);
          if (mUrl) opts.source_url = mUrl[0].replace(/[.,!?;:'")\]}]+$/, "");
        }

        if (!hasVisualMedia && !opts.source_url) {
          return reply(
            "📸 *Upload Instagram Story HD (1080×1920)*\n\n" +
            "*Dari Foto / Video / Dokumen (kirim atau reply):*\n" +
            "• `.igs` — Upload Story HD publik\n" +
            "• `.igs cf` — Upload ke *Close Friends*\n" +
            "• `.igs bernadya untungnya 0:45` — Auto tambah musik mulai detik 0:45\n" +
            "• `.igs cf card bernadya untungnya 0:45` — Close Friends + musik + *kartu musik*\n" +
            "• `.igs card dur=20 orig <link Spotify/YT> 1:05` — Custom durasi (5-60s) + suara asli pelan\n\n" +
            "*Dari Link 13 Platform (TikTok / IG / YT / X / Threads / Reddit / dll):*\n" +
            "• `.igs <link>` — Download no-watermark & langsung jadi IG Story HD!\n" +
            "• `.igs <link> cf slide=2` — Pilih slide ke-2 (carousel) + Close Friends\n" +
            "• `.igs <link> cf card bernadya untungnya 0:45` — Sedot link + ganti musik + kartu!\n\n" +
            "_🔥 Tips HQ Maksimal: Kirim foto/video sebagai *Dokumen* ke Chat Sendiri biar 0% kompresi WA!_"
          );
        }

        const igShowLyrics = opts.show_lyrics !== null ? Boolean(opts.show_lyrics) : Boolean(cfg.swmLyrics);
        const igLyricStyle = getEffectiveLyricStyle(opts.lyric_style);
        const stageText =
          `📸 *Memproses IG Story HD...*\n` +
          `• *Target:* ${opts.close_friends ? "💚 Close Friends" : "🌐 Publik"}\n` +
          (opts.source_url ? `• *Sumber:* 🔗 Link 13 Platform${opts.slide > 1 ? ` (slide #${opts.slide})` : ""}\n` : "") +
          (opts.music_query
            ? `• *Musik:* _${opts.music_query}_${opts.music_start ? ` (mulai ${opts.music_start}s)` : ""}${opts.music_card ? " + Kartu Musik" : ""}${igShowLyrics ? ` + Lirik ${igLyricStyle} 🎤` : ""}\n`
            : "") +
          `⏳ _${opts.source_url ? "Download link, render" : "Render"} 1080×1920 HQ & upload ke Instagram..._`;
        const statusMsg = await reply(stageText);

        const uploadBody = {
          music_query: opts.music_query,
          music_start: opts.music_start,
          duration: opts.duration,
          music_card: opts.music_card,
          show_lyrics: igShowLyrics,
          lyric_style: igLyricStyle,
          keep_orig_audio: opts.keep_orig_audio,
          close_friends: opts.close_friends,
        };
        if (hasVisualMedia) {
          uploadBody.file_path = media.filePath;
          uploadBody.cleanup_source = true;
        } else {
          uploadBody.source_url = opts.source_url;
          uploadBody.slide = opts.slide;
          uploadBody.resolution = opts.resolution;
        }

        const res = await callIgBridge("/story/upload", {
          method: "POST",
          body: uploadBody,
          timeoutMs: 360000,
        });

        const m = res.media || {};
        const sizeMb = m.size_bytes ? `${(m.size_bytes / (1024 * 1024)).toFixed(2)} MB` : "-";
        const lines = [
          `✅ *IG Story HD Terpublikasi!*`,
          "",
          `• *Akun:* @${res.username || "?"}`,
          `• *Audiens:* ${res.audience === "close_friends" ? "💚 Close Friends" : "🌐 Publik"}`,
          `• *Format:* ${m.kind === "video" ? `🎬 Video ${m.width}×${m.height}@${m.fps || 30}fps (${m.duration || 0}s)` : `🖼️ Foto ${m.width}×${m.height} JPEG Q96`}`,
          `• *Ukuran:* \`${sizeMb}\` (${m.layout || "hd"})`,
        ];
        if (m.music) {
          const igTags = [];
          if (m.music.card) igTags.push("Kartu");
          if (m.music.lyrics) igTags.push("Lirik 🎤");
          lines.push(`• *Musik:* 🎵 ${m.music.title} — _${m.music.artist}_${igTags.length ? ` (+ ${igTags.join(" + ")})` : ""}`);
        }
        if (hasVisualMedia && media.isDocument) {
          lines.push("• *Sumber:* Dokumen Asli (Zero WA Pre-compression! 🔥)");
        } else if (res.source_label) {
          const slTag = res.total_slides > 1 ? ` • Slide ${res.slide}/${res.total_slides}` : "";
          lines.push(`• *Sumber:* ${res.source_label}${slTag}`);
        }
        lines.push(`• *Story PK:* \`${res.story_pk || "-"}\`  •  *Hari ini:* ${res.uploads_today || 1}x`);
        if (res.warning) lines.push(`\n⚠️ _${res.warning}_`);
        lines.push("\n_🗑️ Hapus Story IG ini: ketik `.igrm`_");

        return sock.sendMessage(jid, { text: lines.join("\n"), edit: statusMsg.key });
      } catch (err) {
        return reply(`❌ *Gagal Upload IG Story:* ${err.message}`);
      } finally {
        fs.rmSync(workDir, { recursive: true, force: true });
      }
    }

    // =====================================================================
    // --- STIKER (.s/.toimg), DOWNLOADER (.dl), SW MUSIK (.swm), ANTI-DEL ---
    // =====================================================================
    if (
      cmd === "s" ||
      cmd === "stiker" ||
      cmd === "sticker" ||
      cmd === "sa" ||
      cmd === "saudio" ||
      cmd === "stikeraudio" ||
      cmd === "stickeraudio"
    ) {
      const workDir = path.join(os.tmpdir(), `stk_wa_${Date.now()}_${Math.floor(Math.random() * 1e4)}`);
      fs.mkdirSync(workDir, { recursive: true, mode: 0o700 });
      let keepWorkDir = false;
      try {
        let wantAudioMode = cmd === "sa" || cmd === "saudio" || cmd === "stikeraudio" || cmd === "stickeraudio";
        let cleanArg = arg;
        if (!wantAudioMode && /^(?:audio|sound|suara)\b/i.test(cleanArg)) {
          wantAudioMode = true;
          cleanArg = cleanArg.replace(/^(?:audio|sound|suara)\b\s*/i, "").trim();
        }

        const range = parseSoundRangeArgs(cleanArg, { defaultAudioDur: 10, maxAudioDur: 20 });
        const [rawPack, rawAuth] = range.restText.split("|").map((s) => (s || "").trim());
        const packName = rawPack || process.env.BOT_NAME || "WA Userbot";
        const author = rawAuth || "HD Sticker";

        let selfMedia = null;
        let quotedMedia = null;
        if (wantAudioMode) {
          selfMedia = await downloadMediaFromSelfOrReply(sock, msg, workDir, {
            allowSelf: true,
            allowQuoted: false,
            namePrefix: "self_",
          });
          quotedMedia = await downloadMediaFromSelfOrReply(sock, msg, workDir, {
            allowSelf: false,
            allowQuoted: true,
            namePrefix: "quot_",
          });
        } else {
          selfMedia = await downloadMediaFromSelfOrReply(sock, msg, workDir);
        }

        const soundTarget = resolveSoundStickerTarget(msg, { allowSelf: true, allowQuoted: true });

        // 1-STEP COMBO: Reply Audio/VN/Video + Send Foto/Video with .sa [0:05-0:12] [Pack | Author]!
        if (wantAudioMode && selfMedia && quotedMedia) {
          let visualM = null;
          let audioM = null;
          if (["image", "sticker", "video"].includes(selfMedia.kind) && ["audio", "video"].includes(quotedMedia.kind)) {
            visualM = selfMedia;
            audioM = quotedMedia;
          } else if (selfMedia.kind === "audio" && ["image", "sticker", "video"].includes(quotedMedia.kind)) {
            visualM = quotedMedia;
            audioM = selfMedia;
          }
          if (visualM && audioM) {
            const vStart = range.hasExplicitVisualRange ? range.visualStart : 0;
            const vDur = range.hasExplicitVisualRange ? range.visualDur : Math.min(6, range.audioDur);
            const webpBuf = await buildStickerWebpBuffer(visualM.filePath, visualM.kind, {
              packName,
              author,
              startOffset: vStart,
              maxDuration: vDur,
              workDir,
            });
            const oggRes = await extractSoundStickerOgg(audioM.filePath, path.join(workDir, "sound.ogg"), {
              startOffset: range.startOffset,
              maxSec: range.audioDur,
            });
            if (!oggRes?.oggBuf?.length) {
              return reply("❌ Media sumber suara tidak memiliki trek audio yang bisa diambil.");
            }
            return await sendSoundSticker(sock, jid, webpBuf, oggRes.oggBuf, {
              quoted: msg,
              emoji: "🎵",
              seconds: oggRes.seconds,
            });
          }
        }

        const media = selfMedia || quotedMedia;
        if (!media || !["image", "video", "sticker", "audio"].includes(media.kind)) {
          return reply(
            "🎨 *Buat Stiker WA Instan & Stiker Bersuara*\n\n" +
            "*1. Stiker Biasa & Kang Stiker Bersuara:*\n" +
            "• `.s [Pack | Author]` — Foto/Video/GIF/Stiker *(kang stiker bersuara otomatis menjaga audionya! 🔊)*\n" +
            "• Potong video: `.s 0:05-0:10` (maks 6 dtk)\n\n" +
            "*2. Video → Stiker Bersuara (pilih detik bebas!):*\n" +
            "• `.sa` — Langsung dari video\n" +
            "• `.sa 0:05-0:12 [Pack | Author]` — Potong dari detik `0:05` ke `0:12` (audio maks 20 dtk, visual maks 6 dtk)\n\n" +
            "*3. Gabung Visual + Audio Terpisah (Foto/Stiker/Video + VN/Audio/Video lain!):*\n" +
            "• *1 Langkah:* Reply *Audio/VN/Video suara* lalu kirim *Foto/Video* pakai caption `.sa [0:10-0:18] [Pack | Author]`\n" +
            "• *2 Langkah:* Reply *Audio/VN* pakai `.sa [0:10-0:18]` (atau Foto/Stiker pakai `.sa`, atau Video pakai `.sa mix`), lalu reply pesan bot pakai pasangannya!"
          );
        }

        // 2-STEP MIX MODE
        if (wantAudioMode) {
          if (media.kind === "audio") {
            const rLabel = range.hasRange
              ? ` (\`${formatSecMMSS(range.startOffset)}–${formatSecMMSS(range.endOffset)}\`, ${Math.round(range.audioDur)} dtk)`
              : range.startOffset > 0
                ? ` (mulai \`${formatSecMMSS(range.startOffset)}\`, maks ${Math.round(range.audioDur)} dtk)`
                : ` (maks ${Math.round(range.audioDur)} dtk)`;
            const pMsg = await reply(
              `🔊 *Audio tersimpan!*${rLabel}\n\n` +
              `Sekarang *reply pesan ini* dengan *Foto / Stiker / Video / GIF* untuk visual stikernya!\n` +
              `• Opsional di caption video: \`0:02-0:06\` atau \`Pack | Author\`\n` +
              `• Batalkan: reply \`batal\``
            );
            if (pMsg?.key?.id) {
              keepWorkDir = true;
              SOUND_MIX_SESSIONS.set(pMsg.key.id, {
                chatJid: jid,
                need: "visual",
                audioPath: media.filePath,
                audioStart: range.startOffset,
                audioDur: range.audioDur,
                packName,
                author,
                workDir,
                createdAt: Date.now(),
              });
            }
            return;
          }

          const startVisualMix =
            media.kind === "image" ||
            (media.kind === "sticker" && (!soundTarget || range.wantMix)) ||
            (media.kind === "video" && range.wantMix);

          if (startVisualMix) {
            const vLabel = media.kind === "video" ? "Video" : media.kind === "sticker" ? "Stiker" : "Foto";
            const pMsg = await reply(
              `🎨 *Visual (${vLabel}) tersimpan!*\n\n` +
              `Sekarang *reply pesan ini* dengan *Audio / Voice Note / Video* (atau *Stiker Bersuara*) untuk suaranya!\n` +
              `• Opsional di caption video/dokumen: \`0:10-0:18\` (pilih detik audio) atau \`Pack | Author\`\n` +
              `• Batalkan: reply \`batal\``
            );
            if (pMsg?.key?.id) {
              keepWorkDir = true;
              SOUND_MIX_SESSIONS.set(pMsg.key.id, {
                chatJid: jid,
                need: "audio",
                visualPath: media.filePath,
                visualKind: media.kind,
                visualStart: media.kind === "video" ? range.visualStart : 0,
                visualDur: media.kind === "video" ? range.visualDur : 6,
                audioStart: media.kind === "video" ? 0 : range.startOffset,
                audioDur: range.audioDur,
                packName,
                author,
                workDir,
                createdAt: Date.now(),
              });
            }
            return;
          }
        }

        if (media.kind === "audio") {
          return reply("🔊 Untuk bikin stiker dari Audio/VN, pakai `.sa [0:05-0:12]` lalu reply pesan bot dengan Foto/Stiker/Video!");
        }

        const webpBuf = await buildStickerWebpBuffer(media.filePath, media.kind, {
          packName,
          author,
          startOffset: media.kind === "video" ? range.visualStart : range.startOffset,
          maxDuration: media.kind === "video" ? range.visualDur : 6,
          workDir,
        });

        // Case A: Kanging an existing WhatsApp Sound Sticker -> preserve embedded OGG/Opus audio!
        if (media.kind === "sticker" && soundTarget) {
          const origAudioBuf = await downloadSoundStickerAudio(sock, soundTarget);
          if (origAudioBuf && origAudioBuf.length) {
            return await sendSoundSticker(sock, jid, webpBuf, origAudioBuf, {
              quoted: msg,
              emoji: soundTarget.emoji || "🎵",
              seconds: soundTarget.seconds || 3,
            });
          }
        }

        // Case B: Converting Video -> Native WhatsApp Sound Sticker (.sa [0:05-0:12])
        if (wantAudioMode && media.kind === "video") {
          const outOgg = path.join(workDir, "sound.ogg");
          const oggRes = await extractSoundStickerOgg(media.filePath, outOgg, {
            startOffset: range.startOffset,
            maxSec: range.audioDur,
          });
          if (oggRes && oggRes.oggBuf?.length) {
            return await sendSoundSticker(sock, jid, webpBuf, oggRes.oggBuf, {
              quoted: msg,
              emoji: "🎵",
              seconds: oggRes.seconds,
            });
          }
          const pMsg = await reply(
            "🔇 Video/GIF ini nggak ada suaranya — visualnya udah disimpan!\n" +
            "👉 *Reply pesan ini* dengan *Audio / VN / Video* lain buat pasang suaranya (atau ketik `batal`)."
          );
          if (pMsg?.key?.id) {
            keepWorkDir = true;
            SOUND_MIX_SESSIONS.set(pMsg.key.id, {
              chatJid: jid,
              need: "audio",
              visualPath: media.filePath,
              visualKind: "video",
              visualStart: range.visualStart,
              visualDur: range.visualDur,
              audioStart: 0,
              audioDur: range.audioDur,
              packName,
              author,
              workDir,
              createdAt: Date.now(),
            });
          }
          return;
        }

        return await sock.sendMessage(jid, { sticker: webpBuf }, { quoted: msg });
      } catch (err) {
        return reply(`❌ *Gagal buat stiker:* ${err.message}`);
      } finally {
        if (!keepWorkDir) {
          fs.rmSync(workDir, { recursive: true, force: true });
        }
      }
    }

    if (cmd === "toimg") {
      const workDir = path.join(os.tmpdir(), `toimg_wa_${Date.now()}_${Math.floor(Math.random() * 1e4)}`);
      fs.mkdirSync(workDir, { recursive: true, mode: 0o700 });
      let workerCleanup = null;
      try {
        const media = await downloadMediaFromSelfOrReply(sock, msg, workDir);
        if (!media || media.kind !== "sticker") {
          return reply("🖼️ Reply *Stiker* dengan `.toimg` untuk mengubahnya jadi gambar PNG.");
        }
        let pngBuf = null;
        try {
          const { base, headers, data } = await callSharedStickerWorker({
            file_path: media.filePath,
            mode: "toimg",
          });
          if (data?.job_dir) workerCleanup = { base, headers, jobDir: data.job_dir };
          if (data?.success && data?.file_path && fs.existsSync(data.file_path)) {
            pngBuf = fs.readFileSync(data.file_path);
          }
        } catch {
          // fallback FFmpeg
        }
        if (!pngBuf) {
          const outPng = path.join(workDir, "out.png");
          await execFileAsync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-i", media.filePath, "-vframes", "1", outPng], { timeout: 30000 });
          pngBuf = fs.readFileSync(outPng);
        }
        return await sock.sendMessage(jid, { image: pngBuf, caption: "🖼️ Stiker → PNG" }, { quoted: msg });
      } catch (err) {
        return reply(`❌ *Gagal .toimg:* ${err.message}`);
      } finally {
        if (workerCleanup) {
          await cleanupSharedWorker(workerCleanup.base, workerCleanup.headers, workerCleanup.jobDir);
        }
        fs.rmSync(workDir, { recursive: true, force: true });
      }
    }

    if (cmd === "dl" || cmd === "download") {
      if (!isFullTier()) return reply(tierLockedMsg("Downloader 13 Platform (.dl)"));
      let url = "";
      let rest = arg;
      if (arg) {
        const mUrl = arg.match(/https?:\/\/[^\s<>()]+/i);
        if (mUrl) {
          url = mUrl[0].replace(/[.,!?;:'")\]}]+$/, "");
          rest = arg.replace(mUrl[0], " ").trim();
        }
      }
      if (!url && ctx?.quotedMessage) {
        const qTxt = getText(ctx.quotedMessage);
        const mUrl = qTxt.match(/https?:\/\/[^\s<>()]+/i);
        if (mUrl) url = mUrl[0].replace(/[.,!?;:'")\]}]+$/, "");
      }
      if (!url) {
        return reply(
          "📥 *Downloader 13 Platform (No Watermark)*\n\n" +
          "Cara pakai:\n" +
          "• `.dl <link TikTok/IG/YT/X/Threads/Reddit/Pinterest/FB/CapCut/Pixiv/Spotify/SC> [4k|1080p|720p]`\n" +
          "• Atau reply pesan yang berisi link lalu ketik `.dl`"
        );
      }

      let reqRes = "1080";
      const resM = rest.match(/\b(4k|2160p?|1440p?|1080p?|720p?|480p?|360p?)\b/i);
      if (resM) {
        const rawR = resM[1].toLowerCase().replace("p", "");
        reqRes = rawR === "4k" ? "2160" : rawR;
      }

      const statusMsg = await reply(`📥 *Mengunduh media (${reqRes}p)...*\n⏳ _Memproses lewat engine 13 platform..._`);
      let cleanupInfo = null;
      try {
        const { base, headers, data } = await callSharedScraperWorker(url, reqRes);
        if (data?.job_dir) cleanupInfo = { base, headers, jobDir: data.job_dir };
        if (!data?.success) throw new Error(data?.error || "Gagal mengunduh tautan.");

        const files = (data.data?.files || []).filter((f) => f && fs.existsSync(f));
        if (!files.length) throw new Error("Tidak ada file media yang ditemukan.");

        const plat = (data.platform || "Downloader").toUpperCase();
        const title = String(data.data?.title || data.data?.caption || "").replace(/<[^>]+>/g, "").trim().slice(0, 180);
        const maxSend = Math.min(files.length, 10);

        for (let i = 0; i < maxSend; i++) {
          const f = files[i];
          const ext = path.extname(f).toLowerCase();
          const cap = i === 0 ? `📥 *${plat}*${title ? `\n${title}` : ""}${files.length > 1 ? `\n_(${maxSend}/${files.length} media)_` : ""}` : "";
          if (/\.(mp4|mov|mkv|webm)$/i.test(ext)) {
            await sock.sendMessage(jid, { video: { url: f }, mimetype: "video/mp4", caption: cap }, { quoted: msg });
          } else if (/\.(jpg|jpeg|png|webp)$/i.test(ext)) {
            await sock.sendMessage(jid, { image: { url: f }, caption: cap }, { quoted: msg });
          } else if (/\.(mp3|m4a|ogg|opus|flac|wav)$/i.test(ext)) {
            await sock.sendMessage(jid, { audio: { url: f }, mimetype: "audio/mpeg", ptt: false }, { quoted: msg });
          } else {
            await sock.sendMessage(jid, { document: { url: f }, fileName: path.basename(f), caption: cap }, { quoted: msg });
          }
        }
        return sock.sendMessage(jid, { text: `✅ *Selesai!* ${maxSend} media dari *${plat}* terkirim.`, edit: statusMsg.key });
      } catch (err) {
        return sock.sendMessage(jid, { text: `❌ *Gagal Download:* ${err.message}`, edit: statusMsg.key });
      } finally {
        if (cleanupInfo) {
          await cleanupSharedWorker(cleanupInfo.base, cleanupInfo.headers, cleanupInfo.jobDir);
        }
      }
    }

    if (cmd === "swlyric" || cmd === "swlirik" || cmd === "swlyrics") {
      if (!isFullTier()) return reply(tierLockedMsg("Lirik Sinkron Story WA (.swlyric)"));
      const rawToks = arg.trim().toLowerCase().split(/\s+/).filter(Boolean);
      const first = rawToks[0] || "";
      const second = rawToks[1] || "";

      if (["on", "aktif", "nyala", "true"].includes(first)) {
        cfg.swmLyrics = true;
        if (second && normalizeLyricStyle(second)) cfg.swmLyricStyle = normalizeLyricStyle(second);
        saveJson("config.json", cfg);
        return reply(
          `🎤 *Lirik Sinkron Story AKTIF (Default ON)!*\n` +
          `• *Gaya Animasi:* *${formatLyricStyleShort(cfg.swmLyricStyle)}*\n\n` +
          `_Ganti animasi: \`.swlyric 1\` / \`2\` / \`3\` / \`4\` • Matikan: \`.swlyric off\`_`
        );
      }
      if (["off", "0", "mati", "false"].includes(first)) {
        cfg.swmLyrics = false;
        saveJson("config.json", cfg);
        return reply(
          `⚪ *Lirik Sinkron Story DIMATIKAN (Default OFF).*\n` +
          `• *Gaya Tersimpan:* *${formatLyricStyleShort(cfg.swmLyricStyle)}*\n` +
          `_(Tetap bisa nyalain per-Story pakai \`lirik\` atau nama gaya kayak \`kinetic\` / \`ketik\` / \`scroll\`!)_`
        );
      }
      const styleArg = ["style", "anim", "animasi", "gaya"].includes(first) ? second : first;
      const pickedStyle = normalizeLyricStyle(styleArg);
      if (pickedStyle) {
        cfg.swmLyricStyle = pickedStyle;
        saveJson("config.json", cfg);
        return reply(
          `✨ *Gaya Animasi Lirik diubah ke:* *${formatLyricStyleShort(pickedStyle)}*\n` +
          `• *Status Lirik Default:* ${cfg.swmLyrics ? "🟢 ON" : "⚪ OFF _(aktifkan dengan `.swlyric on` atau tambah `lirik` pas bikin SW)_"}`
        );
      }

      const isOn = Boolean(cfg.swmLyrics);
      const curStyle = getEffectiveLyricStyle(cfg.swmLyricStyle);
      return reply(
        `🎤 *Pengaturan Lirik Sinkron Story (\`.swm\` / \`.igs\`)*\n\n` +
        `• *Status Default:* ${isOn ? "🟢 ON" : "⚪ OFF"}\n` +
        `• *Gaya Animasi Aktif:* *${formatLyricStyleShort(curStyle)}*\n\n` +
        `*4 Pilihan Gaya Animasi (MiSans):*\n` +
        `• \`1\` (\`classic\`) — Apple Music 3 baris fade bersih${curStyle === "classic" ? " ✅" : ""}\n` +
        `• \`2\` (\`kinetic\`) — Bold ALL-CAPS pop kata per kata${curStyle === "kinetic" ? " ✅" : ""}\n` +
        `• \`3\` (\`typewriter\` / \`ketik\`) — Ketik huruf per huruf + kursor ▌${curStyle === "typewriter" ? " ✅" : ""}\n` +
        `• \`4\` (\`scroll\`) — Carousel geser naik halus 30/60fps${curStyle === "scroll" ? " ✅" : ""}\n\n` +
        `_Toggle ON/OFF: \`.swlyric on\` / \`.swlyric off\`_\n` +
        `_Pilih animasi: \`.swlyric 1\` / \`2\` / \`3\` / \`4\` (atau langsung tulis \`kinetic\` / \`ketik\` / \`scroll\` pas \`.swm\` / preview!)_`
      );
    }

    if (cmd === "swm" || cmd === "swmusic") {
      if (!isFullTier()) return reply(tierLockedMsg("Story WA HD + Auto Musik (.swm)"));
      const workDir = path.join(os.tmpdir(), `swm_wa_${Date.now()}_${Math.floor(Math.random() * 1e4)}`);
      fs.mkdirSync(workDir, { recursive: true, mode: 0o700 });
      let keepWorkDir = false;
      try {
        const media = await downloadMediaFromSelfOrReply(sock, msg, workDir);
        const [leftRaw, ...capParts] = arg.split("|");
        const storyCaption = capParts.join("|").trim();
        const opts = parseIgStoryArgs(leftRaw || "");
        if (opts.show_lyrics === null) opts.show_lyrics = Boolean(cfg.swmLyrics);
        if (!opts.lyric_style) opts.lyric_style = getEffectiveLyricStyle(cfg.swmLyricStyle);

        if (!media || (media.kind !== "image" && media.kind !== "video") || !opts.music_query) {
          return reply(
            "🎵 *Cara Pakai Story WA + Musik (`.swm`)*\n\n" +
            "*Langkah 1:* Kirim foto/video ke Chat Sendiri *(atau reply foto/video yang sudah ada)*\n" +
            "*Langkah 2:* Tulis perintahnya di caption/reply:\n\n" +
            "• *Cari & pilih dari 10 lagu:*\n  `.swm bernadya untungnya`\n" +
            "• *Pakai kartu + animasi lirik:*\n  `.swm card kinetic bernadya untungnya 0:45 | Lagi gabut`\n" +
            "• *Preview dulu sebelum upload:* setelah pilih lagu (atau paste link Spotify/YT), bot kirim *audio lagu full* dulu biar kamu bisa dengerin & konfirmasi detik + opsi (`ok` / `0:52 scroll card` / `0:52-1:12`)!\n" +
            `• *Lirik default:* ${cfg.swmLyrics ? "🟢 ON" : "⚪ OFF"} (*${formatLyricStyleShort(cfg.swmLyricStyle)}*) — atur: \`.swlyric\`\n` +
            `• *Privasi SW:* ${formatStoryPrivacyBadge()} _(otomatis ikut HP)_\n` +
            "• *Opsi cepat:* `card`/`nocard` • `lirik`/`nolirik` • `classic`/`kinetic`/`ketik`/`scroll` • `dur=20` • `orig`"
          );
        }

        // Direct Spotify/YouTube/SoundCloud URL -> download & send full music preview first!
        if (/^https?:\/\//i.test(opts.music_query)) {
          keepWorkDir = true;
          return await prepareSwmMusicPreview(sock, jid, msg, {
            mediaPath: media.filePath,
            mediaKind: media.kind,
            musicTarget: opts.music_query,
            opts,
            storyCaption,
            workDir,
          });
        }

        // Text query -> search 10 YouTube tracks like /msc and let user pick!
        const searchStatus = await reply(`🔍 *Mencari 10 lagu:* _${opts.music_query}_ ...`);
        let results = [];
        try {
          const searchRes = await callSharedYtSearchWorker(opts.music_query, 10);
          if (searchRes?.success && Array.isArray(searchRes.data?.results)) {
            results = searchRes.data.results.slice(0, 10);
          }
        } catch {
          // fallback to direct preview download below
        }

        if (!results.length) {
          keepWorkDir = true;
          return await prepareSwmMusicPreview(sock, jid, msg, {
            mediaPath: media.filePath,
            mediaKind: media.kind,
            musicTarget: opts.music_query,
            opts,
            storyCaption,
            workDir,
            existingStatusMsg: searchStatus,
          });
        }

        const menuText = formatSwmPickerMenuText(opts.music_query, results, opts, storyCaption);
        let menuId = "";
        if (searchStatus?.key?.id) {
          try {
            await sock.sendMessage(jid, { text: menuText, edit: searchStatus.key });
            menuId = searchStatus.key.id;
          } catch {
            const fallbackSent = await reply(menuText);
            menuId = fallbackSent?.key?.id || "";
          }
        } else {
          const fallbackSent = await reply(menuText);
          menuId = fallbackSent?.key?.id || "";
        }

        if (menuId) {
          keepWorkDir = true;
          SWM_PICKER_SESSIONS.set(menuId, {
            chatJid: jid,
            mediaPath: media.filePath,
            mediaKind: media.kind,
            workDir,
            query: opts.music_query,
            results,
            opts,
            storyCaption,
            createdAt: Date.now(),
          });
        }
        return;
      } catch (err) {
        return reply(`❌ *Gagal cari lagu .swm:* ${err.message}`);
      } finally {
        if (!keepWorkDir) {
          fs.rmSync(workDir, { recursive: true, force: true });
        }
      }
    }

    if (cmd === "antidel" || cmd === "antidelete") {
      if (!isFullTier()) return reply(tierLockedMsg("Anti-Delete Pesan (.antidel)"));
      const low = arg.toLowerCase();
      if (["on", "1", "aktif"].includes(low)) {
        cfg.antidel = true;
        saveJson("config.json", cfg);
        return reply("🕵️ *Anti-Delete AKTIF!* Pesan/media yang dihapus orang akan otomatis diteruskan ke *Chat Sendiri*.");
      }
      if (["off", "0", "mati"].includes(low)) {
        cfg.antidel = false;
        ANTI_DEL_CACHE.clear();
        saveJson("config.json", cfg);
        return reply("⚪ *Anti-Delete dimatikan* & cache RAM dibersihkan.");
      }
      return reply(
        `🕵️ *Status Anti-Delete:* ${cfg.antidel ? "🟢 AKTIF" : "⚪ OFF"}\n` +
        `• *Cache saat ini:* ${ANTI_DEL_CACHE.size}/${ANTI_DEL_MAX_ITEMS} pesan\n\n` +
        `_Ubah: \`.antidel on\` atau \`.antidel off\`_`
      );
    }

    // --- AFK & PM GUARD ---
    if (cmd === "afk") {
      cfg.afk = { reason: arg || "YNDTKTS", since: Date.now() };
      AFK_COOLDOWN.clear();
      saveJson("config.json", cfg);
      const cdSec = Math.max(0, Number(cfg.afkCooldownSec ?? 15));
      return reply(
        `💤 *Mode AFK Aktif* — Alasan: _${cfg.afk.reason}_\n` +
        `⏱️ Jeda balas DM: ` + (cdSec === 0 ? "*0 detik (setiap pesan)*" : `*${cdSec} detik*`) +
        ` _(ubah: \`.afkcd <detik>\`)_`
      );
    }

    if (cmd === "afkcd") {
      if (!arg) {
        const cur = Math.max(0, Number(cfg.afkCooldownSec ?? 15));
        return reply(
          `⏱️ *Cooldown AFK DM saat ini:* ` + (cur === 0 ? "*0 detik (balas tiap pesan)*" : `*${cur} detik*`) +
          `\n\nUbah: \`.afkcd <detik>\` (mis. \`.afkcd 15\`, \`.afkcd 30\`, atau \`.afkcd 0\` untuk balas setiap pesan)`
        );
      }
      const val = parseInt(arg, 10);
      if (Number.isNaN(val) || val < 0 || val > 3600) {
        return reply("⚠️ Masukkan angka detik antara `0` sampai `3600`.");
      }
      cfg.afkCooldownSec = val;
      AFK_COOLDOWN.clear();
      saveJson("config.json", cfg);
      return reply(
        val === 0
          ? "✅ Cooldown AFK DM dimatikan (*0 detik*) — sekarang membalas *setiap pesan masuk*!"
          : `✅ Cooldown AFK DM diubah ke *${val} detik*!`
      );
    }

    if (cmd === "pmguard") {
      const low = arg.toLowerCase();
      if (["on", "1", "aktif"].includes(low)) cfg.pmguard = true;
      else if (["off", "0", "mati"].includes(low)) cfg.pmguard = false;
      else return reply(`🛡️ PM Guard saat ini: *${cfg.pmguard ? "AKTIF" : "OFF"}*\nKetik \`.pmguard on\` atau \`.pmguard off\`.`);
      saveJson("config.json", cfg);
      return reply(`🛡️ PM Guard sekarang: *${cfg.pmguard ? "AKTIF" : "OFF"}*`);
    }

    if (cmd === "approve" || cmd === "disapprove" || cmd === "unapprove") {
      const targetNum = cleanDigits(arg) || jidToNum(ctx?.participant || (!isGroup ? jid : ""));
      if (!targetNum) return reply("ℹ️ Jalankan di PM target, reply pesan, atau tulis nomor (`628xxx`).");
      if (cmd === "approve") {
        pmWhitelist.add(targetNum);
        delete spamTracker[targetNum];
        saveJson("spam_tracker.json", spamTracker);
      } else {
        pmWhitelist.delete(targetNum);
      }
      saveJson("pm_whitelist.json", Array.from(pmWhitelist));
      return reply(
        cmd === "approve"
          ? `✅ \`${targetNum}\` di-whitelist PM!`
          : `🚫 \`${targetNum}\` dihapus dari whitelist PM.`
      );
    }

    if (cmd === "list") {
      return reply(
        `📜 *Status & Whitelist PM*\n` +
        `• PM Guard: *${cfg.pmguard ? "AKTIF" : "OFF"}*\n` +
        `• Whitelist (${pmWhitelist.size}): ${Array.from(pmWhitelist).join(", ") || "-"}`
      );
    }

    // --- UTILITIES ---
    if (cmd === "id") {
      const lines = [
        `🆔 *Info Chat*`,
        `• Chat JID: \`${jid}\``,
        `• Self JID: \`${selfJid}\``,
      ];
      if (ctx?.participant) lines.push(`• Reply Sender: \`${ctx.participant}\``);
      if (ctx?.stanzaId) lines.push(`• Reply Msg ID: \`${ctx.stanzaId}\``);
      return reply(lines.join("\n"));
    }

    if (cmd === "del") {
      if (ctx?.stanzaId) {
        // If replying .del to a published Story summary, revoke that Story on status@broadcast too!
        pruneRecentStories();
        const storyEntry = recentStories.find((s) => s.summaryMsgId === ctx.stanzaId);
        if (storyEntry) {
          try {
            for (const k of storyEntry.keys) selfRevokedStoryIds.add(k.id);
            await revokeStoryEverywhere(sock, storyEntry.keys, storyEntry.recipients);
            recentStories = recentStories.filter((s) => s.id !== storyEntry.id);
            saveJson("recent_stories.json", recentStories);
          } catch (e) {
            console.warn("[Story .del revoke] err:", e?.message || e);
          }
        }
        try {
          await sock.sendMessage(jid, {
            delete: {
              remoteJid: jid,
              id: ctx.stanzaId,
              participant: ctx.participant,
              fromMe: ctx.participant ? jidToNum(ctx.participant) === jidToNum(selfJid) : true,
            },
          });
        } catch {}
      }
      try { await sock.sendMessage(jid, { delete: msg.key }); } catch {}
      return;
    }

    // --- GROUP TOOLS ---
    if (cmd === "kick" && isGroup) {
      const target = ctx?.mentionedJid?.[0] || ctx?.participant || (cleanDigits(arg) ? `${cleanDigits(arg)}@s.whatsapp.net` : "");
      if (!target) return reply("ℹ️ Reply pesan atau @mention target yang ingin di-kick.");
      try {
        await sock.groupParticipantsUpdate(jid, [target], "remove");
        return reply(`👢 @${jidToNum(target)} dikeluarkan.`);
      } catch (e) {
        return reply(`❌ Gagal kick: ${e.message}`);
      }
    }

    if ((cmd === "hidetag" || cmd === "tagall") && isGroup) {
      try {
        const meta = await sock.groupMetadata(jid);
        const members = (meta.participants || []).map((p) => p.id).filter(Boolean);
        const body = arg || (ctx?.quotedMessage ? getText(ctx.quotedMessage) : "") || "📣 Perhatian semuanya!";
        if (cmd === "hidetag") {
          return sock.sendMessage(jid, { text: body, mentions: members });
        }
        const out = [`📣 *${body}*`, "", ...members.map((m) => `• @${jidToNum(m)}`)].join("\n");
        return sock.sendMessage(jid, { text: out, mentions: members }, { quoted: msg });
      } catch (e) {
        return reply(`❌ Gagal tag: ${e.message}`);
      }
    }
  } catch (err) {
    console.error("[WA-Ubot] Handler error:", err);
  }
}
