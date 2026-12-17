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

function browserFixture() {
  return {
    status: 'ready',
    workspace: async () => workspace,
    async request(path, body, {stream}) {
      const action = new URL(path, 'https://hiagent.wust.edu.cn').searchParams.get('Action');
      commands.push({action, body, stream});
      if (action === 'Chat') {
        return (async function* () {
          yield 'event:message\r\ndata:{"choices":[{"delta":{"content":"你';
          yield '好！"}}]}\r\n\r\nevent:message\ndata:{"choices":[{"delta":{"content":"再见"}}]}\n\n';
          yield 'event:message\ndata:{"usage":{"prompt_tokens":9,"completion_tokens":5}}\n\n';
          yield 'event:message\ndata:[DONE]\n\n';
        })();
      }
      const payload = {
        ListModelByPublic: {Items: [{ID: 'native-model-id', Name: model, Type: 'text-generation',
          Provider: 'volcengine', PublishSourceType: 'external', Property: {LLM: {
            API: {Chat: {Features: ['vision', 'vision-video', 'audio', 'reasoning-effort']}},
            Token: {ContextTokens: 1_024_000, MaxTokens: {Max: 384_000}},
            Reasoning: {Effort: {Types: ['low', 'high'], DefaultType: 'low'}, Switch: {DefaultType: 'disabled'}}
          }}}], Total: 1},
        CreateConversation: {ConversationInfo: {ConversationID: 'conversation', ProjectList: [{SessionID: 'session'}]}},
        DeleteConversation: {},
        GetModelUserSettings: {ModelVersionConfiguration: {UserSettings: JSON.stringify([
          {Name: 'max_tokens', Type: 'Int'}, {Name: 'system_prompt', Type: 'Text'},
          {Name: 'reasoning_effort', Show: true, Value: 'low', Options: ['low:低', 'high:高']}
        ])}},
        UpdateModelUserSettings: {ConversationInfo: {}},
        BatchCreateMessages: {MessageList: [{MessageID: 'message'}]}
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
  assert.deepEqual(discovered.architecture.input_modalities, ['text']);
  assert.ok(discovered.supported_parameters.includes('reasoning_effort'));
  assert.equal((await (await request('/anthropic/v1/models')).json()).data[0].type, 'model');
  assert.equal((await (await request('/v1beta/models')).json()).models[0].name, 'models/' + model);

  const input = {model, messages: [{role: 'system', content: '简短回答'}, {role: 'user', content: '你好'}]};
  const ordinary = await (await request('/v1/chat/completions', {...input, stream: false, max_completion_tokens: 32, stop: ['！再']})).json();
  assert.equal(ordinary.choices[0].message.content, '你好');
  const update = commands.find(command => command.action === 'UpdateModelUserSettings');
  assert.deepEqual(JSON.parse(update.body.UserSettings).map(item => item.Value), ['32', '简短回答', 'low']);
  assert.equal(commands.find(command => command.action === 'Chat').body.MessageID, 'message');

  const tools = [{type: 'function', function: {name: 'lookup', parameters: {type: 'object'}}}];
  const openStream = await request('/v1/chat/completions', {...input, stream_options: {include_usage: true},
    store: false, tools, tool_choice: 'auto', reasoning_effort: 'high'});
  assert.equal(openStream.status, 200);
  assert.match(openStream.headers.get('content-type'), /^text\/event-stream/);
  const openFrames = await openStream.text();
  assert.match(openFrames, /"content":"你好！"/);
  assert.match(openFrames, /"total_tokens":14/);
  assert.match(openFrames, /data: \[DONE\]/);
  const lastUpdate = commands.filter(command => command.action === 'UpdateModelUserSettings').at(-1);
  assert.equal(JSON.parse(lastUpdate.body.UserSettings).find(setting => setting.Name === 'reasoning_effort').Value, 'high');
  const unsupportedEffort = await request('/v1/chat/completions', {...input, reasoning_effort: 'medium'});
  assert.equal(unsupportedEffort.status, 200);
  await unsupportedEffort.text();
  const fallback = commands.filter(command => command.action === 'UpdateModelUserSettings').at(-1);
  assert.equal(JSON.parse(fallback.body.UserSettings).find(setting => setting.Name === 'reasoning_effort').Value, 'low');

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

test('网关将 Seed、DSML 和原生工具流转成 OpenAI 调用，并用执行结果继续对话', async t => {
  const browser = browserFixture();
  const request = browser.request.bind(browser);
  let turn = 'seed';
  browser.request = async (...args) => {
    if (!args[0].includes('Action=Chat&')) return request(...args);
    return (async function* () {
      const frame = delta => 'data: ' + JSON.stringify({choices: [{delta}]}) + '\n\n';
      if (turn === 'seed') {
        for (const content of ['准备保存。<se', 'ed:tool_call><function name="write">',
          '<parameter name="file_path" string="true">penguin.svg</parameter>',
          '<parameter name="content" string="true">&lt;svg&gt;&lt;/svg&gt;</parameter>', '</function></seed:tool_call>']) {
          yield frame({content});
        }
      } else if (turn === 'dsml') {
        yield frame({content: '<｜｜DS'});
        yield frame({content: 'ML｜｜ calls>\n<｜｜DSML｜｜ invoke name="write">\n' +
          '<｜｜DSML｜｜ parameter name="file_path" string="true">penguin.svg</｜｜DSML｜｜ parameter>\n' +
          '<｜｜DSML｜｜ parameter name="content" string="true"><svg></svg></｜｜DSML｜｜ parameter>\n' +
          '</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>'});
      } else if (turn === 'native') {
        yield frame({tool_calls: [{index: 0, type: 'function', function: {name: 'write', arguments: '{"file_path":'}}]});
        yield frame({tool_calls: [{index: 0, function: {arguments: '"penguin.svg","content":"<svg></svg>"}'}}]});
      } else if (turn === 'invalid') {
        yield frame({content: '<wust_tool_calls>[{"name":"write","arguments":{"file_path":"penguin.svg","content":42}}]</wust_tool_calls>'});
      } else if (turn === 'pwd') {
        yield frame({content: '<seed:tool_call><function name="bash">' +
          '<parameter name="command" string="true">pwd</parameter></function></seed:tool_call>'});
      } else if (turn === 'shell') {
        yield frame({content: '<wust_tool_calls>[{"name":"bash","arguments":{"command":"echo test"}}]</wust_tool_calls>'});
      } else if (turn === 'question') {
        yield frame({content: '<wust_tool_'});
        yield frame({content: 'call> <name>ask_user_question</name> <arguments> ' + JSON.stringify({questions: [
          {id: 'topic', header: '文章主题', question: '您希望写什么主题？', options: [
            {label: '科技与人工智能', description: 'AI 对生活的影响'}, {label: '生活与成长', description: '阅读与习惯'}
          ]}
        ]}) + ' </arguments> </wust_tool_call>'});
      } else if (turn === 'question-alias') {
        yield frame({content: '<wust_tool_call_c'});
        yield frame({content: 'alls>[{"name":"ask_user_question","arguments":{"questions":[{"id":"topic",' +
          '"question":"请选择文章主题","options":[{"label":"科技与人工智能"},{"label":"生活与成长"}]}]}}]</wust_tool_call_calls>'});
      } else if (turn === 'mixed-text') {
        for (const path of ['one.svg', 'two.svg']) {
          yield frame({content: '<wust_tool_'});
          yield frame({content: 'calls>' + JSON.stringify([{name: 'write', arguments: {file_path: path, content: '<svg/>'}}])});
          yield frame({content: '</wust_tool_calls>继续处理。'});
        }
      } else if (turn === 'separate-blocks') {
        yield frame({content: '<｜｜DSML｜｜ calls><｜｜DSML｜｜ invoke name="write">' +
          '<｜｜DSML｜｜ parameter name="file_path" string="true">one.svg</｜｜DSML｜｜ parameter>' +
          '<｜｜DSML｜｜ parameter name="content" string="true"><svg/></｜｜DSML｜｜ parameter>' +
          '</｜｜DSML｜｜ invoke></｜｜DSML｜｜calls>\n' +
          '<wust_tool_calls>[{"name":"write","arguments":{"file_path":"two.svg","content":"<svg/>"}}]</wust_tool_calls>'});
      } else yield frame({content: '已保存。'});
      yield 'data: [DONE]\n\n';
    })();
  };
  const service = gateway({agent: new HiAgent(browser), key});
  t.after(() => { service.closeAllConnections(); service.close(); });
  service.listen(0, '127.0.0.1');
  await once(service, 'listening');
  const write = {type: 'function', function: {name: 'write', parameters: {type: 'object',
    properties: {file_path: {type: 'string'}, content: {type: 'string'}}, required: ['file_path', 'content'], additionalProperties: false}}};
  const input = {model, tools: [write], messages: [{role: 'user', content: '保存企鹅 SVG'}]};
  const post = body => fetch(`http://127.0.0.1:${service.address().port}/v1/chat/completions`, {method: 'POST',
    headers: {Authorization: 'Bearer ' + key, 'Content-Type': 'application/json'}, body: JSON.stringify(body)});
  const text = await (await post(input)).text();
  assert.match(text, /准备保存/);
  assert.doesNotMatch(text, /seed:tool_call/);
  const chunks = text.split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)));
  const delta = chunks.flatMap(chunk => chunk.choices).find(choice => choice.delta.tool_calls);
  assert.ok(delta);
  const {index, ...call} = delta.delta.tool_calls[0];
  assert.equal(index, 0);
  assert.deepEqual(JSON.parse(call.function.arguments), {file_path: 'penguin.svg', content: '<svg></svg>'});
  assert.match(text, /"finish_reason":"tool_calls"/);

  turn = 'followup';
  const continuation = await post({...input, stream: false, messages: [...input.messages,
    {role: 'assistant', content: null, tool_calls: [call]}, {role: 'tool', tool_call_id: call.id, content: '写入成功'}]});
  assert.equal((await continuation.json()).choices[0].message.content, '已保存。');
  assert.match(commands.findLast(item => item.action === 'BatchCreateMessages').body.MessageList[0].Content, /当前工具结果[\s\S]*写入成功/);

  turn = 'native';
  const native = await (await post({...input, stream: false, tool_choice: {type: 'function', function: {name: 'write'}}})).json();
  assert.equal(native.choices[0].finish_reason, 'tool_calls');
  assert.deepEqual(JSON.parse(native.choices[0].message.tool_calls[0].function.arguments), {file_path: 'penguin.svg', content: '<svg></svg>'});

  turn = 'dsml';
  const deepseek = await (await post({...input, stream: false})).json();
  assert.equal(deepseek.choices[0].finish_reason, 'tool_calls');
  assert.deepEqual(JSON.parse(deepseek.choices[0].message.tool_calls[0].function.arguments), {file_path: 'penguin.svg', content: '<svg></svg>'});

  turn = 'invalid';
  assert.equal((await post({...input, stream: false})).status, 502);
  const bash = {type: 'function', function: {name: 'bash', parameters: {type: 'object',
    properties: {command: {type: 'string'}}, required: ['command']}}};
  turn = 'pwd';
  const pwd = await (await post({...input, tools: [bash], stream: false, tool_choice: 'required'})).json();
  assert.deepEqual(JSON.parse(pwd.choices[0].message.tool_calls[0].function.arguments), {command: 'pwd'});
  turn = 'shell';
  const command = await (await post({...input, tools: [bash], stream: false})).json();
  assert.deepEqual(JSON.parse(command.choices[0].message.tool_calls[0].function.arguments), {command: 'echo test'});
  assert.equal((await post({...input, stream: false})).status, 502);

  turn = 'question';
  const question = {type: 'function', function: {name: 'ask_user_question', parameters: {type: 'object',
    properties: {questions: {type: 'array', items: {type: 'object', required: ['id', 'question', 'options']}}}, required: ['questions']}}};
  const questionStream = await (await post({...input, tools: [question]})).text();
  assert.doesNotMatch(questionStream, /<wust_tool_call>/);
  const questionCall = questionStream.split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)))
    .flatMap(chunk => chunk.choices).find(choice => choice.delta.tool_calls).delta.tool_calls[0];
  assert.equal(questionCall.function.name, 'ask_user_question');
  assert.equal(JSON.parse(questionCall.function.arguments).questions[0].options[0].label, '科技与人工智能');
  turn = 'question-alias';
  const alias = await (await post({...input, tools: [question], stream: false})).json();
  assert.equal(alias.choices[0].message.tool_calls[0].function.name, 'ask_user_question');
  turn = 'mixed-text';
  const mixed = await (await post({...input, stream: false})).json();
  assert.equal(mixed.choices?.[0].message.content, '继续处理。继续处理。');
  assert.equal(mixed.choices[0].message.tool_calls.length, 2);
  const streamed = await (await post({...input, stream: true})).text();
  assert.match(streamed, /继续处理。继续处理。/);
  assert.match(streamed, /"finish_reason":"tool_calls"/);
  assert.doesNotMatch(streamed, /wust_tool_calls/);
  turn = 'separate-blocks';
  const multiple = await (await post({...input, stream: false})).json();
  assert.deepEqual(multiple.choices[0].message.tool_calls.map(item => JSON.parse(item.function.arguments).file_path), ['one.svg', 'two.svg']);
  assert.equal((await post({...input, stream: false, parallel_tool_calls: false})).status, 502);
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

