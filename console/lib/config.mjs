import fs from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const CONSOLE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// 工作区根目录默认是 console/ 的上一级；可用 DRAMA_TEAM_ROOT 指向别处（测试或多工作区）。
export const TEAM_ROOT = path.resolve(process.env.DRAMA_TEAM_ROOT || path.join(CONSOLE_ROOT, ".."));

function readJsonSync(filePath) {
  try {
    return JSON.parse(fsSync.readFileSync(filePath, "utf8"));
  } catch {
    return {};
  }
}

function firstFilled(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null && String(value).trim() !== "") return value;
  }
  return "";
}

// config/local.json 是本机配置（不入库），用于覆盖 ComfyUI / ffmpeg / 端口等本机差异。
const LOCAL_SETTINGS = readJsonSync(path.join(TEAM_ROOT, "config", "local.json"));
const LOCAL_COMFY = LOCAL_SETTINGS.comfy || {};
const LOCAL_MEDIA = LOCAL_SETTINGS.media || {};

const APPDATA_DIR = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
const COMFY_BASE_URL = String(
  firstFilled(process.env.COMFY_URL, LOCAL_COMFY.baseUrl, "http://127.0.0.1:8188"),
).replace(/\/+$/, "");
const COMFY_WS_URL = String(
  firstFilled(process.env.COMFY_WS_URL, LOCAL_COMFY.wsUrl, `${COMFY_BASE_URL.replace(/^http/i, "ws")}/ws`),
);
const COMFY_DESKTOP_EXE = String(firstFilled(process.env.COMFY_DESKTOP_EXE, LOCAL_COMFY.desktopExe));


export const PATHS = Object.freeze({
  team: TEAM_ROOT,
  console: CONSOLE_ROOT,
  public: path.join(CONSOLE_ROOT, "public"),
  state: path.join(TEAM_ROOT, "console-state"),
  scripts: path.join(TEAM_ROOT, "scripts"),
  roles: path.join(TEAM_ROOT, "roles"),
  config: path.join(TEAM_ROOT, "config"),
  workflows: path.join(TEAM_ROOT, "workflows"),
  projects: path.join(TEAM_ROOT, "projects"),
  activeProjectFile: path.join(TEAM_ROOT, "projects", "active-project.json"),
  archivedProjects: path.join(TEAM_ROOT, "projects", "_archived"),
  comfyTemp: path.join(TEAM_ROOT, "comfy-temp"),
  comfyUser: path.join(TEAM_ROOT, "comfy-user"),
  envFile: process.env.DRAMA_ENV_FILE || path.join(TEAM_ROOT, "config", "kimi.env"),
  arkEnvFile: path.join(TEAM_ROOT, "config", "ark.env"),
  deepseekEnvFile: path.join(TEAM_ROOT, "config", "deepseek.env"),
  customEnvFile: path.join(TEAM_ROOT, "config", "custom.env"),
  localEnvFile: path.join(TEAM_ROOT, "config", "local.env"),
  modelSettingsFile: path.join(TEAM_ROOT, "config", "model-settings.json"),
  workflowSettingsFile: path.join(TEAM_ROOT, "config", "workflow-settings.json"),
  kimiRole: path.join(TEAM_ROOT, "roles", "Kimi-剧本分镜工程师.md"),
  promptRole: path.join(TEAM_ROOT, "roles", "prompt-engineer-创作提示工程师.md"),
});

export const COMFY = Object.freeze({
  baseUrl: COMFY_BASE_URL,
  wsUrl: COMFY_WS_URL,
  desktopExe: COMFY_DESKTOP_EXE,
  desktopWorkDir: String(
    firstFilled(
      process.env.COMFY_DESKTOP_WORKDIR,
      LOCAL_COMFY.desktopWorkDir,
      COMFY_DESKTOP_EXE ? path.dirname(COMFY_DESKTOP_EXE) : "",
    ),
  ),
  desktopSettings: String(
    firstFilled(LOCAL_COMFY.desktopSettings, path.join(APPDATA_DIR, "Comfy Desktop", "settings.json")),
  ),
  desktopInstallations: String(
    firstFilled(LOCAL_COMFY.desktopInstallations, path.join(APPDATA_DIR, "Comfy Desktop", "installations.json")),
  ),
  inputDir: String(firstFilled(process.env.COMFY_INPUT_DIR, LOCAL_COMFY.inputDir)),
  checkpoint: "flux1-dev-fp8.safetensors",
  lowWidth: 896,
  lowHeight: 512,
  finalWidth: 1920,
  finalHeight: 1080,
  variants: 4,
  maxAttempts: 4,
  video: Object.freeze({
    width: 1024,
    height: 576,
    fps: 24,
    durationSeconds: 15,
    frames: 90,
    rifeMultiplier: 4,
    outputFrames: 360,
    outputWidth: 1920,
    outputHeight: 1080,
  }),
});

// 媒体工具路径：优先 config/local.json 的 media.*，其次环境变量，最后回退到 PATH 中的 ffmpeg。
export const MEDIA = Object.freeze({
  ffmpegPath: String(firstFilled(process.env.FFMPEG_PATH, LOCAL_MEDIA.ffmpegPath)),
  ffprobePath: String(firstFilled(process.env.FFPROBE_PATH, LOCAL_MEDIA.ffprobePath)),
});

export function parseEnv(text) {
  const result = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) continue;
    let value = match[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    result[match[1]] = value;
  }
  return result;
}

