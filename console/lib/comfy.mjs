import fs from "node:fs/promises";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { deflateSync } from "node:zlib";
import { COMFY, PATHS, ensureDir, safeFilename } from "./config.mjs";
import {
  materializeBoundWorkflow,
  inspectApiWorkflow,
  validateMaterializedWorkflow,
} from "./workflows.mjs";
import {
  atomicWriteFile,
  atomicWriteJson,
  appendManifest,
  relativeToProject,
  draftVersionDir,
} from "./archive.mjs";
import {
  isPauseRequested,
  requireNotPaused,
  markItemCompleted,
  PauseSignal,
} from "./control.mjs";
import {
  COMFY_CLIENT_ID,
  registerSubmittedWorkflow,
  waitForPrompt,
} from "./comfy-live.mjs";
import { persistExecutionWorkflow } from "./comfy-desktop.mjs";
import { transcodeCompatibleVideo, extractPoster, probeVideo, imageSize } from "./media.mjs";
import { projectPath } from "./projects.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const name = Buffer.from(type, "ascii");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(Buffer.concat([name, data])));
  return Buffer.concat([length, name, data, checksum]);
}

function createNeutralPng(width = 512, height = 512) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const row = Buffer.alloc(1 + width * 3, 148);
  for (let index = 1; index < row.length; index += 3) {
    row[index] = 148;
    row[index + 1] = 156;
    row[index + 2] = 162;
  }
  const pixels = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(pixels)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

