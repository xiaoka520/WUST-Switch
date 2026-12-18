import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { CredentialStore, savePrivate } from '../src/private-store.js';
import { SchoolSession } from '../src/session.js';
import { createPasskey } from '../src/school-passkey.js';
import { hiagent, market, newJar, school } from '../src/school-http.js';
import { otpCode, parseOTP } from '../src/school-otp.js';

const identity = {account: 'account-a', hiagentUserID: 'hiagent-a', schoolUserID: 'school-a'};
const challenge = Buffer.alloc(32, 11).toString('base64url');
const login = school + '/authserver/login?service=' + encodeURIComponent(hiagent + '/api/auth/callback');
const form = '<div id="fidoLoginDiv"><form method="post" action="/authserver/login"><input type="hidden" name="execution" value="fixture"><input type="hidden" name="_eventId" value="submit"></form></div>' +
  '<form id="pwdFromId" method="post" action="/authserver/login"><input type="hidden" name="execution" value="fixture"><input type="hidden" name="_eventId" value="submit"><input id="pwdEncryptSalt" value="1234567890123456"></form>';
const mfaURL = school + '/authserver/reAuthCheck/reAuthLoginView.do';
const mfaHTML = '<script>var reAuthParams={"reAuthUserId":"school-a","service":' + JSON.stringify(hiagent + '/api/auth/callback') + ',"reAuthType":"10"};</script>';

async function setup(t, {passkey = true, cookies = true, bound = true} = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'wust-recovery-'));
  t.after(async () => { await rm(directory, {recursive: true, force: true}); await rm(directory + '.credentials-key', {force: true}); });
  const store = new CredentialStore(directory);
  if (cookies) await store.save(join(directory, 'school-session.json'), {cookies: newJar().serializeSync(), identity});
  if (passkey) {
    const {record} = createPasskey({rp: {id: 'auth.wust.edu.cn'}, user: {id: 'YWJj'}, challenge, pubKeyCredParams: [{type: 'public-key', alg: -7}]});
    await store.save(join(directory, 'school-passkey.json'), {...record, identity: bound ? identity : undefined,
      binding: {userID: identity.schoolUserID, deviceID: 'device-a'}});
  }
  return {directory, store, session: new SchoolSession(directory, 'WS ABC234')};
}

function schoolMock(t, {account = 'hiagent-a', needsPasskey = false, uv = false, failModels = false, mfa = false} = {}) {
  const calls = [];
  let signed = !needsPasskey;
  let verified = !mfa;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push(url.pathname);
    let response;
    if (url.href === market) response = signed ? new Response(null) : new Response(null, {status: 302, headers: {Location: login}});
    else if (url.href === login && options.method === 'GET') {
      response = signed && verified ? new Response(null, {status: 302, headers: {Location: market}}) : new Response(form);
    } else if (url.pathname === '/authserver/bfp/info') response = new Response(null);
    else if (url.pathname === '/authserver/startAssertion') response = Response.json({result: {request: {requestId: 'assertion',
      publicKeyCredentialRequestOptions: {challenge, userVerification: uv ? 'required' : 'preferred'}}}});
    else if (url.href === login && options.method === 'POST') {
      assert.equal(new URLSearchParams(options.body).get('username'), 'school-a');
      signed = true;
      response = new Response(null, {status: 302, headers: {Location: mfa ? mfaURL : market}});
    } else if (url.href === mfaURL) response = new Response(mfaHTML);
    else if (url.pathname === '/authserver/reAuthCheck/reAuthSubmit.do') {
      verified = true;
      response = Response.json({code: 'reAuth_success'});
    } else if (url.pathname === '/api/auth/checkLogin') response = Response.json({Result: {ID: account, FakeToken: 'fixture'}});
    else if (url.pathname === '/api/aigw') response = failModels ? new Response(null, {status: 500}) : Response.json({Result: {Items: []}});
    else assert.fail('unexpected request ' + url.pathname);
    Object.defineProperty(response, 'url', {value: url.href});
    return response;
  });
  return calls;
}