export const PROVIDERS = Object.freeze({
  ark: {
    id: "ark",
    label: "豆包（火山方舟）",
    envFile: PATHS.arkEnvFile,
    defaultBaseUrl: "https://ark.cn-beijing.volces.com/api/v3",
    defaultModel: "doubao-seed-2-1-turbo-260628",
    needsKey: true,
  },
  deepseek: {
    id: "deepseek",
    label: "DeepSeek（验收剪辑分析）",
    envFile: PATHS.deepseekEnvFile,
    defaultBaseUrl: "https://api.deepseek.com/v1",
    defaultModel: "deepseek-chat",
    needsKey: true,
  },
  custom: {
    id: "custom",
    label: "自定义 OpenAI 兼容",
    envFile: PATHS.customEnvFile,
    defaultBaseUrl: "",
    defaultModel: "",
    needsKey: false,
  },
  local: {
    id: "local",
    label: "本地小模型（Ollama 等）",
    envFile: PATHS.localEnvFile,
    defaultBaseUrl: "http://127.0.0.1:11434/v1",
    defaultModel: "",
    needsKey: false,
  },
});

async function readJsonFile(filePath, fallback) {
  try {
    return JSON.parse(await fs.readFile(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

async function readEnvFile(filePath) {
  try {
    return parseEnv(await fs.readFile(filePath, "utf8"));
  } catch {
    return {};
  }
}

export function maskKey(key) {
  const value = String(key || "").trim();
  if (!value) return "";
  if (value.length <= 8) return "••••";
  return `${value.slice(0, 4)}••••${value.slice(-4)}`;
}

export async function getActiveProviderId() {
  const settings = await readJsonFile(PATHS.modelSettingsFile, {});
  return PROVIDERS[settings.activeProvider] ? settings.activeProvider : "ark";
}

export async function loadProviderConfig(providerId = null) {
  const id = PROVIDERS[providerId] ? providerId : await getActiveProviderId();
  const provider = PROVIDERS[id];
  const env = await readEnvFile(provider.envFile);
  const baseUrl = (env.ARK_BASE_URL || env.BASE_URL || provider.defaultBaseUrl || "").replace(/\/+$/, "");
  const model = env.ARK_MODEL || env.MODEL || provider.defaultModel || "";
  const apiKey = env.ARK_API_KEY || env.API_KEY || "";
  return { id, label: provider.label, baseUrl, model, apiKey, needsKey: provider.needsKey };
}

export async function loadActiveModel() {
  const id = await getActiveProviderId();
  return loadProviderConfig(id);
}

export async function saveProviderSettings(providerId, { baseUrl, model, apiKey, active }) {
  if (!PROVIDERS[providerId]) throw new Error(`未知 Provider：${providerId}`);
  const provider = PROVIDERS[providerId];
  const existing = await readEnvFile(provider.envFile);
  const keyValue = String(apiKey ?? "").trim()
    ? String(apiKey).trim()
    : (existing.ARK_API_KEY || existing.API_KEY || "");
  const envLines = [];
  const keyName = providerId === "ark" ? "ARK_API_KEY" : "API_KEY";
  if (keyValue) envLines.push(`${keyName}=${keyValue}`);
  if (String(baseUrl ?? "").trim()) {
    envLines.push(providerId === "ark" ? `ARK_BASE_URL=${String(baseUrl).trim()}` : `BASE_URL=${String(baseUrl).trim()}`);
  }
  if (String(model ?? "").trim()) {
    envLines.push(providerId === "ark" ? `ARK_MODEL=${String(model).trim()}` : `MODEL=${String(model).trim()}`);
  }
  await atomicWrite(provider.envFile, `${envLines.join("\n")}\n`);

  if (active) {
    await atomicWrite(PATHS.modelSettingsFile, `${JSON.stringify({ activeProvider: providerId }, null, 2)}\n`);
  }
  return loadProviderConfig(providerId);
}

export async function saveActiveProvider(providerId) {
  if (!PROVIDERS[providerId]) throw new Error(`未知 Provider：${providerId}`);
  await ensureDir(PATHS.config);
  await atomicWrite(PATHS.modelSettingsFile, `${JSON.stringify({ activeProvider: providerId }, null, 2)}\n`);
}

export async function loadSecrets() {
  const text = await fs.readFile(PATHS.envFile, "utf8");
  const env = parseEnv(text);
  if (!env.KIMI_API_KEY) throw new Error("config\\kimi.env 中缺少 KIMI_API_KEY");
  return {
    apiKey: env.KIMI_API_KEY,
    model: env.KIMI_MODEL || "kimi-k3.1-pro",
    baseUrl: (env.KIMI_BASE_URL || "https://api.moonshot.cn/v1").replace(/\/+$/, ""),
  };
}

export async function readText(filePath) {
  return fs.readFile(filePath, "utf8");
}

export async function ensureDir(dir) {
  await fs.mkdir(dir, { recursive: true });
}

export async function atomicWrite(filePath, contents) {
  await ensureDir(path.dirname(filePath));
  const temp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(temp, contents, "utf8");
  await fs.rename(temp, filePath);
}

export function redact(value, secret = "") {
  let text = String(value ?? "");
  if (secret) text = text.split(secret).join("[REDACTED]");
  return text
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]")
    .replace(/((?:api[_-]?key|authorization|token)\s*[:=]\s*)[^\s,;"']+/gi, "$1[REDACTED]")
    .replace(/sk-[A-Za-z0-9_-]{12,}/g, "sk-[REDACTED]");
}

export function safeFilename(value) {
  return path.basename(String(value)).replace(/[<>:"/\\|?*\x00-\x1f]/g, "_");
}
