const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

const DEFAULT_REQUIREMENTS = {
  scope: "第 1 集",
  episodes: "40–60 集",
  episodeLength: "60–90 秒",
  aspect: "1080×1920",
  genre: "",
  style: "写实摄影 · 中国大学校园",
  maxCharacters: 4,
  maxScenes: 3,
};

const REQUIREMENT_FIELDS = [
  ["scope", "本次范围"],
  ["episodes", "集数"],
  ["episodeLength", "单集时长"],
  ["aspect", "画幅"],
  ["genre", "题材"],
  ["style", "风格"],
  ["maxCharacters", "主要角色数上限"],
  ["maxScenes", "主场景数上限"],
];

const STEP_META = {
  S0: ["输入", "原始内容与制作要求", "S0"],
  S1: ["剧本分镜", "生成剧本与九字段分镜", "S1"],
  S2: ["提示词", "中文四段式 / 生图 / 运动三字段", "S2"],
  S3a: ["生图", "每镜候选、选定与重抽", "S3a"],
  S3b: ["视频", "以关键帧和 promptMotion 生成", "S3b"],
  S3c: ["高清复渲", "可选开启逐帧 AI 超分", "S3c"],
  S4: ["验收", "素材、视频规格与交付记录", "S4"],
  S5: ["交付剪辑", "读取验收结果，准备剪辑交接", "S5"],
};

const STATUS_LABEL = {
  idle: "待办",
  running: "进行中",
  awaiting_confirmation: "待确认",
  paused: "已暂停",
  success: "已确认",
  error: "失败",
};

let latestState = null;
let activeStep = "S0";
let selectedShotId = "";
let materialFilter = "all";
let draftFilter = "all";
let workspaceSignature = "";
let inspectorSignature = "";
let sourceDirty = false;
let sourceProject = "";
let previewMode = null;
let injectionData = null;
let currentWorkflows = [];
let currentWorkflowSettings = {};
let editingWorkflowName = "";
let currentProviders = [];
let refreshTimer = null;
let requestSeq = 0;
let creatingProject = false;

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[char]);
}

function attr(value) {
  return escapeHtml(value).replaceAll("`", "&#96;");
}

