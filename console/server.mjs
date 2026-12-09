import http from "node:http";
import fs from "node:fs/promises";
import { createReadStream } from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { inflateRawSync } from "node:zlib";
import {
  PATHS,
  COMFY,
  ensureDir,
  safeFilename,
  PROVIDERS,
  loadProviderConfig,
  saveProviderSettings,
  saveActiveProvider,
  maskKey,
  getActiveProviderId,
} from "./lib/config.mjs";
import {
  initState,
  activateProjectState,
  getPublicState,
  getState,
  isBusy,
  setTask,
  setSourceInput,
  setPipelineRunning,
  resetStatePreservingInput,
  resumePausedStep,
} from "./lib/state.mjs";
import { executeStep, commitStep } from "./lib/pipeline.mjs";
import { probeComfy } from "./lib/comfy.mjs";
import {
  listWorkflows,
  loadWorkflowByName,
  loadWorkflowMeta,
  inspectApiWorkflow,
  buildInjectionPreview,
  importWorkflow,
  parameterizeWorkflow,
  saveWorkflowMeta,
  approveWorkflow,
} from "./lib/workflows.mjs";
import {
  readActiveProject,
  listProjects,
  createProject,
  switchProject,
  projectPath,
  readProjectShots,
  writeProjectShots,
  safeProjectName,
} from "./lib/projects.mjs";
import {
  listProjectMedia,
  appendManifest,
  atomicWriteJson,
  relativeToProject,
} from "./lib/archive.mjs";
import { archiveProject } from "./lib/project-archive.mjs";
import { resolveComfyDesktop } from "./lib/comfy-desktop.mjs";
import {
  startComfyLiveMonitor,
  getComfyLive,
} from "./lib/comfy-live.mjs";
import { testProvider, callJsonLLM } from "./lib/llm.mjs";
import {
  requestPause,
  clearPause,
  getPauseState,
} from "./lib/control.mjs";

const PORT = Number(process.env.PORT || 8899);
const HOST = "127.0.0.1";
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".md": "text/markdown; charset=utf-8",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
};

// 跨平台打开文件夹 / 网址；Windows 为主要支持平台。
function openTarget(target) {
  const command = process.platform === "win32" ? "explorer.exe" : process.platform === "darwin" ? "open" : "xdg-open";
  spawn(command, [target], { detached: true, windowsHide: false, stdio: "ignore" }).unref();
}

function openUrl(url) {
  if (process.platform === "win32") {
    spawn("cmd.exe", ["/c", "start", "", url], { detached: true, windowsHide: true, stdio: "ignore" }).unref();
  } else {
    spawn(process.platform === "darwin" ? "open" : "xdg-open", [url], {
      detached: true,
      windowsHide: true,
      stdio: "ignore",
    }).unref();
  }
}

await initState();

function json(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function normalizeStep(value) {
  const raw = String(value || "").trim();
  if (/^s3a$/i.test(raw)) return "S3a";
  if (/^s3b$/i.test(raw)) return "S3b";
  if (/^s3c$/i.test(raw)) return "S3c";
  return raw.toUpperCase();
}

async function readJson(req, limit = 5 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error("请求体过大");
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new Error("请求 JSON 格式不正确");
  }
}

async function readBodyBuffer(req, limit = 30 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error("文件过大，最大支持 30 MB 的 Word 文件");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function decodeXmlEntities(text) {
  return String(text)
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)));
}

