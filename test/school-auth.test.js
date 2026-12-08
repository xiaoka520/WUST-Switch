import { once } from 'node:events';
import { request } from 'node:http';
import { createHash, createPrivateKey, createPublicKey, verify } from 'node:crypto';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gateway } from '../src/server.js';
import { assertPasskey, createPasskey } from '../src/school-passkey.js';
import { schoolNeedsSlider } from '../src/school-slider.js';
import { hiagent, market, newJar, school, schoolLoginRejection } from '../src/school-http.js';
import { SchoolSession, savePrivate } from '../src/session.js';

test('同一管理会话先登录再签发网关密钥', async t => {
  const schoolSession = {
    status: 'stopped',
    publicState() { return {state: this.status}; },
    async renew() { return false; },
    async startLogin() { return {state: 'password'}; },
    async password() { this.status = 'ready'; return {state: 'ready'}; }
  };
  let issued;
  const keys = {
    async digest() { return issued && createHash('sha256').update(issued).digest(); },
    async issue() { issued ??= 'ws_fixture'; return issued; }
  };
  const agent = {
    async models() { return [{id: 'fixture', name: '模拟模型'}]; }
  };
  const service = gateway({agent, schoolSession, keys, adminToken: 'local-admin', listener: 'web', label: 'WS ABC234'});
  t.after(() => { service.closeAllConnections(); service.close(); });
  service.listen(0, '127.0.0.1');
  await once(service, 'listening');
  const host = 'http://127.0.0.1:' + service.address().port;
  const panelHost = 'gateway.example.test:8766';
  const authenticate = (token, origin = 'https://' + panelHost) => new Promise((resolve, reject) => {
    const call = request(host + '/admin/bootstrap', {
      method: 'POST', headers: {Host: panelHost, Origin: origin, 'Content-Type': 'application/json'}
    }, response => {
      response.resume();
      response.once('end', () => resolve(response));
    });
    call.once('error', reject);
    call.end(JSON.stringify({token}));
  });
  assert.equal((await fetch(host + '/admin/bootstrap')).headers.get('set-cookie'), null);
  assert.equal((await authenticate('wrong')).statusCode, 401);
  assert.equal((await authenticate('local-admin', 'https://example.org')).statusCode, 403);
  const bootstrap = (await authenticate('local-admin')).headers['set-cookie'][0];
  assert.match(bootstrap, /HttpOnly; SameSite=Strict; Path=\/admin; Secure/);
  assert.doesNotMatch(bootstrap, /local-admin/);
  const cookie = bootstrap.split(';')[0];
  const post = (route, headers = {}) => fetch(host + route, {method: 'POST',
    headers: {cookie, 'Content-Type': 'application/json', ...headers}, body: '{}'});
  assert.equal((await post('/admin/key')).status, 403);
  assert.equal(issued, undefined);
  assert.equal((await post('/admin/key', {Origin: 'https://example.org'})).status, 403);
  assert.equal((await (await post('/admin/login')).json()).state, 'password');
  assert.equal((await (await post('/admin/login/password')).json()).state, 'ready');
  assert.equal((await (await post('/admin/key')).json()).key, 'ws_fixture');
  assert.equal((await (await post('/admin/key')).json()).key, 'ws_fixture');
  assert.equal((await post('/admin/test/v1/chat/completions')).status, 404);
  assert.equal((await fetch(host + '/admin/status', {headers: {Authorization: 'Bearer ws_fixture'}})).status, 401);
});

