import fs from "node:fs/promises";
import path from "node:path";
import { COMFY, PATHS, ensureDir, safeFilename } from "./config.mjs";

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

export function isApiWorkflow(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const nodes = Object.values(value);
  if (!nodes.length) return false;
  return nodes.every((node) => node && typeof node === "object" && typeof node.class_type === "string");
}

export function isEditorWorkflow(value) {
  return Boolean(
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Array.isArray(value.nodes) &&
    Array.isArray(value.links),
  );
}

const UI_ONLY_CLASSES = new Set(["MarkdownNote", "Note", "Reroute"]);
const USER_TEXT_CLASSES = new Set([
  "PrimitiveString",
  "PrimitiveStringMultiline",
  "CLIPTextEncode",
  "TextEncodeZImageOmni",
  "MiniMaxH3ImageToVideo",
]);
const IMAGE_INPUT_CLASSES = new Set(["LoadImage", "LoadVideo"]);
const OUTPUT_CLASSES = new Set([
  "SaveImage",
  "PreviewImage",
  "SaveVideo",
  "SaveAudio",
  "PreviewAudio",
  "VHS_VideoCombine",
]);
const PROMPT_ROLES = ["positive", "negative", "motion"];
const WIDGET_ONLY_FIELDS = {
  UpscaleModelLoader: ["model_name"],
  VAELoader: ["vae_name"],
  CLIPLoader: ["clip_name", "type", "device"],
  UNETLoader: ["unet_name", "weight_dtype"],
  CheckpointLoaderSimple: ["ckpt_name"],
  KSamplerSelect: ["sampler_name"],
  RandomNoise: ["noise_seed", "control_after_generate"],
  ResolutionSelector: ["aspect_ratio", "megapixels", "multiple"],
  SaveVideo: ["filename_prefix", "format", "codec"],
  ImageScale: ["upscale_method", "width", "height", "crop"],
  ImageScaleBy: ["upscale_method", "scale_by"],
  LatentUpscale: ["upscale_method", "width", "height", "crop"],
};

export function convertEditorToApi(editor) {
  if (!isEditorWorkflow(editor)) throw new Error("不是 ComfyUI 编辑器格式工作流");
  const nodeById = new Map();
  for (const node of editor.nodes || []) {
    if (node?.id == null || !node.type) continue;
    nodeById.set(String(node.id), node);
  }

  const api = {};
  for (const node of editor.nodes || []) {
    if (!node || node.id == null || !node.type) continue;
    if (UI_ONLY_CLASSES.has(node.type)) continue;
    const inputs = {};
    const named = node.widgets_values_named && typeof node.widgets_values_named === "object"
      ? node.widgets_values_named
      : {};
    for (const [key, value] of Object.entries(named)) {
      inputs[key] = value;
    }
    const widgetValues = Array.isArray(node.widgets_values) ? node.widgets_values : [];
    let widgetIndex = 0;
    const seedLike = new Set(["seed", "noise_seed"]);
    for (const input of node.inputs || []) {
      if (Object.hasOwn(named, input.name)) {
        inputs[input.name] = named[input.name];
      }
      const isWidget = Boolean(input.widget) || (
        input.link == null &&
        ["INT", "FLOAT", "STRING", "BOOLEAN", "COMBO"].includes(input.type)
      );
      if (!isWidget || !widgetValues.length) continue;
      const value = widgetValues[widgetIndex];
      widgetIndex += 1;
      if (
        seedLike.has(input.name) &&
        ["fixed", "randomize", "increment", "decrement"].includes(String(widgetValues[widgetIndex]))
      ) {
        widgetIndex += 1;
      }
      if (input.link == null && !Object.hasOwn(named, input.name)) {
        inputs[input.name] = value;
      }
    }
    if (!Object.keys(inputs).length && widgetValues.length) {
      const fields = WIDGET_ONLY_FIELDS[node.type] || [];
      if (fields.length) {
        fields.forEach((field, index) => {
          if (index < widgetValues.length) inputs[field] = widgetValues[index];
        });
      } else if (/^Primitive(String|Int|Float|Boolean)/.test(node.type)) {
        inputs.value = widgetValues[0];
      }
    }
    if (node.type === "LoadImage") delete inputs.upload;
    api[String(node.id)] = {
      class_type: node.type,
      inputs,
      _meta: { title: node.title || "" },
    };
  }

  for (const rawLink of editor.links || []) {
    const link = Array.isArray(rawLink)
      ? {
          id: rawLink[0],
          origin_id: rawLink[1],
          origin_slot: rawLink[2],
          target_id: rawLink[3],
          target_slot: rawLink[4],
          type: rawLink[5],
        }
      : rawLink;
    const targetId = String(link.target_id);
    const originId = String(link.origin_id);
    const targetNode = api[targetId];
    const originNode = nodeById.get(originId);
    if (!targetNode || !originNode || UI_ONLY_CLASSES.has(originNode.type)) continue;
    const targetEditor = nodeById.get(targetId);
    const targetEntry = (targetEditor?.inputs || [])[link.target_slot];
    if (!targetEntry) continue;
    const originOutputs = originNode.outputs || [];
    const originOutput = originOutputs.find((output, index) => (output.slot ?? index) === link.origin_slot) || originOutputs[link.origin_slot];
    if (!originOutput) continue;
    targetNode.inputs[targetEntry.name] = [originId, link.origin_slot];
  }

  if (!Object.keys(api).length) throw new Error("编辑器工作流转换后没有可用节点");
  return api;
}

async function parseWorkflowFile(name) {
  const safeName = safeFilename(name);
  if (!safeName || safeName !== name) throw new Error("非法工作流文件名");
  const raw = await fs.readFile(path.join(PATHS.workflows, safeName), "utf8");
  const parsed = JSON.parse(raw);
  let workflow = parsed;
  if (isApiWorkflow(parsed)) return { workflow, raw };
  if (isEditorWorkflow(parsed)) {
    workflow = convertEditorToApi(parsed);
    return { workflow, raw };
  }
  throw new Error("不是 API 格式或 ComfyUI 编辑器格式工作流");
}