export async function probeComfy() {
  try {
    const response = await fetch(`${COMFY.baseUrl}/system_stats`, {
      signal: AbortSignal.timeout(4000),
    });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

export async function ensureComfy({ log = () => {} } = {}) {
  let stats = await probeComfy();
  if (stats) {
    log("success", "复用已运行的 ComfyUI 实例");
    return { started: false, stats };
  }
  if (!COMFY.desktopExe) {
    throw new Error("未配置 ComfyUI 桌面端路径。请先在 config/local.json 的 comfy.desktopExe 填写，或手动启动 ComfyUI 后重试。");
  }
  try {
    await fs.access(COMFY.desktopExe);
  } catch {
    throw new Error(`找不到 ComfyUI 桌面端：${COMFY.desktopExe}。请检查 config/local.json，或手动打开后重试。`);
  }
  log("info", "ComfyUI 尚未运行，正在打开桌面端");
  spawn(COMFY.desktopExe, [], {
    cwd: COMFY.desktopWorkDir,
    detached: true,
    windowsHide: false,
    stdio: "ignore",
  }).unref();
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    await sleep(2500);
    stats = await probeComfy();
    if (stats) {
      log("success", "ComfyUI 桌面端 API 已就绪");
      return { started: true, stats };
    }
  }
  throw new Error(`ComfyUI 桌面端未在 90 秒内就绪。请手动打开 ${COMFY.desktopExe} 后重试。`);
}

export async function releaseComfyMemory(log = () => {}) {
  try {
    const queueResponse = await fetch(`${COMFY.baseUrl}/queue`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!queueResponse.ok) return null;
    const queue = await queueResponse.json();
    const activeJobs = (queue.queue_running?.length || 0) + (queue.queue_pending?.length || 0);
    if (activeJobs > 0) {
      log("warn", `ComfyUI 仍有 ${activeJobs} 个任务，跳过显存清理以避免打断其他任务`);
      return null;
    }
    const response = await fetch(`${COMFY.baseUrl}/free`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ unload_models: true, free_memory: true }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return null;
    await sleep(2500);
    const stats = await probeComfy();
    const freeGb = Number(stats?.devices?.[0]?.vram_free || 0) / 1024 ** 3;
    log("info", `S3b 提交前已卸载闲置模型，显存空闲约 ${freeGb.toFixed(1)} GB`);
    return stats;
  } catch (error) {
    log("warn", `显存预清理未执行：${error.message}`);
    return null;
  }
}

async function uniqueDestination(directory, baseName, extension) {
  await ensureDir(directory);
  let candidate = path.join(directory, `${baseName}${extension}`);
  let revision = 1;
  while (await fs.stat(candidate).catch(() => null)) {
    candidate = path.join(directory, `${baseName}_r${revision}${extension}`);
    revision += 1;
  }
  return candidate;
}

export async function uploadImageToComfy(filePath, name, log = () => {}) {
  const bytes = await fs.readFile(filePath);
  const form = new FormData();
  const mime = /\.jpe?g$/i.test(name)
    ? "image/jpeg"
    : /\.webp$/i.test(name)
      ? "image/webp"
      : "image/png";
  form.append("image", new Blob([bytes], { type: mime }), safeFilename(name));
  form.append("overwrite", "true");
  const response = await fetch(`${COMFY.baseUrl}/upload/image`, {
    method: "POST",
    body: form,
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`上传图片失败：${text.slice(0, 1200)}`);
  let uploaded;
  try {
    uploaded = JSON.parse(text);
  } catch {
    throw new Error(`上传图片响应异常：${text.slice(0, 800)}`);
  }
  log("info", `图片已上传 ComfyUI：${uploaded.name || name}`);
  return uploaded;
}

async function ensureDefaultReferenceUpload(projectName, log) {
  const referenceDir = projectPath(projectName, "06_参考图");
  await fs.mkdir(referenceDir, { recursive: true });
  const neutralPath = path.join(referenceDir, "_empty_reference.png");
  if (!(await fs.stat(neutralPath).catch(() => null))) {
    await atomicWriteFile(neutralPath, createNeutralPng());
  } else {
    const stat = await fs.stat(neutralPath);
    if (stat.size < 1024) await atomicWriteFile(neutralPath, createNeutralPng());
  }
  return uploadImageToComfy(neutralPath, "_empty_reference.png", log);
}

export async function prepareReferenceUploads(projectName, meta, log = () => {}) {
  const referenceDir = projectPath(projectName, "06_参考图");
  const entries = (await fs.readdir(referenceDir, { withFileTypes: true }).catch(() => []))
    .filter((entry) =>
      entry.isFile()
      && /\.(png|jpe?g|webp)$/i.test(entry.name)
      && !entry.name.startsWith("_empty_reference"),
    )
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b, "zh-CN", { numeric: true }));
  const params = {};
  const imageKeys = Object.entries(meta?.inputs || {})
    .filter(([key, spec]) => spec?.type === "image" && /reference|secondary/.test(key))
    .map(([key]) => key);
  if (!imageKeys.length) {
    return { params, hasUserReferences: false };
  }
  if (!entries.length) {
    const neutral = await ensureDefaultReferenceUpload(projectName, log);
    for (const key of imageKeys) params[key] = neutral.name;
    return { params, hasUserReferences: false };
  }
  for (let index = 0; index < imageKeys.length; index += 1) {
    const source = path.join(referenceDir, entries[index % entries.length]);
    const uploaded = await uploadImageToComfy(
      source,
      `project_${index + 1}_${safeFilename(entries[index % entries.length])}`,
      log,
    );
    params[imageKeys[index]] = uploaded.name;
  }
  return { params, hasUserReferences: true };
}

export async function submitWorkflow(workflow, {
  promptLabel = "",
  shotId = "",
  timeoutMs = 1_800_000,
  log = () => {},
  onProgress = null,
} = {}) {
  const response = await fetch(`${COMFY.baseUrl}/prompt`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      prompt: workflow,
      client_id: COMFY_CLIENT_ID,
    }),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error(`ComfyUI /prompt 返回非 JSON：${text.slice(0, 1500)}`);
  }
  if (!response.ok || body.error) {
    throw new Error(
      `ComfyUI 拒绝任务：${JSON.stringify({
        error: body.error,
        node_errors: body.node_errors,
      }).slice(0, 6000)}`,
    );
  }
  if (!body.prompt_id) throw new Error("ComfyUI 未返回 prompt_id");
  registerSubmittedWorkflow(body.prompt_id, workflow, {
    label: promptLabel,
    shotId,
  });
  log("info", `任务已排队 prompt_id=${body.prompt_id}`);
  const item = await waitForPrompt(body.prompt_id, {
    timeoutMs,
    onProgress: (status) => {
      if (!onProgress) return;
      onProgress(status);
    },
  });
  return { promptId: body.prompt_id, item };
}

