# WUSTSwitch

将武汉科技大学 HiAgent 的文本模型暴露为 OpenAI Chat Completions、Anthropic Messages 和 Gemini GenerateContent。Web UI 管理学校会话、查看模型和 token 配置、复制接口地址并试用请求。CLI 提供相同的连接和模型管理入口。

## 启动

直接运行需 Node.js 22+。Docker 只运行网关，学校认证通过服务端 HTTP 会话完成。

```sh
npm ci
npm start
```

打开 [Web 面板](http://127.0.0.1:8766/)，用 `node src/cli.js admin-token` 获取管理令牌并解锁。其他设备可使用 `http://<宿主机地址>:8766/`。点「学校登录」，输入学校账号、密码，网关会尝试自动完成滑块校验。如果校验失败，按面板提示手动拖动滑块继续当前登录。若学校要求二次验证，请继续输入验证码。登录成功后，可以在面板查看模型，并点击「生成网关 API 密钥」。三个模型接口均使用这个密钥。

如需登记学校通行密钥，请登录后点「登记通行密钥」，完成学校要求的验证码并设置保护私钥的口令。名称为 `WS` 加六位编码。学校会话可通过现有 CAS 会话自动续期；学校要求重新认证时，用已登记的通行密钥和口令登录。

### CLI

```sh
node src/cli.js admin-token
node src/cli.js login
node src/cli.js status
node src/cli.js key
node src/cli.js models
node src/cli.js chat --model DeepSeek-V4.1-Flash '请只回复 OK'
```

在交互终端运行 `login` 可直接输入学校账号、密码和二次验证码。`passkey` 引导完成学校通行密钥登记，登记后网关会尝试用它自动续期。`login --passkey` 可直接登录，无需设置或输入网关口令。学校要求额外身份验证时，在交互终端或面板按提示完成。旧版受口令加密的密钥需要在学校登录后重新登记。网关将新密钥保存到状态目录内的 `school-passkey.json`，文件权限为 `0600`。只有学校会话通过校验后，`key` 才生成或显示网关 API 密钥。CLI 与面板共用同一个会话和 API 密钥。

| 环境变量 | 用途 |
| --- | --- |
| `WS_API_PORT` / `WS_API_BIND_HOST` | 模型 API 端口和监听地址，默认 `127.0.0.1:8765` |
| `WS_WEB_PORT` / `WS_WEB_BIND_HOST` | Web UI 端口和监听地址，默认 `0.0.0.0:8766` |
| `WS_API_ORIGIN` | 面板展示的 API 地址，可填 API 的 HTTPS 反代地址，例如 `https://api.example.com` |
| `WS_AUTH_TRACE=1` | 记录脱敏的学校认证跳转，仅含站点、路径、状态码、固定指令和 Cookie 数量 |
| `WS_API_TRACE=1` | 记录工具解析失败类别、已声明的工具名和网关异常类型，便于排查调用失败 |
| `WS_STATE_DIR` | 覆盖状态目录 `.wustswitch/` |
| `WS_WORKSPACE_ID` | 自动发现失败时指定 HiAgent 工作空间 ID |

## Docker Compose

```sh
docker compose up -d --build
docker compose exec -T wustswitch node src/cli.js admin-token
docker compose exec wustswitch node src/cli.js login
```

打开 [Web 面板](http://127.0.0.1:8766/) 或 `http://<Docker 宿主机地址>:8766/`，输入上面查到的管理令牌并完成学校登录。之后在面板生成 API 密钥，也可运行 CLI。

```sh
docker compose exec -T wustswitch node src/cli.js key
docker compose exec -T wustswitch node src/cli.js models
```

Compose 默认将 Web UI 发布到 `0.0.0.0:8766`，模型 API 发布到 `127.0.0.1:8765`。可用 `WS_WEB_HOST_PORT` 和 `WS_API_HOST_PORT` 分别覆盖宿主端口。若需要远程客户端直连 API，在 `.env` 设置 `WS_API_PUBLISH_HOST=0.0.0.0`，或为 API 配置 HTTPS 反向代理并设置 `WS_API_ORIGIN`。

Web UI 经过公网访问时，请通过保留原始 Host 的 HTTPS 反向代理打开，学校账密与管理令牌均经该面板提交。命名卷 `wustswitch-data` 保存学校会话、通行密钥、面板管理令牌和模型 API 密钥。已有学校会话和模型 API 密钥可继续使用。

排查 CAS 或 aTrust 登录时，可在部署目录运行 `WS_AUTH_TRACE=1 docker compose up -d --build`，重现后用 `docker compose logs wustswitch | grep '\[school-auth\]'` 查看脱敏跳转记录。

## API

| 客户端 | 文本生成 | 模型列表 | 密钥请求头 |
| --- | --- | --- | --- |
| OpenAI | `POST /v1/chat/completions` | `GET /v1/models` | `Authorization: Bearer <key>` |
| Anthropic | `POST /v1/messages` | `GET /v1/models`，附 `anthropic-version` | `x-api-key` |
| Gemini | `POST /v1beta/models/{model}:generateContent` 或 `streamGenerateContent?alt=sse` | `GET /v1beta/models` | `x-goog-api-key` |

OpenAI 和 Anthropic 默认返回 SSE，显式传 `"stream": false` 时返回完整 JSON。Gemini 由 `generateContent` 和 `streamGenerateContent` 路径选择响应方式。CLI `chat` 默认流式输出，可用 `--no-stream` 一次性输出。OpenAI 可在 `stream_options` 请求流结束用量。Anthropic 流开始时上游尚未提供输入用量，最终的 `message_delta` 会补上上游返回的 token 统计。Anthropic 还可用明确区分协议的 `/anthropic/v1/models` 和 `/anthropic/v1/messages`。

当前兼容范围为文本、系统提示、常规采样参数、输出长度与停止序列。停止序列由网关在输出端截断，上游用量仍按真实推理统计。多模态与 OpenAI Responses 不在当前实现中。HiAgent 模型体验的单次调用以一条用户消息启动。网关创建独立会话，并将历史消息和工具结果按顺序编码为文本。由代理创建的会话会显示在 HiAgent 的体验记录中。

在 DeepSeek Harness 中用 `openai-completions` 导入，Base URL 填 API 地址加 `/v1`。OpenAI 接口支持已声明的函数工具、`tool_choice` 和 `role: tool` 回传，流式和非流式响应都可返回 `tool_calls`。网关转接模型的调用，终端命令由 DSH 按其权限和审批规则执行。`reasoning_effort` 会映射到模型列出的同名等级，其余情况使用模型默认值。

### 上下文实测

网页模型体验将输入计数上限写为 **16,384 token**。真实 HiAgent 对 DeepSeek-V4.1-Flash 的直接请求返回 **19,576 个输入 token** 并正常输出，证明该网页数字低于后端可处理的长度。下表是 HiAgent 模型元数据中的登记值，完整上下文窗口未逐个压测。

| 模型 | 登记上下文 | 登记最大输出 |
| --- | ---: | ---: |
| DeepSeek-V4-Pro、DeepSeek-V4.1-Flash | 1,024,000 | 384,000 |
| Doubao-Seed-2.1-pro、2.1-pro-thinking、2.1-lite | 1,024,000 | 256,000 |
| Doubao-1.5-pro-32k | 128,000 | 32,768 |
| Doubao-Seed-2.0-mini | 256,000 | 102,400 |

## 本地演示与验证

```sh
node src/cli.js serve --demo
# 在另一个终端运行下列命令
node src/cli.js key
node src/cli.js chat --model demo-chat '你好'
npm test
```

演示模式使用本地固定模型，不接入校园平台。测试以 Safari 中验证过的 HiAgent 请求及 SSE 结构为基础，覆盖三种 API、token 元数据、鉴权、跨站拒绝、流式结束和上游中断。

## 开源许可证

本项目采用 GNU Affero General Public License v3.0（仅第 3 版）。完整条款见 [LICENSE](LICENSE)。

参考：[HiAgent 模型广场](https://hiagent.wust.edu.cn/product/maas/model-market) · [OpenAI Chat Completions](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create) · [Anthropic Streaming Messages](https://platform.claude.com/docs/en/build-with-claude/streaming) · [Gemini GenerateContent](https://ai.google.dev/api/generate-content)