function safeWorkflowName(name) {
  const value = path.basename(String(name || ""));
  if (!/\.json$/i.test(value) || /\.meta\.json$/i.test(value)) {
    throw new Error("工作流文件名必须是 .json");
  }
  const sanitized = value.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_");
  if (!sanitized || sanitized !== value) throw new Error("工作流文件名包含非法字符");
  return sanitized;
}

export async function loadWorkflowMeta(name) {
  return readMetaFor(safeWorkflowName(name));
}

export function collectClasses(workflow) {
  return [...new Set(Object.values(workflow).map((node) => node.class_type))].sort();
}

export function collectModelRefs(workflow) {
  const refs = [];
  const push = (value) => {
    if (typeof value === "string" && /\.(safetensors|ckpt|pt|pth|sft|gguf)$/i.test(value)) refs.push(value);
  };
  for (const node of Object.values(workflow)) {
    for (const value of Object.values(node.inputs || {})) {
      if (typeof value === "string") push(value);
      if (Array.isArray(value)) value.forEach((item) => typeof item === "string" && push(item));
    }
  }
  return [...new Set(refs)].sort();
}

export function collectPlaceholders(workflow) {
  const keys = new Set();
  for (const node of Object.values(workflow)) {
    for (const value of Object.values(node.inputs || {})) {
      if (typeof value === "string") {
        for (const match of value.matchAll(/@@(\w+)@@/g)) keys.add(match[1]);
      }
    }
  }
  return [...keys].sort();
}

async function readMetaFor(workflowName) {
  const base = workflowName.replace(/\.json$/i, "");
  try {
    return JSON.parse(await fs.readFile(path.join(PATHS.workflows, `${base}.meta.json`), "utf8"));
  } catch {
    return null;
  }
}

function draftMetaFor(workflowName, workflow) {
  const inputs = {};
  for (const key of collectPlaceholders(workflow)) {
    let type = "string";
    if (/^(seed|steps|batch_size|width|height|index|ref_index)$/i.test(key)) type = "int";
    else if (/^(cfg|denoise|scale|factor|strength)$/i.test(key)) type = "float";
    else if (/^(enable|use)_/i.test(key)) type = "boolean";
    else if (/^(reference|image|source|secondary)/i.test(key)) type = "image";
    inputs[key] = { type, node: "auto", field: "auto" };
  }
  return {
    id: workflowName.replace(/\.json$/i, "").toLowerCase(),
    name: workflowName.replace(/\.json$/i, ""),
    category: "other",
    description: "自动生成的能力卡草稿，请由 Lead 补充 meta。",
    prerequisites: [],
    inputs,
    outputs: [],
    models: {},
    decision_rules: [],
    status: "draft",
  };
}

export function inferCategory(workflow) {
  const classes = collectClasses(workflow);
  const has = (names) => classes.some((className) => names.includes(className));
  if (has(["SaveVideo", "CreateVideo", "MiniMaxH3ImageToVideo", "FrameInterpolate", "VHS_VideoCombine"])) return "video";
  const hasImage = has(["SaveImage", "PreviewImage"]);
  const hasSampler = has(["KSampler", "SamplerCustomAdvanced", "SamplerCustom", "BasicGuider"]);
  if (hasImage && !hasSampler && has(["ImageUpscaleWithModel", "ImageScaleBy", "ImageScale"])) return "upscale";
  if (hasImage) return "image";
  return "other";
}

async function metaFor(workflowName, workflow) {
  const meta = await readMetaFor(workflowName);
  return meta || draftMetaFor(workflowName, workflow);
}

function placeholderOnly(value) {
  return typeof value === "string" && /^@@[A-Za-z0-9_]+@@$/.test(value.trim());
}

function targetValue(workflow, binding) {
  if (!binding || !workflow?.[binding.node]) return undefined;
  return workflow[binding.node]?.inputs?.[binding.field];
}

