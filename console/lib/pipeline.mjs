import fs from "node:fs/promises";
import path from "node:path";
import {
  PATHS,
  COMFY,
  readText,
  atomicWrite,
  ensureDir,
  loadActiveModel,
  safeFilename,
} from "./config.mjs";
import {
  appendStepLog,
  getState,
  startStep,
  finishStep,
  setTask,
} from "./state.mjs";
import { callJsonLLM } from "./llm.mjs";
import { generateShots, generateVideos } from "./comfy.mjs";
import {
  loadWorkflowByName,
  loadWorkflowMeta,
  listWorkflows,
} from "./workflows.mjs";
import {
  materialShotDir,
  atomicWriteFile,
  atomicWriteJson,
  appendManifest,
  relativeToProject,
  requireActiveProjectName,
  listProjectMedia,
} from "./archive.mjs";
import { projectPath, readProjectShots } from "./projects.mjs";
import { probeVideo } from "./media.mjs";
import {
  beginStepControl,
  endStepControl,
  getAbortSignal,
  isPauseRequested,
  requireNotPaused,
  markItemCompleted,
  PauseSignal,
} from "./control.mjs";
import { transcodeCompatibleVideo, extractPoster } from "./media.mjs";
import { generateEditingPrompt } from "./editorial.mjs";

const NEGATIVE_BASELINE = [
  "多余手指",
  "面部扭曲",
  "五官漂移",
  "字幕",
  "水印",
  "logo",
  "过曝",
  "塑料质感",
  "卡通化",
  "双人重复",
];

const now = () => new Date().toLocaleString("zh-CN", { hour12: false });

export const INPUT_TYPES = ["故事大纲", "剧本", "小说原文", "自由文本（其他）"];

function logger(step) {
  return (level, message) => appendStepLog(step, level, message);
}

function statusHeader(title) {
  return `# ${title}\n\n状态：待验收\n\n> 由 AI 短剧总控制台自动生成于 ${now()}\n\n`;
}

function cleanMarkdown(value) {
  return String(value ?? "").trim();
}

function parseShotBlocks(markdown) {
  const shots = [];
  const regex = /(?:^|\n)#{2,4}\s*(S\d{2}-\d{2})\b([\s\S]*?)(?=\n#{2,4}\s*S\d{2}-\d{2}\b|$)/g;
  let match;
  while ((match = regex.exec(markdown))) {
    const body = match[2].trim();
    if (!body.includes("【主体】")) continue;
    shots.push({
      id: match[1],
      prompt: body.replace(/\n(?:负面提示词|seed)[\s\S]*$/i, "").trim(),
      promptEn: "",
      promptMotion: "",
      negative: NEGATIVE_BASELINE.join("，"),
    });
  }
  return shots;
}

function normalizeShots(rawShots, clueMarkdown = "", { requireComplete = true } = {}) {
  let shots = Array.isArray(rawShots) ? rawShots : [];
  if (!shots.length) shots = parseShotBlocks(clueMarkdown);
  if (!shots.length) throw new Error("S2 未返回可执行的 shots 数组，且镜头提示词中无法识别四段式镜头");
  if (shots.length > 20) throw new Error(`单次任务最多支持 20 镜，当前识别到 ${shots.length} 镜`);

  return shots.map((shot, index) => {
    const prompt = cleanMarkdown(shot.prompt || shot.提示词 || shot.text);
    const tags = ["【主体】", "【动作】", "【环境】", "【镜头】"];
    const missingTags = tags.filter((tag) => !prompt.includes(tag));
    if (missingTags.length) {
      throw new Error(`第 ${index + 1} 镜提示词缺少四段式标签：${missingTags.join("、")}`);
    }
    const proposedId = cleanMarkdown(shot.id || shot.镜号);
    const id = /^S\d{2}-\d{2}$/.test(proposedId)
      ? proposedId
      : `S01-${String(index + 1).padStart(2, "0")}`;
    const negative = cleanMarkdown(shot.negative || shot.负面提示词);
    const negativeParts = String(negative || "")
      .split(/[，,]/)
      .map((item) => item.trim())
      .filter(Boolean);
    const normalized = {
      id,
      prompt,
      promptEn: cleanMarkdown(shot.prompt_en || shot.promptEn || shot.英文提示词),
      promptMotion: cleanMarkdown(shot.prompt_motion || shot.promptMotion || shot.motion || ""),
      negative: [...new Set([...negativeParts, ...NEGATIVE_BASELINE])].join("，"),
      seed: Number.isFinite(Number(shot.seed)) ? Number(shot.seed) : null,
      duration: Number(shot.duration || shot.时长 || 0) || null,
      scene: cleanMarkdown(shot.scene || shot.场景),
      framing: cleanMarkdown(shot.framing || shot.景别),
    };
    const missing = [
      ["scene", "scene"],
      ["framing", "framing"],
      ["duration", "duration"],
      ["promptEn", "promptEn"],
      ["promptMotion", "promptMotion"],
      ["negative", "negative"],
    ].filter(([field]) => !normalized[field]);
    if (requireComplete && missing.length) {
      throw new Error(`${id} 缺少必填字段：${missing.map(([, label]) => label).join("、")}`);
    }
    return normalized;
  });
}