function formatTime(value) {
  if (!value) return "—";
  return new Date(value).toLocaleString("zh-CN", {
    hour12: false,
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatElapsed(ms) {
  const seconds = Math.max(0, Math.floor(Number(ms || 0) / 1000));
  const minutes = Math.floor(seconds / 60);
  return `${String(minutes).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
}

function formatBytes(bytes) {
  if (!bytes) return "0 GB";
  return `${(Number(bytes) / 1024 ** 3).toFixed(1)} GB`;
}

function showToast(message, error = false) {
  const toast = $("#toast");
  toast.textContent = message;
  toast.className = `show${error ? " error" : ""}`;
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => {
    toast.className = "";
  }, 4600);
}

async function api(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
  });
  const type = response.headers.get("content-type") || "";
  const data = type.includes("application/json")
    ? await response.json().catch(() => ({}))
    : await response.text();
  if (!response.ok) {
    throw new Error(data?.error || data || `HTTP ${response.status}`);
  }
  return data;
}

function statusClass(status) {
  if (status === "success") return "done";
  if (status === "running") return "running";
  if (status === "error") return "error";
  if (status === "paused" || status === "awaiting_confirmation") return "attention";
  return "todo";
}

function parseShotSections(prompt) {
  const result = { subject: "", action: "", environment: "", camera: "" };
  const text = String(prompt || "");
  for (const [tag, key] of [
    ["【主体】", "subject"],
    ["【动作】", "action"],
    ["【环境】", "environment"],
    ["【镜头】", "camera"],
  ]) {
    const start = text.indexOf(tag);
    if (start < 0) continue;
    const contentStart = start + tag.length;
    const next = ["【主体】", "【动作】", "【环境】", "【镜头】"]
      .map((candidate) => text.indexOf(candidate, contentStart))
      .filter((position) => position >= 0)
      .sort((a, b) => a - b)[0];
    result[key] = text.slice(contentStart, next ?? text.length).trim();
  }
  return result;
}

function clips(text, length = 180) {
  const value = String(text || "");
  return value.length > length ? `${value.slice(0, length)}…` : value;
}

function currentShots() {
  const step = latestState?.steps?.S2;
  const draft = step?.result?.draft?.shots;
  return step?.status === "awaiting_confirmation" && Array.isArray(draft)
    ? draft
    : latestState?.shots || [];
}

function selectedShot() {
  return currentShots().find((shot) => shot.id === selectedShotId) || currentShots()[0] || null;
}

function setSelectedShot(id) {
  selectedShotId = String(id || "");
  workspaceSignature = "";
  inspectorSignature = "";
  renderWorkspace();
  renderInspector();
}

function renderTop() {
  const select = $("#projectSelect");
  const projects = latestState?.projects || [];
  const current = latestState?.project?.name || "";
  select.innerHTML = [
    '<option value="">未选择项目</option>',
    ...projects.map((project) =>
      `<option value="${attr(project.name)}">${escapeHtml(project.name)}${project.readOnly ? " · 终止只读" : ""}</option>`,
    ),
  ].join("");
  select.value = projects.some((project) => project.name === current) ? current : "";
  $("#projectStatus").textContent = latestState?.project
    ? `${latestState.project.status || "active"} · ${latestState.project.readOnly ? "只读" : "可写"}`
    : "未选择项目";
  $("#projectStatus").className = `project-status ${latestState?.project?.readOnly ? "readonly" : ""}`;

  const health = $("#health");
  if (latestState?.comfy?.online) {
    health.className = "health online";
    health.innerHTML = `<i></i>ComfyUI 在线 · ${escapeHtml(latestState.comfy.device)}`;
  } else {
    health.className = "health waiting";
    health.innerHTML = "<i></i>ComfyUI 离线";
  }
}

function renderLive() {
  const live = latestState?.live || {};
  const phaseMap = {
    idle: "ComfyUI 空闲",
    queued: "任务排队中",
    running: "任务运行中",
    completed: "任务已完成",
    error: "任务失败",
  };
  $("#livePhase").textContent = phaseMap[live.phase] || "ComfyUI 状态";
  $("#livePrompt").textContent = live.promptLabel || "";
  $("#liveNode").textContent = live.currentNodeTitle || live.currentNode || "—";
  $("#liveProgress").textContent = `${Number(live.progressPercent || 0)}%`;
  $("#liveQueue").textContent = live.queuePosition
    ? `第 ${live.queuePosition} 位`
    : `${Number(live.queuePending || 0)} 待处理`;
  $("#liveElapsed").textContent = formatElapsed(live.elapsedMs);
  $("#liveSocket").textContent = live.connected ? "已连接" : "重连中";
  $("#liveRail").dataset.phase = live.phase || "idle";
}

function renderNav() {
  const steps = latestState?.steps || {};
  $("#stepNav").innerHTML = Object.entries(STEP_META).map(([id, [title, subtitle]]) => {
    const step = steps[id] || { status: "idle" };
    return `<button class="step-link ${activeStep === id ? "active" : ""}" data-step="${id}">
      <span class="step-code">${id}</span>
      <span class="step-copy"><strong>${escapeHtml(title)}</strong><small>${escapeHtml(subtitle)}</small></span>
      <span class="status-dot ${statusClass(step.status)}" title="${escapeHtml(STATUS_LABEL[step.status] || step.status)}"></span>
    </button>`;
  }).join("");
}

function workspaceHeader(eyebrow, title, description, actions = "") {
  return `<div class="workspace-head">
    <div><div class="eyebrow">${escapeHtml(eyebrow)}</div><h1>${escapeHtml(title)}</h1><p>${escapeHtml(description)}</p></div>
    <div class="workspace-actions">${actions}</div>
  </div>`;
}

function pauseCard() {
  const pause = latestState?.pause || {};
  const pausedEntry = Object.entries(latestState?.steps || {})
    .find(([, step]) => step.status === "paused");
  const pausedStep = pause.paused ? pause.step : pausedEntry?.[0];
  if (!pause.paused && !pausedStep) return "";
  return `<section class="pause-card">
    <div><strong>${escapeHtml(pausedStep || "当前步骤")} 已暂停</strong><span>已完成项：${pause.completedItems?.length || 0}。所有文件只归档或版本化。</span></div>
    <div class="inline-actions">
      <button class="button danger-ghost" data-action="pause-restart">A 从头开始</button>
      <button class="button ghost" data-action="pause-regenerate">B 重复当前步骤</button>
      <button class="button primary" data-action="pause-checkpoint">C 保存后继续</button>
      <button class="button ghost" data-action="pause-resume">解除暂停</button>
    </div>
  </section>`;
}

function renderS0() {
  const state = latestState;
  const project = state?.project;
  if (!project) return renderNoProject();
  const source = state.sourceInput || {};
  if (sourceProject !== project.name) {
    sourceProject = project.name;
    sourceDirty = false;
  }
  const text = sourceDirty ? undefined : source.text || state.task || "";
  const type = source.type || "故事大纲";
  const requirements = { ...DEFAULT_REQUIREMENTS, ...(state.requirements || {}) };
  return `${workspaceHeader(
    "S0 · INPUT",
    "原始输入与制作边界",
    "粘贴或上传一份原始内容。保存后只会写入当前项目的 01_剧本分镜 目录。",
    `<button class="button primary" data-action="save-source">保存原始输入</button>`,
  )}
  ${pauseCard()}
  <section class="input-card">
    <div class="segmented" id="inputType">
      ${["故事大纲", "剧本", "小说原文", "自由文本（其他）"]
        .map((item) => `<label><input type="radio" name="sourceType" value="${attr(item)}" ${item === type ? "checked" : ""}><span>${escapeHtml(item)}</span></label>`)
        .join("")}
    </div>
    <div class="input-toolbar">
      <button class="text-button" data-action="detect-type">智能识别</button>
      <label class="text-button">上传文件<input type="file" id="sourceFile" accept=".txt,.md,.docx" hidden></label>
      <span class="hint" id="sourceMeta">${text ? `${text.length} 字` : "等待输入"}</span>
    </div>
    <textarea class="source-textarea" id="sourceText" placeholder="把故事大纲、剧本、小说原文或自由文本放在这里…">${escapeHtml(text ?? (sourceDirty ? "" : ""))}</textarea>
  </section>
  <section class="detail-block">
    <div class="section-title"><h2>制作要求</h2><span>会随任务一起保存</span></div>
    <div class="requirements-grid">
      ${REQUIREMENT_FIELDS.map(([key, label]) =>
        `<label class="field">${escapeHtml(label)}<input data-requirement="${key}" value="${attr(requirements[key] ?? "")}"></label>`,
      ).join("")}
    </div>
  </section>`;
}

function renderNoProject() {
  return `<section class="welcome">
    <span class="welcome-mark">01</span>
    <div class="eyebrow">PROJECT FIRST</div>
    <h1>先创建一个独立项目</h1>
    <p>每个项目的剧本、提示词、素材、草稿和 manifest 都在自己的目录中。终止项目只读保留。</p>
    <button class="button primary large" data-action="new-project">新建项目</button>
  </section>`;
}

function renderS1() {
  const step = latestState?.steps?.S1 || { status: "idle" };
  if (step.status === "awaiting_confirmation" && step.result?.draft) {
    previewMode = "S1";
    const draft = step.result.draft;
    return `${workspaceHeader(
      "S1 · REVIEW",
      "剧本与分镜预览",
      "确认前都可以编辑；确认后写入 01_剧本分镜。",
      `<button class="button ghost" data-action="run-step" data-step="S1">重新生成</button><button class="button primary" data-action="commit-s1">采纳并落盘</button>`,
    )}
    ${pauseCard()}
    <div class="editor-stack">
      <label class="field">任务单<textarea data-s1-field="task">${escapeHtml(draft.task || "")}</textarea></label>
      <label class="field">剧本<textarea data-s1-field="script">${escapeHtml(draft.script || "")}</textarea></label>
      <label class="field">分镜表<textarea data-s1-field="storyboard">${escapeHtml(draft.storyboard || "")}</textarea></label>
    </div>`;
  }
  previewMode = null;
  return `${workspaceHeader(
    "S1 · STORY",
    "剧本与分镜",
    step.message || "读取原始输入，生成可确认的剧本与九字段分镜。",
    `<button class="button primary" data-action="run-step" data-step="S1" ${isBusy() ? "disabled" : ""}>执行 S1</button>`,
  )}
  ${pauseCard()}
  <div class="document-panel" id="s1Document"><div class="empty-state">${escapeHtml(step.message || "尚未生成")}</div></div>`;
}

function loadDocument(path, targetSelector) {
  const sequence = ++requestSeq;
  fetch(`/api/media?path=${encodeURIComponent(path)}`)
    .then((response) => response.ok ? response.text() : "")
    .then((text) => {
      if (sequence > requestSeq - 10) {
        const target = $(targetSelector);
        if (!target) return;
        target.innerHTML = text
          ? `<pre>${escapeHtml(text)}</pre>`
          : '<div class="empty-state">尚无已落盘内容。</div>';
      }
    })
    .catch(() => {});
}

function renderShotCard(shot, selected) {
  const sections = parseShotSections(shot.prompt);
  return `<article class="shot-card ${selected ? "selected" : ""}" data-select-shot="${attr(shot.id)}">
    <header>
      <div><strong>${escapeHtml(shot.id)}</strong><span>${escapeHtml(shot.scene || "—")} · ${escapeHtml(shot.framing || "—")} · ${escapeHtml(shot.duration || "—")}s</span></div>
      <span class="warning ${shot.promptEn && shot.promptMotion && shot.negative ? "ok" : ""}">${shot.promptEn && shot.promptMotion && shot.negative ? "三字段齐全" : "字段缺失"}</span>
    </header>
    <div class="shot-three-columns">
      <div class="prompt-column chinese">
        <label>中文四段式</label>
        ${[["主体", sections.subject], ["动作", sections.action], ["环境", sections.environment], ["镜头", sections.camera]]
          .map(([name, value]) => `<p><b>${name}</b>${escapeHtml(value || "—")}</p>`)
          .join("")}
      </div>
      <div class="prompt-column"><label>生图 · promptEn</label><p>${escapeHtml(clips(shot.promptEn, 260) || "缺失")}</p></div>
      <div class="prompt-column"><label>运动 · promptMotion</label><p class="${shot.promptMotion ? "" : "missing"}">${escapeHtml(clips(shot.promptMotion, 260) || "缺失，S3b 将阻断")}</p></div>
    </div>
    <footer>
      <button class="text-button" data-action="copy-shot" data-copy-field="promptEn" data-shot-id="${attr(shot.id)}">复制生图词</button>
      <button class="text-button" data-action="copy-shot" data-copy-field="promptMotion" data-shot-id="${attr(shot.id)}">复制运动词</button>
      <button class="text-button" data-action="open-injection" data-step="S3a" data-shot-id="${attr(shot.id)}">查看注入</button>
    </footer>
  </article>`;
}

function renderInjection() {
  if (!injectionData) return "";
  const groups = [
    ["prompt_bindings", Object.entries(injectionData.meta?.prompt_bindings || {})],
    ["inputs", Object.entries(injectionData.meta?.inputs || {}).slice(0, 18)],
  ];
  return `${workspaceHeader(
    "INJECTION · MATERIALIZED",
    `${injectionData.step} 注入视图 · ${injectionData.shotId}`,
    "左侧是 meta 声明的节点与字段，右侧是模板 before → 本镜 after。物化只按显式绑定写入。",
    `<button class="button ghost" data-action="close-injection">返回镜头</button><button class="button ghost" data-action="export-injection">导出 JSON</button>`,
  )}
  <div class="injection-layout">
    <section class="binding-list">
      ${groups.map(([title, entries]) => `<div class="mini-head"><strong>${title}</strong><span>${entries.length}</span></div>
        ${entries.map(([role, binding]) => `<button class="binding-row" data-diff-role="${attr(role)}">
          <span>${escapeHtml(role)}</span><code>${escapeHtml(binding?.node || "—")}.${escapeHtml(binding?.field || "—")}</code>
        </button>`).join("")}`).join("")}
    </section>
    <section class="diff-list">
      <div class="mini-head"><strong>节点级变更</strong><span>${injectionData.changes.length} 项</span></div>
      ${injectionData.changes.map((change) => `<article class="diff-card">
        <header><strong>${escapeHtml(change.title || change.node)}</strong><code>${escapeHtml(change.node)}.${escapeHtml(change.field)}</code></header>
        <div class="diff-values">
          <div><span>before</span><pre>${escapeHtml(String(change.before ?? ""))}</pre></div>
          <div><span>after · ${escapeHtml(change.param || change.role || "")}</span><pre>${escapeHtml(String(change.after ?? ""))}</pre></div>
        </div>
      </article>`).join("")}
      ${injectionData.validation?.ok ? '<div class="validation-pass">物化自检通过：无 @@，绑定值与画幅/时长/前缀已校验。</div>' : `<div class="validation-fail">${escapeHtml((injectionData.validation?.blockers || []).join("；"))}</div>`}
    </section>
  </div>
  <details class="json-panel"><summary>完整物化 JSON</summary><pre id="injectionJson">${escapeHtml(JSON.stringify(injectionData.workflow, null, 2))}</pre></details>`;
}

function renderS2() {
  const step = latestState?.steps?.S2 || { status: "idle" };
  if (injectionData) return renderInjection();
  const shots = currentShots();
  if (!shots.length && step.status !== "awaiting_confirmation") {
    return `${workspaceHeader("S2 · PROMPTS", "镜头提示词", step.message || "先完成 S1", `<button class="button primary" data-action="run-step" data-step="S2">执行 S2</button>`)}${pauseCard()}<div class="empty-state spacious">S2 完成后，这里会按镜显示中文四段式、promptEn 与 promptMotion。</div>`;
  }
  if (!selectedShotId && shots[0]) selectedShotId = shots[0].id;
  const awaiting = step.status === "awaiting_confirmation";
  previewMode = awaiting ? "S2" : null;
  return `${workspaceHeader(
    "S2 · PROMPTS",
    "镜头提示词包",
    "三字段逐镜对照。点击卡片在右侧编辑；promptMotion 为空时 S3b 明确阻断。",
    `${awaiting ? '<button class="button ghost" data-action="run-step" data-step="S2">重新生成全部</button><button class="button primary" data-action="commit-s2">采纳并落盘</button>' : '<button class="button primary" data-action="run-step" data-step="S2">重跑 S2</button>'}`,
  )}
  ${pauseCard()}
  <div class="shot-list">${shots.map((shot) => renderShotCard(shot, shot.id === selectedShotId)).join("")}</div>`;
}

function materialGroups() {
  let groups = latestState?.media?.materials || [];
  if (materialFilter !== "all") groups = groups.filter((item) => item.shotId === materialFilter);
  return groups;
}

function renderMaterialCard(item, candidate = false) {
  const image = candidate || item;
  if (!image?.url) return "";
  const selected = item.selected?.path === image.path;
  return `<button class="media-thumb ${selected ? "selected" : ""}" data-open-material="${attr(item.shotId)}" data-media-path="${attr(image.path)}">
    <img loading="lazy" src="${attr(image.url)}" alt="${attr(item.shotId)}">
    <span>${selected ? "已选定" : candidate ? "候选" : "成品"}</span>
  </button>`;
}

function renderS3a() {
  const shots = currentShots();
  const groups = materialGroups();
  const filters = shots.map((shot) => `<option value="${attr(shot.id)}" ${materialFilter === shot.id ? "selected" : ""}>${escapeHtml(shot.id)}</option>`).join("");
  return `${workspaceHeader(
    "S3a · KEYFRAMES",
    "关键帧素材",
    "按镜分组查看候选与选定关键帧。点击任意图片进入对比、选定和重抽。",
    `<label class="toolbar-select">筛选镜头<select id="materialFilter"><option value="all">全部镜头</option>${filters}</select></label><button class="button primary" data-action="run-step" data-step="S3a" ${isBusy() ? "disabled" : ""}>生成全部关键帧</button>`,
  )}
  ${pauseCard()}
  ${groups.length ? `<div class="asset-groups">${groups.map((item) => `<section class="asset-group">
    <header><div><strong>${escapeHtml(item.shotId)}</strong><span>${item.candidates.length} 候选 · ${item.finals.length} 成品</span></div><span class="status-pill ${item.selected ? "done" : "attention"}">${item.selected ? "有选定图" : "待选择"}</span></header>
    <div class="media-grid">
      ${item.selected ? renderMaterialCard(item) : ""}
      ${item.candidates.map((candidate) => renderMaterialCard({ ...item, selected: item.selected }, candidate)).join("")}
    </div>
  </section>`).join("")}</div>` : '<div class="empty-state spacious">暂无关键帧。执行 S3a 后会按镜号建立独立素材目录。</div>'}`;
}

function renderVideoStep(step) {
  const enhance = step === "S3c";
  const shots = currentShots();
  let groups = latestState?.media?.drafts || [];
  if (draftFilter !== "all") groups = groups.filter((item) => item.shotId === draftFilter);
  const filters = shots.map((shot) => `<option value="${attr(shot.id)}" ${draftFilter === shot.id ? "selected" : ""}>${escapeHtml(shot.id)}</option>`).join("");
  return `${workspaceHeader(
    enhance ? "S3c · OPTIONAL ENHANCE" : "S3b · VIDEO",
    enhance ? "高清复渲（可选）" : "低显存视频草稿",
    enhance
      ? "显式开启逐帧 AI 超分，对已有关键帧进行高清重渲。会显著增加显存占用和处理时间。"
      : "默认关闭超分，使用 576×1024、90 帧和 RIFE 4× 生成约 15 秒低显存草稿。",
    `<label class="toolbar-select">筛选镜头<select id="draftFilter"><option value="all">全部镜头</option>${filters}</select></label><button class="button ${enhance ? "danger" : "primary"}" data-action="run-step" data-step="${step}" ${isBusy() || (enhance && !groups.length) ? "disabled" : ""}>${enhance ? "开始高清复渲" : "生成基础视频"}</button>`,
  )}
  ${pauseCard()}
  ${enhance ? '<div class="pause-card"><div><strong>高显存操作</strong><span>4x-UltraSharp 会逐帧处理视频。12 GB 显卡建议只选单个镜头，并先确认 S3b 草稿通过。</span></div></div>' : ""}
  ${groups.length ? `<div class="draft-groups">${groups.map((group) => `<section class="draft-group">
    <header><div><strong>${escapeHtml(group.shotId)}</strong><span>${group.versions.length} 个时间版本</span></div>${enhance ? `<button class="button danger" data-action="run-s3c-shot" data-shot-id="${attr(group.shotId)}">仅复渲此镜</button>` : ""}</header>
    ${group.versions.map((version) => `<article class="draft-card">
      <div class="draft-video">
        ${version.video ? `<video controls preload="metadata" poster="${attr(version.poster?.url || "")}" src="${attr(version.video.url)}"></video>` : '<div class="empty-state">缺少视频文件</div>'}
      </div>
      <div class="draft-meta">
        <div><strong>${escapeHtml(version.id)}</strong><span>Seed ${escapeHtml(version.meta?.seed || "—")} · ${escapeHtml(version.meta?.status || "unknown")}</span></div>
        <p>${escapeHtml(clips(version.meta?.promptMotion, 220) || "无 promptMotion 记录")}</p>
        <div class="probe-row">
          <span>${escapeHtml(version.meta?.mediaProbe?.videoCodec || "—")} ${escapeHtml(version.meta?.mediaProbe?.profile || "")}</span>
          <span>${escapeHtml(version.meta?.mediaProbe?.pixelFormat || "")}</span>
          <span>${version.meta?.mediaProbe?.duration ? `${Number(version.meta.mediaProbe.duration).toFixed(2)}s` : "—"}</span>
        </div>
        <button class="button ghost" data-action="select-draft" data-shot-id="${attr(group.shotId)}" data-version="${attr(version.id)}">设为回滚目标</button>
      </div>
    </article>`).join("")}
  </section>`).join("")}</div>` : `<div class="empty-state spacious">${enhance ? "S3c 需要先完成 S3b 基础草稿。" : "暂无视频草稿。S3b 完成后会按镜号与时间戳版本归档。"}</div>`}`;
}

function renderS3b() {
  return renderVideoStep("S3b");
}

function renderS3c() {
  return renderVideoStep("S3c");
}

function renderS4() {
  const step = latestState?.steps?.S4 || { status: "idle" };
  const result = step.result || {};
  return `${workspaceHeader(
    "S4 · ACCEPTANCE",
    "验收与剪辑分析",
    "自动检查关键帧、提示词和视频规格，并分析剧本、最终视频与创作意图，生成给剪辑工程师的剪辑提示词。",
    `<a class="button ghost" href="/api/report" target="_blank">打开验收报告</a><button class="button primary" data-action="run-step" data-step="S4">${step.status === "success" ? "重新验收并分析" : "执行 S4"}</button>`,
  )}
  ${pauseCard()}
  <div class="acceptance-grid">
    <article class="metric-card"><span>素材组</span><strong>${latestState?.media?.materials?.length || 0}</strong><small>按镜独立目录</small></article>
    <article class="metric-card"><span>视频草稿</span><strong>${latestState?.media?.drafts?.reduce((sum, item) => sum + item.versions.length, 0) || 0}</strong><small>时间版本不覆盖</small></article>
    <article class="metric-card"><span>S4 状态</span><strong>${escapeHtml(STATUS_LABEL[step.status] || step.status)}</strong><small>${escapeHtml(step.message || "尚未执行")}</small></article>
  </div>
  <div class="section-title"><h2>剪辑提示词</h2><span>${result.editorialPrompt ? `${escapeHtml(result.editorialPrompt.analysisSource)} · ${result.editorialPrompt.deliveryCount} 个最终视频` : "等待 S4 分析"}</span></div>
  <div class="document-panel" id="editorialDocument"><div class="empty-state">${escapeHtml(result.editorialPrompt ? "正在加载剪辑提示词…" : "执行 S4 后会分析剧本、分镜、创作意图与最终视频。")}</div></div>
  <div class="section-title"><h2>验收报告</h2><span>自动规格与人工复核项</span></div>
  <div class="document-panel" id="acceptanceDocument"><div class="empty-state">${escapeHtml(step.message || "执行 S4 后显示验收报告。")}</div></div>`;
}

function renderS5() {
  const step = latestState?.steps?.S5 || { status: "idle" };
  const s4 = latestState?.steps?.S4;
  const result = s4?.result || {};
  const editorial = result.editorialPrompt;
  const ready = s4?.status === "success" && editorial;
  return `${workspaceHeader(
    "S5 · EDITOR HANDOFF",
    "交付剪辑",
    "当前为交付占位步骤：只读取 S4 验收与剪辑提示词，建立后续剪辑工程师交接上下文。",
    `<button class="button primary" data-action="run-step" data-step="S5" ${ready ? "" : "disabled"}>读取 S4 并准备交付</button>`,
  )}
  ${pauseCard()}
  <div class="acceptance-grid">
    <article class="metric-card"><span>S4 验收</span><strong>${ready ? `${result.passed}/${result.total}` : "—"}</strong><small>自动检查通过镜数</small></article>
    <article class="metric-card"><span>剪辑分析</span><strong>${editorial ? escapeHtml(String(editorial.analysisSource).includes("DeepSeek") ? "DeepSeek" : "规则降级") : "—"}</strong><small>${editorial ? `${editorial.deliveryCount} 个最终视频` : "尚无剪辑提示词"}</small></article>
    <article class="metric-card"><span>S5 状态</span><strong>${escapeHtml(STATUS_LABEL[step.status] || step.status)}</strong><small>${escapeHtml(step.message || "等待 S4")}</small></article>
  </div>
  <section class="delivery-placeholder">
    <div class="mini-head"><strong>后续开发占位</strong><span>S5</span></div>
    <p>当前步骤不会复制、剪辑或发送文件。下一阶段将在 S5 扩展剪辑任务包、音乐字幕、版本回传和批注流程。</p>
    <div class="inline-actions wrap">
      <a class="button ghost ${editorial ? "" : "disabled"}" href="${editorial ? "/api/media?path=" + encodeURIComponent("03_任务单/剪辑提示词.md") : "#"}" target="_blank">打开剪辑提示词</a>
      <a class="button ghost ${editorial ? "" : "disabled"}" href="${editorial ? "/api/media?path=" + encodeURIComponent("成品/交付清单.csv") : "#"}" target="_blank">打开视频交付清单</a>
    </div>
  </section>
  <div class="document-panel" id="handoffDocument"><div class="empty-state">${step.status === "success" ? "S5 已读取 S4 结果，可进入后续剪辑交付开发。" : "执行 S5 后生成交付上下文。"}</div></div>`;
}

function renderWorkspace() {
  const signature = JSON.stringify({
    project: latestState?.project?.name,
    activeStep,
    selectedShotId,
    materialFilter,
    draftFilter,
    injection: injectionData?.shotId,
    statuses: Object.fromEntries(Object.entries(latestState?.steps || {}).map(([id, step]) => [id, step.status])),
    shots: latestState?.shots?.length,
    media: [latestState?.media?.materials?.length, latestState?.media?.drafts?.length],
  });
  if (signature === workspaceSignature) return;
  workspaceSignature = signature;
  $("#workspace").innerHTML = ({
    S0: renderS0,
    S1: renderS1,
    S2: renderS2,
    S3a: renderS3a,
    S3b: renderS3b,
    S3c: renderS3c,
    S4: renderS4,
    S5: renderS5,
  }[activeStep] || renderS0)();
  if (activeStep === "S1" && previewMode !== "S1") loadDocument("01_剧本分镜/剧本.md", "#s1Document");
  if (activeStep === "S4") loadDocument("03_任务单/验收报告.md", "#acceptanceDocument");
  if (activeStep === "S4") loadDocument("03_任务单/剪辑提示词.md", "#editorialDocument");
  if (activeStep === "S5" && latestState?.steps?.S5?.status === "success") loadDocument("03_任务单/S5_交付上下文.json", "#handoffDocument");
}

function renderInspector() {
  const signature = JSON.stringify({
    activeStep,
    selectedShotId,
    project: latestState?.project?.name,
    status: latestState?.steps?.[activeStep]?.status,
    media: [latestState?.media?.materials?.length, latestState?.media?.drafts?.length],
    injection: Boolean(injectionData),
  });
  if (signature === inspectorSignature) return;
  inspectorSignature = signature;
  const body = $("#inspectorBody");
  $("#inspectorSubtitle").textContent = activeStep === "S2" ? "当前镜头" : "当前步骤";
  if (!latestState?.project) {
    body.innerHTML = '<div class="empty-state">新建项目后显示上下文。</div>';
    return;
  }
  if (activeStep === "S2" && !injectionData) {
    const shot = selectedShot();
    if (!shot) {
      body.innerHTML = '<div class="empty-state">尚无镜头。</div>';
      return;
    }
    body.innerHTML = `<div class="inspector-shot-head"><span>${escapeHtml(shot.id)}</span><strong>${escapeHtml(shot.framing || "未设置景别")}</strong><small>${escapeHtml(shot.scene || "未设置场景")} · ${escapeHtml(shot.duration || "?")}s</small></div>
      <div class="inspector-fields">
        <label class="field">场景<input data-edit-field="scene" value="${attr(shot.scene || "")}"></label>
        <label class="field">景别<input data-edit-field="framing" value="${attr(shot.framing || "")}"></label>
        <label class="field">时长（秒）<input data-edit-field="duration" type="number" value="${attr(shot.duration || 15)}"></label>
        <label class="field">中文四段式<textarea data-edit-field="prompt" rows="8">${escapeHtml(shot.prompt || "")}</textarea></label>
        <label class="field">promptEn · 生图<textarea data-edit-field="promptEn" rows="7">${escapeHtml(shot.promptEn || "")}</textarea></label>
        <label class="field">promptMotion · 视频<textarea data-edit-field="promptMotion" rows="7">${escapeHtml(shot.promptMotion || "")}</textarea></label>
        <label class="field">negative<textarea data-edit-field="negative" rows="4">${escapeHtml(shot.negative || "")}</textarea></label>
      </div>
      <div class="inline-actions wrap">
        <button class="button primary" data-action="save-shot">保存本镜</button>
        <button class="button ghost" data-action="rerun-shot">重跑本镜</button>
        <button class="button ghost" data-action="open-injection" data-step="S3a" data-shot-id="${attr(shot.id)}">注入视图</button>
      </div>`;
    return;
  }
  if (activeStep === "S3a") {
    const material = latestState.media?.materials?.find((item) => item.shotId === selectedShotId)
      || latestState.media?.materials?.[0];
    body.innerHTML = `<div class="inspector-section"><div class="mini-head"><strong>起稿工作流</strong><span>approved only</span></div><p class="hint">在“工作流”弹窗中切换 S3a 工作流。提交时会再次执行纯净体检。</p></div>
      ${material ? `<div class="inspector-section"><div class="mini-head"><strong>${escapeHtml(material.shotId)}</strong><span>${material.candidates.length} 候选</span></div>
      ${material.selected ? `<img class="inspector-image" src="${attr(material.selected.url)}" alt="">` : ""}
      <button class="button ghost full" data-open-material="${attr(material.shotId)}" data-media-path="${attr(material.selected?.path || "")}">打开候选对比</button></div>` : '<div class="empty-state">尚无素材。</div>'}`;
    return;
  }
  if (activeStep === "S3b" || activeStep === "S3c") {
    const shot = selectedShot();
    body.innerHTML = `<div class="inspector-section"><div class="mini-head"><strong>${activeStep === "S3c" ? "可选超分链" : "低显存基础链"}</strong><span>${activeStep === "S3c" ? "高显存" : "12 GB 档"}</span></div><p class="hint">${activeStep === "S3c" ? "启用 4x-UltraSharp 逐帧超分后再 RIFE。建议单镜执行；显存不足时回退 S3b 草稿。" : "原生 576×1024 / 90 帧，RIFE 4× 到约 15 秒。超分链会在提交前折叠，不额外加载模型。"}</p></div>
      <div class="inspector-section"><div class="mini-head"><strong>运动绑定</strong><span>meta.motion</span></div><p class="hint">${activeStep} 只把当前镜头 promptMotion 写入显式 motion 节点。</p></div>
      ${shot ? `<div class="inspector-section"><div class="mini-head"><strong>${escapeHtml(shot.id)}</strong><span>${escapeHtml(shot.duration || 15)}s</span></div><div class="motion-preview ${shot.promptMotion ? "" : "missing"}">${escapeHtml(shot.promptMotion || `promptMotion 缺失，${activeStep} 将被阻断`)}</div><button class="button ghost full" data-action="open-injection" data-step="${activeStep}" data-shot-id="${attr(shot.id)}">查看视频注入</button></div>` : ""}`;
    return;
  }
  if (activeStep === "S4") {
    const editorial = latestState.steps?.S4?.result?.editorialPrompt;
    body.innerHTML = `<div class="inspector-section"><div class="mini-head"><strong>剪辑提示词</strong><span>${editorial ? "已生成" : "待生成"}</span></div>
      ${editorial ? `<p class="hint">${escapeHtml(editorial.analysisSource)} · ${editorial.deliveryCount} 个最终视频</p><a class="button ghost full" href="/api/media?path=${encodeURIComponent("03_任务单/剪辑提示词.md")}" target="_blank">打开剪辑提示词</a>` : '<p class="hint">重新执行 S4 后生成。</p>'}
    </div>
    <div class="checklist">
      <label><input type="checkbox">连续镜头角色与服装稳定</label>
      <label><input type="checkbox">画面无手指、五官、字幕与水印问题</label>
      <label><input type="checkbox">视频动作与 promptMotion 一致</label>
      <label><input type="checkbox">视频为 15 秒、9:16、H.264 High 8-bit、AAC</label>
      <label><input type="checkbox">审美节奏和镜头衔接通过</label>
    </div>`;
    return;
  }
  if (activeStep === "S5") {
    const s4 = latestState.steps?.S4;
    const result = s4?.result || {};
    const editorial = result.editorialPrompt;
    body.innerHTML = `<div class="inspector-section"><div class="mini-head"><strong>S4 输入</strong><span>${escapeHtml(s4?.status || "idle")}</span></div>
      <p class="hint">${s4?.status === "success" ? `验收 ${result.passed || 0}/${result.total || 0} 镜` : "S5 需要先完成 S4"}</p>
      <p class="hint">${editorial ? `剪辑分析：${escapeHtml(editorial.analysisSource)}` : "剪辑提示词尚未生成"}</p></div>
      <div class="inspector-section"><div class="mini-head"><strong>交付占位</strong><span>只读</span></div>
      <p class="hint">S5 当前只汇总验收结果和交付文件，不执行复制、剪辑或外发。</p></div>`;
    return;
  }
  body.innerHTML = `<div class="inspector-section"><div class="mini-head"><strong>${escapeHtml(latestState.project.name)}</strong><span>${escapeHtml(latestState.project.status || "active")}</span></div>
    <p class="hint">${escapeHtml(latestState.project.root || "")}</p></div>
    <div class="inspector-section"><div class="mini-head"><strong>ComfyUI</strong><span>${latestState.comfy?.online ? "在线" : "离线"}</span></div>
    <p class="hint">${latestState.comfy?.online ? `${escapeHtml(latestState.comfy.device)} · 空闲 ${formatBytes(latestState.comfy.vramFree)}` : "S3 会优先打开桌面端。"}</p></div>`;
}

function isBusy() {
  return Boolean(latestState?.runningStep || latestState?.pipelineRunning);
}

async function refresh(force = false) {
  try {
    latestState = await api("/api/state");
    if (!latestState.project) activeStep = "S0";
    renderTop();
    renderLive();
    renderNav();
    if (force) {
      workspaceSignature = "";
      inspectorSignature = "";
    }
    renderWorkspace();
    renderInspector();
  } catch (error) {
    $("#health").className = "health waiting";
    $("#health").innerHTML = "<i></i>控制台连接失败";
    showToast(error.message, true);
  } finally {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => refresh(false), 1500);
  }
}

async function runStep(step, extra = {}) {
  try {
    await api("/api/run", {
      method: "POST",
      body: JSON.stringify({ step, ...extra }),
    });
    activeStep = step;
    showToast(`${step} 已开始`);
    await refresh(true);
  } catch (error) {
    showToast(error.message, true);
  }
}

async function saveSource() {
  const text = $("#sourceText")?.value?.trim() || "";
  if (!text) return showToast("请先输入原始内容", true);
  const type = $('input[name="sourceType"]:checked')?.value || "故事大纲";
  const requirements = {};
  $$("[data-requirement]").forEach((input) => {
    requirements[input.dataset.requirement] = input.value.trim();
  });
  try {
    await api("/api/source", {
      method: "POST",
      body: JSON.stringify({
        text,
        type,
        source: "console",
        requirements,
      }),
    });
    sourceDirty = false;
    showToast("原始输入已保存到当前项目");
    await refresh(true);
  } catch (error) {
    showToast(error.message, true);
  }
}

function setProjectDialogBusy(busy) {
  creatingProject = busy;
  const button = $("#createProjectConfirm");
  button.disabled = busy;
  button.textContent = busy ? "创建中…" : "创建项目";
  $("#newProjectName").disabled = busy;
}

function setProjectDialogError(message = "") {
  const box = $("#projectFormError");
  box.hidden = !message;
  box.textContent = message;
}

function openProjectDialog() {
  if (!$("#projectDialog").open) {
    $("#newProjectName").value = "";
    setProjectDialogError("");
    setProjectDialogBusy(false);
    $("#projectDialog").showModal();
  }
  queueMicrotask(() => $("#newProjectName")?.focus());
}

function closeProjectDialog() {
  if (creatingProject) return;
  setProjectDialogError("");
  $("#projectDialog").close();
}

async function createProjectFromDialog() {
  if (creatingProject) return;
  const name = $("#newProjectName").value.trim();
  if (!name) {
    setProjectDialogError("请输入项目名称。");
    $("#newProjectName").focus();
    return;
  }
  setProjectDialogError("");
  setProjectDialogBusy(true);
  try {
    await api("/api/projects", {
      method: "POST",
      body: JSON.stringify({ name }),
    });
    setProjectDialogBusy(false);
    $("#projectDialog").close();
    $("#newProjectName").value = "";
    sourceProject = "";
    selectedShotId = "";
    injectionData = null;
    activeStep = "S0";
    workspaceSignature = "";
    inspectorSignature = "";
    showToast(`项目 ${name} 已创建`);
    await refresh(true);
  } catch (error) {
    setProjectDialogError(error.message || "创建项目失败，请查看服务日志。");
  } finally {
    if ($("#projectDialog").open) setProjectDialogBusy(false);
  }
}

function collectS1Payload() {
  const payload = {};
  $$("[data-s1-field]").forEach((input) => {
    payload[input.dataset.s1Field] = input.value;
  });
  return payload;
}

async function commitS1() {
  try {
    await api("/api/commit", {
      method: "POST",
      body: JSON.stringify({ step: "S1", payload: collectS1Payload() }),
    });
    showToast("S1 已落盘");
    await refresh(true);
  } catch (error) {
    showToast(error.message, true);
  }
}

async function commitS2() {
  const draft = latestState?.steps?.S2?.result?.draft;
  if (!draft) return showToast("没有待确认的 S2 草稿", true);
  try {
    await api("/api/commit", {
      method: "POST",
      body: JSON.stringify({
        step: "S2",
        payload: {
          roleCards: draft.roleCards,
          scenes: draft.scenes,
          codexTask: draft.codexTask,
          completion: draft.completion,
          workflow: draft.workflow,
          shots: draft.shots,
        },
      }),
    });
    previewMode = null;
    showToast("S2 提示词包已落盘");
    await refresh(true);
  } catch (error) {
    showToast(error.message, true);
  }
}

function editedShotFromInspector() {
  const shot = { ...selectedShot() };
  $$("[data-edit-field]").forEach((input) => {
    const field = input.dataset.editField;
    shot[field] = field === "duration" ? Number(input.value) : input.value;
  });
  shot.promptEn = shot.promptEn || shot.prompt_en || "";
  shot.promptMotion = shot.promptMotion || shot.prompt_motion || "";
  return shot;
}

async function saveShot() {
  const shot = editedShotFromInspector();
  if (!shot?.id) return;
  const draft = latestState?.steps?.S2?.result?.draft;
  if (previewMode === "S2" && Array.isArray(draft?.shots)) {
    const index = draft.shots.findIndex((item) => item.id === shot.id);
    if (index >= 0) draft.shots[index] = { ...draft.shots[index], ...shot };
    showToast(`${shot.id} 已更新到待确认草稿`);
    workspaceSignature = "";
    inspectorSignature = "";
    renderWorkspace();
    renderInspector();
    return;
  }
  try {
    await api(`/api/shots/${encodeURIComponent(shot.id)}`, {
      method: "PUT",
      body: JSON.stringify(shot),
    });
    showToast(`${shot.id} 已保存`);
    await refresh(true);
  } catch (error) {
    showToast(error.message, true);
  }
}

async function rerunShot() {
  const shot = editedShotFromInspector();
  if (!shot?.id) return;
  try {
    showToast(`正在重写 ${shot.id}`);
    const result = await api("/api/s2/rerun-shot", {
      method: "POST",
      body: JSON.stringify({ shot }),
    });
    const target = currentShots();
    const index = target.findIndex((item) => item.id === shot.id);
    if (index >= 0) {
      if (previewMode === "S2") latestState.steps.S2.result.draft.shots[index] = result.shot;
      else {
        await api(`/api/shots/${encodeURIComponent(shot.id)}`, {
          method: "PUT",
          body: JSON.stringify(result.shot),
        });
      }
    }
    workspaceSignature = "";
    inspectorSignature = "";
    if (previewMode === "S2") renderWorkspace(), renderInspector();
    else await refresh(true);
    showToast(`${shot.id} 已重写`);
  } catch (error) {
    showToast(error.message, true);
  }
}

async function openInjection(step, shotId) {
  try {
    injectionData = await api(`/api/injection?step=${encodeURIComponent(step)}&shotId=${encodeURIComponent(shotId)}`);
    activeStep = "S2";
    workspaceSignature = "";
    inspectorSignature = "";
    renderNav();
    renderWorkspace();
    renderInspector();
  } catch (error) {
    showToast(error.message, true);
  }
}

function openMaterial(shotId, path) {
  const item = latestState?.media?.materials?.find((material) => material.shotId === shotId);
  if (!item) return;
  $("#mediaDialogTitle").textContent = `${shotId} · 关键帧对比`;
  const cards = [
    ...item.candidates.map((image) => ({ ...image, kind: "候选" })),
    ...item.finals.map((image) => ({ ...image, kind: "成品" })),
  ];
  $("#mediaDialogBody").innerHTML = `<div class="dialog-asset-grid">${cards.map((image) =>
    `<article class="dialog-asset ${image.path === item.selected?.path ? "selected" : ""}">
      <button class="dialog-image" data-select-material="${attr(shotId)}" data-image-path="${attr(image.path)}" data-seed="${attr(item.meta?.seed || 0)}"><img src="${attr(image.url)}" alt=""></button>
      <footer><span>${escapeHtml(image.kind)}</span><strong>${escapeHtml(image.name)}</strong></footer>
    </article>`,
  ).join("")}</div>
  <div class="inline-actions modal-footer">
    <button class="button ghost" data-action="reroll-material" data-shot-id="${attr(shotId)}">用新 Seed 重抽</button>
    <span class="hint">点击图片即设为该镜关键帧；S3b 将使用这个相对路径。</span>
  </div>`;
  $("#mediaDialog").showModal();
}

async function selectMaterial(shotId, path, seed) {
  try {
    await api("/api/s3/select", {
      method: "POST",
      body: JSON.stringify({ id: shotId, keyframe: path, seed }),
    });
    $("#mediaDialog").close();
    showToast(`${shotId} 已选定关键帧`);
    await refresh(true);
  } catch (error) {
    showToast(error.message, true);
  }
}

async function rerollMaterial(shotId) {
  const seed = Math.floor(Math.random() * 9_000_000_000) + 1_000_000_000;
  try {
    await api("/api/run", {
      method: "POST",
      body: JSON.stringify({
        step: "S3a",
        only: [shotId],
        seedOverrides: { [shotId]: seed },
      }),
    });
    $("#mediaDialog").close();
    showToast(`${shotId} 已按 Seed ${seed} 重抽`);
    await refresh(true);
  } catch (error) {
    showToast(error.message, true);
  }
}

async function selectDraft(shotId, version) {
  try {
    await api("/api/drafts/select", {
      method: "POST",
      body: JSON.stringify({ id: shotId, version }),
    });
    showToast(`${shotId} 已把 ${version} 标记为回滚目标`);
  } catch (error) {
    showToast(error.message, true);
  }
}

async function loadWorkflows() {
  try {
    const data = await api("/api/workflows");
    currentWorkflows = data.workflows || [];
    currentWorkflowSettings = data.settings || {};
    const approved = (category) => currentWorkflows.filter((workflow) =>
      workflow.executable && workflow.meta?.category === category && workflow.meta?.status === "approved"
    );
    const buildOptions = (category, current) => {
      const options = approved(category);
      return `<option value="__default__">自动选择 approved ${category}</option>${options.map((workflow) =>
        `<option value="${attr(workflow.name)}" ${current === workflow.name ? "selected" : ""}>${escapeHtml(workflow.name)}</option>`
      ).join("")}`;
    };
    $("#s3aWorkflowSelect").innerHTML = buildOptions("image", currentWorkflowSettings.s3aWorkflow);
    $("#s3bWorkflowSelect").innerHTML = buildOptions("video", currentWorkflowSettings.s3bWorkflow);
    $("#workflowLibrary").innerHTML = currentWorkflows.map((workflow) => `<button class="workflow-item ${workflow.executable ? "ok" : "blocked"}" data-workflow="${attr(workflow.name)}">
      <div><strong>${escapeHtml(workflow.name)}</strong><span>${escapeHtml(workflow.meta?.category || "other")} · ${escapeHtml(workflow.meta?.status || "draft")}</span></div>
      <span class="status-pill ${workflow.executable ? "done" : "error"}">${workflow.executable ? "可执行" : "阻断"}</span>
      ${workflow.audit?.blockers?.length ? `<small>${escapeHtml(workflow.audit.blockers.join("；"))}</small>` : ""}
    </button>`).join("");
    $("#workflowHint").textContent = `根目录扫描到 ${currentWorkflows.length} 个工作流；归档区与 source 目录不参与。`;
  } catch (error) {
    $("#workflowHint").textContent = error.message;
  }
}

async function openWorkflowDialog() {
  $("#workflowDialog").showModal();
  await loadWorkflows();
}

function editWorkflow(name) {
  const workflow = currentWorkflows.find((item) => item.name === name);
  if (!workflow) return;
  editingWorkflowName = name;
  $("#workflowEditorName").textContent = name;
  $("#workflowMetaEditor").value = workflow.meta
    ? JSON.stringify(workflow.meta, null, 2)
    : "// 该工作流没有能力卡\n{}";
}

async function saveWorkflowMeta(approve = false) {
  if (!editingWorkflowName) return showToast("先选择一个工作流", true);
  try {
    const meta = JSON.parse($("#workflowMetaEditor").value);
    if (approve) {
      await api("/api/workflows/meta", {
        method: "POST",
        body: JSON.stringify({ name: editingWorkflowName, meta }),
      });
      await api("/api/workflows/approve", {
        method: "POST",
        body: JSON.stringify({ name: editingWorkflowName }),
      });
      showToast(`${editingWorkflowName} 已 approved`);
    } else {
      await api("/api/workflows/meta", {
        method: "POST",
        body: JSON.stringify({ name: editingWorkflowName, meta }),
      });
      showToast("meta 已保存为 draft");
    }
    await loadWorkflows();
  } catch (error) {
    showToast(error.message, true);
  }
}

async function parameterizeWorkflow() {
  if (!editingWorkflowName) return showToast("先选择一个工作流", true);
  try {
    const result = await api("/api/workflows/parameterize", {
      method: "POST",
      body: JSON.stringify({ name: editingWorkflowName }),
    });
    $("#workflowImportReport").hidden = false;
    $("#workflowImportReport").textContent = `已生成参数化副本：${result.file}\n变更 ${result.changes.length} 项\n${JSON.stringify(result.audit, null, 2)}`;
    await loadWorkflows();
  } catch (error) {
    showToast(error.message, true);
  }
}

async function importWorkflowFile(file) {
  if (!file) return;
  try {
    const content = await file.text();
    const result = await api("/api/workflows/import", {
      method: "POST",
      body: JSON.stringify({ fileName: file.name, content }),
    });
    $("#workflowImportReport").hidden = false;
    $("#workflowImportReport").textContent = `导入：${result.file}\n格式：${result.sourceFormat}\n\n${JSON.stringify(result.audit, null, 2)}\n\n参数化建议：${result.suggestions.changes.length} 项`;
    await loadWorkflows();
    editWorkflow(result.file);
  } catch (error) {
    showToast(error.message, true);
  }
}

async function loadModelSettings() {
  const data = await api("/api/model-settings");
  currentProviders = data.providers || [];
  $("#providerSelect").innerHTML = currentProviders.map((provider) =>
    `<option value="${attr(provider.id)}">${escapeHtml(provider.label)}</option>`
  ).join("");
  $("#providerSelect").value = data.active || "ark";
  applyProvider();
}

function applyProvider() {
  const provider = currentProviders.find((item) => item.id === $("#providerSelect").value);
  if (!provider) return;
  $("#modelBase").value = provider.baseUrl || "";
  $("#modelName").value = provider.model || "";
  $("#modelKey").value = "";
  $("#modelKey").placeholder = provider.apiKeyMasked ? `当前 ${provider.apiKeyMasked}，留空不修改` : "留空不修改";
  $("#modelHint").textContent = provider.needsKey ? "Key 只写入 config 下对应 env 文件。" : "本地兼容端点可不填 Key。";
}

async function saveModelSettings() {
  try {
    await api("/api/model-settings", {
      method: "PUT",
      body: JSON.stringify({
        providerId: $("#providerSelect").value,
        baseUrl: $("#modelBase").value,
        model: $("#modelName").value,
        apiKey: $("#modelKey").value,
        active: true,
      }),
    });
    showToast("模型设置已保存");
    await loadModelSettings();
  } catch (error) {
    showToast(error.message, true);
  }
}

async function pauseAction(action) {
  const step = latestState?.runningStep || latestState?.pause?.step || activeStep;
  const extra = {};
  if (action === "restart") {
    if (!window.confirm("从头开始会把当前项目内旧产物移动到 _pause_archive，并保留原始输入。继续？")) return;
    extra.confirm = true;
  }
  try {
    await api("/api/pause-action", {
      method: "POST",
      body: JSON.stringify({ action, step, ...extra }),
    });
    showToast(action === "checkpoint" ? "检查点已保存并继续" : "暂停操作已执行");
    await refresh(true);
  } catch (error) {
    showToast(error.message, true);
  }
}

function bindEvents() {
  document.addEventListener("click", async (event) => {
    const stepButton = event.target.closest("[data-step]");
    if (stepButton && !stepButton.dataset.action) {
      activeStep = stepButton.dataset.step;
      injectionData = null;
      workspaceSignature = "";
      inspectorSignature = "";
      renderNav();
      renderWorkspace();
      renderInspector();
      return;
    }
    const shotCard = event.target.closest("[data-select-shot]");
    if (shotCard && !event.target.closest("button[data-action], button[data-open-material]")) {
      setSelectedShot(shotCard.dataset.selectShot);
      return;
    }
    const action = event.target.closest("[data-action]")?.dataset.action;
    if (!action) {
      const material = event.target.closest("[data-open-material]");
      if (material) openMaterial(material.dataset.openMaterial, material.dataset.mediaPath);
      const selectMaterialButton = event.target.closest("[data-select-material]");
      if (selectMaterialButton) selectMaterial(
        selectMaterialButton.dataset.selectMaterial,
        selectMaterialButton.dataset.imagePath,
        selectMaterialButton.dataset.seed,
      );
      return;
    }
    const target = event.target.closest("[data-action]");
    if (action === "new-project") return openProjectDialog();
    if (action === "save-source") return saveSource();
    if (action === "detect-type") {
      const text = $("#sourceText")?.value || "";
      let type = "自由文本（其他）";
      if (/第\s*[一二三四五六七八九十0-9]+\s*[章回节]/.test(text)) type = "小说原文";
      else if (/(内景|外景|场次|镜号|台词)/.test(text)) type = "剧本";
      else if (text.length < 900) type = "故事大纲";
      const radio = $(`input[name="sourceType"][value="${type}"]`);
      if (radio) radio.checked = true;
      showToast(`识别为 ${type}`);
      return;
    }
    if (action === "run-step") return runStep(target.dataset.step);
    if (action === "run-s3c-shot") return runStep("S3c", { only: [target.dataset.shotId] });
    if (action === "commit-s1") return commitS1();
    if (action === "commit-s2") return commitS2();
    if (action === "save-shot") return saveShot();
    if (action === "rerun-shot") return rerunShot();
    if (action === "open-injection") return openInjection(target.dataset.step, target.dataset.shotId);
    if (action === "close-injection") {
      injectionData = null;
      workspaceSignature = "";
      inspectorSignature = "";
      renderWorkspace();
      renderInspector();
      return;
    }
    if (action === "export-injection") {
      const blob = new Blob([JSON.stringify(injectionData?.workflow || {}, null, 2)], { type: "application/json" });
      const link = document.createElement("a");
      link.href = URL.createObjectURL(blob);
      link.download = `${injectionData?.shotId || "shot"}_${injectionData?.step || "workflow"}_materialized.json`;
      link.click();
      URL.revokeObjectURL(link.href);
      return;
    }
    if (action === "copy-shot") {
      const shot = currentShots().find((item) => item.id === target.dataset.shotId);
      try {
        await navigator.clipboard.writeText(shot?.[target.dataset.copyField] || "");
        showToast("提示词已复制");
      } catch {
        showToast("浏览器拒绝剪贴板访问", true);
      }
      return;
    }
    if (action === "reroll-material") return rerollMaterial(target.dataset.shotId);
    if (action === "select-draft") return selectDraft(target.dataset.shotId, target.dataset.version);
    if (action === "pause-restart") return pauseAction("restart");
    if (action === "pause-regenerate") return pauseAction("regenerate");
    if (action === "pause-checkpoint") return pauseAction("checkpoint");
    if (action === "pause-resume") {
      try {
        await api("/api/resume", {
          method: "POST",
          body: JSON.stringify({ step: latestState?.pause?.step || activeStep }),
        });
        showToast("暂停已解除");
        await refresh(true);
      } catch (error) {
        showToast(error.message, true);
      }
    }
  });

  document.addEventListener("input", (event) => {
    if (event.target.id === "sourceText") {
      sourceDirty = true;
      $("#sourceMeta").textContent = `${event.target.value.length} 字`;
    }
  });
  document.addEventListener("change", (event) => {
    if (event.target.id === "materialFilter") {
      materialFilter = event.target.value;
      workspaceSignature = "";
      renderWorkspace();
    }
    if (event.target.id === "draftFilter") {
      draftFilter = event.target.value;
      workspaceSignature = "";
      renderWorkspace();
    }
    if (event.target.id === "sourceFile" && event.target.files?.[0]) {
      loadSourceFile(event.target.files[0]);
    }
  });

  $("#projectSelect").addEventListener("change", async (event) => {
    if (!event.target.value) return;
    try {
      await api("/api/projects/switch", {
        method: "POST",
        body: JSON.stringify({ name: event.target.value }),
      });
      sourceProject = "";
      selectedShotId = "";
      injectionData = null;
      activeStep = "S0";
      showToast(`已切换到 ${event.target.value}`);
      await refresh(true);
    } catch (error) {
      showToast(error.message, true);
      renderTop();
    }
  });
  $("#newProjectButton").addEventListener("click", openProjectDialog);
  $("#closeProjectDialog").addEventListener("click", closeProjectDialog);
  $("#cancelProjectDialog").addEventListener("click", closeProjectDialog);
  $("#createProjectConfirm").addEventListener("click", createProjectFromDialog);
  $("#projectForm").addEventListener("submit", (event) => {
    event.preventDefault();
    void createProjectFromDialog();
  });
  $("#archiveButton").addEventListener("click", () => {
    if (!latestState?.project) return showToast("当前没有项目", true);
    $("#archiveConfirm").checked = false;
    $("#archiveConfirmButton").disabled = true;
    $("#archiveDialog").showModal();
  });
  $("#archiveConfirm").addEventListener("change", (event) => {
    $("#archiveConfirmButton").disabled = !event.target.checked;
  });
  $("#archiveForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (event.submitter?.value === "cancel" || !$("#archiveConfirm").checked) {
      $("#archiveDialog").close();
      return;
    }
    try {
      const result = await api("/api/projects/archive", {
        method: "POST",
        body: JSON.stringify({ name: latestState.project.name, confirm: true }),
      });
      $("#archiveDialog").close();
      showToast(`已归档：${result.zip}`);
      activeStep = "S0";
      await refresh(true);
    } catch (error) {
      showToast(error.message, true);
    }
  });

  $("#pauseButton").addEventListener("click", async () => {
    const step = latestState?.runningStep;
    if (!step) return showToast("当前没有运行中的步骤", true);
    try {
      await api("/api/pause", {
        method: "POST",
        body: JSON.stringify({ step, mode: "wait", reason: "用户手动暂停" }),
      });
      showToast("已请求在当前安全边界暂停");
      await refresh(true);
    } catch (error) {
      showToast(error.message, true);
    }
  });
  $("#openComfyButton").addEventListener("click", async () => {
    try {
      await api("/api/open-comfy", { method: "POST", body: "{}" });
      showToast("ComfyUI 桌面端已打开");
    } catch (error) {
      showToast(error.message, true);
    }
  });
  $("#openFolderButton").addEventListener("click", async () => {
    try {
      await api("/api/open-folder", { method: "POST", body: "{}" });
    } catch (error) {
      showToast(error.message, true);
    }
  });
  $("#workflowButton").addEventListener("click", openWorkflowDialog);
  $("#closeWorkflowDialog").addEventListener("click", () => $("#workflowDialog").close());
  $("#workflowRefreshButton").addEventListener("click", loadWorkflows);
  $("#workflowLibrary").addEventListener("click", (event) => {
    const item = event.target.closest("[data-workflow]");
    if (item) editWorkflow(item.dataset.workflow);
  });
  $("#workflowFile").addEventListener("change", async (event) => {
    await importWorkflowFile(event.target.files?.[0]);
    event.target.value = "";
  });
  $("#parameterizeWorkflowButton").addEventListener("click", parameterizeWorkflow);
  $("#saveWorkflowMetaButton").addEventListener("click", () => saveWorkflowMeta(false));
  $("#approveWorkflowButton").addEventListener("click", () => saveWorkflowMeta(true));
  $("#saveWorkflowSelection").addEventListener("click", async () => {
    try {
      await api("/api/workflows", {
        method: "PUT",
        body: JSON.stringify({
          s3aWorkflow: $("#s3aWorkflowSelect").value,
          s3bWorkflow: $("#s3bWorkflowSelect").value,
        }),
      });
      showToast("工作流选择已保存");
    } catch (error) {
      showToast(error.message, true);
    }
  });
  $("#modelButton").addEventListener("click", async () => {
    await loadModelSettings().catch((error) => showToast(error.message, true));
    $("#modelDialog").showModal();
  });
  $("#closeModelDialog").addEventListener("click", () => $("#modelDialog").close());
  $("#providerSelect").addEventListener("change", applyProvider);
  $("#modelSaveButton").addEventListener("click", saveModelSettings);
  $("#modelTestButton").addEventListener("click", async () => {
    try {
      const result = await api("/api/model-test", {
        method: "POST",
        body: JSON.stringify({
          providerId: $("#providerSelect").value,
          baseUrl: $("#modelBase").value,
          model: $("#modelName").value,
          apiKey: $("#modelKey").value,
        }),
      });
      showToast(result.ok ? `连接成功：${result.latencyMs}ms` : result.error, !result.ok);
    } catch (error) {
      showToast(error.message, true);
    }
  });
  $("#closeMediaDialog").addEventListener("click", () => $("#mediaDialog").close());
}

async function loadSourceFile(file) {
  if (/\.docx$/i.test(file.name)) {
    try {
      const response = await fetch("/api/upload-docx", {
        method: "POST",
        headers: {
          "Content-Type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          "X-Filename": encodeURIComponent(file.name),
        },
        body: file,
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "读取失败");
      $("#sourceText").value = data.text;
      sourceDirty = true;
      $("#sourceMeta").textContent = `${data.characters} 字 · ${file.name}`;
    } catch (error) {
      showToast(error.message, true);
    }
    return;
  }
  try {
    $("#sourceText").value = await file.text();
    sourceDirty = true;
    $("#sourceMeta").textContent = `${$("#sourceText").value.length} 字 · ${file.name}`;
  } catch (error) {
    showToast(error.message, true);
  }
}

bindEvents();
refresh(true);
