import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hiagent, market, newJar, openHiAgent, trust, trustContinuation } from '../src/school-http.js';

const link = (value) => new URL('/portal/shortcut.html?' + new URLSearchParams(value), trust);
const verify = trust + '/controller/v1/public/verify';
const authCheckURL = trust + '/passport/v1/auth/authCheck?clientType=SDPBrowserClient&platform=Mac&lang=zh-CN';

function mockReplies(t, replies) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (input, {method, headers}) => {
    const url = input.href;
    calls.push({url, method, csrf: headers.get('x-csrf-token'), cookie: headers.get('cookie'), referer: headers.get('referer')});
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
    {url: portal.href, status: 200},
    {url: authCheckURL, status: 200, body: JSON.stringify({code: 0, data: {nextService: 'auth/totp'}})}
  ]);
  await assert.rejects(openHiAgent(newJar(), {continuation}), {status: 503, message: /aTrust 仍要求额外验证/});
});

const configURL = trust + '/passport/v1/public/authConfig?clientType=SDPBrowserClient&platform=Mac&lang=zh-CN&needTicket=1';

test('CAS 回调后先校验原会话，按指令执行访问校验，再恢复 HiAgent', async t => {
  const callback = link({source: 'auth_cas', nextService: 'auth/authCheck'});
  const continuation = trustContinuation(link({t: 'original-ticket'}));
  const calls = mockReplies(t, [
    {url: authCheckURL, status: 200, body: JSON.stringify({code: 0, data: {nextService: 'auth/accessCheck'}})},
    {url: configURL, status: 200, body: JSON.stringify({code: 0, data: {security: {csrfToken: 'fixture-csrf'}}})},
    {url: trust + '/passport/v1/auth/accessCheck', status: 200,
      body: JSON.stringify({code: 0, data: {}}), headers: {'Set-Cookie': 'sid=access-granted; Path=/; Secure'}},
    {url: continuation.href, status: 302, headers: {Location: market}},
    {url: market, status: 200}
  ]);
  const jar = newJar();
  await jar.setCookie('sid=cas-session; Path=/; Secure', trust);
  assert.equal((await openHiAgent(jar, {continuation, referer: callback})).url, market);
  assert.equal(calls[0].method, 'GET');
  assert.equal(calls[0].cookie, 'sid=cas-session');
  assert.equal(calls[0].referer, callback.href);
  assert.equal(calls[2].method, 'POST');
  assert.equal(calls[2].csrf, 'fixture-csrf');
  assert.equal(calls[3].cookie, 'sid=access-granted');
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
