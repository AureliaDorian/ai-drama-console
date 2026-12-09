import fs from "node:fs/promises";
import path from "node:path";
import {
  safeProjectName,
  projectPath,
  readActiveProject,
  isInside,
} from "./projects.mjs";

export { safeProjectName };

export async function requireActiveProjectName() {
  const active = await readActiveProject();
  if (!active.active) throw new Error("请先新建或切换到一个生产项目");
  return active.active;
}

export function safeFilename(value) {
  return path.basename(String(value || "")).replace(/[<>:"/\\|?*\x00-\x1f]/g, "_");
}

export function materialShotDir(projectName, shotId) {
  return projectPath(projectName, "04_素材", safeFilename(shotId));
}

export async function draftVersionDir(projectName, shotId, version = 1) {
  const stamp = new Date()
    .toISOString()
    .replace(/[-:TZ.]/g, "")
    .slice(0, 14);
  const base = projectPath(projectName, "05_草稿", safeFilename(shotId));
  await fs.mkdir(base, { recursive: true });
  let candidateVersion = Math.max(1, Number(version) || 1);
  let candidate = path.join(base, `${stamp}_v${candidateVersion}`);
  while (await fs.stat(candidate).catch(() => null)) {
    candidateVersion += 1;
    candidate = path.join(base, `${stamp}_v${candidateVersion}`);
  }
  await fs.mkdir(candidate, { recursive: true });
  return candidate;
}

export async function atomicWriteFile(filePath, data) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const temp = `${filePath}.${process.pid}.${Date.now()}.part`;
  await fs.writeFile(temp, data);
  await fs.rename(temp, filePath);
}

export async function atomicWriteJson(filePath, value) {
  await atomicWriteFile(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

export async function appendManifest(record, projectName = "") {
  const project = projectName || await requireActiveProjectName();
  const manifestPath = projectPath(project, "manifest.json");
  let manifest = { project, updatedAt: null, records: [] };
  try {
    manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
    if (!Array.isArray(manifest.records)) manifest.records = [];
  } catch {}
  manifest.project = project;
  manifest.records.push({
    at: new Date().toISOString(),
    ...record,
  });
  manifest.updatedAt = new Date().toISOString();
  await atomicWriteJson(manifestPath, manifest);
}

export function relativeToProject(projectName, filePath) {
  const root = projectPath(projectName);
  const resolved = path.resolve(filePath);
  if (!isInside(root, resolved)) throw new Error("文件不在当前项目中");
  return path.relative(root, resolved).replaceAll("\\", "/");
}

async function listFiles(directory) {
  const entries = await fs.readdir(directory, { withFileTypes: true }).catch(() => []);
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b, "zh-CN", { numeric: true }));
}

async function readMeta(directory) {
  try {
    return JSON.parse(await fs.readFile(path.join(directory, "meta.json"), "utf8"));
  } catch {
    return null;
  }
}

export async function listProjectMedia(projectName) {
  if (!projectName) return { materials: [], drafts: [] };
  const root = projectPath(projectName);
  const materialRoot = projectPath(projectName, "04_素材");
  const draftRoot = projectPath(projectName, "05_草稿");

  const materials = [];
  const materialEntries = await fs.readdir(materialRoot, { withFileTypes: true }).catch(() => []);
  for (const entry of materialEntries.filter((item) => item.isDirectory())) {
    const directory = path.join(materialRoot, entry.name);
    const names = await listFiles(directory);
    const meta = await readMeta(directory);
    const images = names.filter((name) => /\.(png|jpe?g|webp)$/i.test(name));
    const candidates = images
      .filter((name) => /_lowres(?:[_v-]|_r|\.)/i.test(name))
      .map((name) => {
        const relative = path.relative(root, path.join(directory, name)).replaceAll("\\", "/");
        return { name, path: relative, url: `/api/media?path=${encodeURIComponent(relative)}` };
      });
    const finals = images
      .filter((name) => !/_lowres/i.test(name))
      .map((name) => {
        const relative = path.relative(root, path.join(directory, name)).replaceAll("\\", "/");
        return { name, path: relative, url: `/api/media?path=${encodeURIComponent(relative)}` };
      });
    const selectedRel = String(meta?.selected || "");
    const selected =
      finals.find((item) => item.path === selectedRel)
      || candidates.find((item) => item.path === selectedRel)
      || finals[0]
      || candidates[0]
      || null;
    materials.push({
      shotId: entry.name,
      meta,
      candidates,
      finals,
      selected,
      count: images.length,
    });
  }

  const drafts = [];
  const draftEntries = await fs.readdir(draftRoot, { withFileTypes: true }).catch(() => []);
  for (const shotEntry of draftEntries.filter((item) => item.isDirectory())) {
    const shotRoot = path.join(draftRoot, shotEntry.name);
    const versions = [];
    const versionEntries = await fs.readdir(shotRoot, { withFileTypes: true }).catch(() => []);
    for (const versionEntry of versionEntries.filter((item) => item.isDirectory())) {
      const directory = path.join(shotRoot, versionEntry.name);
      const names = await listFiles(directory);
      const meta = await readMeta(directory);
      const videoName = names.find((name) => /\.(mp4|webm|mov)$/i.test(name));
      const posterName =
        names.find((name) => /_poster\.(png|jpe?g|webp)$/i.test(name))
        || names.find((name) => /\.(png|jpe?g|webp)$/i.test(name));
      const videoPath = videoName
        ? path.relative(root, path.join(directory, videoName)).replaceAll("\\", "/")
        : "";
      const posterPath = posterName
        ? path.relative(root, path.join(directory, posterName)).replaceAll("\\", "/")
        : "";
      versions.push({
        id: versionEntry.name,
        meta,
        video: videoPath
          ? {
              name: videoName,
              path: videoPath,
              url: `/api/media?path=${encodeURIComponent(videoPath)}`,
            }
          : null,
        poster: posterPath
          ? {
              name: posterName,
              path: posterPath,
              url: `/api/media?path=${encodeURIComponent(posterPath)}`,
            }
          : null,
        files: names,
      });
    }
    drafts.push({
      shotId: shotEntry.name,
      versions: versions.sort((a, b) => b.id.localeCompare(a.id, "zh-CN", { numeric: true })),
    });
  }
  return {
    materials: materials.sort((a, b) =>
      a.shotId.localeCompare(b.shotId, "zh-CN", { numeric: true }),
    ),
    drafts: drafts.sort((a, b) =>
      a.shotId.localeCompare(b.shotId, "zh-CN", { numeric: true }),
    ),
  };
}
