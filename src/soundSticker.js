import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { execFile, spawn } from "child_process";
import { promisify } from "util";
import protobuf from "protobufjs/minimal.js";
import {
  proto,
  prepareWAMessageMedia,
  generateWAMessageFromContent,
  downloadMediaMessage,
  jidNormalizedUser,
} from "@whiskeysockets/baileys";

const execFileAsync = promisify(execFile);
const { Reader: $Reader, Writer: $Writer } = protobuf;

// =========================================================================
// WHATSAPP 2026 NATIVE SOUND STICKER PROTOBUF WIRE PATCH
// Wire layout (verified on WhatsApp 2.26.x + Baileys v6 & v7):
//   proto.Message
//     └─ field 134 (tag 1074, wireType 2) [FutureProofMessage]
//          └─ field 1 (tag 10, wireType 2) [inner proto.Message]
//               └─ field 26 (tag 210, wireType 2) [StickerMessage]
//                    ├─ standard StickerMessage fields (1..22)
//                    ├─ field 24 (tag 192, wireType 0): varint 0
//                    ├─ field 25 (tag 202, wireType 2, optional): UTF-8 emoji
//                    └─ field 26 (tag 210, wireType 2): AudioMessage bytes
// =========================================================================

const TAG_FUTURE_PROOF_SOUND = (134 << 3) | 2; // 1074
const TAG_FP_INNER_MSG = (1 << 3) | 2;         // 10
const TAG_MSG_STICKER = (26 << 3) | 2;         // 210
const TAG_STK_SOUND_FLAG = (24 << 3) | 0;      // 192
const TAG_STK_SOUND_EMOJI = (25 << 3) | 2;     // 202
const TAG_STK_SOUND_AUDIO = (26 << 3) | 2;     // 210

const MAX_SOUND_OGG_BYTES = 920 * 1024;
const SIDECAR_CHUNK_SIZE = 64 * 1024;

let _protoPatched = false;

function parseStickerSoundExtensions(stickerBytes) {
  if (!stickerBytes || !stickerBytes.length) return null;
  let soundAudioBytes = null;
  let soundEmoji = "";
  let soundFlag = 0;

  try {
    const r = $Reader.create(stickerBytes);
    while (r.pos < r.len) {
      const tag = r.uint32();
      if (tag === TAG_STK_SOUND_FLAG) {
        soundFlag = r.uint32();
      } else if (tag === TAG_STK_SOUND_EMOJI) {
        soundEmoji = r.string();
      } else if (tag === TAG_STK_SOUND_AUDIO) {
        soundAudioBytes = r.bytes();
      } else {
        r.skipType(tag & 7);
      }
    }
  } catch {
    return null;
  }

  if (!soundAudioBytes || !soundAudioBytes.length) return null;
  try {
    const soundAudio = proto.Message.AudioMessage.decode(soundAudioBytes);
    return { soundAudio, soundEmoji, soundFlag };
  } catch {
    return null;
  }
}

function extractSoundStickerFromRawMessage(msgBytes, origDecode) {
  if (!msgBytes || !msgBytes.length) return null;

  try {
    const r = $Reader.create(msgBytes);
    while (r.pos < r.len) {
      const tag = r.uint32();

      if (tag === TAG_FUTURE_PROOF_SOUND) {
        const fpBytes = r.bytes();
        const fpR = $Reader.create(fpBytes);
        while (fpR.pos < fpR.len) {
          const fpTag = fpR.uint32();
          if (fpTag === TAG_FP_INNER_MSG) {
            const innerMsgBytes = fpR.bytes();
            let stickerBytes = null;
            const inR = $Reader.create(innerMsgBytes);
            while (inR.pos < inR.len) {
              const inTag = inR.uint32();
              if (inTag === TAG_MSG_STICKER) {
                stickerBytes = inR.bytes();
              } else {
                inR.skipType(inTag & 7);
              }
            }
            if (stickerBytes && stickerBytes.length) {
              const ext = parseStickerSoundExtensions(stickerBytes);
              if (ext) {
                const innerDecoded = origDecode.call(proto.Message, innerMsgBytes);
                const stk = innerDecoded.stickerMessage || proto.Message.StickerMessage.decode(stickerBytes);
                stk._soundAudio = ext.soundAudio;
                stk._soundEmoji = ext.soundEmoji || "";
                stk._soundFlag = ext.soundFlag;
                stk._isSoundSticker = true;
                return { stickerMessage: stk, innerDecoded };
              }
            }
          } else {
            fpR.skipType(fpTag & 7);
          }
        }
      } else if (tag === TAG_MSG_STICKER) {
        const stickerBytes = r.bytes();
        const ext = parseStickerSoundExtensions(stickerBytes);
        if (ext) {
          return { directExt: ext };
        }
      } else {
        r.skipType(tag & 7);
      }
    }
  } catch {
    return null;
  }

  return null;
}

