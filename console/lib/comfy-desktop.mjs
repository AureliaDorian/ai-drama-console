import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { COMFY, PATHS, atomicWrite } from "./config.mjs";
import { projectPath, safeProjectName } from "./projects.mjs";
import { atomicWriteJson } from "./archive.mjs";

async function readJson(filePath, fallback = null) {
  try {
    return JSON.parse(await fs.readFile(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

export async function resolveComfyDesktop() {
  const settings = await readJson(COMFY.desktopSettings, {});
  const installations = await readJson(COMFY.desktopInstallations, []);
  const installed = (Array.isArray(installations) ? installations : [])
    .filter((item) => item?.status === "installed" && item.installPath)
    .sort((a, b) => Number(b.lastLaunchedAt || 0) - Number(a.lastLaunchedAt || 0));
  for (const installation of installed) {
    for (const relative of ["ComfyUI", ""]) {
      const root = path.join(installation.installPath, relative);
      if (!(await fs.stat(root).catch(() => null))) continue;
      const userDir = path.join(root, "user", "default");
      const workflowDir = path.join(userDir, "workflows");
      await fs.mkdir(workflowDir, { recursive: true });
      return {
        installationId: installation.id,
        name: installation.name,
        root,
        workflowDir,
        inputDir: settings.inputDir || path.join(root, "input"),
        outputDir: settings.outputDir || path.join(root, "output"),
        exe: COMFY.desktopExe,
        settings,
      };
    }
  }
  return null;
}

function safeLeaf(value) {
  return String(value || "workflow")
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    .replace(/\s+/g, "_")
    .slice(0, 120);
}

function inputType(spec) {
  if (!spec) return "*";
  const raw = Array.isArray(spec) ? spec[0] : spec;
  if (Array.isArray(raw)) return "COMBO";
  return String(raw || "*");
}

function defaultForSpec(spec) {
  if (!spec) return undefined;
  if (Array.isArray(spec)) return spec[0];
  if (spec && typeof spec === "object" && Object.hasOwn(spec, "default")) return spec.default;
  return undefined;
}

export async function apiToEditorWorkflow(apiWorkflow, { objectInfo = null } = {}) {
  const entries = Object.entries(apiWorkflow || {});
  const ids = new Map(entries.map(([apiId], index) => [String(apiId), index + 1]));
  const nodes = [];
  const links = [];
  let linkId = 1;

  const linkGroups = new Map();
  for (const [index, [apiId, node]] of entries.entries()) {
    const targetNodeId = ids.get(String(apiId));
    const nodeInfo = objectInfo?.[node.class_type] || {};
    const inputSpecs = {
      ...(nodeInfo.input?.required || {}),
      ...(nodeInfo.input?.optional || {}),
      ...(nodeInfo.input || {}),
    };
    const order = Array.isArray(nodeInfo.input_order) && nodeInfo.input_order.length
      ? nodeInfo.input_order
      : Object.keys(inputSpecs);
    const inputs = [];
    const widgetValues = [];
    const widgetsNamed = {};

    for (const field of order) {
      const spec = inputSpecs[field];
      const value = node.inputs?.[field];
      if (Array.isArray(value) && value.length === 2) {
        const originNodeId = ids.get(String(value[0]));
        if (!originNodeId) continue;
        const targetSlot = inputs.length;
        const id = linkId++;
        inputs.push({
          name: field,
          type: inputType(spec),
          link: id,
        });
        links.push([id, originNodeId, Number(value[1]) || 0, targetNodeId, targetSlot, inputType(spec)]);
        linkGroups.set(`${originNodeId}:${Number(value[1]) || 0}`, id);
      } else if (Object.hasOwn(node.inputs || {}, field)) {
        widgetValues.push(value);
        widgetsNamed[field] = value;
      } else {
        const fallback = defaultForSpec(spec);
        if (fallback !== undefined) widgetValues.push(fallback);
      }
    }
    for (const [field, value] of Object.entries(node.inputs || {})) {
      if (Array.isArray(value)) continue;
      if (!Object.hasOwn(widgetsNamed, field)) {
        widgetsNamed[field] = value;
        if (!order.includes(field)) widgetValues.push(value);
      }
    }

    const outputs = (nodeInfo.output || []).map((type, index) => ({
      name: nodeInfo.output_name?.[index] || String(type),
      type: String(type),
      links: [],
    }));
    nodes.push({
      id: targetNodeId,
      type: node.class_type,
      pos: [80 + (index % 8) * 420, 80 + Math.floor(index / 8) * 360],
      size: [360, 240],
      flags: {},
      order: index,
      mode: 0,
      inputs,
      outputs,
      properties: { "Node name for S&R": node.class_type },
      widgets_values: widgetValues,
      widgets_values_named: widgetsNamed,
      title: node._meta?.title || node.class_type,
    });
  }

  const byId = new Map(nodes.map((node) => [node.id, node]));
  for (const [id, originNodeId, originSlot, targetNodeId, targetSlot, type] of links) {
    const node = byId.get(originNodeId);
    if (!node) continue;
    while (node.outputs.length <= originSlot) {
      node.outputs.push({ name: `output_${node.outputs.length}`, type, links: [] });
    }
    node.outputs[originSlot].links ||= [];
    node.outputs[originSlot].links.push(id);
  }

  return {
    id: crypto.randomUUID(),
    revision: 0,
    last_node_id: Math.max(0, ...nodes.map((node) => node.id)),
    last_link_id: Math.max(0, ...links.map((link) => link[0])),
    nodes,
    links,
    groups: [],
    config: {},
    extra: {
      "ai-drama-console": {
        generatedAt: new Date().toISOString(),
        format: "editor-export",
      },
    },
    version: 0.4,
  };
}

async function loadObjectInfo() {
  try {
    const response = await fetch(`${COMFY.baseUrl}/object_info`, {
      signal: AbortSignal.timeout(7000),
    });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
}

export async function persistExecutionWorkflow(
  projectName,
  { shotId, stage, workflow, injection = null, runId = "" },
) {
  const label = safeLeaf(
    `${safeProjectName(projectName)}-${shotId || "shot"}-${stage || "workflow"}${runId ? `-${runId}` : ""}`,
  );
  const workflowDirectory = projectPath(projectName, "03_任务单", "执行工作流");
  await fs.mkdir(workflowDirectory, { recursive: true });
  const apiFile = path.join(workflowDirectory, `${label}.api.json`);
  await atomicWriteJson(apiFile, workflow);
  if (injection) {
    await atomicWriteJson(
      path.join(workflowDirectory, `${label}.injection.json`),
      injection,
    );
  }

  const desktop = await resolveComfyDesktop();
  let editorFile = "";
  if (desktop) {
    const objectInfo = await loadObjectInfo();
    const editor = await apiToEditorWorkflow(workflow, { objectInfo });
    editor.extra["ai-drama-console"] = {
      ...editor.extra["ai-drama-console"],
      project: projectName,
      shotId,
      stage,
    };
    editorFile = path.join(desktop.workflowDir, `${label}.json`);
    await atomicWrite(editorFile, `${JSON.stringify(editor, null, 2)}\n`);
  }
  return {
    label,
    apiFile,
    editorFile,
    desktop: desktop
      ? {
          name: desktop.name,
          root: desktop.root,
          workflowDir: desktop.workflowDir,
        }
      : null,
  };
}
