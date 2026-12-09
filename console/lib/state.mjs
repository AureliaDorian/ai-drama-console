import fs from "node:fs/promises";
import path from "node:path";
import { PATHS, ensureDir, atomicWrite } from "./config.mjs";
import { readActiveProject, stateKeyForProject } from "./projects.mjs";

const STEP_IDS = ["S0", "S1", "S2", "S3", "S3a", "S3b", "S3c", "S4", "S5"];
const secrets = [];
let stateFile = null;
let currentProject = "";

export const DEFAULT_REQUIREMENTS = Object.freeze({
  scope: "第 1 集",
  episodes: "40–60 集",
  episodeLength: "60–90 秒",
  aspect: "1080×1920",
  genre: "",
  style: "写实摄影 · 中国大学校园",
  maxCharacters: 4,
  maxScenes: 3,
});

function freshStep(name) {
  return {
    name,
    status: "idle",
    message: "待命",
    startedAt: null,
    endedAt: null,
    logs: [],
    result: null,
  };
}

function initialState() {
  return {
    version: 2,
    projectName: currentProject || "",
    task: "",
    sourceInput: null,
    requirements: { ...DEFAULT_REQUIREMENTS },
    taskUpdatedAt: null,
    runningStep: null,
    pipelineRunning: false,
    updatedAt: new Date().toISOString(),
    steps: Object.fromEntries(STEP_IDS.map((id) => [id, freshStep(id)])),
  };
}

let state = initialState();
let saveQueue = Promise.resolve();

export function registerSecret(secret) {
  if (secret && !secrets.includes(secret)) secrets.push(secret);
}