function renderShotMarkdown(title, intro, shots) {
  const blocks = shots
    .map(
      (shot) =>
        `## ${shot.id}\n\n${shot.prompt}\n\n**英文生图提示词**：${shot.promptEn || "缺失"}\n\n**视频运动提示词**：${shot.promptMotion || "缺失"}\n\n**负面提示词**：${shot.negative}\n\n**Seed 策略**：${
          shot.seed || "运行时生成"
        }；时长 ${shot.duration || 15} 秒；先 512×896 ×4 横比，再生成 1080×1920 验收图与图生视频。\n\n`,
    )
    .join("");
  return `${statusHeader(title)}${intro}\n\n${blocks}`;
}

async function runS0() {
  const state = getState();
  const projectName = await requireActiveProjectName();
  const input = state.sourceInput || { type: "自由文本（其他）", text: state.task };
  if (!input.text) throw new Error("原始输入为空，请先粘贴或上传内容");
  const header = [
    "# 原始输入",
    "",
    `类型：${input.type}`,
    `保存时间：${now()}`,
    `来源：${input.source || "console"}`,
    `文件名：${input.filename || "手动粘贴"}`,
    "",
  ].join("\n");
  const scriptDir = projectPath(projectName, "01_剧本分镜");
  await ensureDir(scriptDir);
  await atomicWrite(path.join(scriptDir, "原始输入.md"), `${header}${input.text}\n`);
  appendStepLog("S0", "success", `原始输入已存档：${input.text.length} 字`);
  return {
    taskCharacters: input.text.length,
    type: input.type,
    summary: summarizeInput(input.text, input.type),
  };
}

function summarizeInput(text, type) {
  const characters = String(text || "").length;
  const lines = String(text || "").split(/\r?\n/).filter((line) => line.trim()).length;
  return { characters, lines, type };
}

async function runS1() {
  const state = getState();
  const projectName = await requireActiveProjectName();
  const log = logger("S1");
  const input = state.sourceInput || { type: "自由文本（其他）", text: state.task };
  if (!input.text) throw new Error("请先保存原始输入（S0）");
  const role = await readText(PATHS.kimiRole);
  const provider = await loadActiveModel();
  const guidance = buildInputGuidance(input.type);
  const requirements = state.requirements || {};
  const { json, usage } = await callJsonLLM({
    provider,
    system: `${role}\n\n${guidance}`,
    user: buildS1UserPrompt(input, requirements),
    temperature: 0.75,
    maxTokens: 16000,
    log,
    signal: getAbortSignal(),
  });
  const script = cleanMarkdown(json.ju_ben || json.剧本 || json.script);
  const storyboard = cleanMarkdown(json.fen_jing || json.分镜表 || json.storyboard);
  if (!script || !storyboard) {
    throw new Error("模型响应缺少 ju_ben 或 fen_jing；未覆盖旧文件");
  }
  log("success", `剧本 ${script.length} 字、分镜表 ${storyboard.length} 字已生成，等待确认落盘`);
  return {
    draft: { task: state.task, script, storyboard },
    usage,
  };
}

function buildInputGuidance(type) {
  const common = "你必须保持 JSON 契约不变：ju_ben（剧本 Markdown）、fen_jing（分镜表 Markdown，含角色/场景锚点表）。";
  const rules = {
    "故事大纲": "输入是抽象大纲。请扩写为第 1 集完整剧本（场次头+动作+对白+情绪+钩子），并生成九字段分镜与双锚点表。",
    "剧本": "输入已经是剧本。保留原对白与情节，不得擅自改写台词；补全场次头、情绪、钩子，并拆分镜头生成九字段分镜。",
    "小说原文": "输入是小说原文。提取可拍摄场景（一般取第 1 章），剧本化后生成分镜，并在 ju_ben 开头简述删改取舍。",
    "自由文本（其他）": "先判断输入更像大纲、剧本还是小说，再按对应策略处理，并把判断结果写入 ju_ben 开头。",
  };
  return `## 输入类型处理指引\n当前输入类型：${type}。${rules[type] || rules["自由文本（其他）"]} ${common}`;
}

function buildS1UserPrompt(input, requirements) {
  const parts = [];
  parts.push(`## 输入类型\n${input.type}`);
  parts.push(`## 制作要求\n- 本次范围：${requirements.scope || "第 1 集"}\n- 集数：${requirements.episodes || "40–60 集"}\n- 单集时长：${requirements.episodeLength || "60–90 秒"}\n- 画幅：${requirements.aspect || "1080×1920"}\n- 题材：${requirements.genre || "未指定"}\n- 风格：${requirements.style || "写实摄影 · 中国大学校园"}\n- 主要角色数上限：${requirements.maxCharacters ?? 4}\n- 主场景数上限：${requirements.maxScenes ?? 3}`);
  parts.push(`## 原始输入\n${input.text}`);
  parts.push("请按输入类型处理指引输出标准 JSON。");
  return parts.join("\n\n");
}

