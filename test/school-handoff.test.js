import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { hiagent, market, newJar, openHiAgent, school, trust, trustContinuation } from '../src/school-http.js';
import { SchoolSession, savePrivate } from '../src/session.js';

const link = (value) => new URL('/portal/shortcut.html?' + new URLSearchParams(value), trust);
const verify = trust + '/controller/v1/public/verify';
const browserQuery = '?clientType=SDPBrowserClient&platform=Mac&lang=zh-CN';
const authCheckURL = trust + '/passport/v1/auth/authCheck' + browserQuery;
const configURL = trust + '/passport/v1/public/authConfig' + browserQuery + '&mod=1&needTicket=1';
const config = {url: configURL, status: 200, body: JSON.stringify({code: 0, data: {security: {csrfToken: 'fixture-csrf'}}})};

function mockReplies(t, replies) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (input, {method, headers, body}) => {
    const url = input.href;
    calls.push({url, method, body, csrf: headers.get('x-csrf-token'), traceId: headers.get('x-sdp-traceid'),
      cookie: headers.get('cookie'), referer: headers.get('referer')});
    const reply = replies.shift();
    assert.ok(reply, 'unexpected school request');
    assert.equal(url, reply.url);
    const response = new Response(reply.body ?? null, {status: reply.status, headers: reply.headers});
    Object.defineProperty(response, 'url', {value: url});
    return response;
  });
  return calls;
}

test('aTrust 门户仅允许恢复本站校验地址', () => {
  assert.equal(trustContinuation(link({t: 'original-ticket'})).href, verify + '?t=original-ticket');
  assert.equal(trustContinuation(link({appUrl: '/controller/v1/public/verify?t=original-ticket'})).href, verify + '?t=original-ticket');
  assert.equal(trustContinuation(link({appUrl: 'https://example.org/controller/v1/public/verify?t=secret'})), null);
  assert.equal(trustContinuation(new URL('/other?t=original-ticket', trust)), null);
});

test('CAS 返回后恢复原始校验链接并保存跳转发放的 Cookie', async t => {
  const continuation = trustContinuation(link({t: 'original-ticket'}));
  const callback = link({source: 'auth_cas'});
  const calls = mockReplies(t, [
    {url: continuation.href, status: 302, headers: {Location: market}},
    {url: market, status: 200, headers: {'Set-Cookie': 'x-csrf-token=fixture; Path=/; Secure'}}
  ]);
  const jar = newJar();
  await jar.setCookie('sid=fixture; Path=/; Secure', trust);
  assert.equal((await openHiAgent(jar, {continuation, referer: callback})).url, market);
  assert.equal(calls[0].cookie, 'sid=fixture');
  assert.equal(calls[0].referer, callback.href);
  assert.equal(calls[1].cookie, null);
  assert.equal(await jar.getCookieString(hiagent), 'x-csrf-token=fixture');
});

test('校验链接过期可重新请求应用，额外 aTrust 验证仍需授权', async t => {
  const continuation = trustContinuation(link({t: 'stale-ticket'}));
  const portal = link({nextService: 'auth/authCheck', t: 'fresh-ticket'});
  mockReplies(t, [
    {url: continuation.href, status: 410},
    {url: market, status: 302, headers: {Location: portal.href}},
    {url: portal.href, status: 200}, config,
    {url: authCheckURL, status: 200, body: JSON.stringify({code: 0, data: {nextService: 'auth/totp'}})}
  ]);
  await assert.rejects(openHiAgent(newJar(), {continuation}), {status: 503, message: /aTrust 仍要求额外验证/});
});

test('CAS 回调后先校验原会话，按指令执行访问校验，再恢复 HiAgent', async t => {
  const callback = link({source: 'auth_cas', nextService: 'auth/authCheck'});
  const continuation = trustContinuation(link({t: 'original-ticket'}));
  const calls = mockReplies(t, [
    config,
    {url: authCheckURL, status: 200, body: JSON.stringify({code: 0, data: {nextService: 'auth/accessCheck'}})},
    {url: trust + '/passport/v1/auth/accessCheck' + browserQuery, status: 200,
      body: JSON.stringify({code: 0, data: {}}), headers: {'Set-Cookie': 'sid=access-granted; Path=/; Secure'}},
    {url: continuation.href, status: 302, headers: {Location: market}},
    {url: market, status: 200}
  ]);
  const jar = newJar();
  await jar.setCookie('sid=cas-session; Path=/; Secure', trust);
  assert.equal((await openHiAgent(jar, {continuation, referer: callback})).url, market);
  assert.equal(calls[1].method, 'GET');
  assert.equal(calls[1].cookie, 'sid=cas-session');
  assert.equal(calls[1].referer, callback.href);
  assert.equal(calls[1].csrf, 'fixture-csrf');
  assert.match(calls[1].traceId, /^[a-f0-9]{16}$/);
  assert.equal(calls[2].method, 'POST');
  assert.equal(calls[2].csrf, 'fixture-csrf');
  assert.equal(calls[3].cookie, 'sid=access-granted');
});

