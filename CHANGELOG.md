# 更新记录

## 0.1.0 — 2026-12

首个公开版本。

- S0–S5 步骤编排：输入、剧本分镜、镜头提示词、关键帧、视频、高清复渲、验收与交付上下文。
- ComfyUI 编排：API 工作流提交、WebSocket 实时进度、队列与耗时、显存释放。
- 工作流纯净契约：体检验收、参数化建议、显式 `prompt_bindings`、meta 能力卡与审批。
- 项目隔离：每项目独立目录、运行状态与 `manifest.json`；媒体接口限制在项目内。
- 模型 Provider：火山方舟、DeepSeek、Kimi、自定义 OpenAI 兼容、本地 Ollama。
- 本机配置外置：`config/local.json` + 环境变量覆盖 ComfyUI 与 ffmpeg 路径。
- 文档、演示项目、冒烟测试与 GitHub Actions CI。
