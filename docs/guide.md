# WUSTSwitch 进阶指南

[返回快速开始](../README.md)

## 命令行（CLI）

```sh
node src/cli.js admin-token
node src/cli.js login
node src/cli.js status
node src/cli.js cancel-login
# 按需导入已在学校绑定的 OTP
node src/cli.js otp
node src/cli.js key
node src/cli.js models
node src/cli.js usage
node src/cli.js keys
node src/cli.js key-add 笔记本
node src/cli.js key-revoke 附加密钥ID
node src/cli.js check-model --model Doubao-Seed-2.1-pro-thinking
node src/cli.js chat --model Doubao-Seed-2.1-pro-thinking '请只回复 OK'
```

面板「密钥管理」与 CLI 的 `keys` 统一列出默认密钥和各客户端密钥。默认密钥（`main`）可在登录后查看。点击「新增密钥」可为每个客户端单独发放同等权限的密钥。新增密钥仅显示一次，网关只保存其摘要。撤销后新请求立即失效，历史用量以「已撤销」和标识末六位显示。

「用量趋势」可按 API 密钥、模型或调用类型分组，点击指标可切换图表。按请求结束时的北京时间归入当天，含今天保留最近 30 天。每日聚合数据保存在 `usage-daily.json`，不含密钥原文和对话内容。升级前的累计数据没有日期和密钥信息，只在累计表中展示。两种统计都不计入 HTTP 400、404。

「模型累计用量」按模型统计请求、错误、输入输出 Token、缓存命中率和最近状态。统计保存在状态目录的 `usage.json`，不记录消息内容。上游未返回用量的请求只计次数。命中率只统计有缓存数据的请求。未命中量等于这些请求的输入 Token 总数减去命中量。概览显示最近一次成功对话的模型及输出速度，用量统计按模型分别展示。速度以输出 Token 数除以首末输出片段的时间差估算。非流式上游或片段间隔不足 100 毫秒时，按包含首字等待的全程计算，标注「全程」。缺少输出用量时显示 —。不同学校账号共用该实例的累计数据。需要主动验证时，`check-model` 会发出一次真实请求，消耗用量并可能按需创建密钥。图像模型会生成一张图。

## 学校登录与续期

在交互终端运行 `login` 可直接输入学校账号、密码和二次验证码。`passkey` 引导完成学校通行密钥登记，登记后网关会尝试用它自动续期。`login --passkey` 可直接登录，无需设置或输入网关口令。学校要求额外身份验证时，在交互终端或面板按提示完成。旧版软件密钥优先通过学校个人中心的设备归属核对迁移。若已有记录保存了 HiAgent 工作空间，首次通行密钥登录会以其中的用户 ID 为预期身份，确认一致后完成绑定。缺少可核对身份的旧密钥会提示重新登记。网关将通行密钥和学校 Cookie 以 AES-256-GCM 加密后保存，文件权限为 `0600`。主密钥自动生成于状态目录旁的 `.wustswitch.credentials-key`，也可用 `WS_CREDENTIAL_KEY_FILE` 指定独立文件，启动和续期均无需输入保护口令。只有学校会话通过校验后，`key` 才生成或显示网关 API 密钥。CLI 与面板共用同一个会话和 API 密钥。

续期完成后会核对 HiAgent 用户 ID。显式登录其他账号时，会清理旧账号已绑定的本地通行密钥和 OTP。面板及 `status` 分别显示 CAS、aTrust 和 HiAgent 状态，业务服务故障保留学校凭据并按间隔重试。账密、滑块、二次验证及通行密钥登记任务具有有效期，可用面板「取消认证」或 `cancel-login` 取消。

`logout` 退出学校会话并暂停后台自动登录，重启后仍保持退出状态。`login --passkey` 可重新启用。`logout --forget-passkey` 还会移除本地通行密钥和 OTP，学校端的设备登记可在个人中心管理。

已有学校 OTP 可在面板或 `otp` 命令导入，需验证器中的六位动态码，并经学校个人中心确认后才加密保存。通行密钥登录遇到同账号的 OTP 二次验证时，网关最多尝试当前及前后一个时间步，失败后保留人工验证入口。`otp --remove` 移除本地 OTP。首次绑定 OTP 可在学校个人中心完成。