async function currentProjectName() {
  return requireActiveProjectName();
}

async function readCheckpoint(checkpointPath) {
  if (!checkpointPath) return null;
  try {
    return JSON.parse(await readText(checkpointPath));
  } catch {
    return null;
  }
}

function buildS2System(role, references) {
  return `${role}

## 总控制台覆盖指令
你不再通过 DSH 队友接收消息。现在由本地总控制台直接调用 Moonshot API。输入是 Kimi 已完成的剧本与分镜全文。你必须只输出一个 JSON 对象，字段如下：
{
  "角色卡": "Markdown 全文",
  "场景板": "Markdown 全文",
  "镜头提示词": "Markdown 全文",
  "codex任务单": "Markdown 全文",
  "完成报告": "Markdown 全文",
  "shots": [
    {
      "id": "S01-01",
      "prompt": "【主体】……【动作】……【环境】……【镜头】……",
      "prompt_en": "Complete English generation prompt for Flux, faithful to the Chinese prompt",
      "prompt_motion": "Required English motion/camera description for image-to-video",
      "negative": "负面词",
      "seed": 123456,
      "duration": 15,
      "scene": "S01",
      "framing": "全景/中近景/特写"
    }
  ],
  "risks": ["风险点"]
}

硬性约束：
1. shots 必须覆盖分镜表中的全部镜头；prompt 必须完整包含【主体】【动作】【环境】【镜头】四个中文标签；prompt_en 必须是忠实表达同一镜头的完整英文提示词，供 Flux 执行。
2. 角色锚点逐字复用分镜表；服装编号贯穿。
3. 动作只描述一个核心动作，不写抽象情绪；每镜 duration 固定写 15 秒；中近景与特写约 70%；对话正反打。
4. 负面提示词至少包含：${NEGATIVE_BASELINE.join("、")}。
5. 不得引用未安装的 IP-Adapter、ControlNet 节点；一致性本期靠文字锚点、固定构图和固定 seed 策略。若需要缺失节点，只能写进风险点。
6. 输出目标是单张竖屏剧照，不是视频。不要承诺对白口型或镜头运动本身。
7. prompt_motion 不得为空，必须用英文描述本镜主体的单一时序动作、镜头运动、起止构图和节奏，供 MiniMax 图生视频执行；不得复制模板文案。
7. 视觉风格必须写实摄影（photorealistic）、中国大学校园、真实人物；不得出现动漫、卡通、插画、3D 渲染、油画、素描、CGI、塑料肤质等风格。
8. 负面提示词必须包含英文排除项：anime, cartoon, illustration, 3d render, painting, sketch, cgi, plastic skin；角色编号 C01–C04 与场景编号 S01 写入正文。

本机事实：
- ComfyUI 0.42.1，RTX 4070 12GB，Flux FP8 checkpoint=flux1-dev-fp8.safetensors。
- 低分辨率 512×896 一次 4 张横比，验收图 1080×1920。
- 自定义节点：未安装 IP-Adapter / ControlNet。
- 参考图目录文件：${references.length ? references.join("、") : "空"}
`;
}