export function auditStaticWorkflow(workflow, {
  meta = null,
  requireApproved = true,
} = {}) {
  const blockers = [];
  const warnings = [];
  const residualLongTexts = [];
  const hardcodedImages = [];
  const unparameterized = [];
  const invalidBindings = [];

  for (const [id, node] of Object.entries(workflow || {})) {
    for (const [field, value] of Object.entries(node.inputs || {})) {
      if (typeof value !== "string" || Array.isArray(node.inputs?.[field])) continue;
      const trimmed = value.trim();
      const isModel = /\.(safetensors|ckpt|pt|pth|sft|gguf)$/i.test(trimmed);
      if (!isModel && trimmed.length > 60 && !placeholderOnly(trimmed)) {
        residualLongTexts.push({
          id,
          title: node._meta?.title || node.class_type,
          field,
          length: trimmed.length,
          preview: trimmed.slice(0, 120),
        });
      }
      if (
        IMAGE_INPUT_CLASSES.has(node.class_type) &&
        ["image", "video", "file"].includes(field) &&
        trimmed &&
        !placeholderOnly(trimmed)
      ) {
        hardcodedImages.push({ id, title: node._meta?.title || node.class_type, field, value: trimmed });
      }
      if (
        ["seed", "noise_seed"].includes(field) &&
        trimmed &&
        !placeholderOnly(trimmed)
      ) {
        unparameterized.push({ id, title: node._meta?.title || node.class_type, field, value: trimmed });
      }
      if (
        ["filename_prefix"].includes(field) &&
        trimmed &&
        !placeholderOnly(trimmed)
      ) {
        unparameterized.push({ id, title: node._meta?.title || node.class_type, field, value: trimmed });
      }
      if (
        ["width", "height", "batch_size", "length"].includes(field) &&
        trimmed &&
        !placeholderOnly(trimmed) &&
        (/Empty|Primitive|Latent|MiniMax/i.test(node.class_type) || node.class_type === "KSampler")
      ) {
        unparameterized.push({ id, title: node._meta?.title || node.class_type, field, value: trimmed });
      }
      if (
        USER_TEXT_CLASSES.has(node.class_type) &&
        ["text", "prompt", "value"].includes(field) &&
        trimmed &&
        !placeholderOnly(trimmed)
      ) {
        unparameterized.push({ id, title: node._meta?.title || node.class_type, field, value: trimmed });
      }
    }
  }
  if (residualLongTexts.length) {
    blockers.push(`检测到 ${residualLongTexts.length} 处非占位长文本（>60 字符）`);
  }
  if (hardcodedImages.length) {
    blockers.push(`检测到 ${hardcodedImages.length} 处硬编码图片/视频引用`);
  }
  if (unparameterized.length) {
    blockers.push(`检测到 ${unparameterized.length} 处未参数化的用户内容或核心参数`);
  }

  const unusedNodes = findUnusedNodes(workflow || {});
  if (unusedNodes.length) {
    blockers.push(`检测到 ${unusedNodes.length} 个未接线节点`);
  }

  if (!meta) {
    if (requireApproved) blockers.push("缺少 meta 能力卡");
  } else {
    if (requireApproved && String(meta.status || "").toLowerCase() !== "approved") {
      blockers.push("工作流 meta 尚未 approved");
    }
    const bindings = meta.prompt_bindings;
    if (!bindings || typeof bindings !== "object") {
      blockers.push("meta 缺少显式 prompt_bindings");
    } else {
      const requiredRoles = meta.category === "video"
        ? ["motion"]
        : meta.category === "image"
          ? ["positive", "negative"]
          : [];
      for (const role of requiredRoles) {
        const binding = bindings[role];
        if (!binding?.node || !binding?.field) {
          invalidBindings.push({ role, reason: "缺少 node/field" });
          continue;
        }
        const node = workflow?.[binding.node];
        if (!node) {
          invalidBindings.push({ role, reason: `节点不存在：${binding.node}` });
        } else if (!Object.hasOwn(node.inputs || {}, binding.field)) {
          invalidBindings.push({
            role,
            reason: `字段不存在：${binding.node}.${binding.field}`,
          });
        } else if (!placeholderOnly(targetValue(workflow, binding))) {
          invalidBindings.push({
            role,
            reason: `绑定目标未参数化：${binding.node}.${binding.field}`,
          });
        }
      }
    }
    for (const [key, spec] of Object.entries(meta.inputs || {})) {
      if (!spec?.node || !spec?.field || !workflow?.[spec.node]) {
        warnings.push(`meta.inputs.${key} 的节点映射无效`);
      }
    }
    if (invalidBindings.length) {
      blockers.push(`提示词显式绑定无效：${invalidBindings.map((item) => `${item.role} ${item.reason}`).join("；")}`);
    }
  }

  return {
    ok: blockers.length === 0,
    blockers,
    warnings,
    residualLongTexts,
    hardcodedImages,
    unparameterized,
    invalidBindings,
    unusedNodes,
    placeholders: collectPlaceholders(workflow || {}),
  };
}

export async function listWorkflows() {
  await ensureDir(PATHS.workflows);
  const entries = await fs.readdir(PATHS.workflows, { withFileTypes: true });
  const files = entries.filter(
    (entry) =>
      entry.isFile() &&
      /\.json$/i.test(entry.name) &&
      !/\.meta\.json$/i.test(entry.name) &&
      !/\.manifest\.json$/i.test(entry.name),
  );
  const workflows = [];
  for (const file of files) {
    let raw = "";
    let workflow = null;
    let format = "unknown";
    let valid = false;
    let error = "";
    let meta = null;
    let category = "other";
    let categorySource = "none";
    let audit = null;
    try {
      const parsed = await parseWorkflowFile(file.name);
      raw = parsed.raw;
      workflow = parsed.workflow;
      format = "api";
      valid = true;
      meta = await metaFor(file.name, workflow);
      audit = auditStaticWorkflow(workflow, { meta, requireApproved: true });
      const metaCategory = meta?.category;
      const autoCategory = inferCategory(workflow);
      if (metaCategory && metaCategory !== "other") {
        category = metaCategory;
        categorySource = "meta";
      } else if (!metaCategory || meta?.status === "draft") {
        category = autoCategory;
        categorySource = meta?.status === "draft" && metaCategory !== "other" ? "meta" : "auto";
      }
    } catch (err) {
      error = err.message;
      try {
        const rawParsed = JSON.parse(await fs.readFile(path.join(PATHS.workflows, file.name), "utf8"));
        format = isEditorWorkflow(rawParsed) ? "editor" : "unknown";
      } catch {}
    }
    workflows.push({
      id: meta?.id || file.name.replace(/\.json$/i, "").toLowerCase(),
      name: file.name,
      category,
      categorySource,
      format,
      size: Buffer.byteLength(raw),
      valid,
      error,
      executable: Boolean(audit?.ok),
      audit,
      nodeCount: workflow ? Object.keys(workflow).length : 0,
      classes: workflow ? collectClasses(workflow) : [],
      models: workflow ? collectModelRefs(workflow) : [],
      meta: meta || null,
    });
  }
  return workflows.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
}

export async function loadWorkflowByName(name) {
  const { workflow } = await parseWorkflowFile(name);
  return workflow;
}

export async function validateWorkflowAgainstComfy(name) {
  const workflow = await loadWorkflowByName(name);
  const [objectInfoResponse, modelsResponse] = await Promise.all([
    fetch(`${COMFY.baseUrl}/object_info`),
    fetch(`${COMFY.baseUrl}/models`),
  ]);
  if (!objectInfoResponse.ok) throw new Error("ComfyUI 未就绪，无法校验节点");
  const objectInfo = await objectInfoResponse.json();
  const classes = collectClasses(workflow);
  const missingClasses = classes.filter((name) => !objectInfo[name]);

  const modelFolders = modelsResponse.ok ? await modelsResponse.json() : [];
  const missingModels = [];
  for (const model of collectModelRefs(workflow)) {
    if (modelFolders.includes(model)) continue;
    let found = false;
    const folderNames = Array.isArray(modelFolders) ? modelFolders : Object.keys(modelFolders);
    for (const folder of folderNames) {
      try {
        const list = await (await fetch(`${COMFY.baseUrl}/models/${folder}`)).json();
        if (Array.isArray(list) && list.includes(model)) found = true;
      } catch {}
      if (found) break;
    }
    if (!found) missingModels.push(model);
  }
  return { missingClasses, missingModels };
}