export function scrub(text) {
  let value = String(text ?? "");
  for (const secret of secrets) value = value.split(secret).join("[REDACTED]");
  return value
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]")
    .replace(/((?:api[_-]?key|authorization|token)\s*[:=]\s*)[^\s,;"']+/gi, "$1[REDACTED]")
    .replace(/sk-[A-Za-z0-9_-]{12,}/g, "sk-[REDACTED]");
}

export async function initState() {
  await ensureDir(PATHS.state);
  const active = await readActiveProject();
  currentProject = active.active || "";
  stateFile = stateFileFor(currentProject);
  if (!stateFile) {
    state = initialState();
    state.steps = Object.fromEntries(STEP_IDS.map((id) => [id, freshStep(id)]));
    return;
  }
  try {
    const saved = JSON.parse(await fs.readFile(stateFile, "utf8"));
    state = { ...initialState(), ...saved };
    state.steps = { ...initialState().steps, ...(saved.steps || {}) };
    for (const id of STEP_IDS) {
      state.steps[id] = { ...freshStep(id), ...state.steps[id] };
      if (state.steps[id].status === "running") {
        state.steps[id].status = "error";
        state.steps[id].message = "上次运行因服务退出而中断，可重新执行";
        state.steps[id].endedAt = new Date().toISOString();
      }
    }
    if (!state.sourceInput && state.task) {
      state.sourceInput = {
        type: "自由文本（其他）",
        text: state.task,
        filename: "",
        source: "legacy",
        savedAt: state.taskUpdatedAt || new Date().toISOString(),
      };
    }
    state.requirements = { ...DEFAULT_REQUIREMENTS, ...(state.requirements || {}) };
    state.projectName = currentProject;
    state.runningStep = null;
    state.pipelineRunning = false;
  } catch {
    state = initialState();
    state.steps = Object.fromEntries(STEP_IDS.map((id) => [id, freshStep(id)]));
  }
  await persistState();
}

function stateFileFor(projectName) {
  if (!projectName) return null;
  return path.join(PATHS.state, "projects", `${stateKeyForProject(projectName)}.json`);
}

export async function activateProjectState(projectName) {
  if (stateFile) await persistState().catch(() => {});
  currentProject = String(projectName || "");
  stateFile = stateFileFor(currentProject);
  if (!stateFile) {
    state = initialState();
    state.steps = Object.fromEntries(STEP_IDS.map((id) => [id, freshStep(id)]));
    return getPublicState();
  }
  try {
    const saved = JSON.parse(await fs.readFile(stateFile, "utf8"));
    state = { ...initialState(), ...saved };
    state.steps = { ...initialState().steps, ...(saved.steps || {}) };
  } catch {
    state = initialState();
    state.steps = Object.fromEntries(STEP_IDS.map((id) => [id, freshStep(id)]));
  }
  for (const id of STEP_IDS) {
    state.steps[id] = { ...freshStep(id), ...state.steps[id] };
    if (state.steps[id].status === "running") {
      state.steps[id].status = "error";
      state.steps[id].message = "上次运行因服务退出而中断，可重新执行";
      state.steps[id].endedAt = new Date().toISOString();
    }
  }
  state.projectName = currentProject;
  state.runningStep = null;
  state.pipelineRunning = false;
  state.requirements = { ...DEFAULT_REQUIREMENTS, ...(state.requirements || {}) };
  await persistState();
  return getPublicState();
}

export function getCurrentProjectName() {
  return currentProject;
}

export function getState() {
  return state;
}

export function getPublicState() {
  return {
    ...state,
    steps: Object.fromEntries(
      Object.entries(state.steps).map(([id, step]) => [
        id,
        {
          ...step,
          logs: step.logs.map((entry) => ({ ...entry, message: scrub(entry.message) })),
          message: scrub(step.message),
        },
      ]),
    ),
  };
}

export async function persistState() {
  state.updatedAt = new Date().toISOString();
  if (!stateFile) return;
  const snapshot = JSON.stringify(state, null, 2);
  saveQueue = saveQueue.then(() => atomicWrite(stateFile, snapshot)).catch(() => {});
  return saveQueue;
}

export function isBusy() {
  return Boolean(state.runningStep || state.pipelineRunning);
}

export function setTask(task) {
  state.task = String(task ?? "").trim();
  state.sourceInput = {
    type: "自由文本（其他）",
    text: state.task,
    filename: "",
    source: "legacy",
    savedAt: new Date().toISOString(),
  };
  if (!state.requirements) state.requirements = { ...DEFAULT_REQUIREMENTS };
  state.taskUpdatedAt = new Date().toISOString();
  state.steps.S0.status = state.task ? "success" : "idle";
  state.steps.S0.message = state.task ? "任务单已保存，可以开始 S1" : "等待输入任务单";
  state.steps.S0.endedAt = state.task ? new Date().toISOString() : null;
  state.steps.S0.result = state.task ? { characters: state.task.length } : null;
  state.steps.S0.logs.push({
    at: new Date().toISOString(),
    level: "info",
    message: state.task ? `任务单已保存（${state.task.length} 字）` : "任务单已清空",
  });
  trimLogs("S0");
  return persistState();
}

export function setSourceInput(payload = {}) {
  const text = String(payload.text ?? "").trim();
  const type = String(payload.type || "自由文本（其他）").trim();
  const requirements = { ...DEFAULT_REQUIREMENTS, ...(payload.requirements || {}) };
  state.task = text;
  state.sourceInput = {
    type,
    text,
    filename: String(payload.filename || ""),
    source: String(payload.source || "console"),
    savedAt: new Date().toISOString(),
  };
  state.requirements = requirements;
  state.taskUpdatedAt = new Date().toISOString();
  state.steps.S0.status = text ? "success" : "idle";
  state.steps.S0.message = text ? `原始输入已保存（${type}，${text.length} 字）` : "等待输入原始内容";
  state.steps.S0.endedAt = text ? new Date().toISOString() : null;
  state.steps.S0.result = text ? { characters: text.length, type } : null;
  state.steps.S0.logs.push({
    at: new Date().toISOString(),
    level: "info",
    message: text ? `原始输入已保存：${type}（${text.length} 字）` : "原始输入已清空",
  });
  trimLogs("S0");
  return persistState();
}

export function startStep(id) {
  const step = state.steps[id];
  if (!step) throw new Error(`未知步骤：${id}`);
  step.status = "running";
  step.message = "正在执行";
  step.startedAt = new Date().toISOString();
  step.endedAt = null;
  step.result = null;
  step.logs = [];
  state.runningStep = id;
  appendStepLog(id, "info", `${id} 开始执行`);
  return persistState();
}

export function appendStepLog(id, level, message) {
  const step = state.steps[id];
  if (!step) return;
  step.logs.push({
    at: new Date().toISOString(),
    level: ["info", "warn", "error", "success", "debug"].includes(level) ? level : "info",
    message: scrub(message),
  });
  trimLogs(id);
  void persistState();
}

function trimLogs(id) {
  const logs = state.steps[id].logs;
  if (logs.length > 500) logs.splice(0, logs.length - 500);
}

export function finishStep(id, status, message, result = null) {
  const step = state.steps[id];
  step.status = status;
  step.message = scrub(message);
  step.endedAt = new Date().toISOString();
  step.result = result;
  appendStepLog(id, status === "success" ? "success" : "error", message);
  if (state.runningStep === id) state.runningStep = null;
  return persistState();
}

export function setPipelineRunning(value) {
  state.pipelineRunning = Boolean(value);
  return persistState();
}

export async function resetStatePreservingInput() {
  const task = state.task;
  const sourceInput = state.sourceInput;
  const requirements = state.requirements;
  state = initialState();
  state.task = task;
  state.sourceInput = sourceInput;
  state.requirements = requirements;
  state.taskUpdatedAt = new Date().toISOString();
  if (task) {
    state.steps.S0.status = "success";
    state.steps.S0.message = "原始输入已保留";
    state.steps.S0.endedAt = new Date().toISOString();
  }
  await persistState();
}

export function resumePausedStep(id) {
  const step = state.steps[id];
  if (!step) return false;
  if (step.status === "paused") {
    step.status = "idle";
    step.message = "已恢复，可继续执行";
    step.logs.push({
      at: new Date().toISOString(),
      level: "info",
      message: "暂停已解除",
    });
  }
  return true;
}