## 模型专用密钥

WS 通过学校的 `/api/aigw/v1/` 原生接口推理，校外访问同时使用学校登录会话。客户端继续使用网关生成的 API 密钥。学校账号 AK/SK 只用于可选诊断，无需配置在网关中。

模型目录展示学校已发布的模型。推理时，WS 只复用当前工作区内以 `WS-` 开头、仅绑定目标模型且未绑定路由的模型密钥。密钥由 HiAgent 保存，WS 在内存中读取并核对绑定。切换账号后会重新查询。

个人空间默认按需创建模型密钥。仅查看模型目录不会创建密钥。持有网关 API 密钥的客户端首次调用缺少对应密钥的模型时，WS 会在学校端创建一个持久的单模型密钥，后续请求自动复用。退出 WS 不会删除学校端的密钥。

如需关闭自动创建，直接运行时使用 `WS_AUTO_MODEL_KEYS=0 npm start`。Docker Compose 用户可在 `.env` 中设置 `WS_AUTO_MODEL_KEYS=0` 后运行 `docker compose up -d`。关闭后仍可使用已有的匹配密钥。

### 面板与通行密钥

面板默认仅本机可访问。直接运行时，解锁面板后可在「网关设置」切换「允许局域网访问面板」。设置立即生效并在重启后保留。开启后，其他设备可打开 `http://<宿主机地址>:8766/`。也可用 `WS_WEB_BIND_HOST` 在启动时指定监听地址。显式设置该变量时，以启动配置为准。

如需登记学校通行密钥，请登录后点「登记通行密钥」，完成学校要求的验证码。名称为 `WS` 加六位编码。网关先复用现有学校会话；需要重新认证时，优先使用与当前账号绑定的通行密钥静默登录。学校要求操作者核验或额外验证时，面板显示具体状态并允许人工继续。

## 面板与统计说明

- 概览每 10 秒更新。RPM 和 TPM 统计最近 60 秒完成的请求和上游报告的 Token 数。平均首 Token 延迟和输出速度取最近 100 条明细中有对应数据的样本。首 Token 从开始推理到网关收到第一段文字、思考或工具增量计算，不含排队时间。非流式或合并到达的回复可能只有全程速度。
- 请求日志可按本机时间、密钥、模型、接口和状态筛选。客户端可用响应头 `X-Request-ID` 核对请求详情。日志保存在状态目录的 `requests.json`，默认保留 7 天，最多 5000 条。缩短保留期限将删除过期明细，设为 0 清空明细。导出包含模型、密钥标识、时间和性能数据，不含密钥值。不要将备份或导出文件公开。
- 日统计保留 30 天，以北京时间分日，不计 400 和 404。按小时显示所选日期范围的最后一天。小时图、指定密钥筛选、近 24 小时曲线、请求分布、性能和错误分析依赖保留的明细。P95、P99 取对应分位的总耗时。关闭明细不影响按日或累计用量。旧版密钥累计数据从升级时可用的日统计开始补录。
- 轮换会保留密钥标识、名称、暂停状态和用量，立即停用旧值。附加密钥的新值只展示一次。已发出的推理不会因暂停或轮换而中断。
- 学校会话页显示本次启动以来的续期结果。手动续期沿用原有认证流程，有待完成的认证或距离上次尝试不足 30 秒时不会重复发起。
- 网关设置写入状态目录的 `settings.json`，保存后新请求生效。未覆盖的选项仍读取环境变量。别名须指向原始模型 ID。检查更新时网关访问 GitHub 公开 Release 接口。
- API 接入页生成配置片段或表单填写说明。仅使用占位符，复制后在客户端配置实际网关密钥，不要覆盖原有配置文件。

## 更新与回滚

Docker Compose、单容器、Git 和 ZIP 安装共用应用更新器。第一次请用带更新器的代码启动服务。已有容器需要保留数据卷和凭据卷，先按原部署方式重新构建一次。不要让多个网关同时写入同一状态目录。