async function runS2() {
  const log = logger("S2");
  const projectName = await requireActiveProjectName();
  const scriptDir = projectPath(projectName, "01_剧本分镜");
  const referenceDir = projectPath(projectName, "06_参考图");
  const [script, storyboard, role, refEntries] = await Promise.all([
    readText(path.join(scriptDir, "剧本.md")).catch(() => ""),
    readText(path.join(scriptDir, "分镜表.md")).catch(() => ""),
    readText(PATHS.promptRole),
    fs.readdir(referenceDir, { withFileTypes: true }).catch(() => []),
  ]);
  if (!script || !storyboard) throw new Error("缺少 01_剧本分镜 下的剧本或分镜表，请先执行 S1");
  const references = refEntries
    .filter((entry) => entry.isFile() && /\.(png|jpe?g|webp)$/i.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));

  const provider = await loadActiveModel();
  const { json, usage } = await callJsonLLM({
    provider,
    system: buildS2System(role, references),
    user: `## 剧本\n${script}\n\n## 分镜表\n${storyboard}\n\n请按角色卡规范生成完整提示词包。`,
    temperature: 0.35,
    maxTokens: 20000,
    log,
    signal: getAbortSignal(),
  });

  const shots = normalizeShots(
    json.shots || json.Shots,
    cleanMarkdown(json.镜头提示词 || json.shot_prompts),
    { requireComplete: true },
  );
  const roleCards = cleanMarkdown(json.角色卡 || json.character_cards);
  const scenes = cleanMarkdown(json.场景板 || json.scene_boards);
  const shotMarkdown = cleanMarkdown(json.镜头提示词 || json.shot_prompts);
  const codexTask = cleanMarkdown(json.codex任务单 || json.codex_task);
  const completion = cleanMarkdown(json.完成报告 || json.report);
  const risks = Array.isArray(json.risks) ? json.risks : [];

  if (!roleCards || !scenes) throw new Error("S2 响应缺少角色卡或场景板；未覆盖旧文件");
  const selectedWorkflow = await chooseWorkflowByCategory("image", "s3aWorkflow").catch(() => null);
  const workflow = selectedWorkflow?.workflow || {};
  const codexFallback = `# 执行任务单\n\n状态：待验收\n\nS3 由总控制台直接驱动 ComfyUI API。\n\n- 镜头数：${shots.length}\n- S3a：512×896 ×4 候选，再生成 1080×1920 验收图\n- S3b：720×1280，15 秒，图生视频\n- S3a 工作流：${selectedWorkflow?.name || "未选择"}\n- S3b 提示词字段：promptMotion（每镜必填）\n`;
  const report = `${statusHeader("S2 提示词包完成报告")}## 产出

- 角色卡.md
- 场景板.md
- 镜头提示词.md
- workflow_api.json
- codex任务单.md
- _完成报告.md

## 关键事实

- 镜头数：${shots.length}
- 工作流：${selectedWorkflow?.name || "待选择 approved 工作流"}
- 一致性策略：角色文字锚点逐字复用 + 固定构图 + seed 策略
- 缺失节点：IP-Adapter / ControlNet 未安装，本期未引用

## 风险

${risks.length ? risks.map((risk) => `- ${risk}`).join("\n") : "- 角色一致性仍需逐镜人工抽查，自动化只能校验锚点、尺寸和提示词结构。"}
`;

  const shotMarkdownFinal = shotMarkdown.includes("【主体】")
    ? shotMarkdown
    : renderShotMarkdown("镜头提示词", "逐镜四段式提示词与负面基线。", shots).replace(statusHeader("镜头提示词"), "");
  log("success", `提示词包已生成：${shots.length} 镜，等待确认落盘`);
  return {
    draft: {
      roleCards,
      scenes,
      shotMarkdown: shotMarkdownFinal,
      codexTask: codexTask || codexFallback,
      completion: completion || report.replace(statusHeader("S2 提示词包完成报告"), ""),
      shots,
      workflow,
      risks,
    },
    usage,
  };
}

async function runS3(options = {}) {
  return runS3a(options);
}

async function chooseWorkflowByCategory(category, settingKey) {
  let settings = {};
  try {
    settings = JSON.parse(await readText(path.join(PATHS.state, "workflow-settings.json")));
  } catch {}
  if (!settings || !Object.keys(settings).length) {
    try {
      settings = JSON.parse(await readText(path.join(PATHS.config, "workflow-settings.json")));
    } catch {}
  }
  const setting = settings[settingKey] || (category === "image" ? settings.s3aWorkflow : null);
  const workflows = await listWorkflows();
  const candidates = workflows.filter((item) =>
    item.executable
    && item.meta?.category === category
    && item.meta?.status === "approved"
  );
  if (setting && setting !== "__default__") {
    const entry = candidates.find((item) => item.name === setting);
    if (!entry) {
      throw new Error(`工作流 ${setting} 未通过纯净体检或不是 approved ${category} 工作流`);
    }
    return {
      workflow: await loadWorkflowByName(entry.name),
      meta: await loadWorkflowMeta(entry.name),
      name: entry.name,
    };
  }
  const match = candidates[0];
  if (!match) throw new Error(`没有可用的 approved ${category} 工作流`);
  return {
    workflow: await loadWorkflowByName(match.name),
    meta: await loadWorkflowMeta(match.name),
    name: match.name,
  };
}

