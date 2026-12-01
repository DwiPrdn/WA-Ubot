import fs from "fs";
import https from "https";
import crypto from "crypto";
import { proto, generateMessageIDV2, jidNormalizedUser } from "@whiskeysockets/baileys";

const WA_ORIGIN = "https://web.whatsapp.com";

// Standard IEEE 802.3 CRC-32 lookup table for zero-dependency PKZIP (ZIP_STORED)
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[i] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Pure Node.js ZIP_STORED (level=0) archive builder compatible with WhatsApp Android/iOS/Web.
 * @param {Array<{name: string, data: Buffer}>} entries
 * @returns {Buffer}
 */
export function buildStoredZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const crc = crc32(data);
    const size = data.length;

    // Local file header (30 bytes + name)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0); // signature
    lfh.writeUInt16LE(20, 4);         // version needed (2.0)
    lfh.writeUInt16LE(0x0800, 6);     // UTF-8 filename flag
    lfh.writeUInt16LE(0, 8);          // method 0 = STORED
    lfh.writeUInt16LE(0, 10);         // mod time
    lfh.writeUInt16LE(0x5821, 12);    // mod date (2024-01-01)
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(size, 18);
    lfh.writeUInt32LE(size, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);         // extra len

    localParts.push(lfh, nameBuf, data);

    // Central directory header (46 bytes + name)
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0); // signature
    cdh.writeUInt16LE(20, 4);         // version made by
    cdh.writeUInt16LE(20, 6);         // version needed
    cdh.writeUInt16LE(0x0800, 8);     // UTF-8 flag
    cdh.writeUInt16LE(0, 10);         // method 0 = STORED
    cdh.writeUInt16LE(0, 12);         // mod time
    cdh.writeUInt16LE(0x5821, 14);    // mod date
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(size, 20);
    cdh.writeUInt32LE(size, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);         // extra len
    cdh.writeUInt16LE(0, 32);         // comment len
    cdh.writeUInt16LE(0, 34);         // disk start
    cdh.writeUInt16LE(0, 36);         // internal attrs
    cdh.writeUInt32LE(0, 38);         // external attrs
    cdh.writeUInt32LE(offset, 42);    // relative offset of local header

    centralParts.push(cdh, nameBuf);
    offset += 30 + nameBuf.length + size;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);          // signature
  eocd.writeUInt16LE(0, 4);                   // disk number
  eocd.writeUInt16LE(0, 6);                   // disk with CD
  eocd.writeUInt16LE(entries.length, 8);      // entries on disk
  eocd.writeUInt16LE(entries.length, 10);     // total entries
  eocd.writeUInt32LE(centralBuf.length, 12);  // CD size
  eocd.writeUInt32LE(offset, 16);             // CD offset
  eocd.writeUInt16LE(0, 20);                  // comment len

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function isAnimatedWebP(buf) {
  if (!buf || buf.length < 21) return false;
  if (buf.subarray(0, 4).toString("ascii") !== "RIFF" || buf.subarray(8, 12).toString("ascii") !== "WEBP") {
    return false;
  }
  if (buf.subarray(12, 16).toString("ascii") === "VP8X" && (buf[20] & 0x02) !== 0) {
    return true;
  }
  return buf.includes(Buffer.from("ANIM", "ascii"));
}

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest();
}

function encodeB64ForUpload(b64) {
  return encodeURIComponent(b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""));
}

/**
 * Encrypt media buffer with WhatsApp HKDF-SHA256 + AES-256-CBC + HMAC-SHA256-10.
 */
