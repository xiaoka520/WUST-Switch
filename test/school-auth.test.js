import { once } from 'node:events';
import { request } from 'node:http';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gateway } from '../src/server.js';
import { assertPasskey, createPasskey } from '../src/school-passkey.js';
import { schoolNeedsSlider } from '../src/school-slider.js';
import { newJar, school, schoolLoginRejection } from '../src/school-http.js';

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
    async models() { return [{id: 'fixture', name: '模拟模型'}]; },
    async *generate() { yield {text: '试用结果'}; yield {finish: 'stop'}; }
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
  const trial = await fetch(host + '/admin/test/v1/chat/completions', {method: 'POST',
    headers: {cookie, 'Content-Type': 'application/json'},
    body: JSON.stringify({model: 'fixture', messages: [{role: 'user', content: '试用'}]})});
  assert.equal((await trial.json()).choices[0].message.content, '试用结果');
  assert.equal((await fetch(host + '/admin/status', {headers: {Authorization: 'Bearer ws_fixture'}})).status, 401);
});

test('学校通行密钥验证口令和 relying party', async () => {
  const pin = 'portable fixture passphrase';
  const challenge = Buffer.alloc(32, 11).toString('base64url');
  const {record, credential} = await createPasskey({rp: {id: 'auth.wust.edu.cn'},
    user: {id: 'YWJj'}, challenge, pubKeyCredParams: [{type: 'public-key', alg: -7}]}, pin);
  assert.equal(record.id, credential.id);
  await assert.rejects(assertPasskey({challenge}, record, 'invalid passphrase'), /口令错误/);
  await assert.rejects(assertPasskey({challenge, rpId: 'example.com'}, record, pin), /挑战无效/);
  const assertion = await assertPasskey({challenge, allowCredentials: [{type: 'public-key', id: record.id}]}, record, pin);
  assert.equal(Buffer.from(assertion.response.authenticatorData, 'base64url')[32], 0x05);
  assert.ok(Buffer.from(assertion.response.signature, 'base64url').length > 60);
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
