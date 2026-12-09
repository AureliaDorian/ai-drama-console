# AI Drama Console · AI 短剧总控台

A local-first production console for AI short dramas. It turns one idea into a shot-by-shot pipeline — script, storyboard, per-shot prompts, keyframes, image-to-video clips, HD re-renders, review notes and a delivery hand-off — while driving your own ComfyUI instance and keeping every asset inside a per-project folder.

一个本地运行的 AI 短剧总控台：把一个想法推进成完整的镜头流水线（剧本 → 分镜 → 镜头提示词 → 关键帧 → 图生视频 → 高清复渲 → 验收 → 交付上下文），驱动你自己的 ComfyUI，并把所有素材收在每个项目目录里。

Zero third-party dependencies · Node.js ≥ 20 · Windows first, macOS/Linux supported via env vars · MIT

![console](docs/screenshots/console.png)

---

## English

### Why another AI video tool?

Most AI video tools are cloud SaaS: your prompts, your assets and your money all live on someone else's machine. This console takes the opposite position:

- **Local-first.** ComfyUI stays on your machine. The console only orchestrates it over `127.0.0.1`; it never uploads your footage anywhere.
- **Project-shaped, not chat-shaped.** A drama is not one prompt. The console enforces the boring but decisive parts: per-shot prompt fields, seeds, workflow contracts, manifests and reproducible runs.
- **Workflow discipline.** Imported ComfyUI graphs must pass a purity check (no hardcoded prompts, images or seeds) and declare explicit prompt bindings before they can run.
- **No lock-in.** Zero runtime dependencies, plain JSON on disk, no database. Every unit of work is a file you can read, diff and back up.

### The pipeline

| Step | What happens | Output |
|---|---|---|
| S0 | Raw idea / document in | task & requirement fields |
| S1 | Script and storyboard, with an optional LLM persona | `01_剧本分镜/` |
| S2 | Per-shot prompts: visual, negative, English, motion | `02_提示词包/shots.json` |
| S3a | Keyframe generation for every shot | `04_素材/<shot>/*.png` |
| S3b | Image-to-video, with per-shot motion prompts | `05_草稿/<version>/*.mp4` |
| S3c | HD re-render: upscale + RIFE interpolation | versioned clips |
| S4 | Review report and editing notes | `03_任务单/剪辑提示词.*` |
| S5 | Delivery context for the final cut | `03_任务单/S5_交付上下文.json` |

Every ComfyUI submission appends a record to the project `manifest.json` (shot, seed, workflow, prompt id, duration, output path) and writes the executable API graph under `03_任务单/执行工作流/`, so a run can be reproduced later.

### Features

- **Project isolation** — each project gets its own folder, run state and manifest; media endpoints refuse paths outside the active project.
- **Workflow purity contract** — blocks hardcoded long prompts, hardcoded `LoadImage` inputs, unparameterised seeds/sizes, orphan nodes and unapproved workflows; shows a before → after injection preview.
- **Live ComfyUI telemetry** — WebSocket aggregation of `/ws`, `/queue` and `/history`; node title, progress, queue depth, elapsed time and socket status on one rail.
- **Model providers** — Volcengine Ark (Doubao), DeepSeek, Kimi/Moonshot, any OpenAI-compatible endpoint, local Ollama/LM Studio; keys stay server-side and are masked in the UI.
- **Review without pretending** — if no text model is configured, S4 labels its output `rules-fallback` instead of faking model results.
- **Portable config** — machine differences live in `config/local.json` or env vars; no paths are hardcoded in the source.

### Requirements

- Node.js 20+ (no `npm install` needed).
- ComfyUI (Desktop or standalone) reachable at `http://127.0.0.1:8188` for the generation steps — S0–S2 and the UI work without it.
- The models referenced by the bundled workflows (Z-Image Turbo, MiniMax H3, upscalers, RIFE). Missing models fail loudly at submit time.
- ffmpeg/ffprobe on `PATH` for video probing; otherwise point `FFMPEG_PATH` / `FFPROBE_PATH` at your binaries.
- Optional: an OpenAI-compatible text model for S1/S4 quality.

