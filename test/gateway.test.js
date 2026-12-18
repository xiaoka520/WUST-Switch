import { once } from 'node:events';
import { get } from 'node:http';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HiAgent } from '../src/hiagent.js';
import { gateway } from '../src/server.js';

const key = 'test-key';
const model = 'DeepSeek-Test';
const workspace = 'personal-test';
const commands = [];
const fixtureKey = {ID: 'k1', Name: 'WS-test', WorkspaceID: workspace, ModelIDs: ['native-model-id']};

function browserFixture() {
  return {
    status: 'ready',
    workspace: async () => workspace,
    async request(path, body, {stream}) {
      const action = path === '/api/aigw/v1/chat/completions' ? 'Chat' : new URL(path, 'https://hiagent.wust.edu.cn').searchParams.get('Action');
      commands.push({action, body, stream});
      if (action === 'Chat') {
        return (async function* () {
          yield 'event:message\r\ndata:{"choices":[{"delta":{"content":"你';
          yield '好！"}}]}\r\n\r\nevent:message\ndata:{"choices":[{"delta":{"content":"再见"}}]}\n\n';
          yield 'event:message\ndata:{"usage":{"prompt_tokens":9,"completion_tokens":5,"prompt_tokens_details":{"cached_tokens":2},"completion_tokens_details":{"reasoning_tokens":1}}}\n\n';
          yield 'event:message\ndata:[DONE]\n\n';
        })();
      }
      const payload = {
        ListModelByPublic: {Items: [{ID: 'native-model-id', Name: model, Type: 'text-generation',
          Provider: 'volcengine', PublishSourceType: 'external', Property: {LLM: {
            API: {Chat: {Features: ['vision', 'vision-video', 'audio', 'reasoning-effort', 'tool-call']}},
            Token: {ContextTokens: 1_024_000, MaxTokens: {Max: 384_000}},
            Reasoning: {Effort: {Types: ['low', 'high'], DefaultType: 'low'}, Switch: {DefaultType: 'disabled'}}
          }}}], Total: 1},
        ListModelKeys: {Items: [fixtureKey], Total: 1},
        GetModelKey: {Item: {...fixtureKey, APIKey: 'fixture-secret'}}
      }[action];
      assert.ok(payload, action);
      return {Result: payload};
    }
  };
}