function extractDocxDocumentXml(buffer) {
  const EOCD = 0x06054b50;
  const CENTRAL = 0x02014b50;
  const LOCAL = 0x04034b50;
  let eocd = -1;
  for (let offset = buffer.length - 22; offset >= Math.max(0, buffer.length - 65557); offset -= 1) {
    if (buffer.readUInt32LE(offset) === EOCD) {
      eocd = offset;
      break;
    }
  }
  if (eocd < 0) throw new Error("不是有效的 .docx 文件（缺少 ZIP 目录）");
  const entries = buffer.readUInt16LE(eocd + 10);
  const centralOffset = buffer.readUInt32LE(eocd + 16);
  let cursor = centralOffset;
  for (let index = 0; index < entries; index += 1) {
    if (buffer.readUInt32LE(cursor) !== CENTRAL) throw new Error("Word 文件目录损坏");
    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const fileNameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.toString("utf8", cursor + 46, cursor + 46 + fileNameLength);
    if (name === "word/document.xml") {
      if (buffer.readUInt32LE(localOffset) !== LOCAL) throw new Error("Word 文档条目损坏");
      const localNameLength = buffer.readUInt16LE(localOffset + 26);
      const localExtraLength = buffer.readUInt16LE(localOffset + 28);
      const dataStart = localOffset + 30 + localNameLength + localExtraLength;
      const compressed = buffer.subarray(dataStart, dataStart + compressedSize);
      const xml = method === 0
        ? compressed
        : method === 8
          ? inflateRawSync(compressed, { maxOutputLength: 50 * 1024 * 1024 })
          : null;
      if (!xml) throw new Error(`不支持的 Word 压缩方式：${method}`);
      return xml.toString("utf8");
    }
    cursor += 46 + fileNameLength + extraLength + commentLength;
  }
  throw new Error("Word 文件中未找到 word/document.xml");
}

