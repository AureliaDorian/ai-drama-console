import path from "node:path";

export const SUPERSTUDIO_AGENT_ID = "__superstudio__";
export const SUPERSTUDIO_IMAGE_WORKFLOW = "SuperStudio_Keyframe_API.json";
export const SUPERSTUDIO_VIDEO_WORKFLOW = "SuperStudio_Video_API.json";

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".bmp"]);
const MOTION_WORDS =
  /推近|拉远|摇镜|移镜|跟拍|俯冲|上升|下降|转身|走来|跑向|挥手|打斗|雨落|雪飘|火焰|烟雾|眨眼|呼吸|缓慢抬头|缓慢低头|camera (?:push|pull|pan|move|track|tilt)|walk(?:s|ing)?|run(?:s|ning)?|turn(?:s|ing)?|flicker/i;
const STILL_WORDS = /定妆|角色卡|三视图|场景概念图|海报|封面对比|纯静态|still image|character sheet/i;

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function normalizedName(value) {
  if (!value) return "";
  if (typeof value === "object") {
    value = value.name || value.filename || value.path || value.image || value.file;
  }
  return path.basename(String(value || "").trim());
}

function collectReferenceValues(shot) {
  const raw = [
    ...(Array.isArray(shot.referenceImages) ? shot.referenceImages : []),
    ...(Array.isArray(shot.reference_images) ? shot.reference_images : []),
    ...(Array.isArray(shot.references) ? shot.references : []),
    shot.referenceImage,
    shot.reference_image,
    shot.reference,
  ];
  return raw.map(normalizedName).filter(Boolean);
}

function resolveReference(name, availableReferences) {
  if (!name) return "";
  const exact = availableReferences.find((item) => item === name);
  if (exact) return exact;
  const lower = name.toLowerCase();
  return (
    availableReferences.find((item) => item.toLowerCase() === lower) ||
    availableReferences.find((item) => item.toLowerCase().endsWith(lower)) ||
    name
  );
}

function resolveReferences(shot, availableReferences) {
  const explicit = collectReferenceValues(shot);
  const mode = String(shot.referenceMode || shot.reference_mode || "auto").toLowerCase();
  if (["text", "none", "off", "txt2img"].includes(mode)) return [];
  const refs = explicit.map((name) => resolveReference(name, availableReferences));
  if (refs.length) return [...new Set(refs)].slice(0, 3);
  if (["reference", "img2img", "ref"].includes(mode) && availableReferences[0]) {
    return [availableReferences[0]];
  }
  return [];
}

function decideMedia(shot, outputMode) {
  const requested = String(
    outputMode && outputMode !== "auto" ? outputMode : shot.outputMode || shot.output_mode || shot.media || "auto",
  ).toLowerCase();
  if (["video", "mp4", "i2v", "image-to-video"].includes(requested)) return "video";
  if (["image", "png", "still", "keyframe", "upscale"].includes(requested)) return "image";
  if (shot.video === true || shot.animate === true || shot.outputMode === "video" || shot.output_mode === "video") {
    return "video";
  }
  const text = [shot.prompt, shot.promptEn, shot.action, shot.camera].filter(Boolean).join(" ");
  if (!STILL_WORDS.test(text) && (shot.motion || MOTION_WORDS.test(text))) return "video";
  return "image";
}

function normalizeQuality(value) {
  const quality = String(value || "balanced").toLowerCase();
  if (["fast", "draft", "low"].includes(quality)) return "fast";
  if (["high", "hq", "quality"].includes(quality)) return "high";
  if (["ultra", "max"].includes(quality)) return "ultra";
  return "balanced";
}

function frameLengthForDuration(seconds) {
  const targetFrames = Math.round(clamp(seconds, 2, 10) * 24);
  const gridSteps = Math.max(3, Math.ceil((targetFrames - 5) / 17));
  return clamp(gridSteps * 17 + 5, 56, 362);
}

function dimensionsForVideo(aspectWidth, aspectHeight, quality) {
  const longEdge = quality === "fast" ? 1280 : quality === "high" ? 1792 : quality === "ultra" ? 1920 : 1536;
  const width = Math.max(32, Math.round((longEdge * aspectWidth) / aspectHeight / 32) * 32);
  const height = Math.max(32, Math.round(((width * aspectHeight) / aspectWidth) / 32) * 32);
  return {
    width,
    height,
  };
}

