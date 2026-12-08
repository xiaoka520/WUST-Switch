import { once } from 'node:events';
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
          Provider: 'volcengine', PublishSourceType: 'external', Property: {LLM: {Token: {ContextTokens: 1_024_000,
            MaxTokens: {Max: 384_000}}}}}], Total: 1},
        CreateConversation: {ConversationInfo: {ConversationID: 'conversation', ProjectList: [{SessionID: 'session'}]}},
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
  assert.equal((await (await request('/v1/models')).json()).data[0].id, model);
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

  const invalid = await request('/v1/chat/completions', {...input, tools, tool_choice: 'required'});
  assert.equal(invalid.status, 400);
  assert.equal((await request('/v1/chat/completions', {...input, store: true})).status, 400);
  const unknown = await request('/v1/messages', {...anth, model: 'missing'}, anthHeaders);
  assert.equal(unknown.status, 404);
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