export function installSoundStickerProtoPatch() {
  if (_protoPatched) return;
  _protoPatched = true;

  const origDecode = proto.Message.decode;
  const origEncode = proto.Message.encode;

  proto.Message.decode = function patchedMessageDecode(reader, length) {
    const r = reader instanceof $Reader ? reader : $Reader.create(reader);
    const startPos = r.pos;
    const endPos = length === undefined ? r.len : startPos + length;
    const rawSlice = r.buf ? r.buf.subarray(startPos, endPos) : null;

    const decoded = origDecode.call(this, r, length);

    if (rawSlice && rawSlice.length > 4) {
      const found = extractSoundStickerFromRawMessage(rawSlice, origDecode);
      if (found) {
        if (found.stickerMessage) {
          decoded.stickerMessage = found.stickerMessage;
          if (!decoded.messageContextInfo && found.innerDecoded?.messageContextInfo) {
            decoded.messageContextInfo = found.innerDecoded.messageContextInfo;
          }
        } else if (found.directExt && decoded.stickerMessage) {
          decoded.stickerMessage._soundAudio = found.directExt.soundAudio;
          decoded.stickerMessage._soundEmoji = found.directExt.soundEmoji || "";
          decoded.stickerMessage._soundFlag = found.directExt.soundFlag;
          decoded.stickerMessage._isSoundSticker = true;
        }
      }
    }
    return decoded;
  };

  proto.Message.encode = function patchedMessageEncode(message, writer) {
    const w = writer || $Writer.create();
    const stk = message && message.stickerMessage;

    if (stk && stk._soundAudio) {
      const shallow = Object.assign({}, message);
      delete shallow.stickerMessage;
      origEncode.call(this, shallow, w);

      const stkWriter = $Writer.create();
      proto.Message.StickerMessage.encode(stk, stkWriter);
      stkWriter.uint32(TAG_STK_SOUND_FLAG).uint32(Number(stk._soundFlag || 0));
      if (stk._soundEmoji) {
        stkWriter.uint32(TAG_STK_SOUND_EMOJI).string(String(stk._soundEmoji));
      }
      const audioBytes = proto.Message.AudioMessage.encode(stk._soundAudio).finish();
      stkWriter.uint32(TAG_STK_SOUND_AUDIO).bytes(audioBytes);
      const extStickerBytes = stkWriter.finish();

      const innerMsgWriter = $Writer.create();
      innerMsgWriter.uint32(TAG_MSG_STICKER).bytes(extStickerBytes);
      const innerMsgBytes = innerMsgWriter.finish();

      const fpWriter = $Writer.create();
      fpWriter.uint32(TAG_FP_INNER_MSG).bytes(innerMsgBytes);
      const fpBytes = fpWriter.finish();

      w.uint32(TAG_FUTURE_PROOF_SOUND).bytes(fpBytes);
      return w;
    }

    return origEncode.call(this, message, w);
  };
}

const RECENT_SOUND_CACHE = new Map();
const RECENT_SOUND_MAX = 300;
const RECENT_SOUND_TTL_MS = 2 * 60 * 60 * 1000;

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of RECENT_SOUND_CACHE.entries()) {
    if (now - v.ts > RECENT_SOUND_TTL_MS) RECENT_SOUND_CACHE.delete(k);
  }
}, 10 * 60 * 1000).unref();

