#!/usr/bin/env node
// 语法体检：console 全部 mjs 与前端入口。CI 与本地 npm run check 共用。
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const targets = [];
const libDir = path.join(root, "console", "lib");
for (const name of fs.readdirSync(libDir)) {
  if (name.endsWith(".mjs")) targets.push(path.join(libDir, name));
}
targets.push(path.join(root, "console", "server.mjs"));
targets.push(path.join(root, "console", "public", "app.js"));
for (const name of fs.readdirSync(path.join(root, "scripts"))) {
  if (name.endsWith(".mjs")) targets.push(path.join(root, "scripts", name));
}

let failed = 0;
for (const file of targets) {
  const result = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
  if (result.status === 0) {
    console.log("ok   " + path.relative(root, file));
  } else {
    failed += 1;
    console.error("FAIL " + path.relative(root, file));
    console.error(result.stderr.trim());
  }
}
console.log(failed ? "\n" + failed + " file(s) failed" : "\nall " + targets.length + " files passed");
process.exit(failed ? 1 : 0);