function graphInputLinks(node) {
  return Object.values(node.inputs || {})
    .filter((value) => Array.isArray(value) && value.length === 2 && typeof value[0] === "string")
    .map((value) => value[0]);
}

export function findUnusedNodes(workflow) {
  const outputTypes = new Set([
    "SaveImage",
    "PreviewImage",
    "SaveVideo",
    "VHS_VideoCombine",
    "SaveAudio",
    "PreviewAudio",
  ]);
  const roots = Object.entries(workflow)
    .filter(([, node]) => outputTypes.has(node.class_type))
    .map(([id]) => id);
  const reachable = new Set();
  const visit = (id) => {
    if (reachable.has(id) || !workflow[id]) return;
    reachable.add(id);
    for (const source of graphInputLinks(workflow[id])) visit(source);
  };
  roots.forEach(visit);
  return Object.keys(workflow)
    .filter((id) => !reachable.has(id))
    .map((id) => ({
      id,
      class_type: workflow[id].class_type,
      title: workflow[id]._meta?.title || "",
    }));
}

function removeUnusedNodes(workflow, unused) {
  const remove = new Set(unused.map((node) => node.id));
  const cleaned = {};
  for (const [id, node] of Object.entries(workflow)) {
    if (remove.has(id)) continue;
    const inputs = {};
    for (const [name, value] of Object.entries(node.inputs || {})) {
      if (Array.isArray(value) && value.length === 2 && remove.has(String(value[0]))) continue;
      inputs[name] = value;
    }
    cleaned[id] = { ...node, inputs };
  }
  return cleaned;
}

async function listInputFiles(inputDir) {
  const files = new Set();
  const walk = async (dir, prefix = "") => {
    let entries = [];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const relative = path.join(prefix, entry.name).replaceAll("\\", "/");
      if (entry.isDirectory()) await walk(path.join(dir, entry.name), relative);
      else files.add(relative);
    }
  };
  await walk(inputDir);
  return files;
}

export async function inspectApiWorkflow(workflow, {
  project = "",
  shotId = "",
  meta = null,
  cleanUnused = false,
  requireComfy = true,
  skipStatic = false,
} = {}) {
  const staticReport = skipStatic
    ? {
        ok: true,
        blockers: [],
        warnings: [],
        residualLongTexts: [],
        hardcodedImages: [],
        unparameterized: [],
        invalidBindings: [],
        unusedNodes: [],
        placeholders: [],
      }
    : auditStaticWorkflow(workflow, {
        meta,
        requireApproved: true,
      });
  let stats = null;
  let inputDir = "";
  let inputFiles = new Set();
  let objectInfo = null;
  let modelFolders = null;
  let liveError = "";
  try {
    const statsResponse = await fetch(`${COMFY.baseUrl}/system_stats`, {
      signal: AbortSignal.timeout(7000),
    });
    if (!statsResponse.ok) throw new Error(`HTTP ${statsResponse.status}`);
    stats = await statsResponse.json();
    const argv = stats.system?.argv || [];
    const inputIndex = argv.indexOf("--input-directory");
    inputDir = inputIndex >= 0 ? argv[inputIndex + 1] : COMFY.inputDir;
    inputFiles = await listInputFiles(inputDir);
    [objectInfo, modelFolders] = await Promise.all([
      fetch(`${COMFY.baseUrl}/object_info`, {
        signal: AbortSignal.timeout(10_000),
      }).then((response) => {
        if (!response.ok) throw new Error(`/object_info HTTP ${response.status}`);
        return response.json();
      }),
      fetch(`${COMFY.baseUrl}/models`, {
        signal: AbortSignal.timeout(10_000),
      }).then((response) => response.ok ? response.json() : []),
    ]);
  } catch (error) {
    liveError = error.message;
  }

  const missingClasses = [];
  const missingModels = [];
  const modelNames = new Set();
  if (objectInfo) {
    missingClasses.push(...collectClasses(workflow).filter((name) => !objectInfo[name]));
    const folderNames = Array.isArray(modelFolders) ? modelFolders : Object.keys(modelFolders || {});
    for (const folder of folderNames) {
      try {
        const response = await fetch(`${COMFY.baseUrl}/models/${encodeURIComponent(folder)}`, {
          signal: AbortSignal.timeout(7000),
        });
        const list = response.ok ? await response.json() : [];
        if (Array.isArray(list)) list.forEach((name) => modelNames.add(name));
      } catch {}
    }
    missingModels.push(...collectModelRefs(workflow).filter((name) => !modelNames.has(name)));
  }

  const missingImages = [];
  const filenameWarnings = [];
  for (const [id, node] of Object.entries(workflow)) {
    if (IMAGE_INPUT_CLASSES.has(node.class_type)) {
      const filename = node.inputs?.image || node.inputs?.video || node.inputs?.file;
      if (
        typeof filename === "string" &&
        !placeholderOnly(filename) &&
        !inputFiles.has(filename.replaceAll("\\", "/"))
      ) {
        missingImages.push({ id, title: node._meta?.title || "", filename });
      }
    }
    if (["SaveImage", "SaveVideo"].includes(node.class_type)) {
      const prefix = node.inputs?.filename_prefix;
      const expected = [project, shotId].filter(Boolean).join("/");
      if (
        typeof prefix === "string" &&
        !placeholderOnly(prefix) &&
        (!shotId || !prefix.includes(shotId))
      ) {
        filenameWarnings.push({
          id,
          prefix: prefix || "",
          suggestion: `${expected || project || "project"}/${shotId || "shot"}`,
        });
      }
    }
  }
  const inspectedWorkflow = cleanUnused && staticReport.unusedNodes.length
    ? removeUnusedNodes(workflow, staticReport.unusedNodes)
    : workflow;
  const blockers = [
    ...staticReport.blockers,
    ...missingClasses.map((name) => `缺失节点：${name}`),
    ...missingModels.map((name) => `缺失模型：${name}`),
    ...missingImages.map((item) => `缺失输入文件：${item.filename}`),
    ...filenameWarnings.map((item) => `输出前缀未包含镜号：${item.prefix || "空"}`),
  ];
  if (requireComfy && liveError) blockers.push(`ComfyUI 校验不可用：${liveError}`);
  return {
    ok: blockers.length === 0,
    conclusion: blockers.length ? "需处理" : "可提交",
    comfyOnline: Boolean(objectInfo),
    liveError,
    inputDir,
    missingClasses,
    missingModels,
    missingImages,
    unusedNodes: staticReport.unusedNodes,
    filenameWarnings,
    blockers,
    warnings: staticReport.warnings,
    residualLongTexts: staticReport.residualLongTexts,
    hardcodedImages: staticReport.hardcodedImages,
    unparameterized: staticReport.unparameterized,
    invalidBindings: staticReport.invalidBindings,
    workflow: inspectedWorkflow,
  };
}

