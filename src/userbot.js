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

const execFileAsync = promisify(execFile);

const DATA_DIR = path.join(LOCKED_BASE_DIR, "data");
const TMP_DIR = path.join(LOCKED_BASE_DIR, "tmp");
fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
fs.mkdirSync(TMP_DIR, { recursive: true, mode: 0o700 });

const START_TIME = Date.now();
const TEMP_MUTE = new Map();
const AFK_COOLDOWN = new Map();

// Interactive multi-media Story picker sessions (15-min TTL)
const STORY_PICKER_SESSIONS = new Map(); // botMsgId -> { chatJid, workDir, items, sourceLabel, defaultCaption, createdAt }
const PICKER_TTL_MS = 15 * 60 * 1000;

setInterval(() => {
  const now = Date.now();
  for (const [id, sess] of STORY_PICKER_SESSIONS.entries()) {
    if (now - sess.createdAt > PICKER_TTL_MS) {
      STORY_PICKER_SESSIONS.delete(id);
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

const cfg = loadJson("config.json", {
  afk: null, // { reason, since }
  afkCooldownSec: 15,
  pmguard: false,
  maxPmWarns: 5,
  aiStyle: "",
  storyMode: "all", // "all" | "custom"
  storyCustomList: [],
});
const pmWhitelist = new Set(loadJson("pm_whitelist.json", []));
const spamTracker = loadJson("spam_tracker.json", {});
const syncedContacts = new Set(loadJson("contacts.json", []));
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

/**
 * Auto-sync when user deletes a ubot-uploaded Story from primary phone:
 * Mirrors the REVOKE from this companion device across the exact original statusJidList
 * so recipients & other accounts also remove the Story cleanly.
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
      const r = await revokeHdStory(sock, [targetKey], entry.recipients);
      console.log(
        `🗑️ [Story Sync] Hapus SW dari HP (${rid}) -> auto-revoke dari ubot ke ${r.recipientsCount} kontak selesai!`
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

export function addSyncedContacts(jids = []) {
  let added = 0;
  for (const raw of jids) {
    if (!raw || typeof raw !== "string") continue;
    const norm = jidNormalizedUser(raw);
    if (norm.endsWith("@s.whatsapp.net") && !syncedContacts.has(norm)) {
      syncedContacts.add(norm);
      added++;
    }
  }
  if (added > 0) saveJson("contacts.json", Array.from(syncedContacts));
}

function getStoryRecipients(selfJid) {
  if (cfg.storyMode === "custom") {
    return [selfJid, ...(cfg.storyCustomList || [])].filter(Boolean);
  }
  return [selfJid, ...Array.from(syncedContacts)].filter(Boolean);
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
    if (mime.startsWith("video/") || /\.(mp4|mov|mkv|webm|m4v|avi)$/i.test(fn)) kind = "video";
    else if (mime.startsWith("image/") || /\.(jpg|jpeg|png|webp|heic)$/i.test(fn)) kind = "image";
    return { kind, isDocument: true, mime, fileName: fn };
  }
  return null;
}

async function downloadMediaFromSelfOrReply(sock, msg, workDir) {
  let target = null;
  let desc = describeMedia(msg.message);
  if (desc) {
    target = msg;
  } else {
    const ctx = getCtx(msg.message);
    if (ctx?.quotedMessage) {
      desc = describeMedia(ctx.quotedMessage);
      if (desc) {
        target = {
          key: {
            remoteJid: msg.key.remoteJid,
            id: ctx.stanzaId,
            participant: ctx.participant,
            fromMe: false,
          },
          message: unwrap(ctx.quotedMessage),
        };
      }
    }
  }
  if (!target || !desc) return null;

  const buf = await downloadMediaMessage(target, "buffer", {}, {
    logger: sock.logger,
    reuploadRequest: sock.updateMediaMessage,
  });
  if (!buf || !buf.length) return null;

  const safeName = path.basename(desc.fileName).replace(/[^\w.\-() ]+/g, "_").slice(0, 80);
  const outPath = path.join(workDir, safeName);
  fs.writeFileSync(outPath, buf);
  return { filePath: outPath, ...desc };
}

// --- AI & Translate Helpers ---
const GEMINI_KEYS = (process.env.GEMINI_KEYS || "").split(",").map((s) => s.trim()).filter(Boolean);
const MODEL_NAME = (process.env.MODEL_NAME || "gemini-3.5-flash-lite").trim();
const GROQ_KEY = (process.env.GROQ_KEY || "").trim();
const GROQ_MODEL = (process.env.GROQ_MODEL || "llama-3.3-70b-versatile").trim();
const DEFAULT_STYLE = "Santai, natural, pake lo/gue, padat & pakai format *bold* WhatsApp.";

async function askGemini(prompt, imgPath = "", mime = "image/jpeg") {
  if (!GEMINI_KEYS.length) return "❌ `GEMINI_KEYS` belum diisi di `.env`.";
  const parts = [{ text: prompt }];
  if (imgPath && fs.existsSync(imgPath)) {
    const b = fs.readFileSync(imgPath);
    if (b.length <= 15 * 1024 * 1024) {
      parts.push({ inlineData: { mimeType: mime, data: b.toString("base64") } });
    }
  }
  const style = cfg.aiStyle || DEFAULT_STYLE;
  const body = {
    systemInstruction: { parts: [{ text: `Jawab ringkas & natural di WhatsApp (pakai *satu bintang* untuk bold). Gaya: ${style}` }] },
    contents: [{ role: "user", parts }],
    generationConfig: { maxOutputTokens: 3072, temperature: 0.7 },
  };
  const models = [...new Set([MODEL_NAME, "gemini-3.5-flash-lite", "gemini-2.5-flash", "gemini-2.0-flash"])];
  let lastErr = "Gemini tidak merespons.";
  for (const m of models) {
    for (const k of GEMINI_KEYS) {
      try {
        const res = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent?key=${k}`,
          { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(45000) }
        );
        if (res.ok) {
          const js = await res.json();
          const txt = (js.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join("").trim();
          if (txt) return txt.replace(/\*\*([^\n*]+?)\*\*/g, "*$1*");
        } else {
          lastErr = `HTTP ${res.status}`;
        }
      } catch (e) {
        lastErr = e.message;
      }
    }
  }
  return `❌ Gemini gagal: ${lastErr}`;
}

