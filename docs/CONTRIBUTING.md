# 参与贡献

## 本地开发

```bash
git clone https://github.com/AureliaDorian/ai-drama-console.git
cd ai-drama-console
node --version   # 需要 20+
npm run check    # 语法体检
npm run smoke    # 不依赖 ComfyUI 的接口冒烟
npm run demo     # 生成演示项目
npm start        # http://127.0.0.1:8899
```

项目没有第三方依赖，不需要 `npm install`。

## 改动约定

- 保持零依赖：新增运行时依赖前请先开 issue 讨论。
- 前端资源放在 `console/public/`，后端逻辑放 `console/lib/`；`server.mjs` 只做路由与编排。
- 新增/修改 API 时同步更新 `docs/ARCHITECTURE.md` 的接口表。
- 提交前跑 `npm run check && npm run smoke`。
- 提交信息用简短英文动词开头，例如 `fix: reject path traversal in /api/media`。

## 工作流贡献

新增工作流请附带 `meta.json` 能力卡，并通过体检验收；详见 `docs/WORKFLOW_CONTRACT.md`。不要提交带真实 Key、私有素材或写死提示词的工作流。

## 兼容性

- Windows 为默认支持平台（`start.bat`、ComfyUI Desktop）。
- macOS / Linux 可通过 `COMFY_URL` + `FFMPEG_PATH` 接入，欢迎提交适配。
