# workflows

可执行工作流目录。只扫描本目录根下的 `*.json`，`_archive_` 与 `source` 子目录不参与。

| 文件 | 类型 | 说明 |
|---|---|---|
| `SuperStudio_Keyframe_API.json` + `.meta.json` | keyframe | Z-Image Turbo 关键帧，三参考图切换、清晰精修、RealESRGAN/SeedVR2 超分 |
| `SuperStudio_Video_API.json` + `.meta.json` | video | MiniMax H3 图生视频，双参考图、超分、RIFE 插帧 |

契约、体检阻断项、`prompt_bindings` 与 `meta.json` 字段说明见 [docs/WORKFLOW_CONTRACT.md](../docs/WORKFLOW_CONTRACT.md)。

这些 JSON 只引用模型文件名，不包含模型权重。缺少模型时提交会在 ComfyUI 侧报错，控制台不会静默降级。