function unwrapAny(rawMsg) {
  let m = rawMsg;
  for (let i = 0; i < 5 && m; i++) {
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

function getContextInfoAny(rawMsg) {
  const m = unwrapAny(rawMsg);
  return (
    m.extendedTextMessage?.contextInfo ||
    m.imageMessage?.contextInfo ||
    m.videoMessage?.contextInfo ||
    m.documentMessage?.contextInfo ||
    m.stickerMessage?.contextInfo ||
    m.audioMessage?.contextInfo ||
    null
  );
}

export function getSoundStickerMeta(rawMsg) {
  const m = unwrapAny(rawMsg);
  const stk = m?.stickerMessage;
  if (!stk || !stk._soundAudio) return null;
  return {
    stickerMessage: stk,
    audioMessage: stk._soundAudio,
    emoji: String(stk._soundEmoji || ""),
    seconds: Number(stk._soundAudio.seconds || 0),
    isAnimated: Boolean(stk.isAnimated),
  };
}

export function cacheRecentSoundSticker(msg) {
  const id = msg?.key?.id;
  if (!id || !msg?.message) return;
  const meta = getSoundStickerMeta(msg.message);
  if (!meta) return;

  RECENT_SOUND_CACHE.set(id, {
    key: msg.key,
    ...meta,
    ts: Date.now(),
  });
  if (RECENT_SOUND_CACHE.size > RECENT_SOUND_MAX) {
    const oldest = RECENT_SOUND_CACHE.keys().next().value;
    if (oldest) RECENT_SOUND_CACHE.delete(oldest);
  }
}

export function resolveSoundStickerTarget(msg, { allowSelf = true, allowQuoted = true } = {}) {
  if (allowSelf) {
    const direct = getSoundStickerMeta(msg?.message);
    if (direct) {
      return { key: msg.key, ...direct, isQuoted: false };
    }
  }

  if (allowQuoted) {
    const ctx = getContextInfoAny(msg?.message);
    const stanzaId = ctx?.stanzaId || "";
    if (stanzaId && RECENT_SOUND_CACHE.has(stanzaId)) {
      const cached = RECENT_SOUND_CACHE.get(stanzaId);
      return { ...cached, isQuoted: true };
    }
    if (ctx?.quotedMessage) {
      const qMeta = getSoundStickerMeta(ctx.quotedMessage);
      if (qMeta) {
        return {
          key: {
            remoteJid: msg.key.remoteJid,
            id: stanzaId,
            participant: ctx.participant,
            fromMe: false,
          },
          ...qMeta,
          isQuoted: true,
        };
      }
    }
  }

  return null;
}

export async function downloadSoundStickerAudio(sock, soundTarget, { attempts = 3 } = {}) {
  if (!soundTarget?.audioMessage) return null;
  const fakeMsg = {
    key: soundTarget.key || { remoteJid: "", id: "", fromMe: false },
    message: { audioMessage: soundTarget.audioMessage },
  };

  let lastErr = null;
  for (let i = 1; i <= attempts; i++) {
    try {
      const buf = await downloadMediaMessage(
        fakeMsg,
        "buffer",
        {},
        {
          logger: sock.logger,
          reuploadRequest: sock.updateMediaMessage,
        }
      );
      if (buf && buf.length) return buf;
      lastErr = new Error("Empty sound sticker audio buffer");
    } catch (err) {
      lastErr = err;
      const status = err?.response?.status || err?.output?.statusCode || 0;
      const msgStr = String(err?.message || "");
      const retryable =
        [404, 408, 410, 429, 500, 502, 503, 504].includes(status) ||
        /\b(500|502|503|504|timeout|ETIMEDOUT|ECONNRESET|EAI_AGAIN|socket)\b/i.test(msgStr);
      if (!retryable || i >= attempts) break;
      await new Promise((r) => setTimeout(r, i * 1400));
    }
  }
  throw lastErr || new Error("Gagal mengunduh audio stiker bersuara");
}

export function isAnimatedWebp(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) return false;
  return buf.includes(Buffer.from("ANIM", "ascii"));
}

function isValidOggOpusBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 40) return false;
  if (buf.subarray(0, 4).toString("ascii") !== "OggS") return false;
  return buf.subarray(0, Math.min(96, buf.length)).includes(Buffer.from("OpusHead", "ascii"));
}

async function probeAudioInfo(filePath) {
  try {
    const { stdout } = await execFileAsync(
      "ffprobe",
      [
        "-v", "error",
        "-print_format", "json",
        "-show_format",
        "-show_streams",
        filePath,
      ],
      { timeout: 20000 }
    );
    const j = JSON.parse(stdout || "{}");
    const a = (j.streams || []).find((s) => s.codec_type === "audio") || null;
    const dur = parseFloat(a?.duration || j.format?.duration || "0") || 0;
    return { hasAudio: Boolean(a), duration: dur, codec: a?.codec_name || "" };
  } catch {
    return { hasAudio: false, duration: 0, codec: "" };
  }
}