### Quick start

```bash
git clone https://github.com/AureliaDorian/ai-drama-console.git
cd ai-drama-console

# 1. machine-specific config (never committed)
cp config/local.example.json config/local.json

# 2. syntax check + smoke test (no ComfyUI needed)
npm run check
npm run smoke

# 3. a demo project with three shots (sample data)
npm run demo

# 4. start
npm start          # http://127.0.0.1:8899
```

On Windows you can also double-click `console/start.bat`.

### Configure ComfyUI

Edit `config/local.json`:

```json
{
  "comfy": {
    "baseUrl": "http://127.0.0.1:8188",
    "desktopExe": "D:\\ComfyUI\\Comfy Desktop\\Comfy Desktop.exe",
    "inputDir": "D:\\ComfyUI\\input"
  },
  "media": { "ffmpegPath": "", "ffprobePath": "" }
}
```

Only `baseUrl` is required when ComfyUI is already running. Env vars (`COMFY_URL`, `COMFY_DESKTOP_EXE`, `COMFY_INPUT_DIR`, `FFMPEG_PATH`, …) take precedence, so you can also keep a completely separate config directory and set `DRAMA_TEAM_ROOT`.

### Project layout

```
projects/<name>/
  01_剧本分镜/    script & storyboard
  02_提示词包/    shots.json — prompt / negative / promptEn / promptMotion
  03_任务单/      task sheets, executable workflows, review, delivery context
  04_素材/        generated keyframes and stills
  05_草稿/        versioned drafts (videos)
  06_参考图/      reference images
  project.json   manifest.json
```

### Workflows

Bundled templates live in `workflows/`; the contract is documented in [docs/WORKFLOW_CONTRACT.md](docs/WORKFLOW_CONTRACT.md). To add your own: export an **API** graph from ComfyUI, import it, fix the purity findings, parameterise seeds/sizes/prefixes, attach a `meta.json` capability card, then approve it. Only approved workflows appear in S3a/S3b.

### Architecture

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the module map, config resolution order and the full HTTP API table.

### Security

Local-only by design: binds to `127.0.0.1`, no auth, no telemetry, no outbound calls except your configured model endpoint and your own ComfyUI. Keys live in `config/*.env` and are masked in every response. Details and reporting guidance in [docs/SECURITY.md](docs/SECURITY.md).

### Status & roadmap

0.1.0 is an honest early release: S0–S4 work end to end on Windows with ComfyUI Desktop; S5 only assembles delivery context. Known gaps:

- S5 does not cut, copy or publish anything yet.
- Video specs (9:16, 576×1024 generation, 720×1280 export, RIFE 4×) are tuned for the bundled MiniMax H3 workflow.
- macOS/Linux are configurable but not yet tested end to end.
- UI is Chinese-only for now; i18n is welcome.

### Contributing

Issues and PRs are welcome — see [docs/CONTRIBUTING.md](docs/CONTRIBUTING.md). Run `npm run check && npm run smoke` before opening a PR.

### License

MIT © 2026 AureliaDorian. Bundled workflows reference third-party model files that are **not** included; check their licences before commercial use.

---

## 中文

### 这是什么

一个跑在自己电脑上的 AI 短剧生产控制台。它不替你生成视频，而是把「一部短剧」拆成可管理、可复现的步骤，然后驱动你本机的 ComfyUI 一步步做出来：

- **本地优先**：素材不出本机，控制台只通过 `127.0.0.1` 调用 ComfyUI。
- **按项目管理**：每个项目独立目录、独立运行状态、独立 manifest，不混素材。
- **工作流契约**：导入的 ComfyUI 工作流必须通过纯净体检（无写死提示词/图片/seed），并声明显式提示词绑定才能执行。
- **零依赖**：纯 Node.js，数据就是磁盘上的 JSON，没有数据库、没有云端账号。

### 流程

S0 输入 → S1 剧本分镜 → S2 镜头提示词 → S3a 关键帧 → S3b 图生视频 → S3c 高清复渲 → S4 验收与剪辑提示词 → S5 交付上下文。