test('临时会话在推理完成、超时、取消或准备失败后独立清理', async () => {
  for (const outcome of ['finish', 'timeout', 'cancel', 'setup-error']) {
    const browser = browserFixture();
    const request = browser.request.bind(browser);
    const client = new AbortController();
    const cleanup = Promise.withResolvers();
    const allowCleanup = Promise.withResolvers();
    let cleanupCalls = 0;
    let streamClosed = false;
    browser.request = async (path, body, options) => {
      const {signal} = options;
      if (path.includes('Action=DeleteConversation&')) {
        cleanupCalls++;
        cleanup.resolve({body, signal, streamClosed});
        await allowCleanup.promise;
        return {Result: {}};
      }
      if (outcome === 'setup-error' && path.includes('Action=BatchCreateMessages&')) throw new Error('setup failed');
      if (path.includes('Action=Chat&')) return (async function* () {
        try {
          yield 'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n';
          if (outcome === 'timeout') throw new DOMException('expired', 'TimeoutError');
          signal.throwIfAborted();
          yield 'data: [DONE]\n\n';
        } finally { streamClosed = true; }
      })();
      return request(path, body, options);
    };

    const events = new HiAgent(browser).generate({model, history: [{role: 'user', content: 'ping'}]}, client.signal);
    try {
      if (outcome === 'setup-error') await assert.rejects(events.next(), /setup failed/);
      else {
        assert.deepEqual(await events.next(), {done: false, value: {text: 'partial'}});
        assert.equal(cleanupCalls, 0);
        if (outcome === 'timeout') await assert.rejects(events.next(), {status: 504});
        else if (outcome === 'cancel') {
          client.abort();
          await events.return();
        } else {
          assert.equal((await events.next()).value.finish, 'stop');
          assert.equal(cleanupCalls, 0);
          await events.return();
        }
      }
      assert.equal(cleanupCalls, 1);
      const deletion = await cleanup.promise;
      assert.deepEqual(deletion.body, {WorkspaceID: workspace, ConversationID: 'conversation'});
      assert.equal(deletion.streamClosed, outcome !== 'setup-error');
      assert.notEqual(deletion.signal, client.signal);
      assert.equal(deletion.signal.aborted, false);
    } finally { allowCleanup.resolve(); }
  }
});