**面板**　打开「网关设置」，点击「检查更新」查看发布记录。选择带更新包的版本可直接安装，选择较旧的版本会降级。直接点击「立即更新」仅安装当前通道中更新的版本。提交成功后可以关闭网页，更新由网关的独立进程继续执行。

**无人值守**　勾选「自动更新」并保存。默认关闭，开启后默认每天北京时间 04:00 检查正式版。如果当日错过计划时间，启动后会补查。下载或安装失败约 15 分钟后重试。手动回滚或启动失败的版本不会被下一次定时任务立即装回。需要时可手动重试。预发布通道同时包含正式版。

**CLI**　在运行中的网关旁执行，使用与服务相同的状态目录和面板端口。Compose 在每条命令前加 `docker compose exec -T wustswitch`。

```sh
node src/cli.js update check
node src/cli.js update
node src/cli.js update status
node src/cli.js update auto 04:00 stable
node src/cli.js update off
node src/cli.js rollback
```

指定版本用 `node src/cli.js update vX.Y.Z`。直接更新和回滚不要求交互确认，CLI 等待结果，失败返回非零退出码。终止等待不会取消已受理的任务。使用自定义端口时加 `--web-port`。

**切换过程**　网关从项目 GitHub Release 下载更新包，比对 GitHub 提供的 SHA-256 摘要，在独立目录执行 `npm ci --omit=dev --ignore-scripts`。需要可用的 Node、npm、GitHub 和 npm 仓库网络，以及可写、可执行的持久化状态目录。安装期间继续处理请求。切换前暂拒新推理，等待现有请求和认证完成，超过 5 分钟则放弃本次切换。新进程必须成功加载会话、密钥并通过 API 和面板 HTTP 检查才会启用。该检查不请求学校推理服务。

**数据与边界**　应用版本、计划和最近一次状态文件备份保存在 `WS_STATE_DIR/.updates`。更新保留原凭据和配置，不改工作树、Compose、端口或容器镜像，不使用 Docker socket。更新器和 Node 运行时由基础安装提供，升级它们需要重新部署。回滚切换应用代码，保留当前业务数据，不自动覆盖密钥和统计。请单独备份凭据主密钥。跨版本迁移需保持数据向后兼容。

**发布者**　仓库的 GitHub Actions 在发布 Release 后运行测试并上传 `wustswitch-update.json.gz`。标签须与 `package.json` 版本一致。未包含此文件和 SHA-256 摘要的历史版本仅可查看。工作流尚未完成时请稍后重查。手动打包可在对应提交执行 `node scripts/package-update.mjs vX.Y.Z`，打包只读 HEAD 中的程序文件。

## 环境变量

| 环境变量 | 用途 |
| --- | --- |
| `WS_API_PORT` / `WS_API_BIND_HOST` | 模型 API 端口和监听地址，默认 `127.0.0.1:8765` |
| `WS_WEB_PORT` / `WS_WEB_BIND_HOST` | 直接运行时的 Web UI 端口和监听地址，默认 `127.0.0.1:8766` |
| `WS_API_ORIGIN` | 面板展示的 API 地址，可填 API 的 HTTPS 反代地址，例如 `https://api.example.com` |
| `WS_AUTH_TRACE=1` | 记录脱敏的学校认证跳转，仅含站点、路径、状态码、固定指令和 Cookie 数量 |
| `WS_API_TRACE=1` | 记录异常类型和源码位置，便于排查调用失败 |
| `WS_STATE_DIR` | 覆盖状态目录 `.wustswitch/` |
| `WS_CREDENTIAL_KEY_FILE` | 凭据主密钥文件，标准 Base64 编码的 32 字节随机密钥。省略时自动生成，需与状态数据分别保存 |
| `WS_MAX_BODY_MIB` | 单次模型请求大小上限，默认 256 MiB，可设置为 1 至 256 的整数。管理接口仍为 8 MiB |
| `WS_AUTO_MODEL_KEYS=0` | 关闭个人空间的按需创建功能，默认开启 |
| `WS_CONCURRENCY` | 同时处理的推理请求数，默认 32。默认最多等待 32 个请求，超出返回 429 |
| `WS_MODEL_ALIASES` | 模型别名 JSON，例如 `{"doubao":"Doubao-Seed-2.1-pro-thinking"}`。别名与原模型使用相同的学校密钥 |
| `WS_WORKSPACE_ID` | 自动发现失败时指定 HiAgent 工作空间 ID |