async function askGroq(prompt) {
  if (!GROQ_KEY) return "❌ `GROQ_KEY` belum diisi di `.env`.";
  const style = cfg.aiStyle || DEFAULT_STYLE;
  try {
    const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${GROQ_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: GROQ_MODEL,
        messages: [
          { role: "system", content: `Jawab ringkas & natural di WhatsApp. Gaya: ${style}` },
          { role: "user", content: prompt },
        ],
        temperature: 0.7,
        max_tokens: 2048,
      }),
      signal: AbortSignal.timeout(30000),
    });
    if (res.ok) {
      const js = await res.json();
      const txt = js.choices?.[0]?.message?.content?.trim();
      if (txt) return txt.replace(/\*\*([^\n*]+?)\*\*/g, "*$1*");
    }
    return `❌ Groq HTTP ${res.status}`;
  } catch (e) {
    return `❌ Groq error: ${e.message}`;
  }
}

async function translateText(text, targetLang = "id") {
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(targetLang)}&dt=t&q=${encodeURIComponent(text.slice(0, 3000))}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  const translated = (data[0] || []).map((seg) => seg[0] || "").join("");
  const src = data[2] || "auto";
  return `🌐 *Translate (${src} → ${targetLang}):*\n${translated}`;
}

function safeMath(expr) {
  const clean = expr.trim();
  if (!/^[0-9+\-*/().%\s^]+$/.test(clean)) {
    throw new Error("Hanya angka dan operator + - * / ( ) % ^ yang diizinkan.");
  }
  const jsExpr = clean.replace(/\^/g, "**");
  // eslint-disable-next-line no-new-func
  const val = Function(`"use strict"; return (${jsExpr});`)();
  if (typeof val !== "number" || !Number.isFinite(val)) throw new Error("Hasil bukan angka valid.");
  return val;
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
    (isDocument
      ? `\n• *Sumber:* Dokumen Asli (Zero WA Pre-compression! 🔥)`
      : sourceLabel
        ? `\n• *Sumber:* ${sourceLabel}`
        : "");

  const summaryWithHint =
    summary + `\n\n_🗑️ Hapus SW ini di semua perangkat: reply pesan ini dengan \`.swrm\` atau \`.del\`_`;
  await sock.sendMessage(jid, { text: summaryWithHint, edit: statusMsg.key });
  recordPublishedStory({
    keys: allKeys,
    recipients: actualRecipients,
    summaryMsgId: statusMsg?.key?.id || "",
    caption,
    label: details[0] || `${totalSlides} slide`,
  });
}