test('HiAgent 推理流每次收到数据都重置空闲超时，结束后停止计时', async t => {
  const {session} = await setup(t, {passkey: false});
  schoolMock(t);
  assert.equal(await session.renew(), true);
  t.mock.timers.enable({apis: ['setTimeout']});
  let upstream;
  let upstreamSignal;
  t.mock.method(globalThis, 'fetch', async (url, {signal}) => {
    assert.equal(url.searchParams.get('Action'), 'Chat');
    upstreamSignal = signal;
    return new Response(new ReadableStream({
      start(controller) {
        upstream = controller;
        signal.addEventListener('abort', () => controller.error(signal.reason), {once: true});
      }
    }), {headers: {'Content-Type': 'text/event-stream'}});
  });
  const path = '/api/bypass/aigw?Action=Chat';
  const stream = await session.request(path, {}, {stream: true});
  const reader = stream[Symbol.asyncIterator]();
  for (const text of ['首段', '次段']) {
    t.mock.timers.tick(80_000);
    assert.equal(upstreamSignal.aborted, false);
    upstream.enqueue(new TextEncoder().encode(text));
    assert.deepEqual(await reader.next(), {value: text, done: false});
  }
  const waiting = reader.next();
  t.mock.timers.tick(119_999);
  assert.equal(upstreamSignal.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(upstreamSignal.aborted, true);
  await assert.rejects(waiting, {name: 'TimeoutError'});

  const completed = await session.request(path, {}, {stream: true});
  upstream.close();
  assert.deepEqual(await completed[Symbol.asyncIterator]().next(), {value: undefined, done: true});
  t.mock.timers.tick(120_000);
  assert.equal(upstreamSignal.aborted, false);
});

test('私钥和 Cookie 自动迁移加密，主密钥独立且丢失或被替换时拒绝解密', async t => {
  const {directory, store} = await setup(t, {passkey: false, cookies: false});
  const file = join(directory, 'school-passkey.json');
  await savePrivate(file, {privateKey: 'secret-material'});
  assert.deepEqual(await store.read(file), {privateKey: 'secret-material'});
  const encoded = await readFile(file, 'utf8');
  assert.ok(!encoded.includes('secret-material'));
  assert.equal((await stat(directory + '.credentials-key')).mode & 0o777, 0o600);
  await writeFile(directory + '.credentials-key', Buffer.alloc(32).toString('base64'));
  await assert.rejects(store.read(file), /解密失败/);
  await rm(directory + '.credentials-key');
  await assert.rejects(store.read(file), /主密钥无法读取/);
  assert.equal(await readFile(file, 'utf8'), encoded);
});

test('通行密钥静默登录优先且并发续期只发起一次认证', async t => {
  const {session} = await setup(t, {cookies: false});
  const calls = schoolMock(t, {needsPasskey: true});
  assert.deepEqual(await Promise.all([session.renew(), session.renew()]), [true, true]);
  assert.equal(calls.filter(path => path === '/authserver/startAssertion').length, 1);
  assert.equal((await session.publicState()).state, 'ready');
});

test('续期返回另一账号时拒绝替换会话并保留原绑定', async t => {
  const {session, store, directory} = await setup(t);
  schoolMock(t, {account: 'hiagent-b'});
  assert.equal(await session.renew(), false);
  const state = await session.publicState();
  assert.equal(state.state, 'interaction_required');
  assert.equal(state.identity.hiagentUserID, 'hiagent-a');
  assert.match(state.lastError.message, /不同的 HiAgent 账号/);
  assert.equal((await store.read(join(directory, 'school-session.json'))).identity.hiagentUserID, 'hiagent-a');
});

test('准备后放弃登录，任务过期不再阻塞原账号自动续期', async t => {
  const {session} = await setup(t);
  schoolMock(t, {needsPasskey: true});
  assert.equal((await session.startLogin()).state, 'password');
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 301_000);
  assert.equal(await session.renew(), true);
  assert.equal((await session.publicState()).authPending, false);
});

