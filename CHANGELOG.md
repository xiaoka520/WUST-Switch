# 更新日志

## v1.2.1 · 2026-12-28

本次更新重做了 WebUI，新增图片编辑和多模态向量接口，并改善了工具调用中截图与结果的回传。原有 API 地址和密钥可继续使用。

### 自更新与回滚

- **自动更新默认关闭。** 在「网关设置」中可以手动更新、选择版本或回滚。开启定时更新后，默认每天北京时间 04:00 检查正式版。
- 更新任务由网关独立运行，提交后可以关闭网页。网关校验更新包、安装依赖、等待请求完成并备份状态文件。新版启动检查失败时自动回滚。
- 旧版需要先手动升级到 v1.2.1。之后可以用 WebUI 或 CLI 更新应用代码，保留配置和密钥。Docker 镜像和 Node 运行时仍按原方式升级。[更新与回滚指南](https://github.com/xiaoka520/WUST-Switch/blob/v1.2.1/docs/guide.md#更新与回滚)

### 模型接口

- 新增 `POST /v1/images/edits`，支持 Seedream 单图编辑、多图融合、文件上传和 JSON 请求。暂不支持局部蒙版。
- `/v1/embeddings` 支持批量图片、图文融合及 MP4 视频向量。新增 `/v1/embeddings/multimodal`，可通过 `data.embedding` 读取单条向量。
- 改进 Responses 对工具结果数组和截图的处理，校正模型目录中的音频、视频和图片能力标注。

### WebUI 与网关管理

- 概览增加实时 RPM、TPM、首 Token 延迟和输出速度。用量统计支持按密钥、模型和接口查看趋势、缓存命中率及 P95、P99 延迟。
- 请求日志支持筛选、查看诊断详情和导出 CSV。可用响应头 `X-Request-ID` 定位请求。
- 统一管理默认密钥和附加密钥，支持改名、暂停、恢复和轮换。新密钥不含下划线，轮换后旧值立即失效。
- 支持在线修改并发、队列、超时、重试、模型别名等设置，可查看学校续期记录、手动续期及检查版本。
- 新增 Codex、Claude Code、DeepSeek Harness、Hermes Agent、Cherry Studio 和 OpenClaw 的配置示例。

### 升级须知

- 默认并发从 4 提高到 32。已显式设置的并发值继续生效。
- 请求明细默认保存在本地，保留 7 天、最多 5000 条，不记录聊天正文、工具参数或密钥值。可在「网关设置」将保留天数设为 0，关闭并清空明细。
- Docker 用户更新源码后，在项目目录执行 `docker compose up -d --build`，保留原有数据卷和凭据卷。

[使用指南](https://github.com/xiaoka520/WUST-Switch/blob/v1.2.1/docs/guide.md) · [完整变更](https://github.com/xiaoka520/WUST-Switch/compare/v1.2.0...v1.2.1)

## v1.2.0 · 2026-12-18

本次新增原生 Responses、文本向量、重排和图片生成接口。已有客户端可以继续使用原来的 API 地址和网关密钥。

> [!IMPORTANT]
> 从本版起，项目采用 [PolyForm Noncommercial 1.0.0](https://github.com/xiaoka520/WUST-Switch/blob/v1.2.0/LICENSE)，未经另行授权禁止商业使用。此前按 AGPL 发布的版本保留原许可。请阅读[使用规范与免责声明](https://github.com/xiaoka520/WUST-Switch/blob/v1.2.0/README.md#使用规范与免责声明)。

### 新增模型接口

| 功能 | 请求路径 | 可用模型示例 |
| --- | --- | --- |
| 原生 Responses 对话与工具调用 | `POST /v1/responses` | `DeepSeek-V4.1-Flash` |
| 单条与批量文本向量 | `POST /v1/embeddings` | `Doubao-embedding` |
| 文本重排序 | `POST /v1/rerank` | `rerank` |
| 图片生成 | `POST /v1/images/generations` | `Doubao-Seedream-5.0-pro` |

- Responses 默认返回 JSON，设置 `stream: true` 可接收原生流式事件。DeepSeek Harness 可选 `openai-responses`，也可继续用 `openai-completions`。
- 生图默认关闭可见水印。需要显示时传入 `watermark: true`。
- 模型列表按类型展示，支持通过 `GET /v1/models/{id}` 查询详情。

### 文件、媒体与工具

- 支持提取 PDF 文字层和读取文本文件，工具返回的图片可继续交给模型分析。
- 修复 Gemini 把音视频当成图片的问题，支持内嵌音视频和远程图片、视频地址。
- Anthropic 支持思考内容块。Chat Completions 改进工具参数校验，支持转发多候选和概率参数。
- 修复 Responses 用量被零值覆盖的问题。联网搜索未开通、音频不支持等错误会给出具体提示。

### 网关管理

- Web UI 和 CLI 可按模型查看请求量、失败次数、Token 用量和缓存命中率，支持单独创建和撤销附加密钥。
- 新增模型别名、主动检查模型、请求排队和 429 有限重试。

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `WS_CONCURRENCY` | `4` | 并发处理上限，另可排队 32 个请求 |
| `WS_MODEL_ALIASES` | 未设置 | 模型别名，例如 `{"flash":"DeepSeek-V4.1-Flash"}` |

### 使用限制

Token 计数为本地估算。Responses 默认不保存，显式开启保存后，查询和删除只操作 WS 本地缓存。学校当前未为测试账号开通原生联网搜索。各模型对音视频、思考预算和多候选的支持不同。

### 升级

Docker 用户在原部署目录更新代码后执行 `docker compose up -d --build`，保留原有数据卷。直接运行的用户执行 `npm ci` 后重启服务。

[进阶指南](https://github.com/xiaoka520/WUST-Switch/blob/v1.2.0/docs/guide.md) · [查看全部变更](https://github.com/xiaoka520/WUST-Switch/compare/v1.1.0...v1.2.0)