function outputEntries(item) {
  const entries = [];
  for (const [nodeId, output] of Object.entries(item.outputs || {})) {
    for (const [kind, values] of Object.entries(output || {})) {
      if (!Array.isArray(values)) continue;
      for (const value of values) {
        if (value && typeof value.filename === "string") {
          if (value.type && value.type !== "output") continue;
          entries.push({ ...value, outputKind: kind, nodeId });
        }
      }
    }
  }
  return entries;
}

export async function downloadOutputs(item, destinationDir, naming = {}) {
  const {
    shotId = "shot",
    seed = 0,
    kind = "candidate",
    projectName = "",
  } = naming;
  const entries = outputEntries(item);
  const files = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    const query = new URLSearchParams({
      filename: entry.filename,
      subfolder: entry.subfolder || "",
      type: entry.type || "output",
    });
    const response = await fetch(`${COMFY.baseUrl}/view?${query}`);
    if (!response.ok) {
      throw new Error(`下载 ComfyUI 输出失败：${entry.filename} HTTP ${response.status}`);
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    const ext = path.extname(entry.filename || "").toLowerCase() || ".bin";
    let base = `${shotId}_seed${seed}_${kind}${index ? `_v${index + 1}` : ""}`;
    if (/_poster/i.test(entry.filename) || entry.outputKind === "videos") {
      base = `${shotId}_seed${seed}_${kind}${index ? `_v${index + 1}` : ""}`;
    }
    const destination = await uniqueDestination(destinationDir, safeFilename(base), ext);
    await fs.writeFile(destination, bytes);
    files.push(destination);
  }
  if (!files.length) throw new Error("ComfyUI 完成但没有返回可下载输出");
  if (projectName) {
    for (const file of files) {
      relativeToProject(projectName, file);
    }
  }
  return files;
}

function defaultsForMeta(meta) {
  const params = {};
  for (const [key, spec] of Object.entries(meta?.inputs || {})) {
    if (spec && Object.hasOwn(spec, "default")) params[key] = spec.default;
  }
  return params;
}

function imageParams(meta, shot, {
  projectName,
  width,
  height,
  batchSize,
  seed,
  prefix,
  references = {},
  useReference = false,
}) {
  return {
    ...defaultsForMeta(meta),
    ...references,
    prompt: shot.promptEn,
    negative: shot.negative || "",
    seed,
    width,
    height,
    batch_size: batchSize,
    filename_prefix: prefix,
    use_reference: useReference,
  };
}

async function assertTemplate(template, meta, {
  projectName,
  shotId,
  log,
}) {
  const inspection = await inspectApiWorkflow(template, {
    project: projectName,
    shotId,
    meta,
    requireComfy: true,
  });
  if (!inspection.ok) {
    throw new Error(`工作流模板纯净体检未通过：${inspection.blockers.join("；")}`);
  }
  if (inspection.warnings.length) {
    for (const warning of inspection.warnings) log("warn", warning);
  }
  return inspection;
}

async function submitMaterialized({
  template,
  meta,
  params,
  shot,
  step,
  projectName,
  sourceImage = "",
  label,
  log,
}) {
  const materialized = materializeBoundWorkflow(template, meta, params);
  const validation = validateMaterializedWorkflow(materialized, meta, {
    shot,
    step,
    sourceImage,
  });
  if (!validation.ok) {
    throw new Error(`注入后自检未通过：${validation.blockers.join("；")}`);
  }
  const inspection = await inspectApiWorkflow(materialized.workflow, {
    project: projectName,
    shotId: shot.id,
    meta,
    requireComfy: true,
    skipStatic: true,
  });
  if (!inspection.ok) {
    throw new Error(`物化工作流体检未通过：${inspection.blockers.join("；")}`);
  }
  const runId = new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0, 14);
  const sidecar = await persistExecutionWorkflow(projectName, {
    shotId: shot.id,
    stage: step,
    workflow: materialized.workflow,
    injection: {
      workflow: `${step}:${shot.id}`,
      params,
      changes: materialized.changes,
      validation,
      createdAt: new Date().toISOString(),
    },
    runId,
  });
  log(
    "info",
    sidecar.editorFile
      ? `工作流已同步到 ComfyUI 侧栏：${sidecar.editorFile}`
      : "未定位 ComfyUI 桌面侧栏，API 副本已写入项目",
  );
  const submitted = await submitWorkflow(materialized.workflow, {
    promptLabel: label,
    shotId: shot.id,
    timeoutMs: step === "S3b" || step === "S3c" ? 3_600_000 : 1_800_000,
    log,
    onProgress: (status) => {
      if (status.currentNode) {
        log(
          "debug",
          `${shot.id} 节点 ${status.currentNodeTitle || status.currentNode} · ${status.progressPercent}% · 队列 ${status.queuePosition ?? "—"}`,
        );
      }
    },
  });
  return { materialized, validation, sidecar, ...submitted };
}

