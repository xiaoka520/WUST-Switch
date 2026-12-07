# WUSTSwitch

将武汉科技大学 HiAgent 的文本模型暴露为 OpenAI Chat Completions、Anthropic Messages 和 Gemini GenerateContent。Web UI 管理学校会话、查看模型和 token 配置、复制接口地址并试用请求。CLI 提供相同的连接和模型管理入口。

## 启动

直接运行需 Node.js 22+。Docker 只运行网关，学校认证通过服务端 HTTP 会话完成。

```sh
npm ci
npm start
```

打开 [本机面板](http://127.0.0.1:8765/)。点「学校登录」，输入学校账号、密码，网关会自动完成滑块校验。若学校要求二次验证，请继续输入验证码。登录成功后，可以在面板查看模型，并点击「生成网关 API 密钥」。三个模型接口均使用这个密钥。

如需登记学校通行密钥，请登录后点「登记通行密钥」，完成学校要求的验证码并设置保护私钥的口令。名称为 `WS` 加六位编码。学校会话可通过现有 CAS 会话自动续期；学校要求重新认证时，用已登记的通行密钥和口令登录。

### CLI

```sh
node src/cli.js login
node src/cli.js status
node src/cli.js key
node src/cli.js models
node src/cli.js chat --model DeepSeek-V4.1-Flash --stream '请只回复 OK'
```

在交互终端运行 `login` 可直接输入学校账号、密码和二次验证码。通行密钥登录用 `login --passkey`。没有交互终端时，CLI 会显示管理面板地址。只有学校会话通过校验后，`key` 才生成或显示网关 API 密钥。CLI 与面板共用同一个会话和 API 密钥。`passkey` 在交互终端引导完成学校通行密钥登记。

| 环境变量 | 用途 |
| --- | --- |
| `WS_PORT` | 覆盖默认端口 8765 |
| `WS_BIND_HOST` | 网关监听地址，默认 `127.0.0.1`，容器内为 `0.0.0.0` |
| `WS_STATE_DIR` | 覆盖状态目录 `.wustswitch/` |
| `WS_WORKSPACE_ID` | 自动发现失败时指定 HiAgent 工作空间 ID |

## Docker Compose

```sh
docker compose up -d --build
docker compose exec wustswitch node src/cli.js login
```

打开 [Docker 版面板](http://127.0.0.1:8766/) 完成学校登录。之后在面板生成密钥，或使用 CLI：

```sh
docker compose exec -T wustswitch node src/cli.js key
docker compose exec -T wustswitch node src/cli.js models
```

宿主端口可用 `WS_HOST_PORT` 覆盖。远程部署可用 SSH 转发宿主机回环端口，例如 `ssh -L 8766:127.0.0.1:8766 <Docker 宿主机>`。命名卷 `wustswitch-data` 保存学校会话、加密后的通行密钥和网关密钥。旧版 Chromium 登录资料不会导入，升级后请在面板登录一次。

## API

| 客户端 | 文本生成 | 模型列表 | 密钥请求头 |
| --- | --- | --- | --- |
| OpenAI | `POST /v1/chat/completions` | `GET /v1/models` | `Authorization: Bearer <key>` |
| Anthropic | `POST /v1/messages` | `GET /v1/models`，附 `anthropic-version` | `x-api-key` |
| Gemini | `POST /v1beta/models/{model}:generateContent` 或 `streamGenerateContent?alt=sse` | `GET /v1beta/models` | `x-goog-api-key` |

OpenAI 和 Anthropic 设定 `"stream": true` 可使用 SSE。OpenAI 可在 `stream_options` 请求流结束用量。Anthropic 流开始时上游尚未提供输入用量，最终的 `message_delta` 会补上上游返回的 token 统计。Anthropic 还可用明确区分协议的 `/anthropic/v1/models` 和 `/anthropic/v1/messages`。

当前兼容范围为文本、系统提示、常规采样参数、输出长度与停止序列。停止序列由网关在输出端截断，上游用量仍按真实推理统计。工具调用、多模态与 OpenAI Responses 不在当前实现中。HiAgent 模型体验的单次调用以一条用户消息启动。网关创建独立会话，并在有历史消息时将先前用户和助手消息按顺序编码为文本。由代理创建的会话会显示在 HiAgent 的体验记录中。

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
node src/cli.js chat --model demo-chat --stream '你好'
npm test
```

演示模式使用本地固定模型，不接入校园平台。测试以 Safari 中验证过的 HiAgent 请求及 SSE 结构为基础，覆盖三种 API、token 元数据、鉴权、跨站拒绝、流式结束和上游中断。

参考：[HiAgent 模型广场](https://hiagent.wust.edu.cn/product/maas/model-market) · [OpenAI Chat Completions](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create) · [Anthropic Streaming Messages](https://platform.claude.com/docs/en/build-with-claude/streaming) · [Gemini GenerateContent](https://ai.google.dev/api/generate-content)