test('CAS 要求浏览器环境上报时先上报，重试会话校验时复用同一次上报', async t => {
  const callback = link({data: JSON.stringify({nextService: 'auth/authCheck', env: {need: true}, ticket: 'env-ticket'})});
  const calls = mockReplies(t, [
    config,
    {url: trust + '/controller/v1/public/reportEnv' + browserQuery, status: 200, body: '{"code":0}'},
    {url: authCheckURL, status: 200, body: '{"code":75599999}'},
    config,
    {url: authCheckURL, status: 200, body: '{"code":0}'},
    {url: market, status: 200}
  ]);
  const jar = newJar();
  const options = {referer: callback, handoff: {}};
  await assert.rejects(openHiAgent(jar, options), {status: 503, message: /75599999/});
  assert.equal((await openHiAgent(jar, options)).url, market);
  const body = JSON.parse(calls[1].body);
  assert.equal(calls[1].method, 'POST');
  assert.equal(calls[1].csrf, 'fixture-csrf');
  assert.equal(body.ticket, 'env-ticket');
  assert.match(body.deviceId, /^[a-f0-9]{64}$/);
  assert.deepEqual(body.env.endpoint, {device_id: body.deviceId, device: {type: 'browser'}});
});

test('门户仍认为未登录时给出具体状态', async t => {
  const continuation = trustContinuation(link({t: 'original-ticket'}));
  const portal = link({dest: '#!/login', t: 'fresh-ticket'});
  mockReplies(t, [
    {url: continuation.href, status: 302, headers: {Location: portal.href}},
    {url: portal.href, status: 200},
    {url: market, status: 302, headers: {Location: portal.href}},
    {url: portal.href, status: 200},
    {url: configURL, status: 200, body: JSON.stringify({code: 0, data: {isLogin: 0}})}
  ]);
  await assert.rejects(openHiAgent(newJar(), {continuation}), {status: 503, message: /aTrust 仍将该会话识别为未登录/});
});

test('HiAgent 和 aTrust 会话失效后可凭学校 CAS 会话自动恢复', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'wust-cas-renewal-test-'));
  t.after(async () => { await rm(directory, {recursive: true, force: true}); await rm(directory + '.credentials-key', {force: true}); });
  const jar = newJar();
  await jar.setCookie('CASTGC=fixture; Path=/; Secure', school);
  await savePrivate(join(directory, 'school-session.json'), {cookies: jar.serializeSync()});
  const portal = link({t: 'resource-ticket'}).href;
  const casPath = '/passport/v1/public/casLogin?sfDomain=fixture';
  const callback = link({source: 'auth_cas', nextService: 'auth/authCheck'}).href;
  const cas = trust + '/passport/v1/auth/cas';
  const login = school + '/authserver/login?service=' + encodeURIComponent(cas);
  const verifyResource = verify + '?t=resource-ticket';
  const redirect = (url, location) => ({url, status: 302, headers: {Location: location}});
  const json = (url, value) => ({url, status: 200, body: JSON.stringify(value), headers: {'Content-Type': 'application/json'}});
  const replies = [
    redirect(market, verifyResource), redirect(verifyResource, portal), {url: portal, status: 200},
    json(configURL, {code: 0, data: {isLogin: 0, firstAuth: [casPath]}}),
    redirect(trust + casPath, login), redirect(login, cas + '?ticket=fixture'),
    redirect(cas + '?ticket=fixture', callback), {url: callback, status: 200}, config,
    json(authCheckURL, {code: 0}), redirect(verifyResource, market), {url: market, status: 200},
    json(hiagent + '/api/auth/checkLogin', {Result: {ID: 'fixture-user', FakeToken: 'fixture'}}),
    json(hiagent + '/api/aigw?Action=ListModelByPublic&Version=2023-08-01&Region=cn-north-1', {Result: {Items: []}})
  ];
  const calls = mockReplies(t, replies);
  const session = new SchoolSession(directory, 'WS ABC234');
  await session.ready;
  assert.equal(await session.renew(), true);
  assert.equal((await session.publicState()).state, 'ready');
  assert.equal(calls[5].cookie, 'CASTGC=fixture');
  assert.equal(replies.length, 0);
});