test('HiAgent 首页未登录时使用 CAS 返回的表单和地址完成账密登录', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'wust-hiagent-login-test-'));
  t.after(async () => { await rm(directory, {recursive: true, force: true}); await rm(directory + '.credentials-key', {force: true}); });
  const callback = hiagent + '/api/auth/callback';
  const service = '?service=' + encodeURIComponent(callback);
  const entry = school + '/lyuapServer/login' + service;
  const login = school + '/authserver/login' + service;
  const form = '<form id="pwdFromId" method="post" action="/authserver/login">' +
    '<input type="hidden" id="pwdEncryptSalt" value="abcdefghijklmnop">' +
    '<input type="hidden" name="execution" value="hiagent-login">' +
    '<input type="hidden" name="_eventId" value="submit"></form>';
  let submissions = 0;
  let confirmed = false;
  t.mock.method(globalThis, 'fetch', async (url, {method, headers, body}) => {
    let response;
    if (url.href === market && method === 'GET') response = new Response('HiAgent SPA');
    else if (url.href === hiagent + '/api/auth/checkLogin') {
      response = Response.json({Result: confirmed ? {ID: 'fixture-user', FakeToken: 'fixture-token'} : null});
    } else if (url.origin === hiagent && url.pathname === '/login') response = new Response(null);
    else if (url.pathname === '/api/platform/config') response = Response.json({Result: {Env: {DEFAULT_TENANT: 'fixture'}}});
    else if (url.pathname === '/api/iam') response = Response.json({Result: {List: [{IDPType: 'CAS', Id: 'fixture-idp'}]}});
    else if (url.href === hiagent + '/api/auth/login') response = Response.json({redirect_uri: entry}, {status: 201});
    else if (url.href === entry) response = Response.redirect(login);
    else if (url.href === login && method === 'GET') response = new Response(form);
    else if (url.origin === school && url.pathname === '/authserver/bfp/info') response = new Response(null);
    else if (url.origin === school && url.pathname === '/authserver/checkNeedCaptcha.htl') response = Response.json({isNeed: false});
    else if (url.href === login && method === 'POST') {
      assert.equal(headers.get('Referer'), login);
      const fields = new URLSearchParams(body);
      assert.equal(fields.get('execution'), 'hiagent-login');
      assert.equal(fields.get('username'), 'fixture-account');
      assert.ok(fields.get('password').length > 32);
      submissions++;
      response = Response.redirect(callback + '?ticket=fixture');
    } else if (url.href === callback + '?ticket=fixture' && method === 'GET') {
      confirmed = true;
      response = Response.redirect(market);
    } else if (url.pathname === '/api/aigw') response = Response.json({Result: {Items: []}});
    else assert.fail('Unexpected school request: ' + method + ' ' + url.href);
    Object.defineProperty(response, 'url', {value: url.href});
    return response;
  });
  const session = new SchoolSession(directory, 'WS ABC234');
  assert.deepEqual(await session.startLogin(), {state: 'password'});
  const waiting = await session.publicState();
  assert.equal(waiting.state, 'password');
  assert.equal(waiting.layers.hiagent, 'required');
  assert.equal(submissions, 0);
  assert.deepEqual(await session.password({username: 'fixture-account', password: 'fixture-password'}), {state: 'ready'});
  assert.equal(submissions, 1);
  assert.equal((await session.publicState()).identity.hiagentUserID, 'fixture-user');
});

test('通行密钥无需口令即可签名，并遵守学校的身份核验要求', () => {
  const challenge = Buffer.alloc(32, 11).toString('base64url');
  const options = {rp: {id: 'auth.wust.edu.cn'}, user: {id: 'YWJj'}, challenge, pubKeyCredParams: [{type: 'public-key', alg: -7}]};
  const {record, credential} = createPasskey(options);
  assert.equal(record.id, credential.id);
  assert.throws(() => createPasskey({...options, authenticatorSelection: {userVerification: 'required'}}), /核验操作者身份/);
  assert.throws(() => assertPasskey({challenge, userVerification: 'required'}, record), /核验操作者身份/);
  assert.throws(() => assertPasskey({challenge, rpId: 'example.com'}, record), /挑战无效/);
  const request = {challenge, allowCredentials: [{type: 'public-key', id: record.id}]};
  const {authenticatorData, clientDataJSON, signature} = assertPasskey(request, record).response;
  const data = Buffer.from(authenticatorData, 'base64url');
  const clientHash = createHash('sha256').update(Buffer.from(clientDataJSON, 'base64url')).digest();
  const publicKey = createPublicKey(createPrivateKey({key: Buffer.from(record.privateKey, 'base64url'),
    format: 'der', type: 'pkcs8'}));
  assert.equal(data[32], 0x00);
  const explicit = assertPasskey(request, record, {userPresent: true});
  assert.equal(Buffer.from(explicit.response.authenticatorData, 'base64url')[32], 0x01);
  assert.ok(verify('sha256', Buffer.concat([data, clientHash]), publicKey, Buffer.from(signature, 'base64url')));
});

