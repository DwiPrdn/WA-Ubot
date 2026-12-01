import fs from "fs";
import path from "path";
import { execFile } from "child_process";
import { promisify } from "util";
import { jidNormalizedUser } from "@whiskeysockets/baileys";

const execFileAsync = promisify(execFile);

export const STORY_MAX_SLIDE_SEC = 60; // WhatsApp 2025/2026 video status max 60s per slide

export function fmtBytes(n) {
  const b = Number(n || 0);
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(2)} MB`;
}

export async function probeMedia(filePath) {
  const { stdout } = await execFileAsync(
    "ffprobe",
    [
      "-v", "quiet",
      "-print_format", "json",
      "-show_format",
      "-show_streams",
      filePath,
    ],
    { maxBuffer: 4 * 1024 * 1024, timeout: 20000 }
  );
  const info = JSON.parse(stdout || "{}");
  const streams = info.streams || [];
  const v = streams.find((s) => s.codec_type === "video") || null;
  const a = streams.find((s) => s.codec_type === "audio") || null;
  const fmt = info.format || {};

  let fps = 0;
  if (v?.avg_frame_rate && v.avg_frame_rate.includes("/")) {
    const [num, den] = v.avg_frame_rate.split("/").map(Number);
    if (den > 0) fps = Math.round((num / den) * 100) / 100;
  }

  return {
    vCodec: (v?.codec_name || "").toLowerCase(),
    pixFmt: (v?.pix_fmt || "").toLowerCase(),
    width: Number(v?.width || 0),
    height: Number(v?.height || 0),
    fps,
    aCodec: (a?.codec_name || "").toLowerCase(),
    duration: parseFloat(fmt.duration || v?.duration || "0") || 0,
    bitrate: parseInt(fmt.bit_rate || "0", 10) || 0,
    formatName: (fmt.format_name || "").toLowerCase(),
    size: fs.statSync(filePath).size,
  };
}

async function makeThumbBuffer(videoPath, outJpg) {
  try {
    await execFileAsync(
      "ffmpeg",
      [
        "-y", "-loglevel", "error",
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
    // thumbnail optional
  }
  return undefined;
}

/**
 * Prepare a video for TRUE 1:1 HD WhatsApp Story upload (`status@broadcast`).
 * - If already H.264 (yuv420p) + AAC (or no audio): ZERO video re-encoding! Exact 1:1 original stream!
 * - If HEVC/VP9/AV1/10-bit: masters visually lossless H.264 (CRF 16, yuv420p, High@4.2, 256k AAC)
 *   preserving 100% original resolution & original FPS.
 */
export async function prepareHdStoryVideos(inputPath, workDir, maxSlideSec = STORY_MAX_SLIDE_SEC) {
  fs.mkdirSync(workDir, { recursive: true });
  const meta = await probeMedia(inputPath);
  if (!meta.vCodec || meta.width <= 0) {
    throw new Error("File tidak memiliki stream video yang valid.");
  }

  const isWaNativeVideo = meta.vCodec === "h264" && meta.pixFmt === "yuv420p";
  const isWaNativeAudio = !meta.aCodec || meta.aCodec === "aac";
  const isMp4 = meta.formatName.includes("mp4") || path.extname(inputPath).toLowerCase() === ".mp4";
  const needsSplit = meta.duration > maxSlideSec + 1.0;

  let modeLabel = "1:1 Bit-Exact Copy (0% Loss)";
  const slides = [];

  if (isWaNativeVideo && isWaNativeAudio && !needsSplit) {
    const outMp4 = path.join(workDir, `story_hd_1to1_${Date.now()}.mp4`);
    try {
      await execFileAsync(
        "ffmpeg",
        [
          "-y", "-loglevel", "error",
          "-i", inputPath,
          "-map", "0:v:0",
          ...(meta.aCodec ? ["-map", "0:a:0"] : []),
          "-c", "copy",
          "-movflags", "+faststart",
          outMp4,
        ],
        { timeout: 120000 }
      );
      slides.push(outMp4);
      modeLabel = isMp4 ? "1:1 Original MP4 (Zero Re-encode)" : "1:1 Lossless Remux (Zero Re-encode)";
    } catch {
      slides.push(inputPath);
      modeLabel = "1:1 Raw Original Pass-through";
    }
  } else if (isWaNativeVideo && isWaNativeAudio && needsSplit) {
    const tag = Date.now();
    const segPattern = path.join(workDir, `story_part_${tag}_%02d.mp4`);
    await execFileAsync(
      "ffmpeg",
      [
        "-y", "-loglevel", "error",
        "-i", inputPath,
        "-map", "0:v:0",
        ...(meta.aCodec ? ["-map", "0:a:0"] : []),
        "-c", "copy",
        "-f", "segment",
        "-segment_time", String(Math.max(10, maxSlideSec - 1)),
        "-reset_timestamps", "1",
        "-segment_format_options", "movflags=+faststart",
        segPattern,
      ],
      { timeout: 180000 }
    );
    const parts = fs
      .readdirSync(workDir)
      .filter((f) => f.startsWith(`story_part_${tag}_`) && f.endsWith(".mp4"))
      .sort()
      .map((f) => path.join(workDir, f));
    if (!parts.length) throw new Error("Gagal memecah video menjadi slide Story.");
    slides.push(...parts);
    modeLabel = `1:1 Lossless Split (${parts.length} slide, Zero Re-encode)`;
  } else if (isWaNativeVideo && !isWaNativeAudio && !needsSplit) {
    const outMp4 = path.join(workDir, `story_hd_vcopy_${Date.now()}.mp4`);
    await execFileAsync(
      "ffmpeg",
      [
        "-y", "-loglevel", "error",
        "-i", inputPath,
        "-map", "0:v:0", "-map", "0:a:0",
        "-c:v", "copy",
        "-c:a", "aac", "-b:a", "256k",
        "-movflags", "+faststart",
        outMp4,
      ],
      { timeout: 180000 }
    );
    slides.push(outMp4);
    modeLabel = "1:1 Video Copy + 256k AAC Audio";
  } else {
    const tag = Date.now();
    const masterMp4 = path.join(workDir, `story_hd_master_${tag}.mp4`);
    await execFileAsync(
      "ffmpeg",
      [
        "-y", "-loglevel", "error",
        "-i", inputPath,
        "-map", "0:v:0",
        ...(meta.aCodec ? ["-map", "0:a:0"] : []),
        "-c:v", "libx264",
        "-preset", "medium",
        "-crf", "16",
        "-pix_fmt", "yuv420p",
        "-profile:v", "high",
        "-level", (meta.width > 2048 || meta.height > 2048) ? "5.2" : "4.2",
        "-movflags", "+faststart",
        ...(meta.aCodec ? ["-c:a", "aac", "-b:a", "256k"] : []),
        masterMp4,
      ],
      { timeout: 300000 }
    );

    if (needsSplit) {
      const segPattern = path.join(workDir, `story_part_${tag}_%02d.mp4`);
      await execFileAsync(
        "ffmpeg",
        [
          "-y", "-loglevel", "error",
          "-i", masterMp4,
          "-c", "copy",
          "-f", "segment",
          "-segment_time", String(Math.max(10, maxSlideSec - 1)),
          "-reset_timestamps", "1",
          "-segment_format_options", "movflags=+faststart",
          segPattern,
        ],
        { timeout: 180000 }
      );
      const parts = fs
        .readdirSync(workDir)
        .filter((f) => f.startsWith(`story_part_${tag}_`) && f.endsWith(".mp4"))
        .sort()
        .map((f) => path.join(workDir, f));
      slides.push(...parts);
      modeLabel = `Visually Lossless H.264 CRF16 (${parts.length} slide, 100% Resolusi & FPS Asli)`;
    } else {
      slides.push(masterMp4);
      modeLabel = `Visually Lossless H.264 CRF16 (${meta.vCodec.toUpperCase()}→H.264, 100% Resolusi & FPS Asli)`;
    }
  }

  const prepared = [];
  for (let i = 0; i < slides.length; i++) {
    const sp = slides[i];
    const sm = await probeMedia(sp);
    const thumb = await makeThumbBuffer(sp, path.join(workDir, `thumb_${Date.now()}_${i}.jpg`));
    prepared.push({
      filePath: sp,
      width: sm.width || meta.width,
      height: sm.height || meta.height,
      fps: sm.fps || meta.fps,
      seconds: Math.max(1, Math.round(sm.duration || meta.duration)),
      bitrateKbps: Math.round((sm.bitrate || meta.bitrate) / 1000),
      sizeBytes: sm.size,
      sizeStr: fmtBytes(sm.size),
      thumb,
    });
  }

  return { modeLabel, sourceMeta: meta, slides: prepared };
}

export async function prepareHdStoryImage(inputPath, workDir) {
  fs.mkdirSync(workDir, { recursive: true });
  const ext = path.extname(inputPath).toLowerCase();
  if ([".jpg", ".jpeg", ".png"].includes(ext)) {
    const size = fs.statSync(inputPath).size;
    return {
      filePath: inputPath,
      modeLabel: "1:1 Original Photo (Zero Re-encode)",
      sizeBytes: size,
      sizeStr: fmtBytes(size),
    };
  }
  const outJpg = path.join(workDir, `story_hd_${Date.now()}.jpg`);
  await execFileAsync(
    "ffmpeg",
    ["-y", "-loglevel", "error", "-i", inputPath, "-q:v", "2", outJpg],
    { timeout: 30000 }
  );
  const size = fs.statSync(outJpg).size;
  return {
    filePath: outJpg,
    modeLabel: "HD Master Photo (Q96, 100% Resolusi Asli)",
    sizeBytes: size,
    sizeStr: fmtBytes(size),
  };
}

/**
 * Upload prepared HD Story slides (video, photo, or text) to WhatsApp `status@broadcast`.
 * Uses pure normalized @s.whatsapp.net statusJidList (including own PN JID) so Baileys v7
 * cleanly resolves LID mappings & device:0 (primary phone) + contacts!
 */
export async function publishHdStory(
  sock,
  { kind, slides = [], imagePath = "", caption = "", text = "", bgColor = "#1a1b26", statusJidList = [] }
) {
  const selfJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : "";
  const audienceSet = new Set();
  if (selfJid && selfJid.endsWith("@s.whatsapp.net")) {
    audienceSet.add(selfJid);
  }
  for (const j of statusJidList) {
    if (typeof j === "string" && j.endsWith("@s.whatsapp.net")) {
      audienceSet.add(jidNormalizedUser(j));
    }
  }
  const recipients = Array.from(audienceSet);

  const sendOpts = {
    broadcast: true,
    statusJidList: recipients,
  };

  if (kind === "text") {
    const sent = await sock.sendMessage(
      "status@broadcast",
      { text },
      { ...sendOpts, backgroundColor: bgColor, font: 2 }
    );
    return { count: 1, recipientsCount: recipients.length, keys: [sent?.key].filter(Boolean) };
  }

  if (kind === "image") {
    const sent = await sock.sendMessage(
      "status@broadcast",
      {
        image: { url: imagePath },
        caption: caption || undefined,
      },
      sendOpts
    );
    return { count: 1, recipientsCount: recipients.length, keys: [sent?.key].filter(Boolean) };
  }

  if (kind === "video") {
    const keys = [];
    for (let i = 0; i < slides.length; i++) {
      const s = slides[i];
      const slideCaption =
        slides.length > 1
          ? caption
            ? `${caption} (${i + 1}/${slides.length})`
            : `(${i + 1}/${slides.length})`
          : caption || undefined;

      const sent = await sock.sendMessage(
        "status@broadcast",
        {
          video: { url: s.filePath },
          mimetype: "video/mp4",
          caption: slideCaption,
          seconds: s.seconds,
          width: s.width,
          height: s.height,
          jpegThumbnail: s.thumb,
        },
        sendOpts
      );
      if (sent?.key) keys.push(sent.key);
      if (i + 1 < slides.length) {
        await new Promise((r) => setTimeout(r, 1500));
      }
    }
    return { count: slides.length, recipientsCount: recipients.length, keys };
  }

  throw new Error(`Tipe story tidak didukung: ${kind}`);
}