## Docker Compose

```sh
docker compose up -d --build
docker compose exec -T wustswitch node src/cli.js admin-token
```

在 Docker 宿主机打开 [Web 面板](http://127.0.0.1:8766/)，输入上面查到的管理令牌并完成学校登录。之后在面板生成 API 密钥，也可运行 CLI。

```sh
docker compose exec -T wustswitch node src/cli.js key
docker compose exec -T wustswitch node src/cli.js models
node src/cli.js usage
node src/cli.js keys
node src/cli.js key-add 笔记本
node src/cli.js key-revoke 附加密钥ID
node src/cli.js check-model --model Doubao-Seed-2.1-pro-thinking
```

### 局域网访问

如果服务运行在飞牛或其他 NAS 上，请先查到它的局域网 IP。下面以 `192.168.1.20` 为例，操作时换成自己的地址。

1. 在 `compose.yaml` 同一目录新建或编辑 `.env`，加入以下两行。只需要远程聊天时，仅设置第二行即可。

   ```dotenv
   WS_WEB_PUBLISH_HOST=192.168.1.20
   WS_API_PUBLISH_HOST=192.168.1.20
   ```

2. 在该目录运行 `docker compose up -d --build`，再运行 `docker compose exec -T wustswitch node src/cli.js admin-token` 获取面板管理令牌。
3. 在同一局域网的电脑上打开 `http://192.168.1.20:8766/`，按[快速开始](../README.md#2-登录学校账号)登录。OpenAI 兼容客户端填写 `http://192.168.1.20:8765/v1`。

默认两个端口都只允许本机连接。如有端口冲突，可在 `.env` 用 `WS_WEB_HOST_PORT` 和 `WS_API_HOST_PORT` 分别修改面板和 API 的端口。只在可信局域网中使用 HTTP，不要直接将这两个端口暴露到公网。

### 反向代理与备份

使用 HTTPS 反向代理时，设置 `WS_API_ORIGIN` 为客户端访问的 API 根地址，例如 `https://api.example.com`。

Web UI 经过公网访问时，请通过保留原始 Host 的 HTTPS 反向代理打开，学校账密与管理令牌均经该面板提交。命名卷 `wustswitch-data` 保存加密的学校会话、通行密钥和 OTP，以及面板管理令牌和模型 API 密钥。独立命名卷 `wustswitch-credentials` 保存凭据主密钥。备份和恢复时需要同时保留这两个卷，并分别管理。也可将独立管理的主密钥挂载到 `/credentials/master-key`。已有明文学校凭据会自动迁移加密。

排查 CAS 或 aTrust 登录时，可在部署目录运行 `WS_AUTH_TRACE=1 docker compose up -d --build`，重现后用 `docker compose logs wustswitch | grep '\[school-auth\]'` 查看脱敏跳转记录。

## API

| 客户端 | 推理接口 | 模型列表 | 密钥请求头 |
| --- | --- | --- | --- |
| OpenAI | `POST /v1/chat/completions`、`POST /v1/responses`、`POST /v1/embeddings`、`POST /v1/embeddings/multimodal` | `GET /v1/models` | `Authorization: Bearer <key>` |
| Anthropic | `POST /v1/messages` | `GET /v1/models`，附 `anthropic-version` | `x-api-key` |
| Gemini | `POST /v1beta/models/{model}:generateContent` 或 `streamGenerateContent?alt=sse` | `GET /v1beta/models` | `x-goog-api-key` |

OpenAI Chat Completions 和 Anthropic 默认返回 SSE，显式传 `"stream": false` 时返回完整 JSON。Gemini 由 `generateContent` 和 `streamGenerateContent` 路径选择响应方式。CLI `chat` 默认流式输出，可用 `--no-stream` 一次性输出。OpenAI Chat Completions 可在 `stream_options` 请求流结束用量。Anthropic 流开始时上游尚未提供输入用量，最终的 `message_delta` 会补上上游返回的 token 统计。Anthropic 还可用明确区分协议的 `/anthropic/v1/models` 和 `/anthropic/v1/messages`。

**Responses** 默认返回 JSON，传 `"stream": true` 获取原生 SSE 事件。WS 保留工具参数增量、调用 ID、思考摘要和用量。默认 `store=false`，建议客户端自行保存历史，将上一轮输出和对应的 `function_call_output` 放入下一轮 `input`。豆包实测可用 `store:true` 保存响应，再用 `previous_response_id` 续聊。学校查询接口实测为 404，WS 为明确指定 `store:true` 的请求提供本机内存缓存，按网关密钥和空间隔离，重启清空。最长一小时，最多 128 项、合计 32 MiB，单项超过 8 MiB 不缓存。

- `GET /v1/responses/{id}` 查询本地记录。
- `DELETE /v1/responses/{id}` 仅删除本地记录，无法删除学校留存。
- `POST /v1/responses/{id}/cancel` 中止本地正在转发的流，不保证学校停止计费。学校测试中的后台请求同步完成。

```sh
curl http://127.0.0.1:8765/v1/responses -H "Authorization: Bearer $WS_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"Doubao-Seed-2.1-pro-thinking","input":"你好","stream":true}'
```

**Embeddings** 从 OpenAI 模型列表中选择 `type` 为 `embeddings` 的模型。支持单条文本、文本数组和 `encoding_format` 为 `float` 或 `base64` 的非流式响应。WS 从学校取得浮点向量后按需转为小端 Float32 的 Base64。学校端实测 `Doubao-embedding` 每条文本返回 2560 维。 `doubao-embedding-vision` 支持文本、图片和图文混合输入，每组返回 2048 维向量。

```sh
curl http://127.0.0.1:8765/v1/embeddings -H "Authorization: Bearer $WS_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"Doubao-embedding","input":["武汉","科技"],"encoding_format":"float"}'
```

### 图片向量

选择 `doubao-embedding-vision`。图片可以是公开的 HTTP(S) 地址，也可以是 `data:image/png;base64,...` 格式的 Data URL。请放入 `image_url.url`，直接把图片编码用作文本会被拒绝。

**单图或图文融合**。下面的示例返回一条图文向量，删除 `text` 对象即可只处理图片。

```sh
curl http://127.0.0.1:8765/v1/embeddings/multimodal -H "Authorization: Bearer $WS_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model":"doubao-embedding-vision",
    "input":[
      {"type":"text","text":"建筑"},
      {"type":"image_url","image_url":{"url":"https://asset.ark-doc-resources.cn/images/domain-models/tower.png"}}
    ]
  }'
```

这个接口兼容方舟的文本和图片单样本调用，读取 `data.embedding`。同样的请求发往 `/v1/embeddings` 时，读取 `data[0].embedding`。WS 会自动为单层对象数组补上外层数组。

**批量图片**。向 `POST /v1/embeddings` 发送以下 JSON，将占位符换成各自的图片编码。每个内层数组对应一条向量，分别读取 `data[0].embedding` 和 `data[1].embedding`。如需融合成一条向量，将两个图片对象放在同一个内层数组中。

```json
{
  "model": "doubao-embedding-vision",
  "input": [
    [{"type": "image_url", "image_url": {"url": "data:image/png;base64,第一张图片编码"}}],
    [{"type": "image_url", "image_url": {"url": "data:image/png;base64,第二张图片编码"}}]
  ]
}
```

以上示例的 `WS_API_KEY` 是客户端保存的网关 API 密钥。这些端点也可使用 `/openai/v1/` 前缀。

### 视频向量

`doubao-embedding-vision` 同样接受 `video_url`。实测 MP4 返回 2048 维向量。可在 `/v1/embeddings/multimodal` 使用下列格式，或按上文双层数组规则批量发送到 `/v1/embeddings`。

```json
{
  "model": "doubao-embedding-vision",
  "input": [{"type":"video_url","video_url":{"url":"data:video/mp4;base64,替换为视频编码","fps":1}}]
}
```

### Responses 兼容性实测

2026-12-18，个人空间列出的七款文本生成模型均按要求返回了指定函数名和参数。DeepSeek V4 Pro 与 V4.1 Flash 还通过了多轮验证，模型准确复述了通过 `function_call_output` 回传的随机码。

同一空间下，DeepSeek V4.1 Flash、豆包 Seed 2.1 Lite 和 Pro Thinking 强制使用 `web_search` 时都提示上游账号未开通搜索。使用客户端自己的搜索工具不依赖这一项权限。仅有 `web_fetch` 的客户端可以读取已知地址，不等于具备网页搜索能力。

2026-12-28 复测七款对话模型，当前账号均无法使用原生搜索或显式前缀缓存。DeepSeek V4.1 Flash 在相同长前缀的第二次请求中自动命中 2816 个输入 Token。自动缓存由学校上游决定，无需开启 `store`。

### 重排与图像生成

使用相同的 API 密钥。通过 `GET /v1/models/{id}` 查询单个模型。重排模型的 `type` 为 `reranking`，图像模型为 `vision`。生图请求默认发送 `watermark: false` 关闭可见水印。需要显示水印时请传 `"watermark": true`。

```sh
curl http://127.0.0.1:8765/v1/rerank -H "Authorization: Bearer $WS_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"rerank","query":"武汉","documents":["苹果","武汉科技大学"],"top_n":1}'

curl http://127.0.0.1:8765/v1/images/generations -H "Authorization: Bearer $WS_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"Doubao-Seedream-5.0-lite","prompt":"白桌上的蓝色杯子","size":"2K","n":1}'
```

### 图片编辑

Seedream 5.0 Pro 和 Lite 都通过了单图和双图实测。WS 把 `POST /v1/images/edits` 转成学校生图接口的参考图参数。编辑会重绘画面，不能保证文字、车牌和纹理完全保留。暂不支持局部蒙版 `mask`。

```sh
curl http://127.0.0.1:8765/v1/images/edits \
  -H "Authorization: Bearer $WS_API_KEY" \
  -F 'model=Doubao-Seedream-5.0-lite' \
  -F 'image[]=@lake.jpg' -F 'image[]=@dog.jpg' \
  -F 'prompt=把第二张照片的小狗放在第一张湖景的左下角' \
  -F 'size=2K' -F 'response_format=b64_json'
```

单图用 `-F 'image=@photo.jpg'`。JSON 请求也可用 `image` 传图片地址、图片 Data URL 或它们的数组，或用 `images: [{"image_url":"..."}]`。文件上传支持 JPEG、PNG、WebP，整个表单沿用网关请求体限制。

### 文档和 Token 估算

支持 OpenAI 的 `file.file_data`、Responses 的 `input_file.file_data`、Anthropic 的 `document.source` 和 Gemini 的 `inlineData`。将文本文件或 PDF 以 Base64 放入消息，单个文档最多 24 MiB。PDF 在本地提取文字，最多 500 页，不包含图片、排版或 OCR。扫描件建议转成图片。

`POST /v1/messages/count_tokens`、`POST /v1beta/models/{model}:countTokens` 和 `POST /v1/responses/input_tokens` 使用本地 o200k_base 估算文本，不包含真实视觉成本。响应头 `X-WS-Token-Estimate` 标明算法，实际用量以模型服务为准。

网关等待 HiAgent 推理响应和后续数据的空闲上限默认为 120 秒。每次收到上游数据后重新开始计时。

WS 将系统提示、多轮对话、工具定义、调用 ID 和工具结果按结构化消息发送到学校模型网关。客户端保存历史。网关不再创建体验中心会话，也不会把正文中的 XML 转成工具调用。旧版本留下的 `WUSTSwitch` 同名会话可用 `node src/cli.js cleanup-history` 预览，添加 `--apply` 会删除所有匹配的会话，包括手工创建的同名会话。

三种协议均支持函数工具、流式与非流式回复，以及用户消息中的 Base64 图片。OpenAI 使用 `image_url` 的 data URL，Anthropic 使用 `image.source`，Gemini 使用 `inlineData`。模型请求体默认上限为 256 MiB，包含 Base64 编码开销。停止序列在网关输出端截断。OpenAI 的思考增量通过 `reasoning_content` 单独返回。

在 DeepSeek Harness 中用 `openai-completions` 或 `openai-responses` 导入，Base URL 填 API 地址加 `/v1`。OpenAI 接口支持已声明的函数工具、`tool_choice` 和 `role: tool` 回传，流式和非流式响应都可返回 `tool_calls`。网关转接模型的调用，终端命令由 DSH 按其权限和审批规则执行。

### 模型能力与参数

模型列表会显示学校登记的上下文和最大输出长度。上下文包含输入和输出，不能全部用于输入。OpenAI 的 `/v1/models` 还会显示学校登记的输入类型、工具和思考能力。具体模型可能拒绝部分参数，以下为 WS 能转发的内容。

| 功能 | 用法 |
| --- | --- |
| 思考控制 | OpenAI 使用 `reasoning_effort` 或 `thinking.type`。WS 会转发请求的等级，即使学校目录没有列出它。Anthropic 可使用 `thinking.type` 和 `output_config.effort`。Gemini 使用 `thinkingConfig.thinkingLevel`，或设置 `thinkingBudget` 为 0 关闭、-1 自动。正数预算会按 `thinking.budget_tokens` 转发。学校接收该字段不代表会严格执行预算。Anthropic 开启思考后可收到 thinking 内容块，WS 不生成厂商签名。 |
| 结构化输出 | OpenAI 使用 `response_format` 的 `json_object` 或 `json_schema`。Anthropic 使用 `output_config.format`。Gemini 使用 `responseMimeType: "application/json"`，可附带 `responseJsonSchema`。 |
| 远程图片 | OpenAI 的 `image_url.url`、Anthropic 的 URL 图片源和 Gemini 的 `fileData.fileUri` 可填写 HTTP(S) 地址。WS 把地址发给学校，不会自行下载。 |
| 音视频输入 | OpenAI 使用 `input_audio`（Base64 WAV、MP3）和 `video_url`（HTTP(S) 地址或 MP4、WebM 数据 URL）。Gemini 使用 `inlineData` 传音视频，远程视频可用 `fileData`。 |
| 用量 | OpenAI 流式请求设置 `stream_options.include_usage=true`。WS 保留学校返回的缓存、推理等用量明细。缺少明细时无法判断实际命中率。 |

**选模型时可参考 2026-12-18 的实测。** 豆包 Seed 2.1 Lite 正确转写了短 WAV 和 MP3 语音，并识别了两段顺序相反的 MP4 色块视频。Seed 2.1 Pro 能识别视频，但相同短语音返回 400。DeepSeek V4.1 Flash 在 Harness 里读图和读取文本成功，视频请求虽然返回 200，却未稳定识别颜色顺序。学校登记的输入类型不保证特定格式或任务的效果。2026-12-28 复测 Seed 2.1 Pro 和 Pro Thinking 均拒绝 WAV，模型列表已去掉这两款的音频标记。两者均正确识别两段反向视频，Lite 有一次多报黑色，DeepSeek Flash 两次均未正确识别。

Gemini 请求中的每个媒体片段可按以下格式填写，`data` 只放 Base64 内容，不加 data URL 前缀。

```json
{"inlineData":{"mimeType":"audio/mpeg","data":"..."}}
```

OpenAI 普通流式工具请求按分片返回参数。请等到收到 `finish_reason: "tool_calls"` 后再执行。请求包含严格模式工具或停止序列时，WS 会先收齐参数。Chat Completions 转换链路用 Ajv 在独立线程校验工具参数，不解析远程引用，不校验 format。Responses 保留原生事件。工具的执行和授权仍由客户端负责。DSH 读取图片请使用专门的图片工具，普通 read 只能读文本。

Chat Completions 可透传 n、logprobs 和 top_logprobs，暂不与函数工具混用。实测 DeepSeek V4.1 Flash、豆包 Seed 2.1 Lite 和豆包 1.5 Pro 32K 都能返回 logprobs，但 n=2 仍只返回一个结果。豆包 Seed 2.1 Pro Thinking 启用 logprobs 返回 400。

学校明确返回 429 且尚未开始输出时，WS 默认最多重试两次。额度不足或建议等待超过 15 秒会直接返回。收到 429 时，优先按响应头 `Retry-After` 等待。WS 只在学校返回可识别的信息时提示并发、请求频率、Token 频率或额度限制。

OpenAI 格式的模型列表提供 `supported_reasoning_efforts`、`default_reasoning_effort` 和 `reasoning_enabled_by_default` 扩展字段。客户端可以用 `supported_reasoning_efforts` 生成等级选项，再通过聊天请求里的 `reasoning_effort` 提交选择。字段缺失表示 HiAgent 目录未提供该项。支持等级的模型也会通过 `supported_parameters` 声明 `reasoning_effort`，供 Chatbox 等客户端识别推理能力。

### 上下文实测

网页模型体验将输入计数上限写为 **16,384 token**。真实 HiAgent 对 DeepSeek-V4.1-Flash 的直接请求返回 **19,576 个输入 token** 并正常输出，证明该网页数字低于后端可处理的长度。下表是 HiAgent 模型元数据中的登记值，完整上下文窗口未逐个压测。

| 模型 | 登记上下文 | 登记最大输出 |
| --- | ---: | ---: |
| DeepSeek-V4-Pro、DeepSeek-V4.1-Flash | 1,024,000 | 384,000 |
| Doubao-Seed-2.1-pro、2.1-pro-thinking、2.1-lite | 1,024,000 | 256,000 |
| Doubao-1.5-pro-32k | 128,000 | 32,768 |
| Doubao-Seed-2.0-mini | 256,000 | 102,400 |

## 检查 AK/SK 与学校登录的兼容性

在已登录的实例上运行 `node src/cli.js check-aksk`，Docker 使用 `docker compose exec wustswitch node src/cli.js check-aksk`。命令先用 WS 已保存的学校会话查询模型广场，再提示隐藏输入 HiAgent 账号中心的 AccessKey ID 和 Secret。第二次请求使用同一会话并添加签名。密钥不落盘，不更改网关的日常登录和推理方式。会话过期时先在 WS 中刷新或登录。

两次都请求 `/api/aigw` 的 `ListModelByPublic`，按[平台调用示例](https://hiagent.wust.edu.cn/platform/doc/api-sdk/api/hiagent-api-call-examples)使用默认租户参数 `X-Account-Id=1000000000`，比较模型广场全部类别首页的服务 ID（最多 30 条）。OpenAI 的 `/v1/models` 列出文本生成、向量、重排和图像模型，Anthropic 和 Gemini 的列表只列文本生成模型。两次查询都成功只能说明允许同时携带这两种凭据，无法验证 AK/SK 能否独立登录或服务端是否校验了签名。

**旧体验中心的对照诊断**会在个人空间创建一个临时对话，消耗一次推理用量，并在结束时尝试清理该对话。

```sh
node src/cli.js check-aksk --test-tools --model Doubao-Seed-2.1-pro-thinking
```

命令只将随机函数名写入签名 `Chat` 请求的 `tools` 和 `tool_choice`。它直接检查 SSE 中的 `delta.tool_calls`，不向模型注入工具提示、不解析 XML、不执行工具。退出码 0 表示调用名称和参数都正确，2 表示完整推理没有产生符合要求的调用，1 表示请求或验证出错。此命令只验证旧体验中心的 Chat 接口，结果不代表网关的原生推理能力。详见[个人空间实测记录](hiagent-tools.md)。

## 本地演示与验证

```sh
node src/cli.js serve --demo
# 在另一个终端运行下列命令
node src/cli.js key
node src/cli.js chat --model demo-chat '你好'
npm test
```

演示模式使用本地固定模型，不接入校园平台。测试以 Safari 中验证过的 HiAgent 请求及 SSE 结构为基础，覆盖三种 API、token 元数据、鉴权、跨站拒绝、流式结束和上游中断。

参考：[HiAgent 模型广场](https://hiagent.wust.edu.cn/product/maas/model-market) · [OpenAI Chat Completions](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create) · [Anthropic Streaming Messages](https://platform.claude.com/docs/en/build-with-claude/streaming) · [Gemini GenerateContent](https://ai.google.dev/api/generate-content)
