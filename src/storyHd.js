import fs from "fs";
import path from "path";
import { execFile } from "child_process";
import { promisify } from "util";
import { jidNormalizedUser } from "@whiskeysockets/baileys";

const execFileAsync = promisify(execFile);

export const STORY_MAX_SLIDE_SEC = 60; // WhatsApp 2025/2026 video status max 60s per slide
export const STORY_MAX_SLIDE_BYTES = 62 * 1024 * 1024; // >62 MB triggers Smart Auto-Fit 2-Pass VBR (safely under WA ~64 MB cap)
export const STORY_TARGET_SLIDE_BYTES = 58 * 1024 * 1024; // Target ~58 MB so final muxed MP4 lands cleanly under 62 MB
export const STORY_MAX_IMAGE_BYTES = 15 * 1024 * 1024; // >15 MB photo triggers high-Q JPEG size-fit preserving 100% original resolution

export function fmtBytes(n) {
  const b = Number(n || 0);
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(2)} MB`;
}

export function pickH264Level(width, height, fps = 30) {
  const maxDim = Math.max(Number(width || 0), Number(height || 0));
  const f = Number(fps || 30);
  if (maxDim > 2048) {
    if (f > 65) return "6.1"; // 4K 120fps
    return "5.2"; // 4K 60fps
  }
  if (f > 65) return "5.1"; // 1080p / 1440p 120fps
  return "4.2"; // up to 1080p60
}

function pickEncodePreset(width, height, fps = 30) {
  const pixels = Number(width || 0) * Number(height || 0);
  const f = Number(fps || 30);
  // 4K or >65fps uses 'fast' (keeps High Profile + CABAC + B-frames at ~2x speed on 2 vCPU)
  if (pixels > 2_500_000 || f > 65) return "fast";
  return "medium";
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

function cleanupPassLogs(passLogPrefix) {
  try {
    const dir = path.dirname(passLogPrefix);
    const base = path.basename(passLogPrefix);
    for (const f of fs.readdirSync(dir)) {
      if (f.startsWith(base)) {
        try {
          fs.unlinkSync(path.join(dir, f));
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // ignore
  }
}

/**
 * Smart 2-Pass VBR size-fit encoder:
 * Compresses ONLY file size down to targetBytes (~58 MB, safely under WA ~64 MB cap)
 * while preserving 100% original resolution (up to 4K+) and 100% original FPS (up to 120fps+).
 */
export async function fitVideoTwoPassVbr(
  inputPath,
  outMp4,
  meta,
  targetBytes = STORY_TARGET_SLIDE_BYTES,
  hardCapBytes = STORY_MAX_SLIDE_BYTES
) {
  const dur = Math.max(1, Number(meta.duration || 1));
  const hasAudio = Boolean(meta.aCodec);
  const audioKbps = hasAudio ? (dur <= 35 ? 256 : 192) : 0;
  const level = pickH264Level(meta.width, meta.height, meta.fps);
  const preset = pickEncodePreset(meta.width, meta.height, meta.fps);

  const runTwoPass = async (bytesBudget, destPath) => {
    const totalKbps = Math.floor((bytesBudget * 8 * 0.96) / dur / 1000);
    const videoKbps = Math.max(800, Math.min(totalKbps - audioKbps, 80000));
    const maxrateKbps = Math.round(videoKbps * 1.45);
    const bufsizeKbps = Math.round(videoKbps * 2.2);
    const passLog = path.join(
      path.dirname(destPath),
      `x264_2pass_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
    );

    const commonVideo = [
      "-c:v", "libx264",
      "-preset", preset,
      "-b:v", `${videoKbps}k`,
      "-maxrate", `${maxrateKbps}k`,
      "-bufsize", `${bufsizeKbps}k`,
      "-pix_fmt", "yuv420p",
      "-profile:v", "high",
      "-level", level,
      "-fps_mode", "passthrough",
    ];

    try {
      await execFileAsync(
        "ffmpeg",
        [
          "-y", "-loglevel", "error",
          "-i", inputPath,
          "-map", "0:v:0",
          ...commonVideo,
          "-pass", "1",
          "-passlogfile", passLog,
          "-an",
          "-f", "mp4",
          "/dev/null",
        ],
        { timeout: 600000 }
      );

      await execFileAsync(
        "ffmpeg",
        [
          "-y", "-loglevel", "error",
          "-i", inputPath,
          "-map", "0:v:0",
          ...(hasAudio ? ["-map", "0:a:0"] : []),
          ...commonVideo,
          "-pass", "2",
          "-passlogfile", passLog,
          "-movflags", "+faststart",
          ...(hasAudio ? ["-c:a", "aac", "-b:a", `${audioKbps}k`] : []),
          destPath,
        ],
        { timeout: 600000 }
      );
    } finally {
      cleanupPassLogs(passLog);
    }

    return { videoKbps, level, size: fs.statSync(destPath).size };
  };

  let res = await runTwoPass(targetBytes, outMp4);
  if (res.size > hardCapBytes) {
    res = await runTwoPass(Math.floor(targetBytes * 0.86), outMp4);
  }
  return res;
}