test('HiAgent 模型服务故障保留学校认证与通行密钥，恢复时不重复认证', async t => {
  const {session} = await setup(t);
  const calls = schoolMock(t, {needsPasskey: true, failModels: true});
  assert.equal(await session.renew(), false);
  const state = await session.publicState();
  assert.equal(state.state, 'unavailable');
  assert.equal(state.layers.cas, 'authenticated');
  assert.equal(state.lastError.layer, 'hiagent');
  assert.equal(state.passkeyRegistered, true);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 31_000);
  const recovery = schoolMock(t);
  assert.equal(await session.renew(), true);
  assert.equal(calls.filter(path => path === '/authserver/startAssertion').length, 1);
  assert.ok(!recovery.includes('/authserver/startAssertion'));
});

test('学校要求用户核验时进入人工认证，保留自动登录密钥', async t => {
  const {session} = await setup(t, {cookies: false});
  schoolMock(t, {needsPasskey: true, uv: true});
  assert.equal(await session.renew(), false);
  const state = await session.publicState();
  assert.equal(state.state, 'interaction_required');
  assert.equal(state.lastError.kind, 'interaction_required');
  assert.equal(state.layers.cas, 'required');
  assert.equal(state.passkeyRegistered, true);
});

test('二次验证任务过期后拒绝发码和提交，不发起学校请求', async t => {
  const {session} = await setup(t, {cookies: false});
  const calls = schoolMock(t, {needsPasskey: true, mfa: true});
  assert.equal(await session.renew(), false);
  assert.equal((await session.publicState()).state, 'verification');
  const count = calls.length;
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 301_000);
  await assert.rejects(session.sendCode({method: '10'}), /过期或取消/);
  await assert.rejects(session.verifyCode({method: '10', code: '123456'}), /过期或取消/);
  assert.equal(calls.length, count);
});

test('取消进行中的认证会中断网络请求，后续任务可以正常续期', async t => {
  const {session} = await setup(t);
  let started;
  const waiting = new Promise(resolve => { started = resolve; });
  t.mock.method(globalThis, 'fetch', async (_url, {signal}) => {
    started();
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), {once: true}));
  });
  const loginTask = session.startLogin();
  await waiting;
  const rejected = assert.rejects(loginTask);
  await session.cancelLogin();
  await rejected;
  schoolMock(t);
  assert.equal(await session.renew(), true);
});

test('退出状态跨重启保留，显式通行密钥登录可重新启用会话', async t => {
  const {session, directory} = await setup(t);
  await session.logout();
  const restarted = new SchoolSession(directory, 'WS ABC234');
  assert.equal((await restarted.publicState()).state, 'stopped');
  assert.equal(await restarted.renew(), false);
  schoolMock(t, {needsPasskey: true});
  assert.equal((await restarted.passkeyLogin()).state, 'ready');
  await restarted.logout({forgetPasskey: true});
  assert.equal((await new SchoolSession(directory, 'WS ABC234').publicState()).passkeyRegistered, false);
});

test('旧版未绑定密钥通过当前学校设备记录核验后自动迁移身份', async t => {
  const {session, directory, store} = await setup(t, {bound: false});
  schoolMock(t);
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (!url.pathname.startsWith('/personalInfo')) return fetch(url, options);
    let response;
    if (url.pathname === '/personalInfo/personCenter/index.html') response = new Response(null);
    else if (url.pathname.endsWith('getUserConf')) response = Response.json({code: '0', datas: {}});
    else if (url.pathname.endsWith('queryAllDevices')) response = Response.json({code: '0', datas: [{id: 'device-a', userId: 'school-a'}]});
    else assert.fail('unexpected personal request');
    Object.defineProperty(response, 'url', {value: url.href});
    return response;
  });
  assert.equal(await session.renew(), true);
  assert.equal((await session.publicState()).passkeyRegistered, true);
  assert.equal((await store.read(join(directory, 'school-passkey.json'))).identity.hiagentUserID, 'hiagent-a');
});