export async function extractSoundStickerOgg(
  inputPath,
  outOggPath,
  { startOffset = 0, maxSec = 10 } = {}
) {
  const info = await probeAudioInfo(inputPath);
  if (!info.hasAudio) return null;

  const safeStart = Math.max(0, Number(startOffset) || 0);
  const clampedStart =
    info.duration > 0 && safeStart >= Math.max(0, info.duration - 0.5) ? 0 : safeStart;
  const safeMax = Math.max(1, Math.min(20, Number(maxSec) || 10));

  const runEncode = async (bitrate) => {
    const args = [
      "-y", "-hide_banner", "-loglevel", "error",
      ...(clampedStart > 0 ? ["-ss", String(clampedStart)] : []),
      "-i", inputPath,
      "-t", String(safeMax),
      "-vn", "-sn", "-dn",
      "-map", "0:a:0",
      "-map_metadata", "-1",
      "-af", "aresample=async=1:first_pts=0,asetpts=PTS-STARTPTS",
      "-avoid_negative_ts", "make_zero",
      "-c:a", "libopus",
      "-b:a", bitrate,
      "-vbr", "on",
      "-application", "audio",
      "-frame_duration", "20",
      "-ar", "48000",
      "-ac", "1",
      "-f", "ogg",
      outOggPath,
    ];
    await execFileAsync("ffmpeg", args, { timeout: 60000 });
  };

  await runEncode("32k");
  let stat = fs.statSync(outOggPath);
  if (stat.size > MAX_SOUND_OGG_BYTES) {
    await runEncode("24k");
    stat = fs.statSync(outOggPath);
  }
  if (stat.size > MAX_SOUND_OGG_BYTES) {
    await runEncode("16k");
    stat = fs.statSync(outOggPath);
  }
  if (stat.size > MAX_SOUND_OGG_BYTES) {
    throw new Error("Audio stiker melebihi batas WhatsApp (~920 KB). Coba potong durasi lebih pendek.");
  }

  const outInfo = await probeAudioInfo(outOggPath);
  const oggBuf = fs.readFileSync(outOggPath);
  if (oggBuf.length < 200 || !isValidOggOpusBuffer(oggBuf)) {
    throw new Error("Gagal mengekstrak trek audio OGG/Opus yang valid dari video ini.");
  }
  const seconds = Math.max(1, Math.round(outInfo.duration || Math.min(safeMax, info.duration || 3)));

  return {
    oggPath: outOggPath,
    oggBuf,
    seconds,
    sizeBytes: oggBuf.length,
  };
}