export async function generateShots(shots, {
  log = () => {},
  workflowTemplate,
  workflowMeta,
  projectName,
  workflowName,
  outputDirForShot,
}) {
  if (!workflowTemplate || !workflowMeta) throw new Error("S3a 必须使用 approved 工作流与 meta");
  await ensureComfy({ log });
  await assertTemplate(workflowTemplate, workflowMeta, {
    projectName,
    shotId: shots[0]?.id || "S01-01",
    log,
  });
  const preparedReferences = await prepareReferenceUploads(projectName, workflowMeta, log);
  const references = preparedReferences.params;
  const results = [];

  for (const shot of shots) {
    requireNotPaused();
    const seed = Number.isFinite(Number(shot.seed))
      ? Number(shot.seed)
      : Math.floor(Math.random() * 9_000_000_000) + 1_000_000_000;
    const destination = outputDirForShot(shot.id);
    const started = Date.now();
    log("info", `${shot.id} 生成 4 张 512×896 候选`);
    const low = await submitMaterialized({
      template: workflowTemplate,
      meta: workflowMeta,
      params: imageParams(workflowMeta, shot, {
        projectName,
        width: COMFY.lowWidth,
        height: COMFY.lowHeight,
        batchSize: COMFY.variants,
        seed,
        prefix: `${projectName}/${shot.id}/${shot.id}_seed${seed}_lowres`,
        references,
        useReference: preparedReferences.hasUserReferences,
      }),
      shot,
      step: "S3a",
      projectName,
      label: `${shot.id} · 关键帧候选`,
      log,
    });
    const candidates = await downloadOutputs(low.item, destination, {
      shotId: shot.id,
      seed,
      kind: "lowres",
      projectName,
    });
    requireNotPaused();

    log("info", `${shot.id} 生成 1080×1920 验收关键帧`);
    const final = await submitMaterialized({
      template: workflowTemplate,
      meta: workflowMeta,
      params: imageParams(workflowMeta, shot, {
        projectName,
        width: COMFY.finalWidth,
        height: COMFY.finalHeight,
        batchSize: 1,
        seed,
        prefix: `${projectName}/${shot.id}/${shot.id}_seed${seed}`,
        references,
        useReference: preparedReferences.hasUserReferences,
      }),
      shot,
      step: "S3a",
      projectName,
      label: `${shot.id} · 关键帧成品`,
      log,
    });
    const finals = await downloadOutputs(final.item, destination, {
      shotId: shot.id,
      seed,
      kind: "keyframe",
      projectName,
    });
    const selected = relativeToProject(projectName, finals[0]);
    const metaPath = path.join(destination, "meta.json");
    await atomicWriteJson(metaPath, {
      type: "material",
      project: projectName,
      shotId: shot.id,
      seed,
      workflow: workflowName,
      prompt: shot.prompt,
      promptEn: shot.promptEn,
      negative: shot.negative,
      promptMotion: shot.promptMotion,
      status: "ready",
      generatedAt: new Date().toISOString(),
      candidates: candidates.map((file) => relativeToProject(projectName, file)),
      finals: finals.map((file) => relativeToProject(projectName, file)),
      selected,
      promptId: final.promptId,
      injection: final.sidecar,
    });
    await appendManifest(
      {
        type: "material",
        status: "success",
        shotId: shot.id,
        seed,
        workflow: workflowName,
        promptId: final.promptId,
        elapsedMs: Date.now() - started,
        output: selected,
        candidates: candidates.map((file) => relativeToProject(projectName, file)),
        workflowCopies: final.sidecar,
      },
      projectName,
    );
    results.push({
      id: shot.id,
      seed,
      attempts: 1,
      elapsedMs: Date.now() - started,
      durationSeconds: shot.duration || null,
      scene: shot.scene || null,
      framing: shot.framing || "",
      prompt: shot.prompt,
      promptEn: shot.promptEn,
      promptMotion: shot.promptMotion,
      negative: shot.negative,
      finalFiles: finals,
      lowFiles: candidates,
      selected,
      promptId: final.promptId,
    });
    markItemCompleted(shot.id);
    log("success", `${shot.id} 关键帧完成：${path.basename(finals[0])}`);
  }
  return results;
}

