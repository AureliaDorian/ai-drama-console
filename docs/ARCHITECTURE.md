# 架构说明

控制台是零第三方依赖的 Node.js 本地服务，负责把一个短剧项目从创作输入推进到交付上下文。它自己不做模型推理：图像与视频由本机 ComfyUI 执行，文本由可选的 OpenAI 兼容接口生成。

## 运行形态

```
浏览器 (public/)  ──HTTP──▶  server.mjs  ──HTTP/WS──▶  ComfyUI 127.0.0.1:8188
                                 │
                                 ├── lib/workflows.mjs  工作流体检、参数化、注入、物化
                                 ├── lib/comfy-live.mjs WS 进度/队列/超时
                                 ├── lib/comfy-desktop.mjs Desktop 实例与 Editor 副本
                                 ├── lib/archive.mjs    素材、草稿版本、manifest
                                 └── lib/projects.mjs   项目隔离与路径守卫
```

- 服务只监听 `127.0.0.1`，默认端口 `8899`（`PORT` 可覆盖）。
- 端口被占用时不会强制结束占用进程，直接报错退出。
- 控制台不启动、不关闭用户的 ComfyUI 桌面端；只在 `/api/open-comfy` 时尝试拉起。

## 目录

| 路径 | 说明 |
|---|---|
| `console/server.mjs` | HTTP 路由、项目 API、工作流导入、注入预览、媒体流 |
| `console/lib/config.mjs` | 路径与配置解析（环境变量 → `config/local.json` → 默认值） |
| `console/lib/pipeline.mjs` | S0–S5 步骤编排与状态机 |
| `console/lib/workflows.mjs` | 纯净契约校验、参数化建议、注入与物化 |
| `console/lib/comfy.mjs` | 上传、提交、下载、S3a/S3b 编排 |
| `console/lib/comfy-live.mjs` | WebSocket 实时状态聚合 |
| `console/lib/comfy-desktop.mjs` | 定位 Desktop 实例与 Editor 侧栏副本 |
| `console/lib/archive.mjs` | 素材/草稿版本、manifest、媒体索引 |
| `console/lib/project-archive.mjs` | 项目整体归档与无 Key ZIP |
| `console/lib/media.mjs` | ffmpeg/ffprobe 探测与视频规格 |
| `console/lib/llm.mjs` | OpenAI 兼容文本调用与 Key 脱敏 |
| `console/lib/editorial.mjs` | S4 验收与剪辑提示词 |
| `console/lib/superstudio.mjs` | SuperStudio 工作流模板与绑定 |
| `config/` | 本机配置与模型 Key（不入库） |
| `workflows/` | 可执行工作流 JSON + meta 能力卡 |
| `roles/` | 剧本分镜、提示词工程等角色提示词 |
| `projects/<项目>/` | 项目数据，目录隔离 |
| `console-state/` | 按项目哈希保存的运行状态 |

## 步骤数据流

| 步骤 | 输入 | 产出 |
|---|---|---|
| S0 | 原始输入（文本/文档） | 项目任务与需求字段 |
| S1 | 任务 + 角色提示词 | `01_剧本分镜/` 剧本与分镜 |
| S2 | 分镜 | `02_提示词包/shots.json`（prompt / negative / promptEn / promptMotion） |
| S3a | 镜头提示词 + 关键帧工作流 | `04_素材/<shot>/<shot>_seed<seed>_keyframe.png` |
| S3b | `promptMotion` + 视频工作流 | `05_草稿/<时间版本>/<shot>_*.mp4` |
| S3c | 选中草稿 | 高清复渲版本（RIFE 插帧、超分） |
| S4 | 视频清单 + 验收结果 | `03_任务单/剪辑提示词.md/.json` |
| S5 | 验收报告 + 剪辑提示词 + 交付清单 | `03_任务单/S5_交付上下文.json` |

每次 ComfyUI 提交都会向项目 `manifest.json` 追加一条记录：`at/type/status/shotId/seed/workflow/promptId/elapsedMs/output`，同时把可执行的 API 工作流写入 `03_任务单/执行工作流/`，便于复现。

## 配置解析顺序

1. 环境变量：`COMFY_URL`、`COMFY_WS_URL`、`COMFY_DESKTOP_EXE`、`COMFY_DESKTOP_WORKDIR`、`COMFY_INPUT_DIR`、`FFMPEG_PATH`、`FFPROBE_PATH`、`DRAMA_TEAM_ROOT`。
2. `config/local.json`（本机路径，示例见 `config/local.example.json`）。
3. 内置默认值：ComfyUI `http://127.0.0.1:8188`，AppData 下的 Comfy Desktop 记录。

模型 Key 从 `config/{ark,deepseek,kimi,custom,local}.env` 读取；前端只能看到掩码。

## HTTP API

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/state` | 当前项目步骤状态 |
| GET | `/api/health` | 服务与 ComfyUI 探活 |
| GET/POST | `/api/projects` | 列出 / 新建项目 |
| POST | `/api/projects/switch` | 切换当前项目 |
| POST | `/api/projects/archive`、`/api/archive-project` | 归档项目 |
| GET/PUT | `/api/shots` | 读取 / 写入镜头提示词 |
| POST | `/api/task`、`/api/source`、`/api/upload-docx` | 任务与素材输入 |
| POST | `/api/run` | 执行步骤 |
| POST | `/api/injection`、`/api/s2/rerun-shot` | 注入预览、重跑单镜 |
| GET/PUT | `/api/workflows` | 工作流列表与保存 |
| POST | `/api/workflow-check`、`/api/workflows/import`、`/api/workflows/parameterize`、`/api/workflows/meta`、`/api/workflows/approve` | 体检验收、导入、参数化、能力卡、批准 |
| POST | `/api/s3/preview`、`/api/s3/keyframes`、`/api/s3/select`、`/api/s3/interrupt` | S3 生产与中断 |
| POST | `/api/pause`、`/api/resume`、`/api/pause-action` | 全局暂停 |
| POST | `/api/model-settings`、`/api/model-test` | 模型设置与连通性测试 |
| GET | `/api/report`、`/api/media`、`/api/artifact` | 报告与媒体（路径限制在当前项目内） |
| POST | `/api/open-folder`、`/api/open-comfy` | 打开目录 / ComfyUI |
| GET | `/api/comfy/live` | 实时队列与进度 |

## 已知边界

- `lib/media.mjs` 与 `lib/comfy.mjs` 中的视频规格（9:16、576×1024 生成、720×1280 导出、RIFE 4×）来自默认工作流，替换工作流后需要同步改 `meta.json` 的能力卡。
- S5 是交付占位步骤：只汇总上下文，不执行复制、剪辑或外发。
- 主要面向 Windows（ComfyUI Desktop + `start.bat`）；macOS/Linux 需自行提供 ComfyUI 地址与 ffmpeg。
