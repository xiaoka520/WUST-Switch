import { test } from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkAKSK } from '../src/check-aksk.js';
import { CredentialStore } from '../src/private-store.js';
import { hiagent, newJar } from '../src/school-http.js';

async function fixture(t, legacy = false) {
  const directory = await mkdtemp(join(tmpdir(), 'ws-model-check-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const oldKey = process.env.WS_CREDENTIAL_KEY_FILE;
  process.env.WS_CREDENTIAL_KEY_FILE = join(directory, 'test.key');
  t.after(() => {
    if (oldKey === undefined) delete process.env.WS_CREDENTIAL_KEY_FILE;
    else process.env.WS_CREDENTIAL_KEY_FILE = oldKey;
  });
  const store = new CredentialStore(directory);
  const file = join(directory, 'school-session.json');
  const jar = newJar();
  await jar.setCookie('session=test-only; Path=/; Secure; HttpOnly', hiagent);
  await jar.setCookie('x-csrf-token=csrf-example; Path=/; Secure', hiagent);
  const saved = {cookies: jar.serializeSync(), identity: {hiagentUserID: 'test-user'}, workspace: 'personal-test-user'};
  if (legacy) await writeFile(file, JSON.stringify(saved));
  else await store.save(file, saved);
  return {directory, file};
}

const list = ids => Response.json({Result: {Items: ids.map(ID => ({ID, Name: 'model-' + ID, Type: 'text-generation'}))}},
  {headers: {'Set-Cookie': 'session=rotated; Path=/; Secure'}});

test('同一登录会话的两次查询只有签名头不同，签名与火山 SDK 一致且不保存密钥', async t => {
  const {directory, file} = await fixture(t);
  const before = await readFile(file);
  t.mock.timers.enable({apis: ['Date'], now: Date.parse('2026-01-02T03:04:05Z')});
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({url: url.href, ...options});
    return list(calls.length === 1 ? ['a', 'b'] : ['b', 'a']);
  });
  const credentials = ['HIAK-example', 'sample-secret-only'];
  const result = await checkAKSK(directory, async (_, hidden) => {
    assert.equal(hidden, true);
    assert.equal(calls.length, 1);
    return credentials.shift();
  });
  assert.equal(result.same, true);
  assert.equal(result.signed.models.length, 2);
  assert.deepEqual(result.signed.models[0], {id: 'b', name: 'model-b', type: 'text-generation'});
  assert.equal(calls.length, 2);
  const [base, signed] = calls;
  assert.equal(signed.url, hiagent + '/api/aigw?Action=ListModelByPublic&Version=2023-08-01&Region=cn-north-1&X-Account-Id=1000000000');
  assert.equal(base.url, signed.url);
  assert.equal(signed.method, 'POST');
  assert.equal(signed.redirect, 'manual');
  assert.equal(signed.body, base.body);
  assert.equal(signed.body.length, 197);
  assert.equal(base.headers.has('authorization'), false);
  assert.match(base.headers.get('cookie'), /session=test-only/);
  assert.equal(base.headers.get('x-csrf-token'), 'csrf-example');
  // @volcengine/openapi 1.36.2, fixed example credentials, exact market request.
  assert.equal(signed.headers.get('x-date'), '20260102T030405Z');
  assert.equal(signed.headers.get('x-content-sha256'), '53bfd42d2a72c121e4f2002910648382fa04409b69c1e2abaca39016d1b97203');
  assert.equal(signed.headers.get('authorization'), 'HMAC-SHA256 Credential=HIAK-example/20260102/cn-north-1/aigw/request, ' +
    'SignedHeaders=host;x-content-sha256;x-date, Signature=47b95e1204dd20eece87d188967878264dc601ab609d05f6acc06c5c0d0102e3');
  for (const k of ['authorization', 'x-date', 'x-content-sha256']) signed.headers.delete(k);
  assert.deepEqual([...base.headers], [...signed.headers]);
  assert.deepEqual(await readFile(file), before);
  assert.deepEqual((await readdir(directory)).sort(), ['school-session.json', 'test.key']);
});

test('登录失效不询问密钥，不追随 aTrust 跳转，不改写旧快照', async t => {
  const {directory, file} = await fixture(t, true);
  const before = await readFile(file);
  const fetch = t.mock.method(globalThis, 'fetch', async () =>
    new Response(null, {status: 307, headers: {Location: 'https://atrust.wust.edu.cn:443/controller/v1/public/verify'}}));
  await assert.rejects(checkAKSK(directory, assert.fail), /未加签.*307.*aTrust/);
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(await readFile(file), before);
});

test('签名查询的 HTTP 200 业务错误不会被当作模型列表或回显原文', async t => {
  const {directory} = await fixture(t);
  t.mock.method(globalThis, 'fetch', async (_, {headers}) => headers.has('authorization')
    ? Response.json({ResponseMetadata: {Error: {Message: 'private'}}, Result: {Items: [{ID: 'a'}]}}) : list(['a']));
  await assert.rejects(checkAKSK(directory, async () => 'example'), {message: '加签查询（HTTP 200）未返回有效模型列表'});
});

function toolFixture(t, reply) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const action = url.searchParams.get('Action');
    const body = JSON.parse(options.body);
    calls.push({url, action, body, options});
    if (action === 'ListModelByPublic') return Response.json({Result: {Items: [
      {Name: 'test-model', ID: 'service-1', Type: 'text-generation', PublishSourceType: 'system',
        Property: {LLM: {ToolCall: {Streaming: {Enabled: true, Supported: true}}}}}
    ]}});
    if (action === 'CreateConversation') return Response.json({Result: {ConversationInfo: {
      ConversationID: 'test-only', ProjectList: [{SessionID: 'session-1'}]
    }}});
    if (action === 'BatchCreateMessages') return Response.json({Result: {MessageList: [{MessageID: 'message-1'}]}});
    if (action === 'Chat') return reply(body.tools[0].function.name);
    if (action === 'DeleteConversation') return Response.json({Result: {}});
    throw new Error('unexpected action');
  });
  return calls;
}