const HELP_TEXT =
  `🛡️ *HARDENED WHATSAPP USERBOT*\n` +
  `_Semua perintah dimulai dengan titik \`.\` (hanya bisa dipakai oleh nomor kamu sendiri)_\n\n` +
  `🎬 *UPLOAD STORY HD 1:1 (TANPA KOMPRESI WA)*\n` +
  `• \`.sw [caption]\` / \`.story [caption]\` — Upload video/foto ke Story WA 1:1 HD!\n` +
  `  _🔥 Tips 1:1 TRUE ORIGINAL: Kirim video/foto sebagai *Dokumen* di Chat Sendiri, beri caption \`.sw\`, atau reply dokumennya dengan \`.sw\`!_\n` +
  `  _🔗 Link 13 Platform: \`.sw <link TikTok/IG/YT/X/dll> [4k|1080p] [caption]\` (kalau multi-media, muncul menu pilih slide!)_\n` +
  `• \`.swlist\` — Lihat jumlah kontak penerima Story & mode saat ini\n` +
  `• \`.swmode all|custom\` — Pilih penerima semua kontak / daftar khusus\n` +
  `• \`.swadd 628xxx\` • \`.swdel 628xxx\` — Tambah/hapus penerima Story khusus\n` +
  `• \`.swrm [list|all|<no>]\` — Hapus Story aktif dari semua perangkat & kontak (atau reply \`.del\` pada status)\n\n` +
  `💤 *AFK & PM GUARD*\n` +
  `• \`.afk [alasan]\` — Mode AFK (otomatis mati saat kamu kirim pesan)\n` +
  `• \`.afkcd <detik>\` — Atur jeda balasan AFK di DM (default 15s, \`0\` = balas tiap pesan)\n` +
  `• \`.pmguard on|off\` — Anti-spam PM (default OFF agar aman)\n` +
  `• \`.approve\` / \`.disapprove\` • \`.list\`\n\n` +
  `🤖 *AI & UTILITAS*\n` +
  `• \`.aigm <tanya>\` — Gemini AI (paham foto & reply)\n` +
  `• \`.aigr <tanya>\` — Groq AI super cepat\n` +
  `• \`.setstyle <gaya|reset>\` • \`.statusai\`\n` +
  `• \`.save\` — Simpan foto/video (termasuk *view-once*!) ke Chat Sendiri\n` +
  `• \`.tr [lang] [teks]\` — Translate cepat\n` +
  `• \`.calc <ekspresi>\` — Kalkulator cepat\n` +
  `• \`.del\` • \`.id\` • \`.ping\` • \`.info\` • \`.secstatus\`\n\n` +
  `👥 *GRUP*\n` +
  `• \`.kick\` • \`.hidetag <teks>\` • \`.tagall [teks]\``;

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

    if (cmd === "help") return reply(HELP_TEXT);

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
    // =====================================================================
    if (cmd === "swlist") {
      const recs = getStoryRecipients(selfJid);
      return reply(
        `🎬 *Pengaturan Penerima Story HD 1:1*\n\n` +
        `• *Mode:* \`${cfg.storyMode.toUpperCase()}\`\n` +
        `• *Total Penerima:* *${recs.length}* (termasuk nomor kamu sendiri)\n` +
        `• *Kontak Tersinkron:* ${syncedContacts.size}\n` +
        `• *Custom List (${(cfg.storyCustomList || []).length}):* ` +
        ((cfg.storyCustomList || []).map((j) => jidToNum(j)).join(", ") || "-") +
        `\n\n_Ganti mode: \`.swmode all\` atau \`.swmode custom\`_\n` +
        `_Tambah/hapus nomor: \`.swadd 628xxx\` / \`.swdel 628xxx\`_`
      );
    }

    if (cmd === "swmode") {
      const m = arg.toLowerCase();
      if (!["all", "custom"].includes(m)) {
        return reply("ℹ️ Gunakan `.swmode all` (semua kontak) atau `.swmode custom` (hanya daftar `.swadd`).");
      }
      cfg.storyMode = m;
      saveJson("config.json", cfg);
      return reply(`✅ Mode penerima Story HD diubah ke *${m.toUpperCase()}*.`);
    }

    if (cmd === "swadd" || cmd === "swdel") {
      const digits = cleanDigits(arg);
      if (digits.length < 8) return reply(`ℹ️ Contoh: \`.${cmd} 6281234567890\``);
      const targetJid = `${digits}@s.whatsapp.net`;
      const set = new Set(cfg.storyCustomList || []);
      if (cmd === "swadd") {
        set.add(targetJid);
        addSyncedContacts([targetJid]);
      } else {
        set.delete(targetJid);
      }
      cfg.storyCustomList = Array.from(set);
      saveJson("config.json", cfg);
      return reply(
        cmd === "swadd"
          ? `✅ \`${digits}\` ditambahkan ke daftar Story custom (total: ${set.size}).`
          : `🗑️ \`${digits}\` dihapus dari daftar Story custom (total: ${set.size}).`
      );
    }

    if (cmd === "swrm" || cmd === "swrevoke") {
      pruneRecentStories();
      if (!recentStories.length) {
        return reply("ℹ️ Belum ada Story aktif (<24 jam) yang tercatat dari `.sw`.");
      }

      const sub = arg.toLowerCase();
      if (sub === "list") {
        const lines = [`🗑️ *Daftar Story Aktif dari Ubot (${recentStories.length}):*`, ""];
        recentStories.forEach((s, idx) => {
          const age = fmtDur((Date.now() - s.createdAt) / 1000);
          const cap = s.caption ? ` — "${s.caption}"` : "";
          lines.push(`*${idx + 1}.* ${s.keys.length} slide (${age} lalu)${cap}`);
        });
        lines.push("", "_Hapus: `.swrm <nomor>`, `.swrm` (terakhir), atau `.swrm all`_");
        return reply(lines.join("\n"));
      }

      let targets = [];
      if (sub === "all" || sub === "semua") {
        targets = [...recentStories];
      } else if (ctx?.stanzaId && !sub) {
        const byReply = recentStories.find((s) => s.summaryMsgId === ctx.stanzaId);
        if (byReply) targets = [byReply];
      }

      if (!targets.length) {
        if (/^\d+$/.test(sub)) {
          const idx = parseInt(sub, 10) - 1;
          if (idx < 0 || idx >= recentStories.length) {
            return reply(`⚠️ Nomor tidak valid. Cek \`.swrm list\` (1–${recentStories.length}).`);
          }
          targets = [recentStories[idx]];
        } else if (!sub) {
          targets = [recentStories[recentStories.length - 1]];
        } else {
          return reply("ℹ️ Pakai `.swrm` (hapus terakhir), `.swrm list`, `.swrm <nomor>`, atau `.swrm all`.");
        }
      }

      let totalRevoked = 0;
      let maxRecs = 0;
      const targetIds = new Set();
      for (const entry of targets) {
        for (const k of entry.keys) selfRevokedStoryIds.add(k.id);
        const r = await revokeHdStory(sock, entry.keys, entry.recipients);
        totalRevoked += r.revoked;
        maxRecs = Math.max(maxRecs, r.recipientsCount);
        targetIds.add(entry.id);
      }

      recentStories = recentStories.filter((s) => !targetIds.has(s.id));
      saveJson("recent_stories.json", recentStories);
      return reply(
        `🗑️ *Story berhasil dihapus (Revoke)!*\n• *Slide dihapus:* ${totalRevoked}\n• *Broadcast revoke ke:* ${maxRecs} kontak + perangkat utama`
      );
    }

    if (cmd === "sw" || cmd === "story") {
      const workDir = path.join(TMP_DIR, `story_${Date.now()}_${Math.floor(Math.random() * 1e4)}`);
      fs.mkdirSync(workDir, { recursive: true, mode: 0o700 });
      let keepWorkDirForPicker = false;

      try {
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
              `✅ *Story Teks terkirim!* (Penerima: ${res.recipientsCount} kontak)\n_🗑️ Hapus SW: reply pesan ini dengan \`.swrm\` atau \`.del\`_`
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

    // --- AI ---
    if (cmd === "aigm") {
      const workDir = path.join(TMP_DIR, `ai_${Date.now()}`);
      fs.mkdirSync(workDir, { recursive: true, mode: 0o700 });
      try {
        const media = await downloadMediaFromSelfOrReply(sock, msg, workDir);
        const qTxt = ctx?.quotedMessage ? getText(ctx.quotedMessage) : "";
        let prompt = arg;
        if (qTxt) prompt = `[Konteks: "${qTxt.slice(0, 600)}"]\n${prompt || "Jelaskan ini."}`;
        if (!prompt && !media) return reply("🤖 Cara pakai: `.aigm <pertanyaan>` (bisa reply teks atau foto!)");
        const ans = await askGemini(
          prompt || "Jelaskan gambar ini!",
          media && media.kind === "image" ? media.filePath : "",
          media?.mime || "image/jpeg"
        );
        return reply(ans);
      } finally {
        fs.rmSync(workDir, { recursive: true, force: true });
      }
    }

    if (cmd === "aigr") {
      const qTxt = ctx?.quotedMessage ? getText(ctx.quotedMessage) : "";
      const prompt = qTxt ? `[Konteks: "${qTxt.slice(0, 600)}"]\n${arg || "Jelaskan ini."}` : arg;
      if (!prompt) return reply("⚡ Cara pakai: `.aigr <pertanyaan>`");
      return reply(await askGroq(prompt));
    }

    if (cmd === "setstyle") {
      if (!arg) return reply(`🎭 Style AI aktif: _${cfg.aiStyle || DEFAULT_STYLE}_`);
      cfg.aiStyle = ["reset", "default", "clear"].includes(arg.toLowerCase()) ? "" : arg.slice(0, 400);
      saveJson("config.json", cfg);
      return reply(`✅ Style AI diperbarui:\n_${cfg.aiStyle || DEFAULT_STYLE}_`);
    }

    if (cmd === "statusai") {
      return reply(
        `🧠 *Status AI WA Userbot*\n` +
        `• Gemini Keys: \`${GEMINI_KEYS.length}\` (${MODEL_NAME})\n` +
        `• Groq Key: \`${GROQ_KEY ? "Aktif" : "Kosong"}\` (${GROQ_MODEL})\n` +
        `• Style: _${cfg.aiStyle || DEFAULT_STYLE}_`
      );
    }

    // --- UTILITIES ---
    if (cmd === "tr") {
      let lang = "id";
      let src = arg;
      const m = arg.match(/^([a-zA-Z]{2}(?:-[a-zA-Z]{2})?)(?:\s+([\s\S]*))?$/);
      if (m && m[1].length <= 5) {
        lang = m[1].toLowerCase();
        src = (m[2] || "").trim();
      }
      if (!src && ctx?.quotedMessage) src = getText(ctx.quotedMessage);
      if (!src) return reply("🌐 Cara pakai: reply pesan dengan `.tr` atau `.tr en halo dunia`");
      try {
        return reply(await translateText(src, lang));
      } catch (e) {
        return reply(`❌ Translate gagal: ${e.message}`);
      }
    }

    if (cmd === "calc") {
      if (!arg) return reply("🧮 Contoh: `.calc (125 * 4) + 2^8`");
      try {
        return reply(`🧮 \`${arg}\` = *${safeMath(arg)}*`);
      } catch (e) {
        return reply(`❌ ${e.message}`);
      }
    }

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
            await revokeHdStory(sock, storyEntry.keys, storyEntry.recipients);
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

    if (cmd === "save") {
      if (!ctx?.quotedMessage) return reply("ℹ️ Reply pesan/foto/video (termasuk view-once!) lalu ketik `.save`");
      const workDir = path.join(TMP_DIR, `save_${Date.now()}`);
      fs.mkdirSync(workDir, { recursive: true, mode: 0o700 });
      try {
        const media = await downloadMediaFromSelfOrReply(sock, msg, workDir);
        const qTxt = getText(ctx.quotedMessage);
        const targetSelf = selfJid || jid;
        if (media) {
          const cap = qTxt || `💾 Saved from ${jid}`;
          if (media.kind === "image") {
            await sock.sendMessage(targetSelf, { image: { url: media.filePath }, caption: cap });
          } else if (media.kind === "video") {
            await sock.sendMessage(targetSelf, { video: { url: media.filePath }, mimetype: "video/mp4", caption: cap });
          } else if (media.kind === "audio") {
            await sock.sendMessage(targetSelf, { audio: { url: media.filePath }, mimetype: media.mime });
          } else {
            await sock.sendMessage(targetSelf, { document: { url: media.filePath }, mimetype: media.mime, fileName: media.fileName, caption: cap });
          }
          return reply("✅ Tersimpan ke Chat Sendiri (Saved Messages)!");
        }
        if (qTxt) {
          await sock.sendMessage(targetSelf, { text: `💾 *Saved from* \`${jid}\`:\n\n${qTxt}` });
          return reply("✅ Teks tersimpan ke Chat Sendiri!");
        }
        return reply("⚠️ Pesan kosong.");
      } finally {
        fs.rmSync(workDir, { recursive: true, force: true });
      }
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