test('上游突然中断不会被报告成完整回复', async () => {
  const browser = browserFixture();
  const request = browser.request.bind(browser);
  browser.request = async (...args) => {
    if (args[0].includes('Action=Chat&')) return (async function* () {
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
    if (args[0].includes('Action=Chat&')) return (async function* () {
      throw new DOMException('expired', 'TimeoutError');
    })();
    return request(...args);
  };
  const events = await new HiAgent(browser).generate({model, history: [{role: 'user', content: 'ping'}]});
  await assert.rejects(events.next(), {status: 504, message: 'HiAgent 推理超过等待时间'});
});

test('整批工具被拒绝后仅纠正一次，保留原始正文，合并用量且不重复执行', async () => {
  const {generateWithTools} = await import('../src/tool-calls.js');
  const read = {name: 'read', parameters: {type: 'object', required: ['file_path']}};
  const input = {tools: new Map([['read', read]]), history: [{role: 'user', content: '读取文件'}],
    toolChoice: 'auto', parallelTools: true};
  const valid = {name: 'read', arguments: {file_path: 'sample.txt'}};
  let attempts = 0;
  let recover = true;
  const agent = {async *generate(request) {
    attempts++;
    const retry = request.toolChoice === 'required';
    if (retry) assert.match(request.history[0].content, /read.*参数/);
    const calls = retry && recover ? [valid] : [valid, {name: 'read', arguments: {}}];
    yield {text: '准备读取。<wust_tool_calls>' + JSON.stringify(calls) + '</wust_tool_calls>'};
    yield {finish: 'stop', usage: {input: 10, output: 5}};
  }};
  const run = () => Array.fromAsync(generateWithTools(agent, input, new AbortController().signal));
  const events = await run();
  assert.equal(attempts, 2);
  assert.equal(events.map(event => event.text).join(''), '准备读取。');
  assert.equal(events.at(-1).toolCalls.length, 1);
  assert.deepEqual(events.at(-1).usage, {input: 20, output: 10});
  recover = false;
  await assert.rejects(run(), /数量超出/);
  assert.equal(attempts, 4);
});

test('豆包连续输出五个 result 包装的调用时，逐字符分片也只向 DSH 发送结构化调用', async () => {
  const {toolEvents} = await import('../src/tool-calls.js');
  const names = ['todo_write', 'glob', 'read', 'read', 'grep'];
  const tools = new Map(names.map(name => [name, {name, parameters: {type: 'object'}}]));
  const input = {tools, toolChoice: 'auto', parallelTools: true};
  const blocks = names.map(name => '<wust_tool_call_result>\n<tool_call_name>' + name +
    '</tool_call_name>\n<tool_call_arguments>{}</tool_call_arguments>\n</wust_tool_call_result>');
  const chunks = Array.from('继续演示。' + blocks.join('\n'), text => ({text}));
  const events = await Array.fromAsync(toolEvents([...chunks, {finish: 'stop'}], input));
  assert.equal(events.map(event => event.text).join(''), '继续演示。');
  assert.deepEqual(events.at(-1).toolCalls.map(call => call.function.name), names);
  const result = '<wust_tool_call_result><output>完成</output></wust_tool_call_result>';
  await assert.rejects(Array.fromAsync(toolEvents([{text: result}, {finish: 'stop'}], input)), /语法错误/);
});
