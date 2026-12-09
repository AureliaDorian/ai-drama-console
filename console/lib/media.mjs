import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { MEDIA } from "./config.mjs";

const FFMPEG_CANDIDATES = [MEDIA.ffmpegPath, "ffmpeg"].filter(Boolean);
const FFPROBE_CANDIDATES = [MEDIA.ffprobePath, "ffprobe"].filter(Boolean);

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
      if (stderr.length > 12000) stderr = stderr.slice(-12000);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg 失败（${code}）：${stderr.slice(-3000)}`));
    });
  });
}

async function findFfmpeg() {
  for (const candidate of FFMPEG_CANDIDATES) {
    try {
      await run(candidate, ["-version"]);
      return candidate;
    } catch {}
  }
  throw new Error("找不到 ffmpeg，无法转码视频");
}

async function runCapture(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
      if (stdout.length > 2_000_000) stdout = stdout.slice(-2_000_000);
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
      if (stderr.length > 12000) stderr = stderr.slice(-12000);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(`ffprobe 失败（${code}）：${stderr.slice(-3000)}`));
    });
  });
}

async function findFfprobe() {
  for (const candidate of FFPROBE_CANDIDATES) {
    try {
      await runCapture(candidate, ["-version"]);
      return candidate;
    } catch {}
  }
  throw new Error("找不到 ffprobe，无法验证视频编码");
}

export async function transcodeCompatibleVideo(
  sourcePath,
  destinationPath,
  { width = null, height = null } = {},
) {
  const ffmpeg = await findFfmpeg();
  const partPath = `${destinationPath}.part.mp4`;
  const args = [
    "-y",
    "-i",
    sourcePath,
    "-map",
    "0:v:0",
    "-map",
    "0:a?",
    "-c:v",
    "libx264",
    "-profile:v",
    "high",
    "-level",
    "4.1",
    "-pix_fmt",
    "yuv420p",
    "-preset",
    "medium",
    "-crf",
    "20",
  ];
  if (width && height) {
    args.push(
      "-vf",
      `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height}`,
    );
  }
  args.push(
    "-c:a",
    "aac",
    "-b:a",
    "160k",
    "-movflags",
    "+faststart",
    partPath,
  );
  await run(ffmpeg, args);
  await fs.rename(partPath, destinationPath);
}

export async function extractPoster(videoPath, posterPath) {
  const ffmpeg = await findFfmpeg();
  const partPath = `${posterPath}.part.png`;
  await run(ffmpeg, [
    "-y",
    "-ss",
    "0.2",
    "-i",
    videoPath,
    "-frames:v",
    "1",
    partPath,
  ]);
  await fs.rename(partPath, posterPath);
}

export async function imageSize(filePath) {
  const { readFile } = await import("node:fs/promises");
  const buffer = await readFile(filePath);
  if (buffer.length >= 24 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  }
  if (buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < buffer.length) {
      if (buffer[offset] !== 0xff) { offset += 1; continue; }
      const marker = buffer[offset + 1];
      offset += 2;
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      const length = buffer.readUInt16BE(offset);
      const isSof = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
      if (isSof) {
        return {
          height: buffer.readUInt16BE(offset + 3),
          width: buffer.readUInt16BE(offset + 5),
        };
      }
      offset += length;
    }
  }
  if (buffer.length >= 30 && buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP") {
    const chunk = buffer.toString("ascii", 12, 16);
    if (chunk === "VP8X") {
      return {
        width: 1 + buffer.readUIntLE(24, 3),
        height: 1 + buffer.readUIntLE(27, 3),
      };
    }
  }
  return null;
}

export async function probeVideo(videoPath, expected = {}) {
  const ffprobe = await findFfprobe();
  const output = await runCapture(ffprobe, [
    "-v",
    "error",
    "-print_format",
    "json",
    "-show_streams",
    "-show_format",
    videoPath,
  ]);
  const parsed = JSON.parse(output);
  const video = (parsed.streams || []).find((stream) => stream.codec_type === "video");
  const audio = (parsed.streams || []).find((stream) => stream.codec_type === "audio");
  const duration = Number(parsed.format?.duration || video?.duration || 0);
  const width = Number(video?.width) || 0;
  const height = Number(video?.height) || 0;
  const expectedDuration = Number(expected.duration) || 0;
  const expectedWidth = Number(expected.width) || 0;
  const expectedHeight = Number(expected.height) || 0;
  const checks = {
    h264: String(video?.codec_name || "").toLowerCase() === "h264",
    highProfile: String(video?.profile || "").toLowerCase() === "high",
    eightBit: ["yuv420p", "yuvj420p"].includes(String(video?.pix_fmt || "").toLowerCase()),
    dimensionMatch:
      expectedWidth && expectedHeight
        ? width === expectedWidth && height === expectedHeight
        : width === 720 && height === 1280,
    durationMatch: expectedDuration
      ? duration >= expectedDuration - 1.6 && duration <= expectedDuration + 1.6
      : duration >= 14.5 && duration <= 15.8,
    aac: String(audio?.codec_name || "").toLowerCase() === "aac",
  };
  return {
    duration,
    width,
    height,
    videoCodec: video?.codec_name || "",
    profile: video?.profile || "",
    pixelFormat: video?.pix_fmt || "",
    audioCodec: audio?.codec_name || "",
    checks,
    ok: Object.values(checks).every(Boolean),
  };
}