test('OTP 按 RFC6238 生成，先使用通行密钥再补全同账号 OTP 验证', async t => {
  const parsed = parseOTP('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  assert.equal(otpCode(parsed, 59_000), '287082');
  assert.throws(() => parseOTP('otpauth://hotp/test?secret=GEZDGNBVGY3TQOJQ'), /六位 TOTP/);
  const {session, directory, store} = await setup(t, {cookies: false});
  await store.save(join(directory, 'school-otp.json'), {...parsed, identity});
  const restarted = new SchoolSession(directory, 'WS ABC234');
  const calls = schoolMock(t, {needsPasskey: true, mfa: true});
  assert.equal(await restarted.renew(), true);
  assert.ok(calls.indexOf('/authserver/startAssertion') < calls.indexOf('/authserver/reAuthCheck/reAuthSubmit.do'));
  assert.equal((await restarted.publicState()).state, 'ready');
  assert.equal((await session.publicState()).passkeyRegistered, true);
});

test('旧版工作空间限定密钥身份，Cookie 恢复及再次重启后仍可核验迁移', async t => {
  const {directory, store} = await setup(t, {bound: false});
  await store.save(join(directory, 'school-session.json'), {cookies: newJar().serializeSync(), workspace: 'personal-hiagent-a'});
  const initial = new SchoolSession(directory, 'WS ABC234');
  schoolMock(t);
  // Personal-center access is unavailable in this fixture, so migration must
  // remain provisional until a real assertion confirms the stored business ID.
  assert.equal(await initial.renew(), true);
  const restarted = new SchoolSession(directory, 'WS ABC234');
  assert.equal((await restarted.publicState()).passkeyRegistered, true);
  schoolMock(t, {needsPasskey: true});
  assert.equal(await restarted.renew(), true);
  assert.equal((await restarted.publicState()).passkeyBindingPending, false);
  assert.equal((await store.read(join(directory, 'school-passkey.json'))).identity.hiagentUserID, 'hiagent-a');
});

test('显式切换账号清除原账号的通行密钥和 OTP', async t => {
  const {session, directory, store} = await setup(t);
  await store.save(join(directory, 'school-otp.json'), {...parseOTP('GEZDGNBVGY3TQOJQ'), identity});
  const switched = new SchoolSession(directory, 'WS ABC234');
  schoolMock(t, {account: 'hiagent-b'});
  assert.equal((await switched.startLogin()).state, 'ready');
  const state = await switched.publicState();
  assert.equal(state.identity.hiagentUserID, 'hiagent-b');
  assert.equal(state.passkeyRegistered, false);
  assert.equal(state.otpConfigured, false);
  assert.equal(await store.read(join(directory, 'school-passkey.json')), null);
  assert.equal(await store.read(join(directory, 'school-otp.json')), null);
});

test('自动 OTP 最多三次，失败后保留人工验证及其他方法', async t => {
  const {directory, store} = await setup(t, {cookies: false});
  await store.save(join(directory, 'school-otp.json'), {...parseOTP('GEZDGNBVGY3TQOJQ'), identity});
  const session = new SchoolSession(directory, 'WS ABC234');
  schoolMock(t, {needsPasskey: true, mfa: true});
  const fetch = globalThis.fetch;
  let attempts = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.pathname !== '/authserver/reAuthCheck/reAuthSubmit.do') return fetch(url, options);
    attempts++;
    return Response.json({code: 'reAuth_failed'});
  });
  assert.equal(await session.renew(), false);
  const state = await session.publicState();
  assert.equal(attempts, 3);
  assert.equal(state.state, 'verification');
  assert.equal(state.verification.selected, '10');
  assert.equal(await session.renew(), false);
  assert.equal(attempts, 3);
});