async function runS3a(options = {}) {
  const log = logger("S3a");
  const projectName = await requireActiveProjectName();
  let raw;
  try {
    raw = JSON.parse(await readText(projectPath(projectName, "02_提示词包", "shots.json")));
  } catch {
    throw new Error("缺少当前项目的 02_提示词包\\shots.json，请先执行并确认 S2");
  }
  let shots = normalizeShots(raw.shots, "", { requireComplete: false });
  const resumeCheckpoint = await readCheckpoint(options.resumeFromCheckpoint);
  if (resumeCheckpoint?.completedItems?.length) {
    const done = new Set(resumeCheckpoint.completedItems);
    shots = shots.filter((shot) => !done.has(shot.id));
  }
  if (Array.isArray(options.only) && options.only.length) {
    const wanted = new Set(options.only);
    shots = shots.filter((shot) => wanted.has(shot.id));
  }
  if (!shots.length) throw new Error("没有选中要生成的镜头");
  if (options.seedOverrides && typeof options.seedOverrides === "object") {
    shots = shots.map((shot) =>
      options.seedOverrides[shot.id]
        ? { ...shot, seed: Number(options.seedOverrides[shot.id]) }
        : shot,
    );
  }
  const missingEnglish = shots.filter((shot) => !shot.promptEn).map((shot) => shot.id);
  if (missingEnglish.length) {
    throw new Error(`以下镜头缺少 promptEn：${missingEnglish.join("、")}`);
  }
  const selected = await chooseWorkflowByCategory("image", "s3aWorkflow");
  log("info", `S3a 使用工作流：${selected.name}`);
  const results = await generateShots(shots, {
    log,
    workflowTemplate: selected.workflow,
    workflowMeta: selected.meta,
    projectName,
    workflowName: selected.name,
    outputDirForShot: (shotId) => materialShotDir(projectName, shotId),
  });
  const existingSelectionPath = projectPath(projectName, "04_素材", "selection.json");
  let existing = { keyframes: [] };
  try {
    existing = JSON.parse(await readText(existingSelectionPath));
  } catch {}
  const merged = new Map((existing.keyframes || []).map((item) => [item.id, item]));
  const keyframes = results.map((result) => ({
    id: result.id,
    seed: result.seed,
    keyframe: result.selected,
    prompt: result.prompt,
    promptEn: result.promptEn,
    promptMotion: result.promptMotion,
    durationSeconds: result.durationSeconds,
    framing: result.framing,
    candidates: result.lowFiles.map((file) => relativeToProject(projectName, file)),
  }));
  for (const item of keyframes) merged.set(item.id, item);
  await atomicWriteJson(existingSelectionPath, {
    project: projectName,
    updatedAt: new Date().toISOString(),
    keyframes: [...merged.values()],
  });
  await atomicWriteJson(projectPath(projectName, "04_素材", "generation-results.json"), {
    project: projectName,
    completedAt: new Date().toISOString(),
    workflow: selected.name,
    results,
  });
  return {
    shots: results.length,
    images: results.reduce(
      (sum, result) => sum + result.lowFiles.length + result.finalFiles.length,
      0,
    ),
    keyframes,
  };
}

async function runS3Video(step, options = {}, { enableVideoSr = false } = {}) {
  const log = logger(step);
  const projectName = await requireActiveProjectName();
  if (step === "S3c") {
    const media = await listProjectMedia(projectName);
    if (!media.drafts.length) {
      throw new Error("S3c 高清复渲需要先生成至少一条 S3b 基础草稿");
    }
  }
  let selection;
  try {
    selection = JSON.parse(
      await readText(projectPath(projectName, "04_素材", "selection.json")),
    );
  } catch {
    throw new Error("缺少当前项目的已选定关键帧，请先执行 S3a");
  }
  let keyframes = selection.keyframes || [];
  const resumeCheckpoint = await readCheckpoint(options.resumeFromCheckpoint);
  if (resumeCheckpoint?.completedItems?.length) {
    const done = new Set(resumeCheckpoint.completedItems);
    keyframes = keyframes.filter((item) => !done.has(item.id));
  }
  if (Array.isArray(options.only) && options.only.length) {
    const wanted = new Set(options.only);
    keyframes = keyframes.filter((item) => wanted.has(item.id));
  }
  if (!keyframes.length) throw new Error("没有已选定关键帧");
  const shots = normalizeShots(await readProjectShots(projectName), "", {
    requireComplete: false,
  });
  const shotMap = new Map(shots.map((shot) => [shot.id, shot]));
  const missingMotion = keyframes
    .filter((item) => !String(shotMap.get(item.id)?.promptMotion || item.promptMotion || "").trim())
    .map((item) => item.id);
  if (missingMotion.length) {
    throw new Error(`promptMotion 为空，${step} 已阻断：${missingMotion.join("、")}`);
  }
  const selected = await chooseWorkflowByCategory("video", "s3bWorkflow");
  log("info", `${step} 使用工作流：${selected.name}`);
  const items = [];
  for (const keyframe of keyframes) {
    const shot = shotMap.get(keyframe.id);
    if (!shot) throw new Error(`shots.json 中找不到镜头 ${keyframe.id}`);
    if (!keyframe.keyframe || path.isAbsolute(keyframe.keyframe)) {
      throw new Error(`${keyframe.id} 的关键帧必须是当前项目内相对路径`);
    }
    const sourcePath = projectPath(projectName, keyframe.keyframe);
    if (!(await fs.stat(sourcePath).catch(() => null))) {
      throw new Error(`${keyframe.id} 的关键帧文件不存在：${keyframe.keyframe}`);
    }
    items.push({
      shot: {
        ...shot,
        promptMotion: shot.promptMotion || keyframe.promptMotion,
      },
      sourcePath,
      keyframe: keyframe.keyframe,
      seed: Number(keyframe.seed) || shot.seed || Date.now() % 9_000_000_000,
    });
  }
  const results = await generateVideos(items, {
    log,
    workflowTemplate: selected.workflow,
    workflowMeta: selected.meta,
    projectName,
    workflowName: selected.name,
    enableVideoSr,
    stage: step,
  });
  await atomicWriteJson(projectPath(projectName, "05_草稿", `video-results-${step}.json`), {
    project: projectName,
    completedAt: new Date().toISOString(),
    workflow: selected.name,
    enableVideoSr,
    results,
  });
  log("success", `${step} 已完成 ${results.length} 段视频`);
  return { videos: results.length, enableVideoSr, results };
}