function encryptWaMediaBuffer(plainBuf, hkdfInfoStr, providedMediaKey = null) {
  const mediaKey = providedMediaKey || crypto.randomBytes(32);
  const expanded = Buffer.from(
    crypto.hkdfSync("sha256", mediaKey, Buffer.alloc(32), Buffer.from(hkdfInfoStr, "utf8"), 112)
  );
  const iv = expanded.subarray(0, 16);
  const cipherKey = expanded.subarray(16, 48);
  const macKey = expanded.subarray(48, 80);

  const cipher = crypto.createCipheriv("aes-256-cbc", cipherKey, iv);
  const encBody = Buffer.concat([cipher.update(plainBuf), cipher.final()]);
  const mac = crypto.createHmac("sha256", macKey).update(iv).update(encBody).digest().subarray(0, 10);
  const encPayload = Buffer.concat([encBody, mac]);

  return {
    mediaKey,
    encPayload,
    fileSha256: sha256(plainBuf),
    fileEncSha256: sha256(encPayload),
    fileLength: plainBuf.length,
  };
}

function httpsPostBuffer(urlStr, buf, timeoutMs = 45000) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const req = https.request(
      {
        hostname: u.hostname,
        port: u.port || 443,
        path: u.pathname + u.search,
        method: "POST",
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Length": buf.length,
          Origin: WA_ORIGIN,
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          try {
            const parsed = JSON.parse(raw);
            resolve({ status: res.statusCode || 0, data: parsed });
          } catch {
            resolve({ status: res.statusCode || 0, data: { raw } });
          }
        });
      }
    );
    req.on("timeout", () => {
      req.destroy(new Error("WhatsApp MMS upload timed out"));
    });
    req.on("error", reject);
    req.end(buf);
  });
}

async function uploadEncryptedToWaMms(sock, encPayload, fileEncSha256, mmsPath) {
  let uploadInfo = await sock.refreshMediaConn(false);
  const token = encodeB64ForUpload(fileEncSha256.toString("base64"));
  let lastErr = null;

  for (let pass = 0; pass < 2; pass++) {
    const hosts = uploadInfo?.hosts || [];
    const auth = encodeURIComponent(uploadInfo.auth);
    for (const { hostname } of hosts) {
      const url = `https://${hostname}${mmsPath}/${token}?auth=${auth}&token=${token}`;
      try {
        const { status, data } = await httpsPostBuffer(url, encPayload);
        if (status >= 200 && status < 300 && (data?.direct_path || data?.url)) {
          return {
            directPath: data.direct_path,
            mediaUrl: data.url,
          };
        }
        lastErr = new Error(`MMS upload failed (${status}) on ${hostname}: ${JSON.stringify(data).slice(0, 200)}`);
      } catch (err) {
        lastErr = err;
      }
    }
    if (pass === 0) {
      uploadInfo = await sock.refreshMediaConn(true);
    }
  }
  throw lastErr || new Error(`Failed to upload to WhatsApp MMS (${mmsPath})`);
}

/**
 * Package & send a Native WhatsApp Sticker Pack (`stickerPackMessage`) directly to `targetJid`.
 * Users tap "Add / Save Pack" ONCE inside WhatsApp — NO third-party Sticker Maker app needed,
 * and it syncs natively across WhatsApp mobile + Web/Desktop!
 */