每次提交 ComfyUI 都会往项目 `manifest.json` 追加记录（镜头、seed、工作流、prompt id、耗时、产出路径），并把可执行 API 工作流写进 `03_任务单/执行工作流/`，方便日后复现。

### 功能

- **项目隔离**：媒体接口只允许读当前项目内的文件，路径穿越直接拒绝。
- **工作流体检**：阻断长文本残留、硬编码图片、未参数化 seed/尺寸、孤立节点、未审批工作流；注入前显示 before → after 预览。
- **ComfyUI 实时状态**：聚合 `/ws`、`/queue`、`/history`，显示当前节点、进度、队列、耗时与连接状态。
- **多模型 Provider**：火山方舟（豆包）、DeepSeek、Kimi、自定义 OpenAI 兼容、本地 Ollama；Key 只在后端，前端只见掩码。
- **不假装有模型**：没配文本模型时，S4 明确标记 `rules-fallback`，不冒充模型结果。
- **配置可移植**：本机差异全部走 `config/local.json` 或环境变量，源码里没有写死路径。

### 环境要求

- Node.js 20+（不需要 `npm install`）。
- ComfyUI（Desktop 或独立版）运行在 `http://127.0.0.1:8188`；只做 S0–S2 和界面不需要它。
- 内置工作流引用的模型：Z-Image Turbo、MiniMax H3、超分模型、RIFE。缺模型会在提交时报错，不会静默降级。
- ffmpeg / ffprobe 在 `PATH` 里，或用 `FFMPEG_PATH` / `FFPROBE_PATH` 指定。
- 可选：任意 OpenAI 兼容文本模型，用于 S1/S4。

### 快速开始

```bash
git clone https://github.com/AureliaDorian/ai-drama-console.git
cd ai-drama-console

cp config/local.example.json config/local.json   # 本机配置，不入库
npm run check                                    # 语法体检
npm run smoke                                    # 接口冒烟，不依赖 ComfyUI
npm run demo                                     # 生成三镜演示项目（示例数据）
npm start                                        # http://127.0.0.1:8899
```

Windows 也可以直接双击 `console/start.bat`。

### 配置 ComfyUI

编辑 `config/local.json`，填 `comfy.baseUrl`（ComfyUI 已启动时只需这一项）；需要「打开 ComfyUI」按钮时再填 `desktopExe`。也可以全部用环境变量：`COMFY_URL`、`COMFY_DESKTOP_EXE`、`COMFY_INPUT_DIR`、`FFMPEG_PATH`、`DRAMA_TEAM_ROOT`。

### 目录

```
projects/<项目>/
  01_剧本分镜/  02_提示词包/  03_任务单/
  04_素材/      05_草稿/      06_参考图/
  project.json  manifest.json
```

`shots.json` 的单镜字段：`id`、`scene`、`framing`、`duration`、`prompt`（中文四段式）、`negative`、`promptEn`、`promptMotion`（为空时 S3b 会阻断）。

### 工作流

内置模板在 `workflows/`，契约见 [docs/WORKFLOW_CONTRACT.md](docs/WORKFLOW_CONTRACT.md)。自定义流程：从 ComfyUI 导出 **API** 格式 → 导入 → 按体检结果修正 → 参数化 seed/尺寸/前缀 → 补 `meta.json` 能力卡 → 审批通过后才出现在 S3a/S3b。

### 安全

只监听 `127.0.0.1`，无鉴权、无遥测；Key 存在 `config/*.env`（已被 `.gitignore` 排除），所有响应只返回掩码。细节见 [docs/SECURITY.md](docs/SECURITY.md)。

### 状态

0.1.0 是早期但可用的版本：Windows + ComfyUI Desktop 下 S0–S4 可跑通；S5 目前只汇总交付上下文，不执行剪辑。界面暂为中文。

### 许可证

MIT © 2026 AureliaDorian。内置工作流只引用第三方模型文件名，不附带权重，商用前请自行确认模型许可证。