/**
 * Prepare a video for TRUE 1:1 HD WhatsApp Story upload (`status@broadcast`).
 * - Tier 1 (<=62 MB, H.264 yuv420p + AAC): ZERO video re-encoding! Exact 1:1 original stream!
 * - Tier 2 (>60s): Lossless split per ~59s slide (-c copy); each slide gets its own ~62 MB budget!
 * - Tier 3 (HEVC/VP9/AV1/10-bit <=62 MB): Visually lossless H.264 (CRF 16, 100% original resolution & FPS).
 * - Tier 4 (Any slide >62 MB): Smart Auto-Fit 2-Pass VBR to ~58 MB preserving 100% original resolution & FPS (up to 4K 120fps, Level 6.1).
 */
export async function prepareHdStoryVideos(
  inputPath,
  workDir,
  maxSlideSec = STORY_MAX_SLIDE_SEC,
  onProgress = null
) {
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
  let slides = [];
  let alreadyAutoFitted = false;

  if (isWaNativeVideo && isWaNativeAudio && !needsSplit) {
    if (meta.size > STORY_MAX_SLIDE_BYTES) {
      if (typeof onProgress === "function") {
        await onProgress(
          `⚙️ Video \`${meta.width}×${meta.height}@${meta.fps || "?"}fps\` (${fmtBytes(meta.size)}) > 62 MB!\n` +
            `Menyesuaikan ukuran 2-Pass VBR ke ≤60 MB (100% resolusi & FPS asli dipertahankan)...`
        ).catch(() => {});
      }
      const fitMp4 = path.join(workDir, `story_autofit_${Date.now()}.mp4`);
      const fitRes = await fitVideoTwoPassVbr(inputPath, fitMp4, meta);
      slides.push(fitMp4);
      alreadyAutoFitted = true;
      modeLabel = `Smart Auto-Fit 2-Pass VBR (~${Math.max(1, Math.round(fitRes.videoKbps / 1000))} Mbps, 100% Resolusi & FPS Asli)`;
    } else {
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
  } else if (isWaNativeVideo && !isWaNativeAudio && !needsSplit && meta.size <= STORY_MAX_SLIDE_BYTES) {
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
  } else if (!needsSplit && meta.size > STORY_MAX_SLIDE_BYTES) {
    // Huge non-H.264 / 10-bit single slide -> go DIRECTLY to Smart Auto-Fit 2-Pass VBR
    if (typeof onProgress === "function") {
      await onProgress(
        `⚙️ Video \`${meta.width}×${meta.height}@${meta.fps || "?"}fps\` (${fmtBytes(meta.size)}, ${meta.vCodec.toUpperCase()}) > 62 MB!\n` +
          `Menyesuaikan ukuran 2-Pass VBR ke ≤60 MB (100% resolusi & FPS asli dipertahankan)...`
      ).catch(() => {});
    }
    const fitMp4 = path.join(workDir, `story_autofit_${Date.now()}.mp4`);
    const fitRes = await fitVideoTwoPassVbr(inputPath, fitMp4, meta);
    slides.push(fitMp4);
    alreadyAutoFitted = true;
    modeLabel = `Smart Auto-Fit 2-Pass VBR (${meta.vCodec.toUpperCase()}→H.264 ~${Math.max(1, Math.round(fitRes.videoKbps / 1000))} Mbps, 100% Resolusi & FPS Asli)`;
  } else {
    const tag = Date.now();
    const masterMp4 = path.join(workDir, `story_hd_master_${tag}.mp4`);
    const level = pickH264Level(meta.width, meta.height, meta.fps);
    const preset = pickEncodePreset(meta.width, meta.height, meta.fps);
    await execFileAsync(
      "ffmpeg",
      [
        "-y", "-loglevel", "error",
        "-i", inputPath,
        "-map", "0:v:0",
        ...(meta.aCodec ? ["-map", "0:a:0"] : []),
        "-c:v", "libx264",
        "-preset", preset,
        "-crf", "16",
        "-pix_fmt", "yuv420p",
        "-profile:v", "high",
        "-level", level,
        "-fps_mode", "passthrough",
        "-movflags", "+faststart",
        ...(meta.aCodec ? ["-c:a", "aac", "-b:a", "256k"] : []),
        masterMp4,
      ],
      { timeout: 600000 }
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

  // Per-slide size guard: if ANY slide exceeds 62 MB, Smart Auto-Fit 2-Pass VBR ONLY that slide
  if (!alreadyAutoFitted) {
    let fittedCount = 0;
    let lastFitKbps = 0;
    const checkedSlides = [];
    for (let i = 0; i < slides.length; i++) {
      const sp = slides[i];
      const sz = fs.statSync(sp).size;
      if (sz > STORY_MAX_SLIDE_BYTES) {
        const sm = await probeMedia(sp);
        if (typeof onProgress === "function") {
          await onProgress(
            `⚙️ Slide ${i + 1}/${slides.length} (\`${sm.width}×${sm.height}@${sm.fps || "?"}fps\`, ${fmtBytes(sz)}) > 62 MB!\n` +
              `Menyesuaikan ukuran 2-Pass VBR ke ≤60 MB (100% resolusi & FPS asli)...`
          ).catch(() => {});
        }
        const fitOut = path.join(workDir, `story_slide_fit_${Date.now()}_${i}.mp4`);
        const fitRes = await fitVideoTwoPassVbr(sp, fitOut, sm);
        lastFitKbps = fitRes.videoKbps;
        fittedCount++;
        checkedSlides.push(fitOut);
      } else {
        checkedSlides.push(sp);
      }
    }
    slides = checkedSlides;
    if (fittedCount > 0) {
      modeLabel =
        slides.length > 1
          ? `Smart Auto-Fit 2-Pass VBR (${fittedCount}/${slides.length} slide dipaskan ≤60MB, 100% Resolusi & FPS Asli)`
          : `Smart Auto-Fit 2-Pass VBR (~${Math.max(1, Math.round(lastFitKbps / 1000))} Mbps, 100% Resolusi & FPS Asli)`;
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
  const rawSize = fs.statSync(inputPath).size;
  if ([".jpg", ".jpeg", ".png"].includes(ext) && rawSize <= STORY_MAX_IMAGE_BYTES) {
    return {
      filePath: inputPath,
      modeLabel: "1:1 Original Photo (Zero Re-encode)",
      sizeBytes: rawSize,
      sizeStr: fmtBytes(rawSize),
    };
  }
  const outJpg = path.join(workDir, `story_hd_${Date.now()}.jpg`);
  const qualities = [2, 4, 6, 8];
  let usedQ = 2;
  for (const q of qualities) {
    usedQ = q;
    await execFileAsync(
      "ffmpeg",
      ["-y", "-loglevel", "error", "-i", inputPath, "-q:v", String(q), outJpg],
      { timeout: 30000 }
    );
    if (fs.statSync(outJpg).size <= STORY_MAX_IMAGE_BYTES) break;
  }
  const size = fs.statSync(outJpg).size;
  return {
    filePath: outJpg,
    modeLabel:
      rawSize > STORY_MAX_IMAGE_BYTES
        ? `Smart Auto-Fit HD Photo (Q-scale ${usedQ}, 100% Resolusi Asli)`
        : "HD Master Photo (Q96, 100% Resolusi Asli)",
    sizeBytes: size,
    sizeStr: fmtBytes(size),
  };
}

function isBadFileSizeError(err) {
  const msg = String(err?.message || err || "");
  return /BAD_FILE_SIZE|File size too large/i.test(msg);
}

/**
 * Upload prepared HD Story slides (video, photo, or text) to WhatsApp `status@broadcast`.
 * Uses pure normalized @s.whatsapp.net statusJidList (including own PN JID) so Baileys v7
 * cleanly resolves LID mappings & device:0 (primary phone) + contacts!
 * Includes automatic BAD_FILE_SIZE step-down retry ladder (45MB -> 28MB -> 15MB) preserving
 * 100% original resolution & FPS if WhatsApp CDN enforces a stricter per-upload cap.
 */
export async function publishHdStory(
  sock,
  { kind, slides = [], imagePath = "", caption = "", text = "", bgColor = "#1a1b26", statusJidList = [], onProgress = null }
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
    return { count: 1, recipientsCount: recipients.length, recipients, keys: [sent?.key].filter(Boolean) };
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
    return { count: 1, recipientsCount: recipients.length, recipients, keys: [sent?.key].filter(Boolean) };
  }

  if (kind === "video") {
    const keys = [];
    const fallbackCapsMb = [45, 28, 15];
    for (let i = 0; i < slides.length; i++) {
      const s = slides[i];
      const slideCaption =
        slides.length > 1
          ? caption
            ? `${caption} (${i + 1}/${slides.length})`
            : `(${i + 1}/${slides.length})`
          : caption || undefined;

      let sent = null;
      let lastErr = null;
      let attemptPath = s.filePath;
      let attemptSize = s.sizeBytes;
      const origSourcePath = s.filePath;

      const tryCaps = [null, ...fallbackCapsMb.filter((mb) => mb * 1024 * 1024 < attemptSize * 0.95)];
      for (const capMb of tryCaps) {
        if (capMb !== null) {
          const capBytes = capMb * 1024 * 1024;
          const targetBytes = Math.floor(capBytes * 0.94);
          if (typeof onProgress === "function") {
            await onProgress(
              `⚠️ Server WA menolak ukuran ${fmtBytes(attemptSize)} (\`BAD_FILE_SIZE\`).\n` +
                `⚙️ Auto-Fit ulang 2-Pass VBR ke ≤${capMb} MB (100% \`${s.width}×${s.height}@${s.fps || "?"}fps\` tetap utuh)...`
            ).catch(() => {});
          }
          const sm = await probeMedia(origSourcePath);
          const retryOut = path.join(path.dirname(origSourcePath), `story_retry_${capMb}mb_${Date.now()}_${i}.mp4`);
          const fitRes = await fitVideoTwoPassVbr(origSourcePath, retryOut, sm, targetBytes, capBytes);
          attemptPath = retryOut;
          attemptSize = fitRes.size;
          s.filePath = retryOut;
          s.sizeBytes = fitRes.size;
          s.sizeStr = fmtBytes(fitRes.size);
          s.bitrateKbps = fitRes.videoKbps;
        }

        try {
          sent = await sock.sendMessage(
            "status@broadcast",
            {
              video: { url: attemptPath },
              mimetype: "video/mp4",
              caption: slideCaption,
              seconds: s.seconds,
              width: s.width,
              height: s.height,
              jpegThumbnail: s.thumb,
            },
            sendOpts
          );
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          if (!isBadFileSizeError(err)) throw err;
        }
      }

      if (lastErr) throw lastErr;
      if (sent?.key) keys.push(sent.key);
      if (i + 1 < slides.length) {
        await new Promise((r) => setTimeout(r, 1500));
      }
    }
    return { count: slides.length, recipientsCount: recipients.length, recipients, keys };
  }

  throw new Error(`Tipe story tidak didukung: ${kind}`);
}

/**
 * Revoke (delete for everyone) one or more Story slides on `status@broadcast`
 * from this companion device using the exact original key & statusJidList.
 */
export async function revokeHdStory(sock, keys = [], statusJidList = []) {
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

  let revoked = 0;
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (!k?.id) continue;
    const cleanKey = {
      remoteJid: "status@broadcast",
      fromMe: true,
      id: k.id,
      participant: k.participant || selfJid || undefined,
    };
    await sock.sendMessage(
      "status@broadcast",
      { delete: cleanKey },
      { broadcast: true, statusJidList: recipients }
    );
    revoked++;
    if (i + 1 < keys.length) {
      await new Promise((r) => setTimeout(r, 700));
    }
  }
  return { revoked, recipientsCount: recipients.length };
}
