import fs from "node:fs/promises";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { PATHS, atomicWrite } from "./config.mjs";
import {
  readActiveProject,
  projectRoot,
  safeProjectName,
} from "./projects.mjs";

function timestamp() {
  return new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0, 14);
}

function makeZip(folderName, zipPath) {
  const result = spawnSync(
    "tar.exe",
    [
      "-a",
      "-c",
      "-f",
      zipPath,
      "--exclude=*.env",
      "--exclude=*.key",
      "--exclude=secrets.*",
      "-C",
      PATHS.archivedProjects,
      folderName,
    ],
    { windowsHide: true, encoding: "utf8" },
  );
  if (result.status !== 0) {
    throw new Error(`项目压缩失败：${(result.stderr || result.stdout || "").slice(-2000)}`);
  }
  const listing = spawnSync("tar.exe", ["-tf", zipPath], {
    windowsHide: true,
    encoding: "utf8",
  });
  if (listing.status !== 0) throw new Error("无法检查项目 ZIP 内容");
  if (/\.(env|key)$|(^|\/)secrets\./im.test(listing.stdout)) {
    throw new Error("项目 ZIP 安全检查失败：检测到敏感文件");
  }
}

export async function archiveProject(rawName = "") {
  const active = await readActiveProject();
  const name = safeProjectName(rawName || active.active || "");
  if (!name || (!rawName && !active.active)) throw new Error("当前没有可归档项目");
  const source = projectRoot(name);
  const info = JSON.parse(await fs.readFile(path.join(source, "project.json"), "utf8"));
  if (String(info.status) === "archived") throw new Error("该项目已经归档");
  const stamp = timestamp();
  const folderName = `${name}-${stamp}`;
  const destination = path.join(PATHS.archivedProjects, folderName);
  const zipPath = path.join(PATHS.archivedProjects, `${folderName}.zip`);
  await fs.mkdir(PATHS.archivedProjects, { recursive: true });
  await fs.rename(source, destination);

  const archivedInfo = {
    ...info,
    status: "archived",
    archivedAt: new Date().toISOString(),
    archiveFolder: destination,
    archiveZip: zipPath,
  };
  await atomicWrite(
    path.join(destination, "project.json"),
    `${JSON.stringify(archivedInfo, null, 2)}\n`,
  );
  const manifestPath = path.join(destination, "manifest.json");
  let manifest = { project: name, records: [] };
  try {
    manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
    if (!Array.isArray(manifest.records)) manifest.records = [];
  } catch {}
  manifest.records.push({
    at: archivedInfo.archivedAt,
    type: "project_archive",
    status: "success",
    archiveFolder: destination,
    archiveZip: zipPath,
    secretsIncluded: false,
  });
  manifest.updatedAt = archivedInfo.archivedAt;
  await atomicWrite(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  makeZip(folderName, zipPath);

  if (active.active === name) {
    await atomicWrite(
      PATHS.activeProjectFile,
      `${JSON.stringify(
        { active: null, name: "", archivedAt: new Date().toISOString() },
        null,
        2,
      )}\n`,
    );
  }
  return {
    ok: true,
    project: name,
    folder: destination,
    zip: zipPath,
    createdAt: archivedInfo.archivedAt,
    secretsIncluded: false,
  };
}

export async function archiveActiveProject() {
  const active = await readActiveProject();
  if (!active.active) throw new Error("当前没有可归档项目");
  return archiveProject(active.active);
}