function patchPlaceholders(value, params) {
  if (typeof value === "string") {
    return value.replace(/@@(\w+)@@/g, (_, key) =>
      Object.hasOwn(params, key) ? String(params[key]) : `@@${key}@@`,
    );
  }
  return value;
}

export function materializeWorkflow(template, params) {
  const workflow = clone(template);
  const walk = (value) => {
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === "object") {
      const out = {};
      for (const [key, child] of Object.entries(value)) out[key] = walk(child);
      return out;
    }
    return patchPlaceholders(value, params);
  };
  const hasPlaceholder = JSON.stringify(workflow).includes("@@");
  const patched = walk(workflow);
  if (hasPlaceholder) {
    const numericKeys = new Set([
      "seed",
      "noise_seed",
      "steps",
      "cfg",
      "width",
      "height",
      "length",
      "batch_size",
      "denoise",
      "guidance",
    ]);
    for (const node of Object.values(patched)) {
      for (const key of Object.keys(node.inputs || {})) {
        const value = node.inputs[key];
        if (numericKeys.has(key) && typeof value === "string" && /^-?\d+(\.\d+)?$/.test(value)) {
          node.inputs[key] = Number(value);
        }
      }
      if (
        ["PrimitiveInt", "PrimitiveFloat"].includes(node.class_type) &&
        typeof node.inputs?.value === "string" &&
        /^-?\d+(\.\d+)?$/.test(node.inputs.value)
      ) {
        node.inputs.value = Number(node.inputs.value);
      }
      if (
        node.class_type === "PrimitiveBoolean" &&
        typeof node.inputs?.value === "string" &&
        /^(true|false)$/i.test(node.inputs.value)
      ) {
        node.inputs.value = node.inputs.value.toLowerCase() === "true";
      }
    }
    const unresolved = [...new Set(
      [...JSON.stringify(patched).matchAll(/@@(\w+)@@/g)].map((match) => match[1]),
    )];
    if (unresolved.length) {
      throw new Error(`工作流仍有未提供的必填参数：${unresolved.join("、")}`);
    }
    return patched;
  }

  for (const node of Object.values(patched)) {
    const inputs = node.inputs || {};
    if (node.class_type === "CLIPTextEncode") {
      if (Object.hasOwn(params, "prompt") && inputs.text !== undefined) inputs.text = params.prompt;
      if (Object.hasOwn(params, "negative") && inputs.text !== undefined && params.negative) {
        inputs.text = `${inputs.text}\nnegative: ${params.negative}`;
      }
    }
    if (node.class_type === "KSampler") {
      for (const key of ["seed", "steps", "cfg", "sampler_name", "scheduler", "denoise"]) {
        if (Object.hasOwn(params, key) && inputs[key] !== undefined) inputs[key] = params[key];
      }
    }
    if (["EmptyLatentImage", "EmptySD3LatentImage"].includes(node.class_type)) {
      if (Object.hasOwn(params, "width") && inputs.width !== undefined) inputs.width = params.width;
      if (Object.hasOwn(params, "height") && inputs.height !== undefined) inputs.height = params.height;
      if (Object.hasOwn(params, "batch_size") && inputs.batch_size !== undefined) inputs.batch_size = params.batch_size;
    }
    if (node.class_type === "SaveImage") {
      if (Object.hasOwn(params, "filename_prefix") && inputs.filename_prefix !== undefined) {
        inputs.filename_prefix = params.filename_prefix;
      }
    }
    if (node.class_type === "SaveVideo") {
      if (Object.hasOwn(params, "filename_prefix") && inputs.filename_prefix !== undefined) {
        inputs.filename_prefix = params.filename_prefix;
      }
    }
    if (node.class_type === "RandomNoise" && Object.hasOwn(params, "seed") && inputs.noise_seed !== undefined) {
      inputs.noise_seed = params.seed;
    }
    if (node.class_type === "KSamplerSelect" && Object.hasOwn(params, "sampler_name") && inputs.sampler_name !== undefined) {
      inputs.sampler_name = params.sampler_name;
    }
    if (
      node.class_type === "PrimitiveBoolean" &&
      params.disableCpuUpscale &&
      /AI.*超分|超分.*AI|ESRGAN|模型超分/i.test(node._meta?.title || "")
    ) {
      inputs.value = false;
    }
    if (
      node.class_type === "PrimitiveFloat" &&
      params.videoDurationSeconds &&
      /目标时长|duration|秒/i.test(node._meta?.title || "")
    ) {
      inputs.value = Number(params.videoDurationSeconds);
    }
    if (node.class_type === "MiniMaxH3ImageToVideo") {
      const prompt = params.prompt_motion || params.prompt;
      if (prompt) inputs.prompt = prompt;
    }
    if (
      node.class_type === "ResolutionSelector" &&
      params.videoAspectRatio &&
      inputs.aspect_ratio !== undefined
    ) {
      inputs.aspect_ratio = params.videoAspectRatio;
    }
    if (node.class_type === "CheckpointLoaderSimple" && Object.hasOwn(params, "ckpt_name")) {
      inputs.ckpt_name = params.ckpt_name;
    }
  }
  const loadImageNodes = Object.values(patched).filter((node) => node.class_type === "LoadImage");
  if (params.source_image && loadImageNodes.length) {
    const primary = loadImageNodes.find((node) =>
      /参考图像|source|首帧|primary/i.test(node._meta?.title || ""),
    ) || loadImageNodes[0];
    primary.inputs.image = params.source_image;
  }
  if (params.secondary_image && loadImageNodes.length > 1) {
    const secondary = loadImageNodes.find((node) =>
      /人物参考|secondary|副参考/i.test(node._meta?.title || ""),
    ) || loadImageNodes[1];
    secondary.inputs.image = params.secondary_image;
  }
  return patched;
}

