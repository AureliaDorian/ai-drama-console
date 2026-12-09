import { COMFY } from "./config.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const COMFY_CLIENT_ID = `ai-drama-console-${process.pid}`;

const live = {
  connected: false,
  connecting: false,
  reconnectAt: null,
  lastError: "",
  lastEventAt: null,
  promptId: "",
  promptLabel: "",
  shotId: "",
  currentNode: "",
  currentNodeTitle: "",
  progressValue: 0,
  progressMax: 0,
  progressPercent: 0,
  queueRunning: 0,
  queuePending: 0,
  queuePosition: null,
  phase: "idle",
  startedAt: null,
  elapsedMs: 0,
  events: [],
};

const workflows = new Map();
let socket = null;
let pollTimer = null;
let reconnectTimer = null;
let polling = false;

function nodeTitle(promptId, nodeId) {
  const workflow = workflows.get(promptId);
  return workflow?.[String(nodeId)]?._meta?.title || String(nodeId || "");
}

function pushEvent(type, data = {}) {
  live.events.push({
    at: new Date().toISOString(),
    type,
    ...data,
  });
  if (live.events.length > 100) live.events.splice(0, live.events.length - 100);
}

function connect() {
  if (live.connecting || live.connected || typeof WebSocket === "undefined") return;
  live.connecting = true;
  const clientId = COMFY_CLIENT_ID;
  try {
    socket = new WebSocket(`${COMFY.wsUrl}?clientId=${encodeURIComponent(clientId)}`);
  } catch (error) {
    live.connecting = false;
    live.lastError = error.message;
    scheduleReconnect();
    return;
  }
  socket.addEventListener("open", () => {
    live.connected = true;
    live.connecting = false;
    live.lastError = "";
    pushEvent("socket_open");
  });
  socket.addEventListener("message", async (event) => {
    try {
      let raw = event.data;
      if (typeof Blob !== "undefined" && raw instanceof Blob) raw = await raw.text();
      else if (raw instanceof ArrayBuffer) raw = new TextDecoder().decode(raw);
      else if (ArrayBuffer.isView(raw)) raw = new TextDecoder().decode(raw);
      const message = JSON.parse(String(raw));
      handleEvent(message);
    } catch {}
  });
  socket.addEventListener("error", () => {
    live.lastError = "ComfyUI WebSocket 连接异常";
  });
  socket.addEventListener("close", () => {
    live.connected = false;
    live.connecting = false;
    socket = null;
    pushEvent("socket_close");
    scheduleReconnect();
  });
}

function scheduleReconnect() {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(async () => {
    try {
      const response = await fetch(`${COMFY.baseUrl}/system_stats`, {
        signal: AbortSignal.timeout(3000),
      });
      if (response.ok) connect();
    } catch {}
    scheduleReconnect();
  }, 5000);
}

function handleEvent(message) {
  const type = message?.type || "";
  const data = message?.data || {};
  live.lastEventAt = new Date().toISOString();
  const eventPrompt = data.prompt_id || data.promptId || "";
  if (eventPrompt && !live.promptId) live.promptId = String(eventPrompt);

  if (type === "execution_start") {
    if (data.prompt_id) live.promptId = String(data.prompt_id);
    live.phase = "running";
    if (!live.startedAt) live.startedAt = new Date().toISOString();
    pushEvent(type, { promptId: live.promptId });
  } else if (type === "executing") {
    if (data.prompt_id) live.promptId = String(data.prompt_id);
    if (data.node == null) {
      live.phase = "completed";
      live.currentNode = "";
      live.currentNodeTitle = "";
      live.progressPercent = 100;
    } else {
      live.phase = "running";
      live.currentNode = String(data.node);
      live.currentNodeTitle = nodeTitle(live.promptId, data.node);
    }
    pushEvent(type, { promptId: live.promptId, node: data.node, title: live.currentNodeTitle });
  } else if (type === "progress") {
    if (data.prompt_id) live.promptId = String(data.prompt_id);
    if (data.node) {
      live.currentNode = String(data.node);
      live.currentNodeTitle = nodeTitle(live.promptId, data.node);
    }
    live.progressValue = Number(data.value) || 0;
    live.progressMax = Number(data.max) || 0;
    live.progressPercent = live.progressMax
      ? Math.max(0, Math.min(100, Math.round((live.progressValue / live.progressMax) * 100)))
      : 0;
    live.phase = "running";
  } else if (type === "executed") {
    pushEvent(type, { promptId: live.promptId, node: data.node });
  } else if (type === "execution_error") {
    live.phase = "error";
    live.currentNode = data.node ? String(data.node) : live.currentNode;
    live.currentNodeTitle = nodeTitle(live.promptId, data.node);
    live.lastError = String(data.exception_message || data.error || "ComfyUI 执行失败");
    pushEvent(type, {
      promptId: live.promptId,
      node: data.node,
      error: live.lastError,
    });
  } else if (type === "status") {
    const queueRemaining = data.status?.exec_info?.queue_remaining;
    if (Number.isFinite(Number(queueRemaining))) live.queuePending = Number(queueRemaining);
    pushEvent(type);
  }
}

