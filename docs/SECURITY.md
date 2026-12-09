# 安全说明

## 密钥

- 模型 Key 只从后端读取 `config/{ark,deepseek,kimi,custom,local}.env`，前端接口只返回掩码。
- `.gitignore` 排除了 `config/*.env` 与 `config/local.json`；提交前请再确认一次 `git status`。
- 工作流、`manifest.json`、日志与项目 ZIP 都不写 Key；日志写入前会对已知 Key 做脱敏替换。
- 仓库只提供 `*.example` 模板，示例值一律留空。

## 网络

- 控制台只监听 `127.0.0.1`，不对外网暴露，也没有登录鉴权：请勿改成 `0.0.0.0` 或做端口转发。
- 唯一的出站请求是你配置的 OpenAI 兼容接口；图像/视频请求发往本机 ComfyUI。
- 控制台不自动更新、不上报遥测。

## 文件访问

- `/api/media`、`/api/artifact` 只允许读取当前项目目录内的文件，路径穿越会返回 400。
- 项目归档写 ZIP 时排除密钥与运行时文件。

## 模型与素材

- 内置工作流只引用模型文件名，不附带模型权重；请自行确认模型许可证。
- 演示项目（`examples/demo-project`）的人物与剧情为虚构示例数据。

## 报告问题

发现安全问题请开 issue 时不要贴真实 Key、私有素材或本机路径；需要私下沟通可在 issue 中先说明，再约定渠道。