function coerceParam(value, spec) {
  const type = String(spec?.type || "").toLowerCase();
  if (value == null) return value;
  if (type === "int") return Number.parseInt(value, 10);
  if (type === "float" || type === "number") return Number(value);
  if (type === "boolean") {
    if (typeof value === "boolean") return value;
    return !["false", "0", "no", "off", ""].includes(String(value).toLowerCase());
  }
  return value;
}

function setNodeInput(workflow, changes, nodeId, field, value, source = {}) {
  const node = workflow[nodeId];
  if (!node) throw new Error(`绑定节点不存在：${nodeId}`);
  if (!Object.hasOwn(node.inputs || {}, field)) {
    throw new Error(`绑定字段不存在：${nodeId}.${field}`);
  }
  if (Array.isArray(node.inputs[field])) {
    throw new Error(`绑定字段是连线，不能直接注入：${nodeId}.${field}`);
  }
  const existing = changes.find((item) =>
    item.node === nodeId && item.field === field,
  );
  if (existing) {
    node.inputs[field] = value;
    existing.after = value;
    existing.param = source.param || existing.param;
    existing.role = source.role || existing.role;
    return;
  }
  const before = node.inputs[field];
  node.inputs[field] = value;
  changes.push({
    node: nodeId,
    title: node._meta?.title || node.class_type,
    field,
    before,
    after: value,
    param: source.param || "",
    role: source.role || "",
  });
}

function applyBranchPruning(workflow, rules, applied, changes) {
  for (const rule of rules || []) {
    const switchNode = workflow[rule.switch];
    if (!switchNode) continue;
    const actual = Object.hasOwn(applied, rule.param)
      ? applied[rule.param]
      : switchNode.inputs?.["switch"];
    if (actual !== rule.when) continue;
    const replacement = switchNode.inputs?.[rule.keep];
    if (!Array.isArray(replacement) || replacement.length !== 2) continue;
    for (const node of Object.values(workflow)) {
      for (const [field, value] of Object.entries(node.inputs || {})) {
        if (Array.isArray(value) && String(value[0]) === String(rule.switch)) {
          node.inputs[field] = [...replacement];
        }
      }
    }
    delete workflow[rule.switch];
    changes.push({
      node: rule.switch,
      title: rule.label || switchNode._meta?.title || rule.switch,
      field: "branch",
      before: `switch(${rule.param})`,
      after: replacement[0],
      param: rule.param,
      role: "branch_pruning",
    });
  }
}

export function materializeBoundWorkflow(template, meta, params = {}) {
  if (!meta?.inputs || !meta?.prompt_bindings) {
    throw new Error("工作流缺少可执行 meta：需要 inputs 与 prompt_bindings");
  }
  const workflow = clone(template);
  const changes = [];
  const applied = {};
  for (const [key, spec] of Object.entries(meta.inputs)) {
    if (!spec?.node || !spec?.field) continue;
    const value = Object.hasOwn(params, key) ? params[key] : spec.default;
    if (value === undefined) continue;
    const coerced = coerceParam(value, spec);
    setNodeInput(workflow, changes, spec.node, spec.field, coerced, { param: key });
    applied[key] = coerced;
  }

  const aliases = {
    positive: ["positive", "prompt", "promptEn"],
    negative: ["negative"],
    motion: ["motion", "prompt_motion", "promptMotion"],
  };
  for (const role of PROMPT_ROLES) {
    const binding = meta.prompt_bindings[role];
    if (!binding) continue;
    const key = aliases[role].find((candidate) =>
      Object.hasOwn(params, candidate) && params[candidate] !== undefined,
    );
    if (!key) continue;
    const value = String(params[key] ?? "");
    setNodeInput(workflow, changes, binding.node, binding.field, value, {
      param: key,
      role,
    });
    applied[role] = value;
  }

  for (const [key, value] of Object.entries(applied)) {
    const token = `@@${key}@@`;
    for (const [nodeId, node] of Object.entries(workflow)) {
      for (const [field, fieldValue] of Object.entries(node.inputs || {})) {
        if (Array.isArray(fieldValue)) continue;
        if (typeof fieldValue !== "string" || !fieldValue.includes(token)) continue;
        let nextValue = fieldValue;
        if (nextValue.trim() === token) {
          nextValue = coerceParam(value, meta.inputs?.[key]);
        } else {
          nextValue = nextValue.split(token).join(String(value));
        }
        setNodeInput(workflow, changes, nodeId, field, nextValue, { param: key });
      }
    }
  }

  applyBranchPruning(workflow, meta.branch_pruning, applied, changes);
  const unused = findUnusedNodes(workflow);
  for (const node of unused) delete workflow[node.id];

  const serialized = JSON.stringify(workflow);
  const unresolved = [...new Set(
    [...serialized.matchAll(/@@([A-Za-z0-9_]+)@@/g)].map((match) => match[1]),
  )].sort();
  if (unresolved.length) {
    throw new Error(`工作流仍有未注入参数：${unresolved.join("、")}`);
  }
  return { workflow, changes, applied, unresolved };
}