test('网关重启后能用已登记的通行密钥自动恢复会话', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'wust-passkey-test-'));
  t.after(async () => { await rm(directory, {recursive: true, force: true}); await rm(directory + '.credentials-key', {force: true}); });
  const challenge = Buffer.alloc(32, 11).toString('base64url');
  const {record} = createPasskey({rp: {id: 'auth.wust.edu.cn'}, user: {id: 'YWJj'},
    challenge, pubKeyCredParams: [{type: 'public-key', alg: -7}]});
  const file = join(directory, 'school-passkey.json');
  await savePrivate(file, {...record, identity: {hiagentUserID: 'fixture-user'}, binding: {userID: 'fixture-user', deviceID: 'fixture-device'}});
  assert.equal((await stat(file)).mode & 0o777, 0o600);

  const login = school + '/authserver/login?service=' + encodeURIComponent('https://hiagent.wust.edu.cn/api/auth/callback');
  const redirect = target => new Response(null, {status: 302, headers: {Location: target}});
  let signed = 0;
  t.mock.method(globalThis, 'fetch', async (url, {method, body}) => {
    let response;
    if (url.href === market) response = signed ? new Response(null) : redirect(login);
    else if (url.href === login && method === 'GET') response = new Response(
      '<div id="fidoLoginDiv"><form method="post" action="/authserver/login">' +
      '<input type="hidden" name="execution" value="fixture"><input type="hidden" name="_eventId" value="submit"></form></div>');
    else if (url.pathname === '/authserver/bfp/info') response = new Response(null);
    else if (url.pathname === '/authserver/startAssertion') {
      assert.deepEqual(JSON.parse(body), {userId: 'fixture-user', id: 'fixture-device'});
      response = Response.json({result: {request: {requestId: 'fixture', publicKeyCredentialRequestOptions: {challenge}}}});
    } else if (url.href === login && method === 'POST') {
      const assertion = JSON.parse(new URLSearchParams(body).get('responseJson')).credential;
      assert.equal(assertion.id, record.id);
      assert.equal(Buffer.from(assertion.response.authenticatorData, 'base64url')[32], 0);
      signed += 1;
      response = redirect(market);
    } else if (url.pathname === '/api/auth/checkLogin') {
      response = Response.json({Result: {ID: 'fixture-user', FakeToken: 'fixture-token'}});
    } else if (url.pathname === '/api/aigw') response = Response.json({Result: {Items: []}});
    else assert.fail('unexpected request to ' + url.pathname);
    Object.defineProperty(response, 'url', {value: url.href});
    return response;
  });
  const session = new SchoolSession(directory, 'WS ABC234');
  assert.equal((await session.publicState()).state, 'restoring');
  assert.deepEqual(await Promise.all([session.renew(), session.renew()]), [true, true]);
  assert.equal((await session.publicState()).state, 'ready');
  assert.equal(signed, 1);
});

test('只在学校可见提示明确拒绝时归因为账密错误', () => {
  const form = '<form id="pwdFromId"></form>';
  assert.equal(schoolLoginRejection(form + '<span id="showErrorTip">用户名或密码错误。</span>'), 'credentials');
  assert.equal(schoolLoginRejection(form + '<div style="display: none"><span id="showErrorTip">密码错误</span></div>'), 'unclassified');
  assert.equal(schoolLoginRejection(form + '<script>const msg = "密码错误"</script>'), 'unclassified');
  assert.equal(schoolLoginRejection(form + '<span id="showErrorTip">密码错误，账号已锁定。</span>'), 'locked');
  assert.equal(schoolLoginRejection(form + '<span id="showErrorTip">验证码错误。</span>'), 'verification');
  assert.equal(schoolLoginRejection(form + '<span id="showErrorTip">请完成二次验证。</span>'), 'multifactor');
  assert.equal(schoolLoginRejection(form), 'unclassified');
});

test('按学校当前会话返回的标志决定是否执行滑块', async t => {
  const replies = [false, true, undefined];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url.pathname, '/authserver/checkNeedCaptcha.htl');
    assert.equal(url.searchParams.get('username'), 'fixture');
    assert.equal(options.headers.get('x-requested-with'), 'XMLHttpRequest');
    return Response.json({isNeed: replies.shift()});
  });
  const inputs = [newJar(), school + '/authserver/login', 'fixture'];
  assert.equal(await schoolNeedsSlider(...inputs), false);
  assert.equal(await schoolNeedsSlider(...inputs), true);
  assert.equal(await schoolNeedsSlider(...inputs), true);
});