test('二次验证的数值业务码不能直接当作登录成功', async t => {
  const {session} = await setup(t, {cookies: false});
  schoolMock(t, {needsPasskey: true, mfa: true});
  assert.equal(await session.renew(), false);
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url, options) => url.pathname.endsWith('reAuthSubmit.do') ? Response.json({code: 1}) : fetch(url, options));
  await assert.rejects(session.verifyCode({method: '10', code: '123456'}), /有效的二次验证结果/);
  assert.equal((await session.publicState()).state, 'verification');
});

test('通行密钥登记任务过期后拒绝发码及注册请求', async t => {
  const {session} = await setup(t, {passkey: false});
  schoolMock(t);
  assert.equal(await session.renew(), true);
  const fetch = globalThis.fetch;
  let personalCalls = 0;
  t.mock.method(globalThis, 'fetch', (url, options) => {
    if (!url.pathname.startsWith('/personalInfo')) return fetch(url, options);
    personalCalls++;
    const result = url.pathname.endsWith('isUserRecheckNecessary') ? {code: '2106010002'} :
      url.pathname.endsWith('recheckApproach') ? {code: '0', datas: {approachName: 'phone,otp'}} : {code: '0'};
    const response = url.pathname.endsWith('index.html') ? new Response(null) : Response.json(result);
    Object.defineProperty(response, 'url', {value: url.href});
    return response;
  });
  assert.deepEqual((await session.preparePasskey()).methods, ['phone', 'otp']);
  const count = personalCalls;
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 301_000);
  await assert.rejects(session.passkeyCode({method: 'phone'}), /未提供/);
  await assert.rejects(session.enroll({method: 'otp', code: '123456'}), /重新准备/);
  assert.equal(personalCalls, count);
});

test('准备另一登录与取消任务保留当前账号的分层状态和业务会话', async t => {
  const {session} = await setup(t);
  schoolMock(t);
  assert.equal(await session.renew(), true);
  const active = await session.publicState();
  const jar = session.jar;
  schoolMock(t, {needsPasskey: true});
  assert.equal((await session.startLogin()).state, 'password');
  const pending = await session.publicState();
  assert.equal(pending.state, 'ready');
  assert.deepEqual(pending.layers, active.layers);
  await session.cancelLogin();
  assert.equal(session.jar, jar);
  assert.deepEqual((await session.publicState()).layers, active.layers);
});

test('模型密钥只发往推理地址，307 续期后重试，密钥被拒绝不会清除学校会话', async t => {
  const {session} = await setup(t, {passkey: false});
  schoolMock(t);
  assert.equal(await session.renew(), true);
  const workspace = await session.workspace();
  let path = '/api/aigw/v1/chat/completions';
  const opts = {workspace, modelKey: 'fixture-only', retryOnRenewal: true};
  await assert.rejects(session.request('/api/aigw', {}, opts), {status: 400});
  await assert.rejects(session.request(path, {}, {...opts, workspace: 'other'}), {status: 409});
  let count = 0;
  t.mock.method(session, 'renew', async () => {
    session.status = 'ready';
    return true;
  });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url.href, hiagent + path);
    assert.equal(options.headers.get('Authorization'), 'Bearer fixture-only');
    assert.equal(options.redirect, 'manual');
    count++;
    if (count === 1) return new Response(null, {status: 307, headers: {Location: login}});
    if (count === 2) return Response.json({ok: true});
    return Response.json({}, {status: 401});
  });
  assert.deepEqual(await session.request(path, {}, opts), {ok: true});
  await assert.rejects(session.request(path, {}, opts), /拒绝模型密钥/);
  assert.equal(session.renew.mock.callCount(), 1);
  assert.equal(session.status, 'ready');
  for (path of ['/api/aigw/v1/responses', '/api/aigw/v1/embeddings']) {
    await assert.rejects(session.request(path, {}, opts), /拒绝模型密钥/);
    await assert.rejects(session.request(path + '/other', {}, opts), {status: 400});
  }
});