function videoProfileFor(size, shot) {
  const duration = Number(shot.durationSeconds || shot.duration) || COMFY.video.durationSeconds;
  // 3-5s native clips: no RIFE slow-mo. 10s+ shots keep the 15s RIFE profile.
  const rife = duration >= 10;
  // Fast profile (env DRAMA_FAST_VIDEO=1): smaller sampling canvas, same delivery size.
  const fast = process.env.DRAMA_FAST_VIDEO === "1";
  const base = fast ? 768 : 1024;
  let width = COMFY.video.width;
  let height = COMFY.video.height;
  let outputWidth = COMFY.video.outputWidth;
  let outputHeight = COMFY.video.outputHeight;
  if (size?.width && size?.height) {
    const ratio = size.width / size.height;
    if (Math.abs(ratio - 1) < 0.05) {
      width = fast ? 640 : 768;
      height = width;
      outputWidth = width;
      outputHeight = width;
    } else if (ratio < 1) {
      height = base;
      width = Math.min(base, Math.max(384, Math.round((ratio * base) / 32) * 32));
      outputHeight = 1280;
      outputWidth = Math.round(((width / height) * 1280) / 2) * 2;
    } else {
      width = base;
      height = Math.min(base, Math.max(384, Math.round((base / ratio) / 32) * 32));
      outputWidth = 1920;
      outputHeight = Math.round(((height / width) * 1920) / 2) * 2;
    }
  }
  return { width, height, outputWidth, outputHeight, rife };
}

