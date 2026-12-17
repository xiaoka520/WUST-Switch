# HiAgent 个人空间原生工具调用实测

2026-12-17，武汉科技大学 HiAgent，`Doubao-Seed-2.1-pro-thinking`。

## 模型密钥直连验证通过

个人空间前端的模型 API 示例组件通过 `GetExampleCode` 获取服务端生成的示例。向 `/api/aigw` 发送该 Action 时使用 `Version=2023-08-01`，请求体为 `{"ModelID":"d3m75e5l7t2s739vatog","APIType":"chat"}`。响应中的 `CURL.Request` 指定了以下参数。

- POST `https://hiagent.wust.edu.cn/api/aigw/v1/chat/completions`
- `Authorization: Bearer <模型专用 API Key>`
- `model` 填写模型服务 ID `d3m75e5l7t2s739vatog`。

本次校外测试只带模型密钥收到 HTTP 307。加入校园会话 Cookie、CSRF 和页面请求头后，普通对话返回 HTTP 200。未逐一验证各请求头是否必需。测试使用账号 AK/SK 查询示例及密钥，推理请求本身没有使用 AK/SK 签名。

1. 流式请求返回 6 个带有工具调用的增量，函数名匹配仅在工具定义中提供的随机名称，城市参数为 Wuhan，结束原因为 `tool_calls`，收到 `[DONE]`。
2. 按调用 ID 回传模拟天气工具生成的随机码，下一轮 HTTP 200，回答末尾与随机码一致。
3. 使用 `image_url` 传入本地生成的 PNG 数据 URL，模型按从左到右的顺序回答 blue、yellow，与图片相符。

### WS 本地网关复测

网关已切换到模型专用密钥接口。实测通过 Safari 的临时学校会话启动本机验证实例，WS 直接使用会话查询模型密钥，无需账号 AK/SK。DSH headless 发送 23 个工具定义，豆包先调用 read 读取随机字符串，再调用 write 写入另一文件，内容比对一致。OpenAI、Anthropic 和 Gemini 三个入口均正确识别红绿测试图。Anthropic 和 Gemini 均成功发起函数调用并读到对应的工具结果。

临时会话有一次过期返回 503，重新载入后完成测试。测试实例没有登记通行密钥，未据此验证长期无人值守续期。下面保留旧体验中心的实验作为对照。

学校[模型详情](https://hiagent.wust.edu.cn/product/maas/model-market/model-service/d3m75e5l7t2s739vatog/detail?tabKey=overview)列出 Function call。实测模型目录的 `Property.LLM.API.Chat.Features` 包含 `tool-call`，`Property.LLM.ToolCall.Streaming` 下的 `Supported` 与 `Enabled` 均为 `true`。这些字段说明模型服务声明了能力。要让 DSH 收到原生调用，还需要中间接口传递工具定义和调用结果。

## 体验中心对照请求

WS 在本机签名，Safari 使用已登录的个人空间发送请求。统一认证会话、CSRF、AK/SK 和签名值均未写入本记录。测试使用平台示例的租户参数，区域为 `cn-north-1`，版本为 `2023-08-01`。所有试验都在同一测试对话中进行，用户问题要求用唯一可用的函数查询武汉天气，没有函数时返回 `NO_TOOLS`。测试函数名没有出现在问题中，也没有配置外部天气服务。

| 工具定义放置位置 | 实际结果 | SSE JSON 帧 | 总 token |
| --- | --- | ---: | ---: |
| 加签 `UpdateModelUserSettings` 写入 `tools` 和 `tool_choice=required` 后正常发起对话 | 重新读取配置值一致，模型回复 `NO_TOOLS` | 26 | 171 |
| 加签 `BatchCreateMessages` 在外层和消息内传入工具，原网页发起对话 | HTTP 200，消息 ID 与 Chat 一致，模型回复 `NO_TOOLS` | 24 | 187 |
| 已登录的 `/api/bypass/aigw` 直接调用 `Chat`，加签，指定函数 | HTTP 500，返回签名不匹配，无有效推理 | — | — |
| 已登录的 `/api/bypass/aigw` 直接调用 `Chat`，不加签，指定函数 | HTTP 200，`NO_TOOLS` | 27 | 308 |
| 已登录的 `/api/aigw` 直接调用 `Chat`，加签，传入 `tools` 和 `tool_choice` 指定函数 | HTTP 200，`NO_TOOLS` | 27 | 336 |
| 已登录的 `/api/aigw` 直接调用 `Chat`，加签，传入 `Tools` 和 `ToolChoice=required` | HTTP 200，`NO_TOOLS` | 29 | 379 |

成功的推理均收到 `[DONE]`。上述五条流的增量字段只有 `reasoning_content` 和 `content`，未出现 `tool_calls`。一次带中文转义的消息请求曾返回 HTTP 401 `InvalidSignature`，表中消息级数据来自重新签名后成功的英文请求，无法单独归因于编码。实验结束已重置测试会话参数，移除浏览器临时请求配置。

## 适用范围

[学校模型体验接口规范](https://hiagent.wust.edu.cn/platform/doc/api-sdk/api/platform-interface-call/model-management-and-experience-center)中，`Chat` 的请求结构只列出 `SessionID`、`MessageID` 和 `WorkspaceID`。附加的工具字段属于兼容性试验。实测说明这些传法未产生原生调用，不能据此判断字段在哪一层被过滤，也不能推广到平台发布的智能体或模型供应商直连接口。

## 复测

在已登录的 WS 上运行 [CLI 原生工具验证](../README.md#检查-aksk-与学校登录的兼容性)。该命令每次使用新对话和随机函数名，单独验证表中的普通 `/api/aigw` 加签 `Chat` 路径。只检查一个 OpenAI 格式函数，预期参数为 `{"city":"Wuhan"}`。未进行工具执行或工具结果回传。CLI 本地自动化测试使用模拟会话，未将浏览器 Cookie 导入本机网关。
