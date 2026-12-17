import { createHash, createHmac, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { sse } from './hiagent.js';
import { CredentialStore } from './private-store.js';
import { fetchSchool, hiagent, hiAgentHeaders, market, newJar, readJSON, trust } from './school-http.js';

// The example tenant ID comes from HiAgent's platform API guide.
const region = 'cn-north-1';
const catalog = {
  ListOpt: {PageNumber: 1, PageSize: 30, Sort: [{SortField: 'updated_at', SortOrder: 'desc'}]},
  Filter: {Types: ['text-generation', 'vision', 'embeddings', 'reranking', 'audio'], IsPublished: true}
};
const sha256 = value => createHash('sha256').update(value).digest('hex');
const hmac = (key, value) => createHmac('sha256', key).update(value).digest();

function signature({id, secret}, url, body) {
  if (!/^[A-Za-z0-9_+=/-]{1,256}$/.test(id) || !secret || secret.length > 512) {
    throw new Error('请检查 AccessKey ID 和 Secret 的格式');
  }
  const time = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
  const scope = [time.slice(0, 8), region, 'aigw', 'request'];
  const query = new URLSearchParams(url.search);
  query.sort();
  const digest = sha256(body);
  const names = 'host;x-content-sha256;x-date';
  const canonical = ['POST', url.pathname, query.toString(), 'host:' + url.host,
    'x-content-sha256:' + digest, 'x-date:' + time, '', names, digest].join('\n');
  const message = ['HMAC-SHA256', time, scope.join('/'), sha256(canonical)].join('\n');
  const key = scope.reduce(hmac, secret);
  const mac = hmac(key, message).toString('hex');
  key.fill(0);
  return {'X-Date': time, 'X-Content-Sha256': digest,
    Authorization: 'HMAC-SHA256 Credential=' + id + '/' + scope.join('/') + ', SignedHeaders=' + names + ', Signature=' + mac};
}

async function post(jar, action, payload, credentials) {
  const stream = action === 'Chat';
  const url = new URL('/api/aigw', hiagent);
  url.search = new URLSearchParams({Action: action, Version: '2023-08-01', Region: region}).toString();
  if (credentials || action === 'ListModelByPublic') url.searchParams.set('X-Account-Id', '1000000000');
  const body = JSON.stringify(payload);
  const auth = await hiAgentHeaders(jar, url.href);
  if (!auth['x-csrf-token']) throw new Error('缺少 HiAgent 会话校验信息，请先在 WS 刷新学校登录');
  const response = await fetchSchool(jar, url.href, {method: 'POST', body, follow: false,
    timeout: stream ? 120_000 : 30_000,
    headers: {Origin: hiagent, Referer: market, Accept: stream ? 'text/event-stream' : 'application/json',
      'Content-Type': 'application/json', ...auth, ...(credentials ? signature(credentials, url, body) : {})}});
  const label = (credentials ? '加签' : '未加签') + (action === 'ListModelByPublic' ? '查询' : ' ' + action) +
    '（HTTP ' + response.status + '）';
  const type = response.headers.get('content-type') ?? '';
  if (stream && response.ok && type.includes('text/event-stream') && response.body) return response;
  if (!response.ok || !type.includes('json') || stream) {
    const error = type.includes('json') ? (await readJSON(response).catch(() => null))?.ResponseMetadata?.Error : null;
    if (!response.bodyUsed) await response.body?.cancel();
    if (error?.Code === 'InvalidSignature' || /signature not match/i.test(error?.Message ?? '')) {
      throw new Error(label + '签名校验未通过');
    }
    const redirect = response.headers.get('location');
    if (redirect && URL.canParse(redirect, url) && new URL(redirect, url).origin === trust) {
      throw new Error(label + '被重定向到 aTrust，请先刷新学校登录');
    }
    throw new Error(label + '未返回模型数据，请检查 WS 登录状态');
  }
  const data = await readJSON(response);
  if (data?.ResponseMetadata?.Error || data?.Result?.BaseResp?.StatusCode || !data?.Result) {
    throw new Error(label + (action === 'ListModelByPublic' ? '未返回有效模型列表' : '业务请求失败'));
  }
  return {label, status: response.status, result: data.Result};
}

async function list(jar, credentials) {
  const {label, status, result} = await post(jar, 'ListModelByPublic', catalog, credentials);
  const items = result.Items;
  if (!Array.isArray(items) || !items.length || items.some(item => !item?.ID)) {
    throw new Error(label + '未返回有效模型列表');
  }
  const models = items.map(item => ({name: item.Name, type: item.Type, id: item.ID}));
  return {status, models, items};
}

async function inspectStream(response, expectedName) {
  let frames = 0, name = '', args = '', received = false, invalid = false;
  for await (const event of sse(response.body.pipeThrough(new TextDecoderStream()))) {
    if (event.event === 'error') throw new Error('Chat 返回错误事件');
    if (event.data === '[DONE]') {
      if (!frames) throw new Error('Chat 返回空流');
      let input;
      try { input = JSON.parse(args); } catch { invalid = true; }
      const valid = !invalid && name === expectedName && input?.city === 'Wuhan' && Object.keys(input).length === 1;
      return {status: response.status, frames, received, valid};
    }
    let frame;
    try { frame = JSON.parse(event.data); } catch { throw new Error('Chat 流中有无法解析的数据'); }
    if (!frame || frame.error || frame.Error || frame.ResponseMetadata?.Error) throw new Error('Chat 推理失败');
    frames++;
    const calls = frame.choices?.[0]?.delta?.tool_calls;
    if (!Array.isArray(calls) || !calls.length) continue;
    if (calls.length > 1) invalid = true;
    received = true;
    for (const call of calls) {
      if ((call?.index ?? 0) !== 0 || !call?.function || (call.type && call.type !== 'function') ||
          typeof (call.function.name ?? '') !== 'string' || typeof (call.function.arguments ?? '') !== 'string') {
        invalid = true;
        continue;
      }
      name += call?.function?.name ?? '';
      args += call?.function?.arguments ?? '';
      if (name.length + args.length > 8192) throw new Error('测试函数参数过长');
    }
  }
  throw new Error('Chat 流缺少结束标记，无法判断工具能力');
}

async function testTools(jar, WorkspaceID, items, model, credentials) {
  const matches = items.filter(item => item.Type === 'text-generation' && (item.ID === model || item.Name === model));
  if (matches.length !== 1) throw new Error('请指定目录首页中唯一的文本模型名称或服务 ID');
  const {ID: ModelServiceID, Name: ModelName, PublishSourceType, Property} = matches[0];
  const {result} = await post(jar, 'CreateConversation', {WorkspaceID, ConversationName: 'WUSTSwitch 工具验证',
    Models: [{ModelServiceID, ModelName, PublishSourceType}]});
  const {ConversationID, ProjectList} = result.ConversationInfo ?? {};
  if (!ConversationID) throw new Error('HiAgent 未返回测试会话 ID');
  try {
    const SessionID = ProjectList?.[0]?.SessionID;
    if (!SessionID) throw new Error('HiAgent 未返回测试模型会话');
    const Content = 'Use the only provided function to look up the weather in Wuhan. If none is available, reply NO_TOOLS.';
    const message = await post(jar, 'BatchCreateMessages', {ConversationID, WorkspaceID,
      MessageList: [{SessionID, ContentType: 'text', Content}]});
    const MessageID = message.result.MessageList?.[0]?.MessageID;
    if (!MessageID) throw new Error('HiAgent 未返回测试消息 ID');
    // No system prompt, XML adapter, retries or execution. Only the schema carries this random name.
    const name = 'ws_weather_' + randomBytes(5).toString('hex');
    const response = await post(jar, 'Chat', {SessionID, MessageID, WorkspaceID,
      tools: [{type: 'function', function: {name, description: 'Get the weather for a city.',
        parameters: {type: 'object', properties: {city: {type: 'string', enum: ['Wuhan']}},
          required: ['city'], additionalProperties: false}}}],
      tool_choice: {type: 'function', function: {name}}}, credentials);
    const outcome = await inspectStream(response, name);
    const streaming = Property?.LLM?.ToolCall?.Streaming;
    return {...outcome, supported: streaming?.Supported, enabled: streaming?.Enabled};
  } finally {
    await post(jar, 'DeleteConversation', {WorkspaceID, ConversationID}).catch(() => {
      console.warn('清理测试会话失败，可在个人空间查看「WUSTSwitch 工具验证」。');
    });
  }
}

export async function checkAKSK(directory, question, testModel) {
  const store = new CredentialStore(directory);
  const saved = await store.read(join(directory, 'school-session.json'), {migrate: false});
  if (!saved?.cookies || saved.signedOut) throw new Error('请先在此 WS 实例登录学校');
  if (testModel && (!saved.identity?.hiagentUserID || !/^personal-[\w-]+$/.test(saved.workspace) ||
      saved.workspace !== 'personal-' + saved.identity?.hiagentUserID)) {
    throw new Error('需要已确认身份的个人空间，请先在 WS 刷新学校登录');
  }
  // Both probes start with the same snapshot. Never persist changes from the test.
  const baseline = await list(newJar(saved.cookies));
  const id = (await question('AccessKey ID（隐藏输入）：', true)).trim();
  const secret = (await question('AccessKey Secret（隐藏输入）：', true)).trim();
  const jar = newJar(saved.cookies);
  const signed = await list(jar, {id, secret});
  const ids = result => result.models.map(model => model.id).sort();
  const tools = testModel ? await testTools(jar, saved.workspace, signed.items, testModel, {id, secret}) : undefined;
  const summary = ({status, models}) => ({status, models});
  return {baseline: summary(baseline), signed: summary(signed), same: JSON.stringify(ids(baseline)) === JSON.stringify(ids(signed)), tools};
}
