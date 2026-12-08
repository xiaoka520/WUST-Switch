import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hiagent, market, newJar, openHiAgent, trust, trustContinuation } from '../src/school-http.js';

const link = (value) => new URL('/portal/shortcut.html?' + new URLSearchParams(value), trust);
const verify = trust + '/controller/v1/public/verify';

function mockReplies(t, replies) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (input, {headers}) => {
    const url = input.href;
    calls.push({url, cookie: headers.get('cookie'), referer: headers.get('referer')});
    const reply = replies.shift();
    assert.ok(reply, 'unexpected school request');
    assert.equal(url, reply.url);
    const response = new Response(null, {status: reply.status, headers: reply.headers});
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
    {url: portal.href, status: 200}
  ]);
  await assert.rejects(openHiAgent(newJar(), {continuation}), {status: 503, message: /aTrust 要求继续验证/});
});
