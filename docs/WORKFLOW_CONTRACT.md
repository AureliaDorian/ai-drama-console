# 工作流纯净契约

控制台只把"可复现、可注入、可验收"的工作流当作可执行资产。`workflows/*.json` 必须通过体检验收，并配有 `*.meta.json` 能力卡。

## 扫描范围

- 只扫描 `workflows/` 根目录下的 `*.json`；`_archive_`、`source` 子目录不参与。
- ComfyUI Editor 格式的工作流要先转成 API 格式再导入。
- 未 `approved` 的工作流不会出现在 S3a/S3b 的下拉里。

## 阻断项

体检会把下列问题列为阻断，不通过就不允许执行：

1. 残留长文本：节点里超过 60 字符且不是占位符的文本（通常是写死的提示词）。
2. 硬编码图片：`LoadImage` 等节点指向固定文件，未参数化。
3. 未参数化的 seed、尺寸、文件名前缀。
4. 孤立节点：没有连接到输出链路的节点。
5. 缺少 `meta.json` 或状态不是 `approved`。
6. 绑定无效：`prompt_bindings` 指向不存在的节点或字段。

## 显式绑定

可执行工作流必须声明三处提示词绑定，注入时只改这三处：

```json
{
  "prompt_bindings": {
    "positive": { "node": "prompt_positive", "field": "value" },
    "negative": { "node": "prompt_negative", "field": "value" },
    "motion": { "node": "video_prompt", "field": "value" }
  }
}
```

- 注入视图展示每个绑定字段的 before → after。
- 物化后的 API 工作流中不允许再出现 `@@` 占位。
- S3b 的视频提示词只写入 `prompt_bindings.motion`，不做节点猜测。
- `promptMotion` 为空时，S3b 在注入和提交两个阶段都会阻断。

## meta.json 能力卡

```json
{
  "id": "superstudio-keyframe",
  "name": "SuperStudio Keyframe",
  "status": "approved",
  "type": "keyframe",
  "inputs": { "nodes": [], "fields": [] },
  "prompt_bindings": { "...": "..." },
  "branch_pruning": [],
  "models": [],
  "decision_rules": []
}
```

- `type`：`keyframe` 或 `video`，决定出现在 S3a 还是 S3b。
- `inputs`：需要由控制台填值的节点与字段。
- `branch_pruning`：可裁剪的分支（如逐帧超分链）。
- `models`：工作流需要的模型清单，用于提交前检查和显存提示。

## 导入流程

1. 在 ComfyUI 中导出 API 格式工作流。
2. 控制台「工作流」面板导入，先跑体检验收。
3. 按「参数化建议」把固定的 seed、尺寸、文件名前缀替换成占位符（写回新副本，不覆盖原文件）。
4. 补 `meta.json` 能力卡，提交审批。
5. 状态变成 `approved` 后，才会出现在 S3a / S3b 的可选列表里。

## 内置模板

| 文件 | 用途 |
|---|---|
| `SuperStudio_Keyframe_API.json` + `.meta.json` | Z-Image Turbo 关键帧，三参考图切换、清晰精修、RealESRGAN/SeedVR2 超分 |
| `SuperStudio_Video_API.json` + `.meta.json` | MiniMax H3 图生视频，双参考图、超分、RIFE 插帧 |

模板依赖的模型需要自行放到 ComfyUI 的 models 目录；缺失时运行会在提交前报错，不会静默降级。