async function pollQueue() {
  if (polling) return;
  polling = true;
  try {
    const response = await fetch(`${COMFY.baseUrl}/queue`, {
      signal: AbortSignal.timeout(4000),
    });
    if (!response.ok) return;
    const queue = await response.json();
    const running = Array.isArray(queue.queue_running) ? queue.queue_running : [];
    const pending = Array.isArray(queue.queue_pending) ? queue.queue_pending : [];
    live.queueRunning = running.length;
    live.queuePending = pending.length;
    if (!live.promptId) {
      live.queuePosition = null;
      return;
    }
    const runningIndex = running.findIndex((entry) => String(entry?.[1] || "") === live.promptId);
    const pendingIndex = pending.findIndex((entry) => String(entry?.[1] || "") === live.promptId);
    if (runningIndex >= 0) live.queuePosition = 1;
    else if (pendingIndex >= 0) live.queuePosition = pendingIndex + 2;
    else live.queuePosition = null;
    if (runningIndex >= 0 && live.phase === "queued") live.phase = "running";
  } catch {
  } finally {
    polling = false;
  }
}

export function startComfyLiveMonitor() {
  clearInterval(pollTimer);
  connect();
  void pollQueue();
  pollTimer = setInterval(() => {
    connect();
    void pollQueue();
  }, 2500);
}

export function registerSubmittedWorkflow(promptId, workflow, { label = "", shotId = "" } = {}) {
  const id = String(promptId || "");
  if (!id) return;
  workflows.set(id, workflow);
  if (workflows.size > 40) {
    const first = workflows.keys().next().value;
    workflows.delete(first);
  }
  live.promptId = id;
  live.promptLabel = label;
  live.shotId = shotId;
  live.currentNode = "";
  live.currentNodeTitle = "";
  live.progressValue = 0;
  live.progressMax = 0;
  live.progressPercent = 0;
  live.queuePosition = null;
  live.phase = "queued";
  live.startedAt = new Date().toISOString();
  live.elapsedMs = 0;
  live.lastError = "";
  pushEvent("submitted", { promptId: id, label, shotId });
}

export async function waitForPrompt(promptId, {
  timeoutMs = 1_800_000,
  onProgress = () => {},
} = {}) {
  const id = String(promptId || "");
  if (!id) throw new Error("缺少 prompt_id");
  const started = Date.now();
  let unavailablePolls = 0;
  while (Date.now() - started < timeoutMs) {
    await sleep(1500);
    live.elapsedMs = Date.now() - started;
    onProgress(getComfyLive());
    try {
      const response = await fetch(`${COMFY.baseUrl}/history/${encodeURIComponent(id)}`, {
        signal: AbortSignal.timeout(5000),
      });
      if (response.ok) {
        unavailablePolls = 0;
        const history = await response.json();
        const item = history[id];
        if (item?.status?.status_str === "error") {
          const message = JSON.stringify(item.status.messages || []).slice(0, 6000);
          live.phase = "error";
          live.lastError = message;
          throw new Error(`ComfyUI 执行失败：${message}`);
        }
        if (item?.status?.completed) {
          live.phase = "completed";
          live.progressPercent = 100;
          live.elapsedMs = Date.now() - started;
          pushEvent("completed", { promptId: id, elapsedMs: live.elapsedMs });
          return item;
        }
      }
    } catch (error) {
      if (/ComfyUI 执行失败/.test(error.message)) throw error;
      unavailablePolls += 1;
      if (unavailablePolls >= 30) {
        live.phase = "error";
        live.lastError = "ComfyUI 连续 45 秒不可访问，进程可能已退出";
        throw new Error(live.lastError);
      }
    }
  }
  live.phase = "error";
  live.lastError = `任务超时（${Math.round(timeoutMs / 1000)} 秒）`;
  throw new Error(live.lastError);
}

export function getComfyLive() {
  if (live.startedAt && ["queued", "running"].includes(live.phase)) {
    live.elapsedMs = Date.now() - new Date(live.startedAt).getTime();
  }
  return {
    ...live,
    events: live.events.slice(-30),
    wsUrl: COMFY.wsUrl,
  };
}
