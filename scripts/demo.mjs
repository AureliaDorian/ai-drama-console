#!/usr/bin/env node
// 生成演示项目：把 examples/demo-project 复制为 projects/demo-雪夜校园 并设为当前项目。
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = path.join(root, "examples", "demo-project");
const name = "demo-雪夜校园";
const target = path.join(root, "projects", name);
const reset = process.argv.includes("--reset");

if (reset) await fs.rm(target, { recursive: true, force: true });
if (!(await fs.stat(target).catch(() => null))) {
  await fs.cp(source, target, { recursive: true });
  console.log("已生成演示项目：" + name);
} else {
  console.log("演示项目已存在：" + name + "（加 --reset 可重建）");
}

const now = new Date().toISOString();
await fs.writeFile(
  path.join(root, "projects", "active-project.json"),
  JSON.stringify({ active: name, name, switchedAt: now, note: "演示项目，示例数据。" }, null, 2) + "\n",
);
console.log("当前项目已切换为：" + name);
console.log("启动控制台：npm start   然后打开 http://127.0.0.1:8899");
