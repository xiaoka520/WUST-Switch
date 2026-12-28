# 更新日志

## 未发布

- 新增 [图片向量与图文融合](docs/guide.md#图片向量)，支持单层输入、批量样本和 `/v1/embeddings/multimodal`，模型目录标注图片输入能力。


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
