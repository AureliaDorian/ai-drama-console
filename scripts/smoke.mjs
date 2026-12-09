#!/usr/bin/env node
// 冒烟测试：不依赖 ComfyUI，启动本地控制台，走一遍项目/镜头 API。
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.SMOKE_PORT || 18999);
const BASE = "http://127.0.0.1:" + PORT;
const PROJECT = "smoke-test-tmp";
const projectsDir = path.join(root, "projects");
const activeFile = path.join(projectsDir, "active-project.json");

async function request(pathname, options = {}) {
  const response = await fetch(BASE + pathname, {
    ...options,
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const text = await response.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: response.status, data };
}

function assert(condition, message) {
  if (!condition) throw new Error("断言失败：" + message);
  console.log("ok   " + message);
}

async function waitForServer(child) {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error("控制台进程提前退出：" + child.exitCode);
    try {
      const res = await fetch(BASE + "/api/health");
      if (res.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("等待控制台启动超时");
}

const previousActive = await fs.readFile(activeFile, "utf8").catch(() => null);
const child = spawn(process.execPath, [path.join(root, "console", "server.mjs")], {
  cwd: root,
  env: { ...process.env, PORT: String(PORT), OPEN_BROWSER: "0" },
  stdio: ["ignore", "pipe", "pipe"],
});
let serverLog = "";
child.stdout.on("data", (chunk) => { serverLog += chunk; });
child.stderr.on("data", (chunk) => { serverLog += chunk; });

let failed = false;
try {
  await waitForServer(child);

  const health = await request("/api/health");
  assert(health.status === 200, "/api/health 返回 200");

  const state = await request("/api/state");
  assert(state.status === 200 && "steps" in state.data, "/api/state 返回步骤状态");

  await request("/api/projects", { method: "POST", body: { name: PROJECT } });
  const list = await request("/api/projects");
  assert(list.status === 200 && (list.data.projects || []).some((p) => p.name === PROJECT), "项目已创建");

  const switched = await request("/api/projects/switch", { method: "POST", body: { name: PROJECT } });
  assert(switched.status === 200, "切换项目成功");

  const shot = {
    id: "S01-01",
    scene: "第1场",
    framing: "中近景",
    duration: 4,
    prompt: "【主体】示例镜头\n【动作】示例动作\n【环境】示例环境\n【镜头】示例镜头语言",
    negative: "文字, 水印",
    promptEn: "sample image prompt, cinematic still, no text",
    promptMotion: "slow push in, four seconds, no cut",
  };
  // S2 会把镜头写入 shots.json；这里直接落盘模拟 S2 产出，再验证 API 读写。
  await fs.writeFile(
    path.join(projectsDir, PROJECT, "02_提示词包", "shots.json"),
    JSON.stringify({ project: PROJECT, shots: [shot] }, null, 2),
  );
  const shots = await request("/api/shots");
  assert(shots.status === 200 && shots.data.shots?.length === 1, "读取镜头提示词");

  const saved = await request("/api/shots/S01-01", { method: "PUT", body: { duration: 6 } });
  assert(saved.status === 200 && saved.data.shot?.duration === 6, "更新单个镜头提示词");

  const bad = await request("/api/media?path=../../etc/passwd");
  assert(bad.status === 400, "拒绝项目外的媒体路径");

  const cross = await request("/api/media?path=..%2F..%2Fwindows%2Fwin.ini");
  assert(cross.status === 400, "拒绝编码后的路径穿越");
} catch (error) {
  failed = true;
  console.error("\n[SMOKE FAILED] " + error.message);
  if (serverLog) console.error("--- server log ---\n" + serverLog.slice(-3000));
} finally {
  child.kill("SIGTERM");
  await new Promise((resolve) => setTimeout(resolve, 300));
  await fs.rm(path.join(projectsDir, PROJECT), { recursive: true, force: true }).catch(() => {});
  if (previousActive === null) await fs.rm(activeFile, { force: true }).catch(() => {});
  else await fs.writeFile(activeFile, previousActive).catch(() => {});
}

console.log(failed ? "\nsmoke failed" : "\nsmoke passed");
process.exit(failed ? 1 : 0);