function extractDocxText(xml) {
  const withBreaks = xml
    .replace(/<w:tab[^>]*\/>/g, "\t")
    .replace(/<w:br[^>]*\/>/g, "\n")
    .replace(/<\/w:p>/g, "\n")
    .replace(/<\/w:tr>/g, "\n")
    .replace(/<[^>]+>/g, "");
  return decodeXmlEntities(withBreaks)
    .replace(/\u200b/g, "")
    .replace(/\r/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

async function serveFile(res, filePath, contentType = "") {
  try {
    const data = await fs.readFile(filePath);
    res.writeHead(200, {
      "Content-Type": contentType || MIME[path.extname(filePath).toLowerCase()] || "application/octet-stream",
      "Content-Length": data.length,
      "Cache-Control": /^(image|video)\//.test(contentType) ? "private, max-age=30" : "no-store",
    });
    res.end(data);
  } catch {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not found");
  }
}

async function activeContext({ writable = false } = {}) {
  const active = await readActiveProject();
  if (!active.active) throw new Error("请先新建或切换到一个项目");
  if (writable && active.readOnly) throw new Error("当前项目为只读终止状态");
  return active;
}

function resolveProjectFile(requested, active) {
  const normalized = String(requested || "").replaceAll("\\", "/");
  if (!normalized || normalized.split("/").includes("..")) return null;
  try {
    return projectPath(active.active, normalized);
  } catch {
    return null;
  }
}

async function settingsWorkflows() {
  for (const file of [
    path.join(PATHS.state, "workflow-settings.json"),
    path.join(PATHS.config, "workflow-settings.json"),
  ]) {
    try {
      return JSON.parse(await fs.readFile(file, "utf8"));
    } catch {}
  }
  return {};
}

async function selectedWorkflow(category) {
  const settings = await settingsWorkflows();
  const key = category === "video" ? "s3bWorkflow" : "s3aWorkflow";
  const workflows = await listWorkflows();
  const candidates = workflows.filter((item) =>
    item.executable
    && item.meta?.category === category
    && item.meta?.status === "approved",
  );
  const configured = settings[key] && settings[key] !== "__default__"
    ? candidates.find((item) => item.name === settings[key])
    : null;
  return configured || candidates[0] || null;
}

async function buildState() {
  const active = await readActiveProject();
  const projects = await listProjects();
  const shots = active.active ? await readProjectShots(active.active) : [];
  const media = active.active ? await listProjectMedia(active.active) : { materials: [], drafts: [] };
  const stats = await probeComfy();
  return {
    ...getPublicState(),
    project: active.active
      ? {
          name: active.active,
          ...active.project,
          readOnly: active.readOnly,
          root: projectPath(active.active),
        }
      : null,
    projects,
    shots,
    media,
    comfy: stats
      ? {
          online: true,
          device: stats.devices?.[0]?.name || "GPU",
          vramTotal: stats.devices?.[0]?.vram_total || 0,
          vramFree: stats.devices?.[0]?.vram_free || 0,
          version: stats.system?.comfyui_version || "",
        }
      : { online: false },
    live: getComfyLive(),
    pause: getPauseState(),
  };
}

async function startJob(step, task, options = {}) {
  if (isBusy()) throw new Error("已有任务正在执行，请等待完成");
  await activeContext({ writable: true });
  if (step === "ALL") {
    if (!getState().sourceInput?.text) throw new Error("请先保存原始输入");
    void (async () => {
      await setPipelineRunning(true);
      try {
        for (const id of ["S1", "S2"]) {
          await executeStep(id, options);
          if (getState().steps[id]?.status === "awaiting_confirmation") break;
        }
      } finally {
        await setPipelineRunning(false);
      }
    })();
    return;
  }
  void executeStep(step, { ...options, task }).catch(() => {});
}

function emptyInjectionParams(meta, step, shot, selectedKeyframe = "") {
  const params = {};
  for (const [key, spec] of Object.entries(meta?.inputs || {})) {
    if (Object.hasOwn(spec, "default")) params[key] = spec.default;
  }
  if (step === "S3b" || step === "S3c") {
    Object.assign(params, {
      source_image: selectedKeyframe ? path.basename(selectedKeyframe) : "selected-keyframe.png",
      secondary_image: "project-reference.png",
      prompt: shot.promptMotion || "",
      prompt_motion: shot.promptMotion || "",
      seed: shot.seed || 123456,
      video_width: 576,
      video_height: 1024,
      video_length: 90,
      fps: 24,
      enable_rife: true,
      rife_multiplier: 4,
      enable_video_sr: step === "S3c",
      video_prefix: `${shot.project || "project"}/${shot.id}/${shot.id}_video`,
      poster_prefix: `${shot.project || "project"}/${shot.id}/${shot.id}_poster`,
    });
    return params;
  }
  Object.assign(params, {
    prompt: shot.promptEn || "",
    negative: shot.negative || "",
    seed: shot.seed || 123456,
    width: 512,
    height: 896,
    batch_size: 4,
    filename_prefix: `project/${shot.id}/${shot.id}_seed${shot.seed || 123456}_lowres`,
    reference_1: "reference-1.png",
    reference_2: "reference-2.png",
    reference_3: "reference-3.png",
  });
  return params;
}

const server = http.createServer(async (req, res) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self'; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
  );
  try {
    const url = new URL(req.url, `http://${req.headers.host || `${HOST}:${PORT}`}`);
    if (req.method === "GET" && url.pathname === "/api/state") {
      return json(res, 200, await buildState());
    }
    if (req.method === "GET" && url.pathname === "/api/health") {
      return json(res, 200, { ok: true, service: "ai-drama-console", time: new Date().toISOString() });
    }
    if (req.method === "GET" && url.pathname === "/api/projects") {
      return json(res, 200, {
        projects: await listProjects(),
        active: await readActiveProject(),
      });
    }
    if (req.method === "POST" && url.pathname === "/api/projects") {
      if (isBusy()) return json(res, 409, { error: "任务执行中不能新建项目" });
      const body = await readJson(req);
      try {
        const project = await createProject(body.name);
        await activateProjectState(project.name);
        clearPause();
        return json(res, 201, { ok: true, project });
      } catch (error) {
        const status = /项目已存在/.test(error.message) ? 409 : 400;
        return json(res, status, { error: error.message });
      }
    }
    if (req.method === "POST" && url.pathname === "/api/projects/switch") {
      if (isBusy()) return json(res, 409, { error: "任务执行中不能切换项目" });
      const body = await readJson(req);
      const project = await switchProject(body.name);
      await activateProjectState(project.name);
      clearPause();
      return json(res, 200, { ok: true, project });
    }
    if (req.method === "POST" && url.pathname === "/api/projects/archive") {
      if (isBusy()) return json(res, 409, { error: "任务执行中不能归档项目" });
      const body = await readJson(req);
      if (body.confirm !== true) return json(res, 400, { error: "归档需要二次确认" });
      const result = await archiveProject(String(body.name || ""));
      await activateProjectState("");
      clearPause();
      return json(res, 200, { ok: true, ...result });
    }
    if (req.method === "POST" && url.pathname === "/api/archive-project") {
      if (isBusy()) return json(res, 409, { error: "任务执行中不能归档项目" });
      const body = await readJson(req);
      if (body.confirm !== true) return json(res, 400, { error: "归档需要二次确认" });
      const result = await archiveProject(body.name || "");
      await activateProjectState("");
      clearPause();
      return json(res, 200, { ok: true, ...result });
    }
    if (req.method === "GET" && url.pathname === "/api/shots") {
      const active = await activeContext();
      return json(res, 200, { project: active.active, shots: await readProjectShots(active.active) });
    }
    if (req.method === "PUT" && /^\/api\/shots\/[^/]+$/.test(url.pathname)) {
      const active = await activeContext({ writable: true });
      const id = decodeURIComponent(url.pathname.split("/").pop());
      const body = await readJson(req);
      const shots = await readProjectShots(active.active);
      const index = shots.findIndex((shot) => shot.id === id);
      if (index < 0) return json(res, 404, { error: `找不到镜头 ${id}` });
      const allowed = [
        "scene",
        "framing",
        "duration",
        "prompt",
        "negative",
        "promptEn",
        "promptMotion",
        "seed",
      ];
      for (const key of allowed) {
        if (Object.hasOwn(body, key)) shots[index][key] = body[key];
      }
      await writeProjectShots(active.active, shots);
      return json(res, 200, { ok: true, shot: shots[index] });
    }
    if (req.method === "POST" && url.pathname === "/api/task") {
      await activeContext({ writable: true });
      const body = await readJson(req);
      await setTask(String(body.task || ""));
      return json(res, 200, { ok: true });
    }
    if (req.method === "POST" && url.pathname === "/api/source") {
      await activeContext({ writable: true });
      const body = await readJson(req);
      await setSourceInput({
        text: body.text,
        type: body.type,
        filename: body.filename,
        source: body.source || "console",
        requirements: body.requirements,
      });
      await executeStep("S0");
      return json(res, 200, { ok: true, state: getPublicState() });
    }
    if (req.method === "POST" && url.pathname === "/api/upload-docx") {
      const filename = decodeURIComponent(req.headers["x-filename"] || "document.docx");
      if (!/\.docx$/i.test(filename)) return json(res, 400, { error: "只支持 .docx 文件" });
      const buffer = await readBodyBuffer(req);
      const text = extractDocxText(extractDocxDocumentXml(buffer));
      if (!text) return json(res, 400, { error: "Word 文档中没有可读取的文字" });
      return json(res, 200, { ok: true, filename, text, characters: text.length });
    }
    if (req.method === "POST" && url.pathname === "/api/run") {
      const body = await readJson(req);
      const step = normalizeStep(body.step);
      if (!["S0", "S1", "S2", "S3", "S3a", "S3b", "S3c", "S4", "S5", "ALL"].includes(step)) {
        return json(res, 400, { error: "无效步骤" });
      }
      if (step !== "ALL" && Object.hasOwn(body, "task")) await setTask(String(body.task || ""));
      await startJob(step, String(body.task || ""), body);
      return json(res, 202, { ok: true, step });
    }
    if (req.method === "GET" && url.pathname === "/api/injection") {
      const active = await activeContext();
      const step = normalizeStep(url.searchParams.get("step") || "S3a");
      const shotId = String(url.searchParams.get("shotId") || "");
      const shots = await readProjectShots(active.active);
      const shot = shots.find((item) => item.id === shotId);
      if (!shot) return json(res, 404, { error: `找不到镜头 ${shotId}` });
      const isVideoStep = step === "S3b" || step === "S3c";
      const workflow = await selectedWorkflow(isVideoStep ? "video" : "image");
      if (!workflow) return json(res, 409, { error: `没有 approved ${isVideoStep ? "video" : "image"} 工作流` });
      let selectedKeyframe = "";
      if (isVideoStep) {
        try {
          const selection = JSON.parse(
            await fs.readFile(projectPath(active.active, "04_素材", "selection.json"), "utf8"),
          );
          selectedKeyframe = selection.keyframes?.find((item) => item.id === shotId)?.keyframe || "";
        } catch {}
      }
      const params = emptyInjectionParams(workflow.meta, step, { ...shot, project: active.active }, selectedKeyframe);
      const preview = await buildInjectionPreview(workflow.name, params, { step, shot });
      return json(res, 200, {
        ...preview,
        step,
        shotId,
        params,
        executable: workflow.executable,
      });
    }
    if (req.method === "POST" && url.pathname === "/api/s2/rerun-shot") {
      await activeContext({ writable: true });
      const body = await readJson(req);
      const shot = body.shot;
      if (!shot || typeof shot !== "object") return json(res, 400, { error: "缺少镜头数据" });
      const provider = await loadProviderConfig();
      const result = await callJsonLLM({
        provider,
        system: `你是 AI 短剧提示词工程师。只重写一个镜头，输出 JSON 对象 {"shot": {...}}。
保持 id、scene、duration、seed、framing 不变；prompt 必须包含【主体】【动作】【环境】【镜头】四段；promptEn 是忠实英文生图提示词；promptMotion 必须非空，描述主体动作、运镜、起止构图和节奏；negative 必须包含 anime, cartoon, illustration, 3d render, painting, sketch, cgi, plastic skin。`,
        user: JSON.stringify(shot),
        temperature: 0.35,
        maxTokens: 3500,
      });
      const rewritten = result.json?.shot;
      if (!rewritten?.prompt || !rewritten?.promptEn || !rewritten?.promptMotion) {
        return json(res, 500, { error: "模型未返回完整单镜提示词" });
      }
      return json(res, 200, { ok: true, shot: { ...shot, ...rewritten, id: shot.id } });
    }
    if (req.method === "GET" && url.pathname === "/api/workflows") {
      const workflows = await listWorkflows();
      const settings = await settingsWorkflows();
      return json(res, 200, { workflows, settings });
    }
    if (req.method === "PUT" && url.pathname === "/api/workflows") {
      const body = await readJson(req);
      const settings = {
        s3aWorkflow: String(body.s3aWorkflow || "__default__"),
        s3bWorkflow: String(body.s3bWorkflow || "__default__"),
      };
      await ensureDir(PATHS.state);
      await atomicWriteJson(path.join(PATHS.state, "workflow-settings.json"), settings);
      return json(res, 200, { ok: true, settings });
    }
    if (req.method === "POST" && url.pathname === "/api/workflow-check") {
      const body = await readJson(req);
      const name = String(body.name || "");
      if (!name) return json(res, 400, { error: "缺少工作流文件名" });
      const active = await readActiveProject();
      const workflow = await loadWorkflowByName(name);
      const meta = await loadWorkflowMeta(name);
      const report = await inspectApiWorkflow(workflow, {
        project: active.active || "",
        shotId: String(body.shotId || "S01-01"),
        meta,
        cleanUnused: Boolean(body.cleanUnused),
      });
      return json(res, 200, report);
    }
    if (req.method === "POST" && url.pathname === "/api/workflows/import") {
      const body = await readJson(req);
      const result = await importWorkflow({
        fileName: body.fileName,
        content: body.content,
      });
      return json(res, 200, { ok: true, ...result });
    }
    if (req.method === "POST" && url.pathname === "/api/workflows/parameterize") {
      const body = await readJson(req);
      const result = await parameterizeWorkflow(body.name, body.targetName);
      return json(res, 200, { ok: true, ...result });
    }
    if (req.method === "POST" && url.pathname === "/api/workflows/meta") {
      const body = await readJson(req);
      if (!body.name || !body.meta) return json(res, 400, { error: "缺少 name 或 meta" });
      const meta = await saveWorkflowMeta(body.name, body.meta);
      return json(res, 200, { ok: true, meta });
    }
    if (req.method === "POST" && url.pathname === "/api/workflows/approve") {
      const body = await readJson(req);
      const result = await approveWorkflow(body.name);
      return json(res, 200, { ok: true, ...result });
    }
    if (req.method === "GET" && url.pathname === "/api/s3/preview") {
      const active = await readActiveProject();
      if (!active.active) return json(res, 200, { shots: [], error: "请先创建项目" });
      const shots = await readProjectShots(active.active);
      return json(res, 200, { shots, error: shots.length ? "" : "请先完成并确认 S2" });
    }
    if (req.method === "GET" && url.pathname === "/api/s3/keyframes") {
      const active = await activeContext();
      try {
        return json(res, 200, JSON.parse(
          await fs.readFile(projectPath(active.active, "04_素材", "selection.json"), "utf8"),
        ));
      } catch {
        return json(res, 200, { keyframes: [] });
      }
    }
    if (req.method === "POST" && url.pathname === "/api/s3/select") {
      const active = await activeContext({ writable: true });
      const body = await readJson(req);
      const id = safeFilename(body.id || "");
      const keyframe = String(body.keyframe || "").replaceAll("\\", "/");
      if (!id || !keyframe.startsWith(`04_素材/${id}/`)) {
        return json(res, 400, { error: "关键帧必须是当前项目该镜目录下的文件" });
      }
      const absolute = projectPath(active.active, keyframe);
      if (!(await fs.stat(absolute).catch(() => null))) return json(res, 404, { error: "关键帧文件不存在" });
      const materialDir = path.dirname(absolute);
      let materialMeta = {};
      try {
        materialMeta = JSON.parse(await fs.readFile(path.join(materialDir, "meta.json"), "utf8"));
      } catch {}
      materialMeta.selected = keyframe;
      materialMeta.updatedAt = new Date().toISOString();
      await atomicWriteJson(path.join(materialDir, "meta.json"), materialMeta);

      const selectionPath = projectPath(active.active, "04_素材", "selection.json");
      let selection = { keyframes: [] };
      try {
        selection = JSON.parse(await fs.readFile(selectionPath, "utf8"));
      } catch {}
      const items = selection.keyframes || [];
      const existing = items.find((item) => item.id === id);
      if (existing) existing.keyframe = keyframe;
      else items.push({ id, keyframe, seed: Number(body.seed) || materialMeta.seed || 0 });
      selection.keyframes = items;
      selection.updatedAt = new Date().toISOString();
      await atomicWriteJson(selectionPath, selection);
      return json(res, 200, { ok: true, keyframe, keyframes: items });
    }
    if (req.method === "POST" && url.pathname === "/api/drafts/select") {
      const active = await activeContext({ writable: true });
      const body = await readJson(req);
      const id = safeFilename(body.id || "");
      const version = safeFilename(body.version || "");
      if (!id || !version) return json(res, 400, { error: "缺少镜号或版本" });
      const versionDir = projectPath(active.active, "05_草稿", id, version);
      if (!(await fs.stat(versionDir).catch(() => null))) return json(res, 404, { error: "草稿版本不存在" });
      await atomicWriteJson(projectPath(active.active, "05_草稿", id, "selected.json"), {
        shotId: id,
        version,
        selectedAt: new Date().toISOString(),
      });
      return json(res, 200, { ok: true, shotId: id, version });
    }
    if (req.method === "POST" && url.pathname === "/api/s3/interrupt") {
      try {
        await fetch(`${COMFY.baseUrl}/interrupt`, { method: "POST", body: "{}" });
      } catch {}
      return json(res, 200, { ok: true });
    }
    if (req.method === "POST" && url.pathname === "/api/pause") {
      const body = await readJson(req);
      const step = normalizeStep(body.step || getState().runningStep);
      const mode = String(body.mode || "wait");
      const state = requestPause(step, { mode, reason: String(body.reason || "") });
      if (mode === "interrupt" && /^S3/.test(step)) {
        try {
          await fetch(`${COMFY.baseUrl}/interrupt`, { method: "POST", body: "{}" });
        } catch {}
      }
      await appendManifest({
        type: "paused",
        step,
        mode,
        completedItems: state.completedItems,
        reason: state.reason,
      }).catch(() => {});
      return json(res, 200, { ok: true, pause: state });
    }
    if (req.method === "POST" && url.pathname === "/api/resume") {
      const body = await readJson(req);
      const step = normalizeStep(body.step || getPauseState().step);
      clearPause();
      resumePausedStep(step);
      return json(res, 200, { ok: true, step });
    }
    if (req.method === "POST" && url.pathname === "/api/pause-action") {
      const body = await readJson(req);
      const active = await activeContext({ writable: true });
      const action = String(body.action || "");
      const step = normalizeStep(body.step || getPauseState().step);
      const stamp = new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0, 14);
      const archiveRoot = projectPath(active.active, "_pause_archive", stamp);
      if (action === "restart") {
        if (body.confirm !== true) return json(res, 400, { error: "从头开始需要二次确认" });
        await ensureDir(archiveRoot);
        for (const name of ["01_剧本分镜", "02_提示词包", "03_任务单", "04_素材", "05_草稿"]) {
          const source = projectPath(active.active, name);
          if (!(await fs.stat(source).catch(() => null))) continue;
          await fs.rename(source, path.join(archiveRoot, name));
          await ensureDir(source);
        }
        await resetStatePreservingInput();
        await appendManifest({
          type: "restarted",
          step,
          archive: `_pause_archive/${stamp}`,
        });
        clearPause();
        void executeStep("S1").catch(() => {});
        return json(res, 200, { ok: true, archive: archiveRoot, resumedStep: "S1" });
      }
      if (action === "regenerate") {
        await ensureDir(path.join(archiveRoot, step));
        const targets = step === "S1"
          ? ["01_剧本分镜"]
          : step === "S2"
            ? ["02_提示词包", "03_任务单"]
            : step === "S3a"
              ? ["04_素材"]
              : step === "S3b" || step === "S3c"
                ? ["05_草稿"]
                : [];
        for (const name of targets) {
          const source = projectPath(active.active, name);
          if (!(await fs.stat(source).catch(() => null))) continue;
          await fs.rename(source, path.join(archiveRoot, step, name));
          await ensureDir(source);
        }
        await appendManifest({
          type: "regenerated",
          step,
          archive: `_pause_archive/${stamp}/${step}`,
        });
        clearPause();
        void executeStep(step).catch(() => {});
        return json(res, 200, { ok: true, archived: path.join(archiveRoot, step), resumedStep: step });
      }
      if (action === "checkpoint") {
        const pause = getPauseState();
        const checkpointDir = path.join(PATHS.state, "checkpoints");
        await ensureDir(checkpointDir);
        const checkpointPath = path.join(checkpointDir, `${stamp}-${step}.json`);
        await atomicWriteJson(checkpointPath, {
          project: active.active,
          step,
          status: "paused",
          completedItems: pause.completedItems || [],
          reason: pause.reason || String(body.reason || ""),
          parameters: getState().requirements || {},
          createdAt: new Date().toISOString(),
        });
        await appendManifest({ type: "checkpoint", step, checkpoint: path.basename(checkpointPath) });
        clearPause();
        void executeStep(step, { resumeFromCheckpoint: checkpointPath }).catch(() => {});
        return json(res, 200, { ok: true, checkpoint: checkpointPath, resumedStep: step });
      }
      return json(res, 400, { error: "未知暂停操作" });
    }
    if (req.method === "POST" && url.pathname === "/api/commit") {
      await activeContext({ writable: true });
      const body = await readJson(req);
      const step = String(body.step || "").toUpperCase();
      if (!["S1", "S2"].includes(step)) return json(res, 400, { error: "仅 S1/S2 支持确认落盘" });
      const result = await commitStep(step, body.payload || {});
      return json(res, 200, { ok: true, result });
    }
    if (req.method === "GET" && url.pathname === "/api/model-settings") {
      const providers = [];
      for (const provider of Object.values(PROVIDERS)) {
        const config = await loadProviderConfig(provider.id);
        providers.push({
          id: provider.id,
          label: provider.label,
          baseUrl: config.baseUrl,
          model: config.model,
          apiKeyMasked: maskKey(config.apiKey),
          needsKey: provider.needsKey,
        });
      }
      return json(res, 200, { active: await getActiveProviderId(), providers });
    }
    if (req.method === "PUT" && url.pathname === "/api/model-settings") {
      const body = await readJson(req);
      const providerId = String(body.providerId || "ark");
      const config = await saveProviderSettings(providerId, {
        baseUrl: body.baseUrl,
        model: body.model,
        apiKey: body.apiKey,
        active: Boolean(body.active),
      });
      if (body.active) await saveActiveProvider(providerId);
      return json(res, 200, {
        ok: true,
        provider: {
          id: providerId,
          label: PROVIDERS[providerId]?.label,
          baseUrl: config.baseUrl,
          model: config.model,
          apiKeyMasked: maskKey(config.apiKey),
        },
      });
    }
    if (req.method === "POST" && url.pathname === "/api/model-test") {
      const body = await readJson(req);
      const config = await loadProviderConfig(String(body.providerId || ""));
      const merged = {
        ...config,
        baseUrl: String(body.baseUrl || config.baseUrl),
        model: String(body.model || config.model),
        apiKey: body.apiKey !== undefined ? String(body.apiKey || "") : config.apiKey,
      };
      try {
        const result = await testProvider(merged);
        return json(res, 200, { ok: true, latencyMs: result.latencyMs, reply: result.reply });
      } catch (error) {
        return json(res, 200, { ok: false, error: error.message });
      }
    }
    if (req.method === "GET" && url.pathname === "/api/report") {
      const active = await activeContext();
      return serveFile(
        res,
        projectPath(active.active, "03_任务单", "验收报告.md"),
        "text/markdown; charset=utf-8",
      );
    }
    if (req.method === "POST" && url.pathname === "/api/open-folder") {
      const active = await activeContext();
      openTarget(projectPath(active.active));
      return json(res, 200, { ok: true });
    }
    if (req.method === "POST" && url.pathname === "/api/open-comfy") {
      const desktop = await resolveComfyDesktop();
      const online = Boolean(await probeComfy());
      if (!online) {
        if (!COMFY.desktopExe) {
          return json(res, 503, {
            error: "未配置 ComfyUI 桌面端路径，请在 config/local.json 的 comfy.desktopExe 填写，或手动启动 ComfyUI。",
            path: "",
          });
        }
        try {
          await fs.access(COMFY.desktopExe);
          spawn(COMFY.desktopExe, [], {
            cwd: COMFY.desktopWorkDir,
            detached: true,
            windowsHide: false,
            stdio: "ignore",
          }).unref();
        } catch {
          return json(res, 503, {
            error: `无法打开 ComfyUI。请手动启动：${COMFY.desktopExe}`,
            path: COMFY.desktopExe,
          });
        }
      }
      return json(res, 200, { ok: true, online, desktop });
    }
    if (req.method === "GET" && url.pathname === "/api/comfy/live") {
      return json(res, 200, {
        live: getComfyLive(),
        online: Boolean(await probeComfy()),
      });
    }
    if (req.method === "GET" && (url.pathname === "/api/media" || url.pathname === "/api/artifact")) {
      const active = await activeContext();
      const requested = url.searchParams.get("path") || "";
      const filePath = resolveProjectFile(requested, active);
      if (!filePath) return json(res, 400, { error: "无效项目内路径" });
      const stat = await fs.stat(filePath).catch(() => null);
      if (!stat?.isFile()) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        return res.end("Not found");
      }
      const ext = path.extname(filePath).toLowerCase();
      const contentType = MIME[ext] || "application/octet-stream";
      if (!["video/mp4", "video/webm", "video/quicktime"].includes(contentType)) {
        return serveFile(res, filePath, contentType);
      }
      const range = req.headers.range;
      if (range) {
        const match = String(range).match(/bytes=(\d*)-(\d*)/);
        let start = match?.[1] ? Number(match[1]) : 0;
        let end = match?.[2] ? Number(match[2]) : stat.size - 1;
        if (start >= stat.size) {
          res.writeHead(416, { "Content-Range": `bytes */${stat.size}` });
          return res.end();
        }
        end = Math.min(end, stat.size - 1);
        res.writeHead(206, {
          "Content-Type": contentType,
          "Accept-Ranges": "bytes",
          "Content-Range": `bytes ${start}-${end}/${stat.size}`,
          "Content-Length": end - start + 1,
          "Cache-Control": "private, max-age=3600",
        });
        createReadStream(filePath, { start, end }).pipe(res);
        return;
      }
      res.writeHead(200, {
        "Content-Type": contentType,
        "Accept-Ranges": "bytes",
        "Content-Length": stat.size,
        "Cache-Control": "private, max-age=3600",
      });
      createReadStream(filePath).pipe(res);
      return;
    }

    let pathname = decodeURIComponent(url.pathname);
    if (pathname === "/") pathname = "/index.html";
    const filePath = path.join(PATHS.public, pathname);
    if (!path.resolve(filePath).startsWith(path.resolve(PATHS.public) + path.sep)) {
      res.writeHead(403);
      return res.end("Forbidden");
    }
    return serveFile(res, filePath);
  } catch (error) {
    if (!res.headersSent) json(res, 500, { error: error.message });
    else res.end();
  }
});

await ensureDir(PATHS.state);
startComfyLiveMonitor();
server.listen(PORT, HOST, () => {
  const url = `http://${HOST}:${PORT}`;
  console.log(`AI 短剧总控制台已启动：${url}`);
  console.log("服务仅监听 127.0.0.1；ComfyUI 桌面端不会被自动关闭。");
  if (process.env.OPEN_BROWSER === "1") openUrl(url);
});

process.on("SIGINT", () => server.close(() => process.exit(0)));