export function validateMaterializedWorkflow(
  materialized,
  meta,
  { shot = {}, step = "", sourceImage = "" } = {},
) {
  const blockers = [];
  const workflow = materialized?.workflow || {};
  const videoStep = step === "S3b" || step === "S3c";
  if (!materialized?.ok && materialized?.blockers) blockers.push(...materialized.blockers);
  if (JSON.stringify(workflow).includes("@@")) blockers.push("物化 JSON 仍包含 @@ 占位符");

  const expected = {
    positive: shot.promptEn || "",
    negative: shot.negative || "",
    motion: shot.promptMotion || "",
  };
  for (const [role, binding] of Object.entries(meta?.prompt_bindings || {})) {
    if (!binding || !PROMPT_ROLES.includes(role)) continue;
    const actual = workflow?.[binding.node]?.inputs?.[binding.field];
    const desired = expected[role];
    if (role === "negative" && !desired) continue;
    if (actual !== desired) {
      blockers.push(`${role} 未进入绑定节点 ${binding.node}.${binding.field}`);
    }
  }
  if (step === "S3a" && !shot.promptEn) blockers.push("本镜缺少 promptEn");
  if (videoStep && !shot.promptMotion) blockers.push(`本镜 promptMotion 为空，禁止执行 ${step}`);
  if (sourceImage) {
    const sourceSpec = meta?.inputs?.source_image;
    if (!sourceSpec) {
      blockers.push("meta.inputs 缺少 source_image 绑定");
    } else if (workflow?.[sourceSpec.node]?.inputs?.[sourceSpec.field] !== sourceImage) {
      blockers.push("关键帧未进入 source_image 绑定节点");
    }
  }
  const prefixes = Object.values(workflow)
    .filter((node) => ["SaveImage", "SaveVideo"].includes(node.class_type))
    .map((node) => String(node.inputs?.filename_prefix || ""));
  if (shot.id && (!prefixes.length || prefixes.some((prefix) => !prefix.includes(shot.id)))) {
    blockers.push(`输出前缀未包含镜号 ${shot.id}`);
  }
  if (videoStep) {
    const spec = meta?.inputs;
    const width = Number(workflow?.[spec?.video_width?.node]?.inputs?.[spec?.video_width?.field]);
    const height = Number(workflow?.[spec?.video_height?.node]?.inputs?.[spec?.video_height?.field]);
    const frames = Number(workflow?.[spec?.video_length?.node]?.inputs?.[spec?.video_length?.field]);
    const aligned =
      width > 0 && height > 0 && width % 32 === 0 && height % 32 === 0 && width <= 1024 && height <= 1024;
    if (!aligned) blockers.push(`S3b 生成画布无效：${width}×${height}（需 32 对齐且 ≤1024）`);
    if (!(frames >= 64 && frames <= 121)) blockers.push(`S3b 原生帧数无效：${frames}（需 64–121）`);
  }
  return { ok: blockers.length === 0, blockers };
}

export async function buildInjectionPreview(name, params = {}, { step = "S3a", shot = {} } = {}) {
  const workflow = await loadWorkflowByName(name);
  const meta = await loadWorkflowMeta(name);
  const materialized = materializeBoundWorkflow(workflow, meta, params);
  const validation = validateMaterializedWorkflow(materialized, meta, {
    shot,
    step,
    sourceImage: params.source_image || "",
  });
  return {
    workflowName: name,
    meta,
    changes: materialized.changes,
    workflow: materialized.workflow,
    validation,
  };
}

function metaFromParameterization(name, workflow, bindings) {
  const inputs = {};
  for (const [nodeId, node] of Object.entries(workflow)) {
    for (const [field, value] of Object.entries(node.inputs || {})) {
      if (typeof value !== "string") continue;
      const match = value.match(/^@@([A-Za-z0-9_]+)@@$/);
      if (!match) continue;
      const key = match[1];
      let type = "string";
      if (/^(seed|steps|batch_size|width|height|length|fps|multiplier|index)$/i.test(key)) type = "int";
      else if (/^(cfg|denoise|scale|factor|strength|blend)/i.test(key)) type = "float";
      else if (/^(enable|use)_/i.test(key)) type = "boolean";
      else if (IMAGE_INPUT_CLASSES.has(node.class_type)) type = "image";
      inputs[key] = {
        node: nodeId,
        field,
        type,
        ...(type === "int" || type === "float" ? { default: 0 } : {}),
        note: "参数化建议，请审核后改为可执行默认值。",
      };
    }
  }
  return {
    id: path.basename(name, ".json").toLowerCase().replace(/[^a-z0-9_-]+/gi, "-"),
    name: path.basename(name, ".json"),
    category: inferCategory(workflow),
    description: "由导入向导生成的草稿能力卡；必须人工审核绑定后才能 approved。",
    prerequisites: [],
    inputs,
    prompt_bindings: bindings,
    outputs: /video/i.test(inferCategory(workflow)) ? ["video", "image"] : ["image"],
    decision_rules: ["所有生产参数由 meta.inputs 显式 node + field 注入。"],
    status: "draft",
  };
}