function stream(deltas, complete = true) {
  const events = deltas.map(delta => 'event: message\r\ndata: ' + JSON.stringify({choices: [{delta}]}) + '\r\n\r\n');
  if (complete) events.push('data: [DONE]\r\n\r\n');
  return new Response(events.join(''), {headers: {'Content-Type': 'text/event-stream'}});
}

test('签名 Chat 仅在结构化字段里声明工具，合并函数参数分片后核对随机函数名并清理本次会话', async t => {
  const {directory, file} = await fixture(t);
  const before = await readFile(file);
  const calls = toolFixture(t, name => stream([
    {tool_calls: [{index: 0, type: 'function', function: {name, arguments: '{"city":'}}]},
    {tool_calls: [{index: 0, function: {arguments: '"Wuhan"}'}}]}
  ]));
  const result = await checkAKSK(directory, async () => 'example', 'test-model');
  assert.deepEqual(result.tools, {status: 200, frames: 2, received: true, valid: true, supported: true, enabled: true});
  assert.deepEqual(calls.map(x => x.action), ['ListModelByPublic', 'ListModelByPublic', 'CreateConversation',
    'BatchCreateMessages', 'Chat', 'DeleteConversation']);
  const [, , create, message, chat, cleanup] = calls;
  assert.equal(create.body.WorkspaceID, 'personal-test-user');
  assert.equal(message.body.MessageList[0].SessionID, chat.body.SessionID);
  assert.equal(chat.body.MessageID, 'message-1');
  const name = chat.body.tools[0].function.name;
  assert.match(name, /^ws_weather_[a-f0-9]{10}$/);
  assert.equal(chat.body.tool_choice.function.name, name);
  assert.doesNotMatch(message.body.MessageList[0].Content, /ws_weather_|wust_tool_call/);
  assert.equal(chat.url.pathname, '/api/aigw');
  assert.equal(chat.url.searchParams.get('X-Account-Id'), '1000000000');
  assert.equal(chat.options.headers.get('accept'), 'text/event-stream');
  assert.equal(chat.options.headers.get('x-content-sha256'), createHash('sha256').update(chat.options.body).digest('hex'));
  assert.match(chat.options.headers.get('authorization'), /^HMAC-SHA256 /);
  assert.equal(chat.options.redirect, 'manual');
  assert.equal(cleanup.options.headers.has('authorization'), false);
  assert.deepEqual(cleanup.body, {WorkspaceID: 'personal-test-user', ConversationID: 'test-only'});
  assert.deepEqual(await readFile(file), before);
});

test('目录启用工具、推理文本或 XML 都不能充当 tool_calls', async t => {
  const {directory} = await fixture(t);
  toolFixture(t, name => stream([{reasoning_content: name}, {content: 'NO_TOOLS'},
    {content: '<wust_tool_call>' + name + '</wust_tool_call>'}]));
  const {tools} = await checkAKSK(directory, async () => 'example', 'service-1');
  assert.equal(tools.enabled, true);
  assert.equal(tools.received, false);
  assert.equal(tools.valid, false);
});

test('签名失败和 SSE 截断不会误报为模型不支持工具，错误后仍清理新会话', async t => {
  const {directory} = await fixture(t);
  let failed = true;
  const calls = toolFixture(t, () => failed
    ? Response.json({ResponseMetadata: {Error: {Code: 'InternalError.Error', Message: 'private: signature not match'}}}, {status: 500})
    : stream([{content: 'NO_TOOLS'}], false));
  await assert.rejects(checkAKSK(directory, async () => 'example', 'test-model'), {message: '加签 Chat（HTTP 500）签名校验未通过'});
  assert.equal(calls.at(-1).action, 'DeleteConversation');
  failed = false;
  await assert.rejects(checkAKSK(directory, async () => 'example', 'test-model'), /缺少结束标记/);
  assert.equal(calls.filter(x => x.action === 'DeleteConversation').length, 2);
});

test('收到参数不匹配的原生调用会分别报告收到和校验失败', async t => {
  const {directory} = await fixture(t);
  const calls = toolFixture(t, name => stream([{tool_calls: [
    {index: 0, function: {name, arguments: '{"city":"Beijing"}'}}
  ]}]));
  const {tools} = await checkAKSK(directory, async () => 'example', 'test-model');
  assert.equal(tools.received, true);
  assert.equal(tools.valid, false);
  assert.equal(calls.filter(x => x.action === 'Chat').length, 1);
});

test('诊断不在非个人空间发起请求，也不创建未选中模型的会话', async t => {
  const {directory, file} = await fixture(t);
  const calls = toolFixture(t, assert.fail);
  await assert.rejects(checkAKSK(directory, async () => 'example', 'unknown-model'), /唯一的文本模型/);
  assert.deepEqual(calls.map(x => x.action), ['ListModelByPublic', 'ListModelByPublic']);
  const store = new CredentialStore(directory);
  await store.save(file, {...await store.read(file), workspace: 'personal-other-user'});
  await assert.rejects(checkAKSK(directory, assert.fail, 'test-model'), /已确认身份的个人空间/);
  assert.equal(calls.length, 2);
});