async function ensureCleanOpusOgg(rawBuf, fallbackSec = 0) {
  if (isValidOggOpusBuffer(rawBuf) && rawBuf.length <= MAX_SOUND_OGG_BYTES) {
    return { oggBuf: rawBuf, seconds: Math.max(0, Math.round(Number(fallbackSec) || 0)) };
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ss_norm_"));
  try {
    const inP = path.join(tmpDir, "in.bin");
    const outP = path.join(tmpDir, "out.ogg");
    fs.writeFileSync(inP, rawBuf);
    const res = await extractSoundStickerOgg(inP, outP, { startOffset: 0, maxSec: 20 });
    if (!res?.oggBuf?.length) return { oggBuf: rawBuf, seconds: Math.max(1, Math.round(Number(fallbackSec) || 3)) };
    return { oggBuf: res.oggBuf, seconds: res.seconds };
  } catch {
    return { oggBuf: rawBuf, seconds: Math.max(1, Math.round(Number(fallbackSec) || 3)) };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function computeAudioWaveform(oggBuf) {
  return new Promise((resolve) => {
    try {
      const proc = spawn(
        "ffmpeg",
        ["-hide_banner", "-loglevel", "error", "-i", "pipe:0", "-f", "s16le", "-ac", "1", "-ar", "8000", "pipe:1"],
        { stdio: ["pipe", "pipe", "ignore"] }
      );
      const chunks = [];
      const timer = setTimeout(() => {
        try { proc.kill("SIGKILL"); } catch {}
        resolve(undefined);
      }, 8000);
      proc.stdout.on("data", (c) => chunks.push(c));
      proc.on("error", () => {
        clearTimeout(timer);
        resolve(undefined);
      });
      proc.on("close", (code) => {
        clearTimeout(timer);
        if (code !== 0 || !chunks.length) return resolve(undefined);
        const pcm = Buffer.concat(chunks);
        const totalSamples = Math.floor(pcm.length / 2);
        if (totalSamples < 64) return resolve(undefined);
        const bars = 64;
        const block = Math.max(1, Math.floor(totalSamples / bars));
        const raw = new Float64Array(bars);
        let maxVal = 0;
        for (let i = 0; i < bars; i++) {
          let sum = 0;
          const start = i * block;
          const end = Math.min(totalSamples, start + block);
          for (let j = start; j < end; j++) {
            sum += Math.abs(pcm.readInt16LE(j * 2));
          }
          const avg = sum / Math.max(1, end - start);
          raw[i] = avg;
          if (avg > maxVal) maxVal = avg;
        }
        const wf = new Uint8Array(bars);
        if (maxVal > 0) {
          for (let i = 0; i < bars; i++) {
            wf[i] = Math.max(0, Math.min(100, Math.round((raw[i] / maxVal) * 100)));
          }
        }
        resolve(wf);
      });
      proc.stdin.on("error", () => {});
      proc.stdin.end(oggBuf);
    } catch {
      resolve(undefined);
    }
  });
}

function computeAudioStreamingSidecar(oggBuf, mediaKey, expectedFileEncSha256) {
  try {
    const mk = Buffer.isBuffer(mediaKey) ? mediaKey : Buffer.from(mediaKey);
    const expSha = Buffer.isBuffer(expectedFileEncSha256)
      ? expectedFileEncSha256
      : Buffer.from(expectedFileEncSha256);

    const expanded = Buffer.from(
      crypto.hkdfSync("sha256", mk, Buffer.alloc(32, 0), Buffer.from("WhatsApp Audio Keys", "utf8"), 112)
    );
    const iv = expanded.subarray(0, 16);
    const cipherKey = expanded.subarray(16, 48);
    const macKey = expanded.subarray(48, 80);

    const aes = crypto.createCipheriv("aes-256-cbc", cipherKey, iv);
    const ciphertext = Buffer.concat([aes.update(oggBuf), aes.final()]);
    const fullMac10 = crypto.createHmac("sha256", macKey).update(iv).update(ciphertext).digest().subarray(0, 10);
    const uploaded = Buffer.concat([ciphertext, fullMac10]);

    const gotSha = crypto.createHash("sha256").update(uploaded).digest();
    if (!gotSha.equals(expSha)) return undefined;

    const full = Buffer.concat([iv, uploaded]);
    const parts = [];
    for (let pos = 0; pos < uploaded.length; pos += SIDECAR_CHUNK_SIZE) {
      const slice = full.subarray(pos, Math.min(pos + SIDECAR_CHUNK_SIZE + 16, full.length));
      parts.push(crypto.createHmac("sha256", macKey).update(slice).digest().subarray(0, 10));
    }
    return new Uint8Array(Buffer.concat(parts));
  } catch {
    return undefined;
  }
}

export function parseSoundTimeToken(raw) {
  const s = String(raw || "").trim().toLowerCase().replace(/s$/, "");
  if (!s) return null;
  const mmss = s.match(/^(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/);
  if (mmss) {
    const m = parseInt(mmss[1], 10);
    const sec = parseFloat(mmss[2]);
    if (Number.isFinite(m) && Number.isFinite(sec)) return m * 60 + sec;
  }
  if (/^\d{1,4}(?:\.\d+)?$/.test(s)) {
    const val = parseFloat(s);
    if (Number.isFinite(val)) return val;
  }
  return null;
}

export function formatSecMMSS(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${String(r).padStart(2, "0")}`;
}

export function parseSoundRangeArgs(rawText, { defaultAudioDur = 10, maxAudioDur = 20 } = {}) {
  let text = String(rawText || "").trim();
  let wantMix = false;
  let hasRange = false;
  let startOffset = 0;
  let endOffset = null;
  let audioDur = defaultAudioDur;
  let visualStart = null;
  let visualDur = null;

  const mixRe = /(?:^|\s)(mix|gabung|pisah|customaudio)(?=\s|$)/i;
  if (mixRe.test(text)) {
    wantMix = true;
    text = text.replace(mixRe, " ").trim();
  }

  const visRe = /(?:^|\s)(?:v|vid|video)[=:](\d{1,2}:\d{1,2}(?:\.\d+)?|\d{1,3}(?:\.\d+)?s?)\s*(?:-|~|\.\.)\s*(\d{1,2}:\d{1,2}(?:\.\d+)?|\d{1,3}(?:\.\d+)?s?)(?=\s|$)/i;
  const visM = text.match(visRe);
  if (visM) {
    let a = parseSoundTimeToken(visM[1]);
    let b = parseSoundTimeToken(visM[2]);
    if (a !== null && b !== null) {
      if (b < a) [a, b] = [b, a];
      visualStart = a;
      visualDur = Math.max(1, Math.min(6, b - a || 1));
    }
    text = text.replace(visM[0], " ").trim();
  }

  const T = "(?:\\d{1,2}:\\d{1,2}(?:\\.\\d+)?|\\d{1,3}(?:\\.\\d+)?s?)";
  const rangeRe = new RegExp(`(?:^|\\s)(${T})(?:\\s*(?:-|~|\\.\\.|sampai|ke|to|sd|s\\/d)\\s*)(${T})(?=\\s|$)`, "i");
  const rangeM = text.match(rangeRe);
  if (rangeM) {
    let a = parseSoundTimeToken(rangeM[1]);
    let b = parseSoundTimeToken(rangeM[2]);
    if (a !== null && b !== null) {
      if (b < a) [a, b] = [b, a];
      startOffset = a;
      endOffset = b;
      hasRange = true;
      audioDur = Math.max(1, Math.min(maxAudioDur, Math.round((b - a) * 100) / 100 || 1));
    }
    text = text.replace(rangeM[0], " ").trim();
  }

  const stRe = /(?:^|\s)(?:start|mulai|dari)[=:](\d{1,2}:\d{1,2}(?:\.\d+)?|\d{1,3}(?:\.\d+)?)s?(?=\s|$)/i;
  const stM = text.match(stRe);
  if (stM) {
    const t = parseSoundTimeToken(stM[1]);
    if (t !== null) startOffset = t;
    text = text.replace(stM[0], " ").trim();
  }
  const endRe = /(?:^|\s)(?:end|sampai|akhir)[=:](\d{1,2}:\d{1,2}(?:\.\d+)?|\d{1,3}(?:\.\d+)?)s?(?=\s|$)/i;
  const endM = text.match(endRe);
  if (endM) {
    const t = parseSoundTimeToken(endM[1]);
    if (t !== null && t > startOffset) {
      endOffset = t;
      hasRange = true;
      audioDur = Math.max(1, Math.min(maxAudioDur, Math.round((t - startOffset) * 100) / 100));
    }
    text = text.replace(endM[0], " ").trim();
  }
  const durRe = /(?:^|\s)(?:dur|durasi)[=:](\d{1,2}(?:\.\d+)?)s?(?=\s|$)/i;
  const durM = text.match(durRe);
  if (durM) {
    const d = parseFloat(durM[1]);
    if (Number.isFinite(d) && d > 0) {
      audioDur = Math.max(1, Math.min(maxAudioDur, d));
      if (endOffset === null) endOffset = startOffset + audioDur;
    }
    text = text.replace(durM[0], " ").trim();
  }

  if (!hasRange && startOffset === 0) {
    const mmssOnly = text.match(/(?:^|\s)(\d{1,2}:\d{2})(?=\s|$)/);
    if (mmssOnly) {
      const t = parseSoundTimeToken(mmssOnly[1]);
      if (t !== null) {
        startOffset = t;
        text = text.replace(mmssOnly[0], " ").trim();
      }
    } else if (!text.includes("|")) {
      const leadNum = text.match(/^(\d{1,3}(?:\.\d+)?)s?(?:\s+([\s\S]*))?$/i);
      if (leadNum) {
        startOffset = parseFloat(leadNum[1]) || 0;
        text = (leadNum[2] || "").trim();
      }
    }
  }

  text = text.replace(/\s+/g, " ").trim();

  const clipMaxVisualDur =
    visualDur !== null
      ? visualDur
      : hasRange
        ? Math.max(1, Math.min(6, audioDur))
        : 6;

  return {
    restText: text,
    wantMix,
    hasRange,
    startOffset,
    endOffset,
    audioDur,
    visualStart: visualStart !== null ? visualStart : startOffset,
    hasExplicitVisualRange: visualStart !== null,
    visualDur: clipMaxVisualDur,
  };
}

export async function sendSoundSticker(
  sock,
  jid,
  webpInput,
  oggInput,
  { quoted = undefined, emoji = "🎵", seconds = 0, isAnimated = undefined, onSent = null } = {}
) {
  installSoundStickerProtoPatch();

  const webpBuf = Buffer.isBuffer(webpInput) ? webpInput : fs.readFileSync(webpInput);
  const rawOggBuf = Buffer.isBuffer(oggInput) ? oggInput : fs.readFileSync(oggInput);

  if (!webpBuf.length) throw new Error("Buffer stiker WebP kosong.");
  if (!rawOggBuf.length) throw new Error("Buffer audio OGG kosong.");

  const { oggBuf, seconds: normSec } = await ensureCleanOpusOgg(rawOggBuf, seconds);
  if (oggBuf.length > 960 * 1024) {
    throw new Error("Ukuran audio stiker terlalu besar (>950 KB).");
  }

  const animatedFlag = typeof isAnimated === "boolean" ? isAnimated : isAnimatedWebp(webpBuf);
  const audioSeconds = Math.max(1, Math.round(Number(normSec || seconds) || 3));

  const mediaOpts = {
    upload: sock.waUploadToServer,
    logger: sock.logger,
  };

  const [stickerMedia, audioMedia, waveform] = await Promise.all([
    prepareWAMessageMedia(
      {
        sticker: webpBuf,
        isAnimated: animatedFlag,
      },
      mediaOpts
    ),
    prepareWAMessageMedia(
      {
        audio: oggBuf,
        mimetype: "audio/ogg; codecs=opus",
        ptt: false,
        seconds: audioSeconds,
      },
      mediaOpts
    ),
    computeAudioWaveform(oggBuf),
  ]);

  const stickerMessage = stickerMedia.stickerMessage;
  const audioMessage = audioMedia.audioMessage;
  if (!stickerMessage || !audioMessage) {
    throw new Error("Gagal menyiapkan media stiker bersuara untuk WhatsApp.");
  }

  audioMessage.mimetype = "audio/ogg; codecs=opus";
  delete audioMessage.ptt;
  audioMessage.seconds = audioSeconds;

  const sidecar = computeAudioStreamingSidecar(oggBuf, audioMessage.mediaKey, audioMessage.fileEncSha256);
  if (sidecar && sidecar.length) {
    audioMessage.streamingSidecar = sidecar;
  }
  if (waveform && waveform.length === 64) {
    audioMessage.waveform = waveform;
  }

  stickerMessage.isAnimated = animatedFlag;
  stickerMessage.stickerSentTs = Date.now();
  if (!stickerMessage.width) stickerMessage.width = 512;
  if (!stickerMessage.height) stickerMessage.height = 512;

  const waMsg = generateWAMessageFromContent(
    jid,
    { stickerMessage },
    {
      quoted,
      userJid: sock.user?.id ? jidNormalizedUser(sock.user.id) : undefined,
    }
  );

  if (waMsg?.message?.stickerMessage) {
    waMsg.message.stickerMessage._soundAudio = audioMessage;
    waMsg.message.stickerMessage._soundEmoji = emoji ? String(emoji) : "";
    waMsg.message.stickerMessage._soundFlag = 0;
    waMsg.message.stickerMessage._isSoundSticker = true;
  }

  const msgId = await sock.relayMessage(jid, waMsg.message, {
    messageId: waMsg.key.id,
  });

  console.log(
    `🔊 [SoundSticker] sent (webp=${webpBuf.length}B anim=${animatedFlag} ogg=${oggBuf.length}B sec=${audioSeconds}s sidecar=${sidecar?.length || 0}B wf=${waveform?.length || 0}B)`
  );

  const sentObj = {
    key: { ...waMsg.key, id: msgId || waMsg.key.id },
    message: waMsg.message,
  };
  cacheRecentSoundSticker(sentObj);
  if (typeof onSent === "function") {
    try {
      onSent(sentObj);
    } catch {
      // ignore
    }
  }
  return sentObj;
}