function parameterizationSuggestion(workflow) {
  const next = clone(workflow);
  const changes = [];
  const bindings = {};
  const replace = (nodeId, field, key, reason) => {
    const node = next[nodeId];
    if (!node || !Object.hasOwn(node.inputs || {}, field)) return;
    const before = node.inputs[field];
    if (typeof before !== "string" || /^@@[A-Za-z0-9_]+@@$/.test(before.trim())) return;
    node.inputs[field] = `@@${key}@@`;
    changes.push({
      node: nodeId,
      title: node._meta?.title || node.class_type,
      field,
      before,
      after: node.inputs[field],
      key,
      reason,
    });
  };

  let positiveCount = 0;
  let negativeCount = 0;
  let imageCount = 0;
  for (const [nodeId, node] of Object.entries(next)) {
    const title = String(node._meta?.title || "").toLowerCase();
    if (["PrimitiveString", "PrimitiveStringMultiline"].includes(node.class_type)) {
      if (/negative|负向|负面/.test(title)) {
        negativeCount += 1;
        const key = negativeCount > 1 ? `negative_${negativeCount}` : "negative";
        replace(nodeId, "value", key, "检测到负向文本节点");
        if (!bindings.negative) bindings.negative = { node: nodeId, field: "value" };
      } else if (/motion|运镜|动作|视频提示/.test(title)) {
        const key = "prompt_motion";
        replace(nodeId, "value", key, "检测到视频运动提示词");
        if (!bindings.motion) bindings.motion = { node: nodeId, field: "value" };
      } else {
        positiveCount += 1;
        const key = positiveCount > 1 ? `prompt_${positiveCount}` : "prompt";
        replace(nodeId, "value", key, "检测到文本提示词");
        if (!bindings.positive) bindings.positive = { node: nodeId, field: "value" };
      }
    }
    if (node.class_type === "CLIPTextEncode") {
      if (/negative|负向|负面/.test(title)) {
        negativeCount += 1;
        const key = negativeCount > 1 ? `negative_${negativeCount}` : "negative";
        replace(nodeId, "text", key, "检测到 CLIP 负向文本");
        if (!bindings.negative) bindings.negative = { node: nodeId, field: "text" };
      } else {
        positiveCount += 1;
        const key = positiveCount > 1 ? `prompt_${positiveCount}` : "prompt";
        replace(nodeId, "text", key, "检测到 CLIP 文本");
        if (!bindings.positive) bindings.positive = { node: nodeId, field: "text" };
      }
    }
    if (IMAGE_INPUT_CLASSES.has(node.class_type)) {
      imageCount += 1;
      const key = imageCount === 1 ? "source_image" : `reference_${imageCount - 1}`;
      replace(nodeId, "image", key, "检测到硬编码图片引用");
    }
    if (node.class_type === "KSampler") replace(nodeId, "seed", "seed", "种子必须参数化");
    if (node.class_type === "RandomNoise") replace(nodeId, "noise_seed", "seed", "种子必须参数化");
    if (node.class_type === "PrimitiveInt") {
      if (/width|宽度/.test(title)) replace(nodeId, "value", "width", "宽度参数");
      else if (/height|高度/.test(title)) replace(nodeId, "value", "height", "高度参数");
      else if (/length|frame|帧数/.test(title)) replace(nodeId, "value", "length", "帧数参数");
      else if (/seed|种子/.test(title)) replace(nodeId, "value", "seed", "种子参数");
    }
    if (node.class_type === "EmptyLatentImage" || node.class_type === "EmptySD3LatentImage") {
      replace(nodeId, "width", "width", "画布宽度");
      replace(nodeId, "height", "height", "画布高度");
      replace(nodeId, "batch_size", "batch_size", "候选批量");
    }
    if (node.class_type === "SaveImage") {
      replace(nodeId, "filename_prefix", /poster|海报/.test(title) ? "poster_prefix" : "filename_prefix", "输出前缀");
    }
    if (node.class_type === "SaveVideo") replace(nodeId, "filename_prefix", "video_prefix", "视频输出前缀");
  }
  return { workflow: next, changes, bindings };
}

export async function importWorkflow({ fileName, content }) {
  const name = safeWorkflowName(fileName);
  const target = path.join(PATHS.workflows, name);
  if (await fs.stat(target).catch(() => null)) throw new Error(`工作流已存在：${name}`);
  const parsed = typeof content === "string" ? JSON.parse(content) : content;
  let workflow = parsed;
  let sourceFormat = "api";
  if (isEditorWorkflow(parsed)) {
    workflow = convertEditorToApi(parsed);
    sourceFormat = "editor";
  } else if (!isApiWorkflow(parsed)) {
    throw new Error("不是 ComfyUI API 或 Editor 工作流");
  }
  const meta = draftMetaFor(name, workflow);
  const audit = auditStaticWorkflow(workflow, { meta, requireApproved: true });
  await atomicWriteText(target, `${JSON.stringify(workflow, null, 2)}\n`);
  await atomicWriteText(
    path.join(PATHS.workflows, `${path.basename(name, ".json")}.meta.json`),
    `${JSON.stringify(meta, null, 2)}\n`,
  );
  return {
    file: name,
    sourceFormat,
    converted: sourceFormat === "editor",
    audit,
    suggestions: parameterizationSuggestion(workflow),
  };
}

async function atomicWriteText(filePath, text) {
  const temp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(temp, text, "utf8");
  await fs.rename(temp, filePath);
}

export async function parameterizeWorkflow(name, targetName = "") {
  const source = safeWorkflowName(name);
  const workflow = await loadWorkflowByName(source);
  const suggestion = parameterizationSuggestion(workflow);
  const base = targetName
    ? safeWorkflowName(targetName)
    : `${path.basename(source, ".json")}_parameterized.json`;
  const target = path.join(PATHS.workflows, base);
  if (await fs.stat(target).catch(() => null)) throw new Error(`参数化副本已存在：${base}`);
  const meta = metaFromParameterization(base, suggestion.workflow, suggestion.bindings);
  await atomicWriteText(target, `${JSON.stringify(suggestion.workflow, null, 2)}\n`);
  await atomicWriteText(
    path.join(PATHS.workflows, `${path.basename(base, ".json")}.meta.json`),
    `${JSON.stringify(meta, null, 2)}\n`,
  );
  const audit = auditStaticWorkflow(suggestion.workflow, { meta, requireApproved: false });
  return { file: base, meta, changes: suggestion.changes, audit };
}

export async function saveWorkflowMeta(name, meta) {
  const workflowName = safeWorkflowName(name);
  const target = path.join(PATHS.workflows, `${path.basename(workflowName, ".json")}.meta.json`);
  const normalized = {
    ...meta,
    status: "draft",
  };
  await atomicWriteText(target, `${JSON.stringify(normalized, null, 2)}\n`);
  return normalized;
}

export async function approveWorkflow(name) {
  const workflowName = safeWorkflowName(name);
  const workflow = await loadWorkflowByName(workflowName);
  const meta = await loadWorkflowMeta(workflowName);
  if (!meta) throw new Error("缺少 meta 能力卡");
  const candidate = { ...meta, status: "approved" };
  const audit = auditStaticWorkflow(workflow, { meta: candidate, requireApproved: true });
  if (!audit.ok) throw new Error(`无法 approved：${audit.blockers.join("；")}`);
  await atomicWriteText(
    path.join(PATHS.workflows, `${path.basename(workflowName, ".json")}.meta.json`),
    `${JSON.stringify(candidate, null, 2)}\n`,
  );
  return { meta: candidate, audit };
}
