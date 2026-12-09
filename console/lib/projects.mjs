import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { PATHS, ensureDir, atomicWrite } from "./config.mjs";

export const PROJECT_DIRECTORIES = Object.freeze([
  "01_剧本分镜",
  "02_提示词包",
  "03_任务单",
  "04_素材",
  "05_草稿",
  "06_参考图",
]);

export function safeProjectName(value) {
  const cleaned = String(value || "未命名项目")
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    .replace(/\s+/g, " ")
    .replace(/^\.+$/, "_")
    .trim()
    .slice(0, 60);
  return cleaned || "未命名项目";
}

export function stateKeyForProject(value) {
  const name = safeProjectName(value);
  return createHash("sha1").update(name, "utf8").digest("hex");
}

export function projectRoot(value) {
  const name = safeProjectName(value);
  const root = path.resolve(PATHS.projects, name);
  const base = path.resolve(PATHS.projects);
  if (!root.startsWith(base + path.sep) || path.basename(root).startsWith("_")) {
    throw new Error("非法项目名称");
  }
  return root;
}

export function isInside(root, candidate) {
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(candidate);
  return resolved === resolvedRoot || resolved.startsWith(resolvedRoot + path.sep);
}

export function projectPath(projectName, ...segments) {
  const root = projectRoot(projectName);
  const target = path.resolve(root, ...segments);
  if (!isInside(root, target) || target === root) {
    if (!segments.length) return target;
    throw new Error("路径超出当前项目");
  }
  return target;
}

async function readJson(filePath, fallback = null) {
  try {
    return JSON.parse(await fs.readFile(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

export async function writeProjectJson(projectName, relativePath, value) {
  const target = projectPath(projectName, relativePath);
  await atomicWrite(target, `${JSON.stringify(value, null, 2)}\n`);
}

export async function readActiveProject() {
  const pointer = await readJson(PATHS.activeProjectFile, { active: null });
  const name = safeProjectName(pointer?.active || pointer?.name || "");
  if (!pointer?.active && !pointer?.name) {
    return { active: null, name: "", project: null, readOnly: false };
  }
  const root = projectRoot(name);
  const info = await readJson(path.join(root, "project.json"), null);
  if (!info) return { active: null, name: "", project: null, readOnly: false };
  return {
    active: name,
    name,
    project: info,
    readOnly: ["terminated", "archived"].includes(String(info.status || "")),
  };
}

export async function listProjects() {
  await ensureDir(PATHS.projects);
  const entries = await fs.readdir(PATHS.projects, { withFileTypes: true });
  const projects = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith("_")) continue;
    const root = path.join(PATHS.projects, entry.name);
    const info = await readJson(path.join(root, "project.json"), {
      name: entry.name,
      status: "terminated",
      createdAt: null,
      updatedAt: null,
      migratedWithoutSchema: true,
    });
    let shotCount = 0;
    try {
      const shots = JSON.parse(await fs.readFile(path.join(root, "02_提示词包", "shots.json"), "utf8"));
      shotCount = Array.isArray(shots.shots) ? shots.shots.length : 0;
    } catch {}
    projects.push({
      name: safeProjectName(info.name || entry.name),
      status: String(info.status || "active"),
      readOnly: ["terminated", "archived"].includes(String(info.status || "")),
      createdAt: info.createdAt || null,
      updatedAt: info.updatedAt || null,
      shotCount,
      root,
    });
  }
  return projects.sort((a, b) => {
    if (a.readOnly !== b.readOnly) return a.readOnly ? 1 : -1;
    return String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""));
  });
}

export async function createProject(rawName) {
  const requested = String(rawName || "").trim();
  if (!requested || /[<>:"/\\|?*\x00-\x1f]/.test(requested) || requested.startsWith(".")) {
    throw new Error("项目名称不能为空或包含文件路径字符");
  }
  const name = safeProjectName(rawName);
  if (["_archived", "."].includes(name) || name.startsWith("_")) throw new Error("项目名称不能以下划线开头");
  const root = projectRoot(name);
  if (await fs.stat(root).catch(() => null)) throw new Error(`项目已存在：${name}`);
  await ensureDir(root);
  for (const directory of PROJECT_DIRECTORIES) await ensureDir(path.join(root, directory));
  const now = new Date().toISOString();
  const info = {
    name,
    status: "active",
    createdAt: now,
    updatedAt: now,
    schemaVersion: 2,
  };
  await atomicWrite(path.join(root, "project.json"), `${JSON.stringify(info, null, 2)}\n`);
  await atomicWrite(
    path.join(root, "manifest.json"),
    `${JSON.stringify({ project: name, createdAt: now, updatedAt: now, records: [] }, null, 2)}\n`,
  );
  await writeActiveProject(name);
  return { ...info, root };
}

export async function writeActiveProject(name) {
  const safe = safeProjectName(name);
  await ensureDir(PATHS.projects);
  const now = new Date().toISOString();
  const pointer = {
    active: safe,
    name: safe,
    switchedAt: now,
    note: "项目数据只写入当前项目目录；下划线目录为归档区。",
  };
  await atomicWrite(PATHS.activeProjectFile, `${JSON.stringify(pointer, null, 2)}\n`);
  return pointer;
}

export async function switchProject(rawName) {
  const name = safeProjectName(rawName);
  const root = projectRoot(name);
  const info = await readJson(path.join(root, "project.json"), null);
  if (!info) throw new Error(`项目不存在：${name}`);
  if (["terminated", "archived"].includes(String(info.status || ""))) {
    throw new Error(`项目 ${name} 为只读终止状态，不能切换为生产项目`);
  }
  await writeActiveProject(name);
  return { name, root, project: info, readOnly: false };
}

export async function updateProjectStatus(name, status) {
  const root = projectRoot(name);
  const info = await readJson(path.join(root, "project.json"), null);
  if (!info) throw new Error(`项目不存在：${name}`);
  const next = { ...info, status, updatedAt: new Date().toISOString() };
  await atomicWrite(path.join(root, "project.json"), `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

export async function touchProject(name, patch = {}) {
  const root = projectRoot(name);
  const info = await readJson(path.join(root, "project.json"), null);
  if (!info) throw new Error(`项目不存在：${name}`);
  const next = { ...info, ...patch, name, updatedAt: new Date().toISOString() };
  await atomicWrite(path.join(root, "project.json"), `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

export async function readProjectShots(name) {
  if (!name) return [];
  const file = projectPath(name, "02_提示词包", "shots.json");
  const data = await readJson(file, { shots: [] });
  return Array.isArray(data?.shots) ? data.shots : [];
}

export async function writeProjectShots(name, shots) {
  const now = new Date().toISOString();
  await writeProjectJson(name, path.join("02_提示词包", "shots.json"), {
    project: name,
    updatedAt: now,
    shots,
  });
  await touchProject(name);
}

export async function ensureProjectStructure(name) {
  const root = projectRoot(name);
  await ensureDir(root);
  for (const directory of PROJECT_DIRECTORIES) await ensureDir(path.join(root, directory));
  return root;
}