export async function generateVideos(items, {
  log = () => {},
  workflowTemplate,
  workflowMeta,
  projectName,
  workflowName,
  enableVideoSr = false,
  stage = "S3b",
}) {
  if (!workflowTemplate || !workflowMeta) throw new Error("S3b 必须使用 approved 工作流与 meta");
  await ensureComfy({ log });
  await assertTemplate(workflowTemplate, workflowMeta, {
    projectName,
    shotId: items[0]?.shot?.id || "S01-01",
    log,
  });
  const preparedReferences = await prepareReferenceUploads(projectName, workflowMeta, log);
  const referenceUploads = preparedReferences.params;
  const results = [];
  for (const item of items) {
    requireNotPaused();
    await releaseComfyMemory(log);
    const shot = item.shot;
    if (!shot.promptMotion?.trim()) {
      throw new Error(`${shot.id} promptMotion 为空，已阻断 S3b`);
    }
    const sourceAbsolute = item.sourcePath;
    // Per-shot video profile: keep the source photo aspect, native length for 3-5s clips.
    const sourceSize = await imageSize(sourceAbsolute).catch(() => null);
    const profile = videoProfileFor(sourceSize, shot);
    const targetSeconds = profile.rife
      ? COMFY.video.durationSeconds
      : Math.round((COMFY.video.frames / COMFY.video.fps) * 10) / 10;
    const uploaded = await uploadImageToComfy(
      sourceAbsolute,
      `${shot.id}_keyframe.png`,
      log,
    );
    const params = {
      ...defaultsForMeta(workflowMeta),
      ...referenceUploads,
      source_image: uploaded.name,
      prompt_motion: shot.promptMotion,
      prompt: shot.promptMotion,
      seed: item.seed,
      video_width: profile.width,
      video_height: profile.height,
      video_length: COMFY.video.frames,
      fps: COMFY.video.fps,
      rife_multiplier: profile.rife ? COMFY.video.rifeMultiplier : 1,
      use_dual_reference: false,
      enable_video_sr: enableVideoSr,
      enable_rife: profile.rife,
      video_prefix: `${projectName}/${shot.id}/${shot.id}_seed${item.seed}_video`,
      poster_prefix: `${projectName}/${shot.id}/${shot.id}_seed${item.seed}_poster`,
    };
    const generated = await submitMaterialized({
      template: workflowTemplate,
      meta: workflowMeta,
      params,
      shot,
      step: stage,
      projectName,
      sourceImage: uploaded.name,
      label: `${shot.id} · ${enableVideoSr ? "高清复渲" : "低显存图生视频"}`,
      log,
    });
    const draftDir = await draftVersionDir(projectName, shot.id);
    const kind = enableVideoSr ? "enhanced" : "draft";
    const rawFiles = await downloadOutputs(generated.item, draftDir, {
      shotId: shot.id,
      seed: item.seed,
      kind,
      projectName,
    });
    const videos = [];
    const posters = [];
    for (const raw of rawFiles) {
      if (/\.(mp4|webm|mov)$/i.test(raw)) {
        const destination = path.join(
          draftDir,
          `${shot.id}_seed${item.seed}_${videos.length ? `v${videos.length + 1}_` : ""}${kind}.mp4`,
        );
        await transcodeCompatibleVideo(raw, destination, {
          width: profile.outputWidth,
          height: profile.outputHeight,
        });
        await fs.unlink(raw).catch(() => {});
        videos.push(destination);
      } else {
        posters.push(raw);
      }
    }
    if (!videos.length) throw new Error(`${shot.id} 没有返回视频文件`);
    if (!posters.some((name) => /_poster\./i.test(name))) {
      const posterName = `${shot.id}_seed${item.seed}_${kind}_poster.png`;
      const posterPath = path.join(draftDir, posterName);
      await extractPoster(videos[0], posterPath);
      posters.push(posterPath);
    }
    const probe = await probeVideo(videos[0], {
      width: profile.outputWidth,
      height: profile.outputHeight,
      duration: targetSeconds,
    });
    if (!probe.ok) {
      log("warn", `${shot.id} 视频规格未全部通过：${JSON.stringify(probe.checks)}`);
    }
    await atomicWriteJson(path.join(draftDir, "meta.json"), {
      type: "draft",
      project: projectName,
      shotId: shot.id,
      promptId: generated.promptId,
      seed: item.seed,
      workflow: workflowName,
      stage,
      enableVideoSr,
      sourceImage: item.keyframe,
      sourceImageUploaded: uploaded.name,
      promptMotion: shot.promptMotion,
      status: probe.ok ? "ready" : "needs_review",
      generatedAt: new Date().toISOString(),
      video: relativeToProject(projectName, videos[0]),
      poster: relativeToProject(projectName, posters[0]),
      files: [...videos, ...posters].map((file) => relativeToProject(projectName, file)),
      mediaProbe: probe,
      injection: generated.sidecar,
    });
    await appendManifest(
      {
        type: "draft",
        status: "success",
        shotId: shot.id,
        promptId: generated.promptId,
        seed: item.seed,
        workflow: workflowName,
        outputDir: relativeToProject(projectName, draftDir),
        files: [...videos, ...posters].map((file) => relativeToProject(projectName, file)),
        mediaProbe: probe,
        workflowCopies: generated.sidecar,
      },
      projectName,
    );
    results.push({
      id: shot.id,
      promptId: generated.promptId,
      files: [...videos, ...posters],
      draftDir,
      probe,
    });
    markItemCompleted(shot.id);
    log("success", `${shot.id} 视频完成：${path.basename(videos[0])}`);
  }
  return results;
}