test('HiAgent 网关通过三种协议处理模型目录、文本和 SSE', async t => {
  const browser = browserFixture();
  const config = {agent: new HiAgent(browser), schoolSession: browser, key, label: 'WS ABC234'};
  const server = gateway(config);
  const web = gateway({...config, listener: 'web', apiOrigin: 'https://api.example.test'});
  t.after(() => { for (const s of [server, web]) { s.closeAllConnections(); s.close(); } });
  await Promise.all([server, web].map(s => {
    s.listen(0, '127.0.0.1');
    return once(s, 'listening');
  }));
  const host = 'http://127.0.0.1:' + server.address().port;

  const webHost = 'http://127.0.0.1:' + web.address().port;
  function request(path, body, headers = {Authorization: 'Bearer ' + key}, destination = host) {
    return fetch(destination + path, {method: body === undefined ? 'GET' : 'POST',
      headers: {'Content-Type': 'application/json', ...headers},
      body: body === undefined ? undefined : JSON.stringify(body)});
  }

  const unauthorized = await request('/v1/models', undefined, {});
  assert.equal(unauthorized.status, 401);
  const forged = await request('/admin/status', undefined, {Authorization: 'Bearer ' + key, Origin: 'https://example.com'}, webHost);
  assert.equal(forged.status, 403);
  const panel = await request('/', undefined, {Host: 'panel.example.test:8766'}, webHost);
  assert.match(await panel.text(), /模型网关/);

  assert.equal((await request('/', undefined, {})).status, 404);
  assert.equal((await request('/admin/status')).status, 404);
  assert.equal((await request('/v1/models', undefined, undefined, webHost)).status, 404);
  assert.equal((await (await request('/admin/info', undefined, {}, webHost)).json()).apiOrigin, 'https://api.example.test');
  const visible = await (await request('/admin/models', undefined, undefined, webHost)).json();
  assert.equal(visible.models[0].context, 1_024_000);
  assert.equal(visible.models[0].output, 384_000);
  assert.deepEqual(visible.models[0].reasoningEfforts, ['low', 'high']);
  assert.deepEqual(visible.models[0].multimodalInputs, ['image', 'video', 'audio']);
  const [discovered] = (await (await request('/v1/models')).json()).data;
  assert.equal(discovered.id, model);
  assert.deepEqual(discovered.supported_reasoning_efforts, ['low', 'high']);
  assert.equal(discovered.default_reasoning_effort, 'low');
  assert.equal(discovered.reasoning_enabled_by_default, false);
  assert.deepEqual(discovered.architecture.input_modalities, ['text', 'image', 'video', 'audio']);
  assert.equal(discovered.context_length, 1_024_000);
  assert.equal(discovered.max_output_tokens, 384_000);
  assert.ok(discovered.supported_parameters.includes('tools'));
  assert.ok(discovered.supported_parameters.includes('reasoning_effort'));
  assert.equal((await (await request('/anthropic/v1/models')).json()).data[0].type, 'model');
  assert.equal((await (await request('/v1beta/models')).json()).models[0].name, 'models/' + model);

  const input = {model, messages: [{role: 'system', content: '简短回答'}, {role: 'user', content: '你好'}]};
  const ordinary = await (await request('/v1/chat/completions', {...input, stream: false, max_completion_tokens: 32, stop: ['！再']})).json();
  assert.equal(ordinary.usage.prompt_tokens_details.cached_tokens, 2);
  assert.equal(ordinary.usage.completion_tokens_details.reasoning_tokens, 1);
  assert.equal(ordinary.choices[0].message.content, '你好');
  const update = commands.find(command => command.action === 'Chat');
  assert.equal(update.body.model, 'native-model-id');
  assert.deepEqual(update.body.messages, input.messages);
  assert.equal(update.body.max_tokens, 32);

  const tools = [{type: 'function', function: {name: 'lookup', parameters: {type: 'object'}}}];
  const openStream = await request('/v1/chat/completions', {...input, stream_options: {include_usage: true},
    store: false, tools, tool_choice: 'auto', reasoning_effort: 'high'});
  assert.equal(openStream.status, 200);
  assert.match(openStream.headers.get('content-type'), /^text\/event-stream/);
  const openFrames = await openStream.text();
  assert.match(openFrames, /"content":"你好！"/);
  assert.match(openFrames, /"total_tokens":14/);
  assert.match(openFrames, /data: \[DONE\]/);
  const lastUpdate = commands.filter(command => command.action === 'Chat').at(-1);
  assert.equal(lastUpdate.body.reasoning_effort, 'high');
  const response_format = {type: 'json_schema', json_schema: {name: 'test', schema: {type: 'object'}}};
  const unsupportedEffort = await request('/v1/chat/completions', {...input, reasoning_effort: 'medium', response_format, seed: 7});
  assert.equal(unsupportedEffort.status, 200);
  await unsupportedEffort.text();
  const fallback = commands.filter(command => command.action === 'Chat').at(-1);
  assert.equal(fallback.body.reasoning_effort, 'medium');
  assert.deepEqual(fallback.body.response_format, response_format);
  assert.equal(fallback.body.seed, 7);

  const anth = {model, messages: [{role: 'user', content: [{type: 'text', text: '你好'}]}], max_tokens: 64};
  const anthHeaders = {'x-api-key': key, 'anthropic-version': '2023-06-01'};
  const answer = await (await request('/v1/messages', {...anth, stream: false}, anthHeaders)).json();
  assert.equal(answer.content[0].text, '你好！再见');
  const anthStream = await request('/v1/messages', anth, anthHeaders);
  assert.match(anthStream.headers.get('content-type'), /^text\/event-stream/);
  const anthFrames = await anthStream.text();
  assert.match(anthFrames, /event: message_start/);
  assert.match(anthFrames, /event: content_block_delta/);
  assert.match(anthFrames, /"output_tokens":5/);
  assert.match(anthFrames, /event: message_stop/);

  const gem = {contents: [{role: 'user', parts: [{text: '你好'}]}]};
  const gemPath = '/v1beta/models/' + model;
  const gemHeaders = {'x-goog-api-key': key};
  const generated = await (await request(gemPath + ':generateContent', gem, gemHeaders)).json();
  assert.equal(generated.candidates[0].content.parts[0].text, '你好！再见');
  const gemStream = await request(gemPath + ':streamGenerateContent?alt=sse', gem, gemHeaders);
  assert.match(await gemStream.text(), /"finishReason":"STOP"/);

  const invalid = await request('/v1/chat/completions', {...input, tools: [], tool_choice: 'required'});
  assert.equal(invalid.status, 400);
  assert.equal((await request('/v1/chat/completions', {...input, store: true})).status, 400);
  const unknown = await request('/v1/messages', {...anth, model: 'missing'}, anthHeaders);
  assert.equal(unknown.status, 404);
});