async function runS3b(options = {}) {
  return runS3Video("S3b", options, { enableVideoSr: false });
}

async function runS3c(options = {}) {
  return runS3Video("S3c", options, { enableVideoSr: true });
}

function pngSize(buffer) {
  if (!buffer || buffer.length < 24 || buffer.toString("ascii", 1, 4) !== "PNG") return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

async function runS4() {
  const log = logger("S4");
  const projectName = await requireActiveProjectName();
  const shots = normalizeShots(await readProjectShots(projectName), "", {
    requireComplete: false,
  });
  const media = await listProjectMedia(projectName);
  const materialMap = new Map(media.materials.map((item) => [item.shotId, item]));
  const draftMap = new Map(media.drafts.map((item) => [item.shotId, item]));
  const rows = [];
  let passed = 0;
  for (const shot of shots) {
    const material = materialMap.get(shot.id);
    const draft = draftMap.get(shot.id);
    const latestDraft = draft?.versions?.[0];
    const selectedPath = material?.selected?.path
      ? projectPath(projectName, material.selected.path)
      : "";
    const buffer = selectedPath
      ? await fs.readFile(selectedPath).catch(() => null)
      : null;
    const size = pngSize(buffer);
    const dimensionsOk = size?.width === COMFY.finalWidth && size?.height === COMFY.finalHeight;
    const candidatesOk = (material?.candidates?.length || 0) === COMFY.variants;
    const durationOk = Number(shot.duration) === 15;
    const structureOk = ["【主体】", "【动作】", "【环境】", "【镜头】"].every((tag) =>
      String(shot.prompt || "").includes(tag),
    );
    const englishPromptOk = Boolean(shot.promptEn);
    const motionPromptOk = Boolean(shot.promptMotion);
    const videoPath = latestDraft?.video?.path
      ? projectPath(projectName, latestDraft.video.path)
      : "";
    const videoProbe = videoPath
      ? await probeVideo(videoPath).catch((error) => ({ ok: false, error: error.message }))
      : { ok: false, error: "尚未生成视频" };
    const ok =
      dimensionsOk
      && candidatesOk
      && durationOk
      && structureOk
      && englishPromptOk
      && motionPromptOk
      && videoProbe.ok;
    if (ok) passed += 1;
    rows.push({
      id: shot.id,
      seed: material?.meta?.seed || null,
      size,
      dimensionsOk,
      candidatesOk,
      durationOk,
      structureOk,
      englishPromptOk,
      motionPromptOk,
      videoProbe,
      ok,
      material: material?.selected?.path || "",
      video: latestDraft?.video?.path || "",
    });
  }
  const total = rows.length;
  const acceptance = {
    project: projectName,
    passed,
    total,
    rows,
    createdAt: new Date().toISOString(),
  };
  log("info", "开始分析剧本、分镜提示词、创作意图与最终视频，生成剪辑提示词");
  const state = getState();
  const editorial = await generateEditingPrompt(projectName, {
    shots,
    acceptance,
    sourceInput: state.sourceInput?.text || state.task || "",
    requirements: state.requirements || {},
    log,
  });
  log("success", `剪辑提示词已生成：${editorial.analysisSource}`);
  const content = `${statusHeader("S4 验收报告")}## 结论

- 自动检查：${passed}/${total} 镜通过素材、提示词和视频规格检查
- 连续 5 镜不换脸：${total < 5 ? "本次仅 " + total + " 镜，未达到 5 镜观察窗，需人工复核现有镜头" : "需对照原图人工抽查"}
- 结论：${passed === total ? "自动检查通过，待人工审美与角色一致性复核" : "存在自动检查未通过项，需返工"}

## 剪辑提示词

- 分析来源：${editorial.analysisSource}
- 剪辑提示词：[剪辑提示词.md](剪辑提示词.md)
- 结构化数据：[剪辑提示词.json](剪辑提示词.json)
- 已分析最终视频：${editorial.deliveryCount} 个
- 交付目录：${editorial.prompt.deliveryDirectory}

| 镜号 | Seed | 候选 | 关键帧 | 运动提示词 | 视频时长 | 视频编码 | 结论 |
|---|---:|---:|---|---|---:|---|---|
${rows
  .map(
    (row) =>
      `| ${row.id} | ${row.seed || "—"} | ${row.candidatesOk ? "4/4" : "缺失"} | ${
        row.dimensionsOk ? `${row.size.width}×${row.size.height}` : "需检查"
      } | ${row.motionPromptOk ? "有" : "缺失"} | ${
        row.videoProbe.duration ? `${row.videoProbe.duration.toFixed(2)}s` : "—"
      } | ${row.videoProbe.videoCodec || "—"} ${row.videoProbe.profile || ""} ${
        row.videoProbe.pixelFormat || ""
      } | ${row.ok ? "通过" : "需返工"} |`,
  )
  .join("\n")}

## 人工验收清单

- [${total >= 5 ? " " : "x"}] 连续 5 镜角色脸型、发型、疤痕、服装编号不漂移
- [ ] 1080×1920 成品构图成立，主体未被裁切
- [ ] 无多余手指、五官扭曲、双人重复、字幕、水印、logo
- [ ] 曝光不过亮，肤色与材质无塑料感
- [ ] 全景环境空镜、中近景、特写节奏符合分镜
- [ ] S3b 画面动作与 promptMotion 一致，不是模板残留内容
- [ ] 已选镜头按任务进入下一轮返工或交付

## 运行证据

- ComfyUI：${COMFY.baseUrl}
- 低分辨率横比：${COMFY.lowWidth}×${COMFY.lowHeight} ×${COMFY.variants}
- 最终画幅：${COMFY.finalWidth}×${COMFY.finalHeight}
- 视频目标：720×1280、约 15 秒、H.264 High 8-bit、AAC
`;
  const taskDir = projectPath(projectName, "03_任务单");
  const reportPath = path.join(taskDir, "验收报告.md");
  await atomicWrite(reportPath, content);
  await atomicWriteJson(path.join(taskDir, "验收报告.json"), {
    ...acceptance,
    editorialPrompt: {
      analysisSource: editorial.analysisSource,
      markdown: "03_任务单/剪辑提示词.md",
      json: "03_任务单/剪辑提示词.json",
      analyzedVideos: editorial.deliveryCount,
      deliveryDirectory: editorial.prompt.deliveryDirectory,
    },
  });
  log("success", `验收报告已写入：${passed}/${total} 镜通过自动检查`);
  return {
    passed,
    total,
    reportPath,
    editorialPrompt: {
      markdownPath: editorial.markdownPath,
      jsonPath: editorial.jsonPath,
      analysisSource: editorial.analysisSource,
      deliveryCount: editorial.deliveryCount,
    },
  };
}

async function runS5() {
  const log = logger("S5");
  const projectName = await requireActiveProjectName();
  const taskDir = projectPath(projectName, "03_任务单");
  const reportPath = path.join(taskDir, "验收报告.json");
  const editorialPath = path.join(taskDir, "剪辑提示词.json");
  const deliveryPath = projectPath(projectName, "成品", "交付清单.json");

  let report;
  let editorial;
  let delivery;
  try {
    report = JSON.parse(await readText(reportPath));
  } catch {
    throw new Error("S5 无法读取 S4 验收结果，请先执行 S4");
  }
  try {
    editorial = JSON.parse(await readText(editorialPath));
  } catch {
    throw new Error("S5 无法读取剪辑提示词，请重新执行 S4");
  }
  try {
    delivery = JSON.parse(await readText(deliveryPath));
  } catch {
    throw new Error("S5 无法读取成品交付清单，请先生成 成品\\交付清单.json");
  }
  if (!report.editorialPrompt) {
    throw new Error("S4 报告尚未包含剪辑提示词结果，请重新执行 S4");
  }
  const recommended = (delivery.records || []).filter((item) => item.kind === "高清");
  const context = {
    version: 1,
    project: projectName,
    createdAt: new Date().toISOString(),
    status: "ready_for_editor_handoff",
    acceptance: {
      passed: report.passed,
      total: report.total,
      reportMarkdown: "03_任务单/验收报告.md",
      reportJson: "03_任务单/验收报告.json",
    },
    editorialPrompt: {
      source: editorial.analysisSource,
      markdown: "03_任务单/剪辑提示词.md",
      json: "03_任务单/剪辑提示词.json",
      creativeIntent: editorial.brief?.creativeIntent || "",
      strategy: editorial.brief?.editStrategy || [],
      risks: editorial.brief?.risks || [],
    },
    delivery: {
      directory: projectPath(projectName, "成品"),
      videoCount: recommended.length,
      videos: recommended.map((item) => item.deliveryFile),
      manifest: "成品/交付清单.json",
    },
    nextDevelopment: [
      "创建剪辑工程师任务包",
      "上传/同步音乐与字幕",
      "回传剪辑版本与批注",
    ],
  };
  const contextPath = path.join(taskDir, "S5_交付上下文.json");
  await atomicWriteJson(contextPath, context);
  log("success", `S5 已读取 S4 与剪辑提示词，识别 ${recommended.length} 个最终视频`);
  return {
    contextPath,
    acceptance: context.acceptance,
    editorialSource: editorial.analysisSource,
    videoCount: recommended.length,
    status: context.status,
  };
}

async function commitS1(payload) {
  const log = logger("S1");
  const projectName = await requireActiveProjectName();
  const scriptDir = projectPath(projectName, "01_剧本分镜");
  const script = cleanMarkdown(payload.script);
  const storyboard = cleanMarkdown(payload.storyboard);
  const task = cleanMarkdown(payload.task);
  if (!task) throw new Error("任务单不能为空");
  if (!script || !storyboard) throw new Error("剧本和分镜表均不能为空");
  await ensureDir(scriptDir);
  await atomicWrite(path.join(scriptDir, "任务单.md"), `${statusHeader("任务单")}${task}\n`);
  await atomicWrite(path.join(scriptDir, "剧本.md"), `${statusHeader("剧本")}${script}\n`);
  await atomicWrite(path.join(scriptDir, "分镜表.md"), `${statusHeader("分镜表")}${storyboard}\n`);
  log("success", `剧本 ${script.length} 字、分镜表 ${storyboard.length} 字已落盘`);
  return { scriptCharacters: script.length, storyboardCharacters: storyboard.length };
}

async function commitS2(payload) {
  const log = logger("S2");
  const projectName = await requireActiveProjectName();
  const promptsDir = projectPath(projectName, "02_提示词包");
  const taskDir = projectPath(projectName, "03_任务单");
  const roleCards = cleanMarkdown(payload.roleCards);
  const scenes = cleanMarkdown(payload.scenes);
  const shotMarkdown = cleanMarkdown(payload.shotMarkdown);
  const codexTask = cleanMarkdown(payload.codexTask);
  const completion = cleanMarkdown(payload.completion);
  const workflow = payload.workflow && typeof payload.workflow === "object" ? payload.workflow : JSON.parse(payload.workflow || "{}");
  let shots = Array.isArray(payload.shots) ? payload.shots : [];
  if (!shots.length) shots = parseShotBlocks(shotMarkdown);
  shots = normalizeShots(shots, "", { requireComplete: true });
  if (!roleCards || !scenes) throw new Error("角色卡与场景板均不能为空");
  await ensureDir(promptsDir);
  const shotDocument = renderShotMarkdown(
    "镜头提示词",
    "中文四段式审阅版与英文执行版对照。",
    shots,
  );
  const files = {
    "角色卡.md": `${statusHeader("角色卡")}${roleCards}\n`,
    "场景板.md": `${statusHeader("场景板")}${scenes}\n`,
    "镜头提示词.md": shotDocument,
    "workflow_api.json": `${JSON.stringify(workflow, null, 2)}\n`,
    "codex任务单.md": `${statusHeader("Codex 执行任务单")}${codexTask}\n`,
    "_完成报告.md": `${statusHeader("S2 完成报告")}${completion}\n`,
    "shots.json": `${JSON.stringify({ project: projectName, updatedAt: new Date().toISOString(), shots }, null, 2)}\n`,
  };
  await Promise.all(
    Object.entries(files).map(([name, contents]) => atomicWrite(path.join(promptsDir, name), contents)),
  );
  await ensureDir(taskDir);
  await atomicWrite(path.join(taskDir, "codex任务单.md"), files["codex任务单.md"]);
  await atomicWrite(path.join(taskDir, "workflow_api.json"), files["workflow_api.json"]);
  log("success", `提示词包已落盘：${shots.length} 镜`);
  return { shots: shots.length };
}

const RUNNERS = { S0: runS0, S1: runS1, S2: runS2, S3: runS3, S3a: runS3a, S3b: runS3b, S3c: runS3c, S4: runS4, S5: runS5 };

export async function executeStep(step, options = {}) {
  if (!RUNNERS[step]) throw new Error(`不支持的步骤：${step}`);
  if (step === "S0" && typeof options.task === "string") await setTask(options.task);
  beginStepControl(step);
  await startStep(step);
  try {
    const result = await RUNNERS[step](options);
    if (isPauseRequested(step)) {
      await finishStep(step, "paused", `${step} 已在安全边界暂停`, result);
      return result;
    }
    if (step === "S1" || step === "S2") {
      await finishStep(step, "awaiting_confirmation", `${step} 已生成，请预览并确认落盘`, result);
    } else {
      await finishStep(step, "success", `${step} 执行成功`, result);
    }
    return result;
  } catch (error) {
    if (error instanceof PauseSignal || isPauseRequested(step)) {
      await finishStep(step, "paused", `${step} 已暂停`);
      return { paused: true };
    }
    await finishStep(step, "error", `${step} 失败：${error.message}`);
    throw error;
  } finally {
    endStepControl();
  }
}

export async function commitStep(step, payload) {
  if (step === "S1") {
    await startStep(step);
    try {
      const result = await commitS1(payload);
      await finishStep(step, "success", "S1 已落盘", result);
      return result;
    } catch (error) {
      await finishStep(step, "error", `S1 落盘失败：${error.message}`);
      throw error;
    }
  }
  if (step === "S2") {
    await startStep(step);
    try {
      const result = await commitS2(payload);
      await finishStep(step, "success", "S2 已落盘", result);
      return result;
    } catch (error) {
      await finishStep(step, "error", `S2 落盘失败：${error.message}`);
      throw error;
    }
  }
  throw new Error(`步骤 ${step} 不支持确认落盘`);
}