export function decideSuperStudioPlan(
  shot,
  { outputMode = "auto", quality = "auto", availableReferences = [], finalWidth = 1080, finalHeight = 1920 } = {},
) {
  const media = decideMedia(shot, outputMode);
  const selectedQuality = normalizeQuality(
    quality !== "auto" ? quality : shot.quality || shot.quality_profile || shot.qualityProfile,
  );
  const references = resolveReferences(shot, availableReferences);
  const useReference = references.length > 0;
  const primaryReferenceIndex = clamp(
    Number(shot.primaryReference ?? shot.primary_reference ?? shot.primary_reference_index ?? 0) || 0,
    0,
    Math.max(0, references.length - 1),
  );
  const duration = clamp(Number(shot.duration || 3) || 3, 2, 10);
  const videoDimensions = dimensionsForVideo(
    Math.max(32, Number(shot.aspectWidth || finalWidth)),
    Math.max(32, Number(shot.aspectHeight || finalHeight)),
    selectedQuality,
  );
  const rifeRequested =
    shot.interpolate === true ||
    shot.rife === true ||
    selectedQuality === "ultra" ||
    (selectedQuality === "high" && media === "video");
  const rifeMultiplier = clamp(Number(shot.rifeMultiplier || shot.rife_multiplier || 2) || 2, 2, 4);

  const imageTargetWidth = Math.max(64, Number(finalWidth) || 1080);
  const imageTargetHeight = Math.max(64, Number(finalHeight) || 1920);
  const canPreUpscale =
    selectedQuality !== "fast" &&
    imageTargetWidth >= 512 &&
    imageTargetHeight >= 512;
  const keyframeWidth = canPreUpscale ? Math.max(256, Math.round(imageTargetWidth / 2 / 16) * 16) : imageTargetWidth;
  const keyframeHeight = canPreUpscale ? Math.max(256, Math.round(imageTargetHeight / 2 / 16) * 16) : imageTargetHeight;

  return {
    media,
    quality: selectedQuality,
    references,
    fallbackReference: availableReferences[0] || "",
    useReference,
    primaryReferenceIndex,
    duration,
    rifeEnabled: rifeRequested,
    rifeMultiplier,
    fps: 24 * (rifeRequested ? rifeMultiplier : 1),
    videoWidth: videoDimensions.width,
    videoHeight: videoDimensions.height,
    videoLength: frameLengthForDuration(duration),
    videoSteps: selectedQuality === "fast" ? 6 : 8,
    useTurboLora: shot.useTurboLora !== false && shot.use_turbo_lora !== false,
    dualReference:
      media === "video" &&
      shot.dualReference !== false &&
      shot.dual_reference !== false &&
      references.length >= 2,
    blendFactor: clamp(Number(shot.blendFactor || shot.blend_factor || 0.35) || 0.35, 0, 1),
    sourceImage: normalizedName(shot.sourceImage || shot.source_image),
    keyframeWidth,
    keyframeHeight,
    enableRefine: selectedQuality !== "fast",
    refineSteps: selectedQuality === "fast" ? 0 : selectedQuality === "balanced" ? 7 : 8,
    refineCfg: selectedQuality === "high" || selectedQuality === "ultra" ? 1.2 : 1.1,
    refineDenoise: selectedQuality === "ultra" ? 0.7 : 0.75,
    enableImageSr: canPreUpscale,
    imageSrEngine: selectedQuality === "high" || selectedQuality === "ultra" ? "seedvr2" : "realesrgan",
    enableVideoSr: media === "video" && selectedQuality === "ultra",
    videoSrPostScale: 0.5,
    reason: [
      media === "video" ? "检测到动态镜头意图" : "静态素材或未检测到必要动作",
      useReference ? `使用 ${references.length} 张参考图` : "使用纯文字条件",
      `画质档位 ${selectedQuality}`,
    ].join("；"),
  };
}

export function buildKeyframeParams(
  plan,
  shot,
  { width, height, seed, batchSize, prefix, finalOutput = false } = {},
) {
  const useSr = finalOutput && plan.enableImageSr && batchSize === 1;
  return {
    prompt: shot.promptEn || shot.prompt || "",
    negative: shot.negative || "",
    // Z-Image Omni image conditioning is single-item; use text-only for batched
    // composition previews, then lock identity with references in the final job.
    use_reference: plan.useReference && batchSize === 1,
    primary_ref_index: plan.primaryReferenceIndex,
    reference_1: plan.references[0] || plan.fallbackReference || "",
    reference_2: plan.references[1] || plan.references[0] || plan.fallbackReference || "",
    reference_3: plan.references[2] || plan.references[1] || plan.references[0] || plan.fallbackReference || "",
    width: useSr ? plan.keyframeWidth : width,
    height: useSr ? plan.keyframeHeight : height,
    batch_size: batchSize,
    seed,
    steps: plan.quality === "fast" ? 6 : 8,
    cfg: 1,
    enable_refine: finalOutput && plan.enableRefine,
    refine_steps: Math.max(1, plan.refineSteps || 7),
    refine_cfg: plan.refineCfg,
    refine_denoise: plan.refineDenoise,
    enable_sr: useSr,
    use_seedvr2: useSr && plan.imageSrEngine === "seedvr2",
    real_esrgan_post_scale: 0.5,
    seedvr2_scale: 2,
    filename_prefix: prefix,
  };
}

export function buildVideoParams(plan, shot, { seed, sourceImage, prefix } = {}) {
  return {
    prompt: shot.promptEn || shot.prompt || "",
    duration_seconds: plan.duration,
    seed,
    video_width: plan.videoWidth,
    video_height: plan.videoHeight,
    video_length: plan.videoLength,
    video_steps: plan.videoSteps,
    use_turbo_lora: plan.useTurboLora,
    enable_video_sr: plan.enableVideoSr,
    enable_rife: plan.rifeEnabled,
    rife_multiplier: plan.rifeMultiplier,
    fps: plan.fps,
    source_image: sourceImage || plan.sourceImage || plan.references[0] || plan.fallbackReference || "",
    secondary_image:
      plan.references[1] ||
      plan.references[0] ||
      sourceImage ||
      plan.sourceImage ||
      plan.fallbackReference ||
      "",
    blend_factor: plan.blendFactor,
    use_dual_reference: plan.dualReference,
    video_sr_post_scale: plan.videoSrPostScale,
    poster_prefix: `${prefix}_video_poster`,
    video_prefix: prefix,
  };
}

export function isReferenceImage(name) {
  return IMAGE_EXTENSIONS.has(path.extname(String(name || "")).toLowerCase());
}