test('原生调用分片、思考和工具结果按协议往返，XML 仅作为文本', async t => {
  const browser = browserFixture();
  const request = browser.request.bind(browser);
  const seen = [];
  browser.request = async (path, body, options) => {
    if (!path.endsWith('/chat/completions')) return request(path, body, options);
    assert.equal(options.modelKey, 'fixture-secret');
    assert.equal(options.workspace, workspace);
    seen.push(body);
    return (async function* () {
      const frame = (delta, finish_reason) => 'data: ' + JSON.stringify({choices: [{delta, finish_reason}]}) + '\n\n';
      if (body.messages.at(-1).role === 'tool') {
        yield frame({content: '<wust_tool_call>example</wust_tool_call>'}, 'stop');
      } else {
        yield frame({reasoning_content: 'thought'});
        yield frame({tool_calls: [{index: 0, id: 'call_1', type: 'function', function: {name: 'lookup', arguments: '{"x":'}}]});
        yield frame({tool_calls: [{index: 0, function: {arguments: '1}'}}]}, 'tool_calls');
      }
      yield 'data: [DONE]\n\n';
    })();
  };
  const server = gateway({agent: new HiAgent(browser), key});
  t.after(() => { server.closeAllConnections(); server.close(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const post = async (path, body) => {
    const r = await fetch('http://127.0.0.1:' + server.address().port + path, {method: 'POST',
      headers: {Authorization: 'Bearer ' + key, 'Content-Type': 'application/json'}, body: JSON.stringify(body)});
    assert.equal(r.status, 200);
    return r.headers.get('content-type').includes('json') ? r.json() : r.text();
  };
  const fn = {name: 'lookup', parameters: {type: 'object'}};
  const user = {role: 'user', content: 'test'};
  const open = {model, stream: false, messages: [user], tools: [{type: 'function', function: fn}]};
  const chat = '/v1/chat/completions';
  const reply = (await post(chat, open)).choices[0];
  assert.equal(reply.finish_reason, 'tool_calls');
  assert.deepEqual(seen[0].messages, [user]);
  assert.equal(reply.message.reasoning_content, 'thought');
  assert.equal(reply.message.tool_calls[0].function.arguments, '{"x":1}');
  assert.match(await post(chat, {...open, stream: true}), /"tool_calls":\[\{"index":0,"id":"call_1"/);
  const result = {role: 'tool', tool_call_id: 'call_1', content: 'ok'};
  const messages = [user, reply.message, result];
  assert.equal((await post(chat, {...open, messages})).choices[0].message.content, '<wust_tool_call>example</wust_tool_call>');
  assert.deepEqual(seen.at(-1).messages, messages);

  const anth = {model, max_tokens: 200, messages: [user], stream: false, tools: [{name: fn.name, input_schema: fn.parameters}]};
  const a = await post('/v1/messages', anth);
  assert.equal(a.stop_reason, 'tool_use');
  assert.deepEqual(a.content[0].input, {x: 1});
  assert.match(await post('/v1/messages', {...anth, stream: true}), /input_json_delta/);
  await post('/v1/messages', {...anth, messages: [user, {role: 'assistant', content: a.content},
    {role: 'user', content: [{type: 'tool_result', tool_use_id: a.content[0].id, content: 'ok'}]}]});
  assert.deepEqual(seen.at(-1).messages.at(-1), result);

  const gem = {tools: [{functionDeclarations: [fn]}], contents: [{role: 'user', parts: [{text: 'test'}]}]};
  const path = '/v1beta/models/' + model + ':generateContent';
  const g = (await post(path, gem)).candidates[0].content;
  assert.deepEqual(g.parts[0].functionCall.args, {x: 1});
  await post(path, {...gem, contents: [...gem.contents, g, {role: 'user',
    parts: [{functionResponse: {name: 'lookup', response: {answer: 'ok'}}}]}]});
  assert.equal(seen.at(-1).messages.at(-1).tool_call_id, 'call_1');
});

test('拒绝跨空间或绑定不符的密钥，不发送推理请求', async () => {
  const browser = browserFixture();
  const request = browser.request.bind(browser);
  browser.request = async (...args) => {
    assert.ok(!args[0].endsWith('/chat/completions'));
    const data = await request(...args);
    if (data.Result.Item) data.Result.Item.WorkspaceID = 'other';
    return data;
  };
  const events = new HiAgent(browser).generate({model, history: [{role: 'user', content: 'test'}]});
  await assert.rejects(events.next(), /绑定不匹配/);
});

test('桌面来源兼容只用于本机直连且使用 Bearer 密钥的 OpenAI API', async t => {
  const config = {agent: new HiAgent(browserFixture()), key, adminToken: 'local-admin'};
  const api = gateway(config);
  const web = gateway({...config, listener: 'web'});
  t.after(() => {
    for (const server of [api, web]) { server.closeAllConnections(); server.close(); }
  });
  await Promise.all([api, web].map(server => {
    server.listen(0, '127.0.0.1');
    return once(server, 'listening');
  }));
  const apiBase = 'http://127.0.0.1:' + api.address().port;
  const webBase = 'http://127.0.0.1:' + web.address().port;
  const originHeaders = origin => ({Origin: origin, 'Sec-Fetch-Site': 'cross-site'});
  const authenticated = {Authorization: 'Bearer ' + key};
  for (const origin of ['null', 'file://', 'app://', 'app://chatbox', 'http://localhost:52100']) {
    const response = await fetch(apiBase + '/v1/models', {headers: {...authenticated, ...originHeaders(origin)}});
    assert.equal(response.status, 200, origin);
    assert.equal(response.headers.get('access-control-allow-origin'), null);
    assert.equal((await response.json()).data[0].id, model);
  }
  const chat = await fetch(apiBase + '/v1/chat/completions', {method: 'POST',
    headers: {...authenticated, ...originHeaders('null'), 'Content-Type': 'application/json'},
    body: JSON.stringify({model, stream: false, messages: [{role: 'user', content: '你好'}]})});
  assert.equal(chat.status, 200);
  assert.equal((await chat.json()).choices[0].message.content, '你好！再见');

  const desktop = originHeaders('null');
  assert.equal((await fetch(apiBase + '/v1/models', {headers: desktop})).status, 403);
  assert.equal((await fetch(apiBase + '/v1/models', {headers: {...desktop, Authorization: 'Bearer wrong'}})).status, 401);
  const forwardedHost = await new Promise((resolve, reject) => {
    get(apiBase + '/v1/models', {headers: {...desktop, ...authenticated, Host: 'gateway.example.test'}}, response => {
      response.resume();
      resolve(response.statusCode);
    }).on('error', reject);
  });
  assert.equal(forwardedHost, 403);
  assert.equal((await fetch(apiBase + '/v1/models', {headers: {...authenticated, ...originHeaders('https://example.test')}})).status, 403);
  assert.equal((await fetch(apiBase + '/anthropic/v1/models', {headers: {...desktop, ...authenticated}})).status, 403);
  assert.equal((await fetch(webBase + '/admin/status', {headers: {...desktop, 'x-ws-admin': 'local-admin'}})).status, 403);
});

test('旧会话清理仅删除当前工作区的同名记录，先分页读取再删除', async t => {
  const browser = browserFixture();
  const history = [
    {ConversationID: 'legacy-first', ConversationName: 'WUSTSwitch', WorkspaceID: workspace},
    {ConversationID: 'same-name-other-workspace', ConversationName: 'WUSTSwitch', WorkspaceID: 'other'},
    {ConversationID: 'temporary', ConversationName: 'WUSTSwitch 临时会话', WorkspaceID: workspace},
    ...Array.from({length: 17}, (_, i) => ({ConversationID: 'manual-' + i, ConversationName: '手动对话'})),
    {ConversationID: 'legacy-last', ConversationName: 'WUSTSwitch', WorkspaceID: workspace}
  ];
  const actions = [];
  browser.request = async (path, body) => {
    assert.equal(body.WorkspaceID, workspace);
    if (path.includes('Action=ListConversation&')) {
      const {PageNumber, PageSize} = body.ListOpt;
      actions.push('list:' + PageNumber);
      return {Result: {ConversationList: history.slice((PageNumber - 1) * PageSize, PageNumber * PageSize), Total: history.length}};
    }
    assert.match(path, /Action=DeleteConversation&/);
    actions.push('delete:' + body.ConversationID);
    if (body.ConversationID === 'legacy-last') return {ResponseMetadata: {Error: {Code: 'fixture'}}};
    return {Result: {}};
  };
  const web = gateway({agent: new HiAgent(browser), schoolSession: browser, adminToken: 'local-admin', listener: 'web'});
  t.after(() => { web.closeAllConnections(); web.close(); });
  web.listen(0, '127.0.0.1');
  await once(web, 'listening');
  const url = 'http://127.0.0.1:' + web.address().port + '/admin/cleanup-history';
  const post = (apply, headers = {'x-ws-admin': 'local-admin'}) => fetch(url, {method: 'POST',
    headers: {'Content-Type': 'application/json', ...headers}, body: JSON.stringify({apply})});

  assert.equal((await post(true, {})).status, 401);
  assert.equal((await post('true')).status, 400);
  assert.deepEqual(await (await post(false)).json(), {matched: 2, deleted: 0, failed: 0});
  assert.deepEqual(actions, ['list:1', 'list:2']);
  actions.length = 0;
  assert.deepEqual(await (await post(true)).json(), {matched: 2, deleted: 1, failed: 1});
  assert.deepEqual(actions, ['list:1', 'list:2', 'delete:legacy-first', 'delete:legacy-last']);
});

test('上游突然中断不会被报告成完整回复', async () => {
  const browser = browserFixture();
  const request = browser.request.bind(browser);
  browser.request = async (...args) => {
    if (args[0].endsWith('/chat/completions')) return (async function* () {
      yield 'event:message\ndata:{"choices":[{"delta":{"content":"partial"}}]}\n\n';
    })();
    return request(...args);
  };
  const events = await new HiAgent(browser).generate({model, history: [{role: 'user', content: 'ping'}]});
  assert.deepEqual(await events.next(), {done: false, value: {text: 'partial'}});
  await assert.rejects(events.next(), /流提前结束/);
});

test('上游 SSE 超时报告 HiAgent 推理超时', async () => {
  const browser = browserFixture();
  const request = browser.request.bind(browser);
  browser.request = async (...args) => {
    if (args[0].endsWith('/chat/completions')) return (async function* () {
      throw new DOMException('expired', 'TimeoutError');
    })();
    return request(...args);
  };
  const events = await new HiAgent(browser).generate({model, history: [{role: 'user', content: 'ping'}]});
  await assert.rejects(events.next(), {status: 504, message: 'HiAgent 推理超过等待时间'});
});

test('默认按需创建仅限个人空间，两个并发请求只创建一个单模型密钥', async t => {
  const previous = process.env.WS_AUTO_MODEL_KEYS;
  t.after(() => {
    if (previous === undefined) delete process.env.WS_AUTO_MODEL_KEYS;
    else process.env.WS_AUTO_MODEL_KEYS = previous;
  });
  const browser = browserFixture();
  const request = browser.request.bind(browser);
  let created = 0;
  browser.request = async (path, body, opts) => {
    if (path.includes('Action=ListModelKeys&')) return {Result: {Items: [], Total: 0}};
    if (path.includes('Action=CreateModelKey&')) {
      created++;
      assert.equal(opts.retryOnRenewal, false);
      assert.deepEqual(body, {WorkspaceID: workspace, ModelIDs: ['native-model-id'], Name: 'WS-native-model-id'});
      return {Result: {ID: fixtureKey.ID}};
    }
    return request(path, body, opts);
  };
  const agent = new HiAgent(browser);
  const run = () => Array.fromAsync(agent.generate({model, history: [{role: 'user', content: 'ping'}]}));
  process.env.WS_AUTO_MODEL_KEYS = '0';
  await assert.rejects(run(), /缺少 WS-/);
  delete process.env.WS_AUTO_MODEL_KEYS;
  browser.workspace = async () => 'team-test';
  await assert.rejects(run(), /仅个人空间/);
  browser.workspace = async () => workspace;
  assert.equal(created, 0);
  await Promise.all([run(), run()]);
  assert.equal(created, 1);
});

test('三种协议的图片统一转换为原生 data URL', async () => {
  const {normalize} = await import('../src/protocol.js');
  const data = 'YWJj';
  const part = {type: 'image_url', image_url: {url: 'data:image/png;base64,' + data}};
  const inputs = [
    normalize('openai', {model, messages: [{role: 'user', content: [part]}]}),
    normalize('anthropic', {model, max_tokens: 128, messages: [{role: 'user', content: [
      {type: 'image', source: {type: 'base64', media_type: 'image/png', data}}]}]}),
    normalize('gemini', {contents: [{role: 'user', parts: [{inlineData: {mimeType: 'image/png', data}}]}]}, model, false)
  ];
  for (const input of inputs) assert.equal(input.history[0].content[0].image_url.url, part.image_url.url);
});

test('模型请求默认允许超过 32 MiB，配置超限时返回 413', async t => {
  const previous = process.env.WS_MAX_BODY_MIB;
  t.after(() => {
    if (previous === undefined) delete process.env.WS_MAX_BODY_MIB;
    else process.env.WS_MAX_BODY_MIB = previous;
  });
  const agent = {async *generate() { yield {text: 'ok'}; yield {finish: 'stop'}; }};
  async function send(size) {
    const api = gateway({agent, key});
    t.after(() => { api.closeAllConnections(); api.close(); });
    api.listen(0, '127.0.0.1');
    await once(api, 'listening');
    return fetch('http://127.0.0.1:' + api.address().port + '/v1/chat/completions', {
      method: 'POST', headers: {Authorization: 'Bearer ' + key, 'Content-Type': 'application/json'},
      body: JSON.stringify({model, stream: false, messages: [{role: 'user', content: 'a'.repeat(size)}]})
    });
  }
  delete process.env.WS_MAX_BODY_MIB;
  assert.equal((await send(32 * 1024 * 1024)).status, 200);
  process.env.WS_MAX_BODY_MIB = '1';
  const rejected = await send(1024 * 1024);
  assert.equal(rejected.status, 413);
  assert.match((await rejected.json()).error.message, /1 MiB/);
});

test('跨协议思考控制、结构化输出和多模态消息', async () => {
  const {normalize} = await import('../src/protocol.js');
  const url = 'https://example.org/image.png';
  const schema = {type: 'object'};
  const a = normalize('anthropic', {model, max_tokens: 1024, thinking: {type: 'adaptive'},
    output_config: {effort: 'high', format: {type: 'json_schema', schema}},
    messages: [{role: 'user', content: [{type: 'image', source: {type: 'url', url}}]}]});
  assert.equal(a.history[0].content[0].image_url.url, url);
  assert.deepEqual(a.options.thinking, {type: 'auto'});
  assert.equal(a.options.reasoning_effort, 'high');
  assert.deepEqual(a.options.response_format.json_schema.schema, schema);
  const g = normalize('gemini', {contents: [{role: 'user', parts: [{text: 'test'}]}],
    generationConfig: {responseMimeType: 'application/json', thinkingConfig: {thinkingBudget: 0}}}, model, false);
  assert.equal(g.options.thinking.type, 'disabled');
  assert.equal(g.options.response_format.type, 'json_object');
  const content = [{type: 'video_url', video_url: {url: 'https://example.org/clip.mp4', fps: 1}},
    {type: 'input_audio', input_audio: {format: 'wav', data: 'YQ=='}}];
  const chat = parts => normalize('openai', {model, messages: [{role: 'user', content: parts}]});
  assert.deepEqual(chat(content).history[0].content, content);
  assert.throws(() => chat([{type: 'image_url', image_url: {url: 'file:///tmp/image.png'}}]));
});

test('强制工具、必填参数、分片和严格模式', async () => {
  const {nativeEvents} = await import('../src/tool-calls.js');
  const fn = {name: 'read', parameters: {type: 'object', required: ['path'], properties: {path: {type: 'string'}}}};
  const input = {format: 'openai', stream: true, toolChoice: 'required', tools: new Map([['read', fn]])};
  const feed = (...args) => Array.fromAsync(nativeEvents([...args.map((part, index) => ({toolDelta: [
    index ? {index: 0, function: {arguments: part}} : {index: 0, id: 'call', function: {name: 'read', arguments: part}}
  ]})), {finish: 'stop'}], input));
  await assert.rejects(feed(), /未返回要求/);
  await assert.rejects(feed('{}'), /参数与声明不符/);
  await assert.rejects(feed('{"path":1}'), /参数与声明不符/);
  const events = await feed('{"path":', '"a"}');
  assert.equal(events.filter(e => e.toolDelta).length, 2);
  assert.equal(events.at(-1).toolCalls, undefined);
  fn.strict = true;
  const buffered = await feed('{"path":', '"a"}');
  assert.equal(buffered.length, 1);
  assert.equal(buffered[0].toolCalls[0].function.arguments, '{"path":"a"}');
});

test('限流分类与 Retry-After 透传，不回显上游私密文本', async t => {
  const {inferenceError} = await import('../src/session.js');
  const agent = {async *generate() {
    throw await inferenceError(Response.json({error: {message: 'TPM limit: private-data'}},
      {status: 429, headers: {'Retry-After': '30'}}));
  }};
  const server = gateway({agent, key});
  t.after(() => { server.closeAllConnections(); server.close(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const response = await fetch('http://127.0.0.1:' + server.address().port + '/v1/chat/completions', {
    method: 'POST', headers: {Authorization: 'Bearer ' + key, 'Content-Type': 'application/json'},
    body: JSON.stringify({model, messages: [{role: 'user', content: 'test'}]})
  });
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('retry-after'), '30');
  const body = await response.text();
  assert.match(body, /每分钟 Token/);
  assert.doesNotMatch(body, /private-data/);
});

test('Responses 原生 JSON、工具事件和 Embeddings 编码、模型隔离', async t => {
  const browser = browserFixture();
  const request = browser.request;
  const vector = 'Doubao-embedding';
  const vectorKey = {...fixtureKey, Name: 'WS-vector', ID: 'k2', ModelIDs: ['v2']};
  let keyQueries = 0;
  browser.request = async (path, body, options) => {
    if (path.includes('Action=ListModelByPublic')) {
      assert.ok(body.Filter.Types.includes('embeddings'));
      const result = await request(path, body, options);
      result.Result.Items.push({Name: vector, Type: 'embeddings', ID: 'v2'});
      result.Result.Total++;
      return result;
    }
    if (path.includes('Action=ListModelKeys')) {
      keyQueries++;
      return {Result: {Items: [fixtureKey, vectorKey], Total: 2}};
    }
    if (path.includes('Action=GetModelKey') && body.ID === 'k2') {
      return {Result: {Item: {...vectorKey, APIKey: 'vector-only'}}};
    }
    if (path.endsWith('/embeddings')) {
      assert.equal(options.modelKey, 'vector-only');
      assert.equal(body.model, 'v2');
      assert.equal(body.encoding_format, 'float');
      return {object: 'list', model: 'v2', data: body.input.map((_, index) => ({
        object: 'embedding', index, embedding: [0.5, -1, index]
      })), usage: {total_tokens: 4}};
    }
    if (path.endsWith('/responses')) {
      assert.equal(options.modelKey, 'fixture-secret');
      assert.equal(body.model, 'native-model-id');
      assert.equal(body.store, false);
      if (!body.stream) {
        assert.equal(body.input[0].call_id, 'call_a');
        return {object: 'response', id: 'resp_1', output: [], status: 'completed'};
      }
      return (async function* () {
        yield 'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.';
        yield 'delta","delta":"abc","item_id":"item_1"}\n\n';
        if (body.input === 'truncate') return;
        yield 'data: {"type":"response.completed","response":{"model":"native-model-id","id":"resp_2"}}\n\n';
      })();
    }
    return request(path, body, options);
  };
  const api = gateway({agent: new HiAgent(browser), key});
  t.after(() => { api.closeAllConnections(); api.close(); });
  api.listen(0, '127.0.0.1');
  await once(api, 'listening');
  const send = (path, body) => fetch('http://127.0.0.1:' + api.address().port + path, {
    method: body ? 'POST' : 'GET', headers: {Authorization: 'Bearer ' + key, 'Content-Type': 'application/json'},
    body: JSON.stringify(body)
  });
  const catalog = await (await send('/v1/models')).json();
  assert.equal(catalog.data.find(m => m.id === vector).type, 'embeddings');
  assert.equal((await (await send('/anthropic/v1/models')).json()).data.length, 1);
  assert.equal((await (await send('/v1beta/models')).json()).models.length, 1);
  assert.equal((await send('/v1/embeddings', {model, input: 'bad'})).status, 400);
  assert.equal((await send('/v1/responses', {model: vector, input: 'bad'})).status, 400);
  assert.equal((await send('/v1/chat/completions', {model: vector, messages: [{role: 'user', content: 'bad'}]})).status, 400);
  assert.equal(keyQueries, 0);
  const body = {model: vector, input: ['hello', '武汉']};
  const floats = await (await send('/v1/embeddings', body)).json();
  assert.deepEqual(floats.data[1].embedding, [0.5, -1, 1]);
  const encoded = await (await send('/openai/v1/embeddings', {...body, encoding_format: 'base64'})).json();
  assert.equal(encoded.data[1].embedding, 'AAAAPwAAgL8AAIA/');
  const reply = await (await send('/v1/responses', {model, input: [
    {type: 'function_call_output', call_id: 'call_a', output: 'ok'}]})).json();
  assert.equal(reply.id, 'resp_1');
  assert.equal(reply.model, model);
  const stream = await (await send('/openai/v1/responses', {model, stream: true, input: 'call'})).text();
  assert.match(stream, /event: response.function_call_arguments.delta/);
  assert.match(stream, /"item_id":"item_1"/);
  assert.match(stream, /event: response.completed/);
  assert.ok(stream.includes(model));
  const truncated = await (await send('/v1/responses', {model, stream: true, input: 'truncate'})).text();
  assert.match(truncated, /流提前结束/);
  assert.doesNotMatch(truncated, /response.completed/);
});