export async function sendNativeStickerPack(
  sock,
  targetJid,
  { name, publisher, description = "", packId = "", coverPath, thumbPath = "", stickers = [] },
  rememberSentFn = null
) {
  if (!sock?.user?.id) {
    throw new Error("WA Userbot sedang tidak terhubung ke WhatsApp.");
  }
  if (!Array.isArray(stickers) || stickers.length === 0) {
    throw new Error("Daftar stiker kosong.");
  }
  if (stickers.length > 60) {
    throw new Error("Maksimal 60 stiker per native pack.");
  }

  const stickerPackId = (packId || crypto.randomUUID()).trim();
  const zipEntries = [];
  const seenNames = new Set();
  const stickerMeta = [];

  for (let i = 0; i < stickers.length; i++) {
    const item = stickers[i];
    const webpBuf = fs.readFileSync(item.filePath);
    if (webpBuf.length > 1024 * 1024) {
      throw new Error(`Stiker #${i + 1} melebihi batas 1 MB.`);
    }
    const hash = sha256(webpBuf).toString("base64").replace(/\//g, "-");
    const fileName = `${hash}.webp`;
    if (!seenNames.has(fileName)) {
      seenNames.add(fileName);
      zipEntries.push({ name: fileName, data: webpBuf });
    }
    stickerMeta.push({
      fileName,
      mimetype: "image/webp",
      isAnimated: typeof item.isAnimated === "boolean" ? item.isAnimated : isAnimatedWebP(webpBuf),
      emojis: Array.isArray(item.emojis) && item.emojis.length ? item.emojis.slice(0, 3) : ["✨"],
      isLottie: false,
    });
  }

  // Cover / tray icon WebP inside ZIP (fallback to first sticker if coverPath missing)
  const trayIconFileName = `${stickerPackId}.webp`;
  const coverBuf =
    coverPath && fs.existsSync(coverPath)
      ? fs.readFileSync(coverPath)
      : fs.readFileSync(stickers[0].filePath);
  zipEntries.push({ name: trayIconFileName, data: coverBuf });

  const zipBuf = buildStoredZip(zipEntries);
  const packEnc = encryptWaMediaBuffer(zipBuf, "WhatsApp Sticker Pack Keys");
  const packUpload = await uploadEncryptedToWaMms(
    sock,
    packEnc.encPayload,
    packEnc.fileEncSha256,
    "/mms/sticker-pack"
  );

  const stickerPackMessage = {
    stickerPackId,
    name: String(name || "Telegram Pack").slice(0, 128),
    publisher: String(publisher || "@Plendes_bot").slice(0, 128),
    packDescription: String(description || "").slice(0, 256),
    stickerPackOrigin: proto.Message.StickerPackMessage.StickerPackOrigin.USER_CREATED,
    stickerPackSize: zipBuf.length,
    stickers: stickerMeta,
    fileSha256: packEnc.fileSha256,
    fileEncSha256: packEnc.fileEncSha256,
    mediaKey: packEnc.mediaKey,
    directPath: packUpload.directPath,
    fileLength: packEnc.fileLength,
    mediaKeyTimestamp: Math.floor(Date.now() / 1000),
    trayIconFileName,
  };

  // Optional 252x252 JPEG pack preview thumbnail (uses SAME mediaKey!)
  if (thumbPath && fs.existsSync(thumbPath)) {
    const thumbBuf = fs.readFileSync(thumbPath);
    if (thumbBuf.length > 0) {
      const thumbEnc = encryptWaMediaBuffer(
        thumbBuf,
        "WhatsApp Sticker Pack Thumbnail Keys",
        packEnc.mediaKey
      );
      const thumbUpload = await uploadEncryptedToWaMms(
        sock,
        thumbEnc.encPayload,
        thumbEnc.fileEncSha256,
        "/mms/thumbnail-sticker-pack"
      );
      Object.assign(stickerPackMessage, {
        thumbnailDirectPath: thumbUpload.directPath,
        thumbnailSha256: thumbEnc.fileSha256,
        thumbnailEncSha256: thumbEnc.fileEncSha256,
        thumbnailHeight: 252,
        thumbnailWidth: 252,
        imageDataHash: sha256(thumbBuf).toString("base64"),
      });
    }
  }

  const destJid = jidNormalizedUser(targetJid || sock.user.id);
  const messageId = generateMessageIDV2(sock.user.id);
  const content = { stickerPackMessage };

  if (typeof rememberSentFn === "function") {
    rememberSentFn({ key: { id: messageId, remoteJid: destJid, fromMe: true }, message: content });
  }

  await sock.relayMessage(destJid, content, { messageId });

  return {
    messageId,
    stickerPackId,
    destJid,
    count: stickerMeta.length,
    zipBytes: zipBuf.length,
  };
}
