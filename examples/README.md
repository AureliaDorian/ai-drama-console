# examples

- `demo-project/` —— 演示用项目（示例数据，人物与剧情均为虚构）。运行 `npm run demo` 会把它复制到 `projects/demo-雪夜校园` 并设为当前项目。
- 演示项目只包含 `project.json`、`manifest.json`、剧本与三镜提示词，用于展示 S0–S2 的数据形态；S3 之后的素材需要本机 ComfyUI 生成。

```bash
npm run demo          # 首次生成
npm run demo -- --reset   # 重建演示项目
npm start
```
