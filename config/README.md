# config

本机配置目录。真实配置不入库，仓库只带 `*.example` 模板。

```bash
cp config/local.example.json config/local.json
cp config/deepseek.env.example config/deepseek.env     # 需要文本模型时
```

| 文件 | 作用 |
|---|---|
| `local.json` | ComfyUI 地址/桌面端路径、ffmpeg 路径等本机差异 |
| `ark.env` | 火山方舟（豆包）Key、Base URL、模型名 |
| `deepseek.env` | DeepSeek Key、Base URL、模型名 |
| `kimi.env` | Kimi / Moonshot Key、Base URL、模型名 |
| `custom.env` | 任意 OpenAI 兼容服务 |
| `local.env` | 本地 Ollama / LM Studio |
| `model-settings.json` | 当前选中的 Provider，如 `{"activeProvider":"ark"}` |
| `workflow-settings.json` | 默认工作流选择，如 `{"shotWorkflow":"__default__"}` |

也可以完全用环境变量覆盖：`COMFY_URL`、`COMFY_WS_URL`、`COMFY_DESKTOP_EXE`、`COMFY_INPUT_DIR`、`FFMPEG_PATH`、`FFPROBE_PATH`、`DRAMA_TEAM_ROOT`。

> Key 只在后端读取，前端接口只返回掩码；`.gitignore` 已排除真实配置文件。
