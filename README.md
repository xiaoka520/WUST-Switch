# WUSTSwitch

将武汉科技大学 HiAgent 的文本模型暴露为 OpenAI Chat Completions、Anthropic Messages 和 Gemini GenerateContent。Web UI 管理学校会话、查看模型和 token 配置、复制接口地址并试用请求。CLI 提供相同的连接和模型管理入口。

## 启动

需要 Node.js 22+。连接真实 HiAgent 时需要可见的 Google Chrome，以及可以访问学校登录和 HiAgent 的网络。无需安装 npm 依赖。

```sh
npm start
node src/cli.js key
```

打开 [本机面板](http://127.0.0.1:8765/)，填入 CLI 显示的网关密钥。网关默认仅监听本机。

1. 点击「学校登录」打开网关的专用 Chrome。首次在学校原站输入账号、密码并完成验证码或学校的二次验证。
2. 点击「登记通行密钥」，用面板给出的固定名称登记该浏览器或系统通行密钥，例如 `WS K7M2QX`。登记和后续确认在学校原站完成。
3. 刷新模型列表。如果学校登录过期，网关定期检查并尝试重新打开官方入口续期。学校要求 Touch ID、系统通行密钥确认或二次验证时，在专用浏览器完成即可。学校密码和验证码只在原站输入。

```sh
node src/cli.js login
node src/cli.js passkey
node src/cli.js refresh
node src/cli.js models
node src/cli.js status
node src/cli.js chat --model DeepSeek-V4.1-Flash --stream '请只回复 OK'
```

| 环境变量 | 用途 |
| --- | --- |
| `WS_PORT` | 覆盖默认端口 8765 |
| `WS_BIND_HOST` | 网关监听地址，默认 `127.0.0.1`，容器内为 `0.0.0.0` |
| `WS_STATE_DIR` | 覆盖状态目录 `.wustswitch/`，存放专用 Chrome 资料、通行密钥名称和网关 API 密钥 |
| `WS_CHROME` | 指定 Chrome 可执行文件路径 |
| `WS_API_KEY` | 使用指定的网关 API 密钥，服务端和 CLI 须使用相同值 |
| `WS_WORKSPACE_ID` | 固定 HiAgent 工作空间 ID。自动发现失败时，可从专用浏览器的「模型体验」网址 `/workspace/<ID>/experience` 或 `/personal/<ID>/experience` 获取 |


## Docker Compose

```sh
docker compose up -d --build
docker compose exec -T wustswitch node src/cli.js key
docker compose exec -T wustswitch node src/cli.js login
docker compose exec -T wustswitch cat /data/desktop-password
```

打开 [Docker 版 Web 面板](http://127.0.0.1:8766/) 和 [浏览器桌面](http://127.0.0.1:6080/vnc.html)。Web 面板使用网关 API 密钥，浏览器桌面使用单独生成的桌面密码。在桌面里完成学校登录或验证码验证，再刷新模型列表。

```sh
docker compose exec -T wustswitch node src/cli.js refresh
docker compose exec -T wustswitch node src/cli.js status
docker compose exec -T wustswitch node src/cli.js passkey
docker compose exec -T wustswitch node src/cli.js chat --model DeepSeek-V4.1-Flash --stream '请只回复 OK'
```

宿主机端口可用 `WS_HOST_PORT` 和 `WS_DESKTOP_PORT` 覆盖。两个端口都发布在 Docker 宿主机的回环地址。部署在远程机器时可用 SSH 转发这两个端口，例如 `ssh -L 8766:127.0.0.1:8766 -L 6080:127.0.0.1:6080 <Docker 宿主机>`。

命名卷 `wustswitch-data` 保存容器浏览器会话、网关密钥、通行密钥登记名称和桌面密码。容器浏览器与本机 Chrome 使用各自的资料目录，首次运行需在容器浏览器登录。使用通行密钥需要容器内的 Chromium 能访问所选认证器，宿主机 Touch ID 和钥匙串不会自动转发。

容器以非特权用户运行 Chromium，宿主机需支持非特权用户命名空间。Compose 使用 Playwright 的 [Chromium seccomp 配置](https://github.com/microsoft/playwright/blob/v1.60.0/utils/docker/seccomp_profile.json)。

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
