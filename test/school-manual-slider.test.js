import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PNG } from 'pngjs';
import { hiagent, school, trust, market } from '../src/school-http.js';
import { SchoolSession } from '../src/session.js';

test('自动匹配失败后用手动滑块继续，学校校验通过前不会提交密码', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'wust-manual-slider-test-'));
  t.after(async () => { await rm(directory, {recursive: true, force: true}); await rm(directory + '.credentials-key', {force: true}); });
  const session = new SchoolSession(directory, 'WS ABC234');
  const secret = 'abcdefghijklmnop';
  const image = (width, height) => {
    const raster = new PNG({width, height});
    raster.data.fill(255);
    return PNG.sync.write(raster);
  };
  const challenge = {smallImage: Buffer.concat([image(12, 20), Buffer.from(secret)]).toString('base64'),
    bigImage: image(100, 20).toString('base64'), tagWidth: 12, yHeight: 0};
  const portal = trust + '/portal/shortcut.html?t=fixture';
  const cas = trust + '/passport/v1/public/casLogin?sfDomain=fixture';
  const login = school + '/authserver/login?service=' + encodeURIComponent(trust + '/passport/v1/auth/cas');
  const appCallback = hiagent + '/api/auth/callback';
  const appService = '?service=' + encodeURIComponent(appCallback);
  const appCAS = school + '/lyuapServer/login' + appService;
  const appLogin = school + '/authserver/login' + appService;
  const form = '<form id="pwdFromId" method="post" action="/authserver/login">' +
    '<input type="hidden" id="pwdEncryptSalt" value="abcdefghijklmnop">' +
    '<input name="execution" type="hidden" value="fixture"><input name="_eventId" type="hidden" value="submit"></form>';
  const redirect = (target, headers) => new Response(null, {status: 302, headers: {Location: target, ...headers}});
  let submitted = false;
  let checks = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    let response;
    if (url.href === market) response = submitted ? new Response(null) : redirect(portal);
    else if (url.href === portal) response = new Response(null);
    else if (url.pathname === '/passport/v1/public/authConfig') {
      response = Response.json({data: {firstAuth: [new URL(cas).pathname + new URL(cas).search]}});
    } else if (url.href === cas) response = redirect(login);
    else if (url.href === login && options.method === 'GET') response = new Response(form);
    else if (url.pathname === '/authserver/bfp/info') response = new Response(null);
    else if (url.pathname === '/authserver/checkNeedCaptcha.htl') response = Response.json({isNeed: true});
    else if (url.pathname === '/authserver/common/openSliderCaptcha.htl') response = Response.json(challenge);
    else if (url.pathname === '/authserver/common/verifySliderCaptcha.htl') {
      assert.equal(typeof new URLSearchParams(options.body).get('sign'), 'string');
      response = Response.json({errorCode: ++checks === 2 ? 1 : 0});
    } else if (url.href === login && options.method === 'POST') {
      assert.equal(checks, 2);
      const fields = new URLSearchParams(options.body);
      assert.equal(fields.get('username'), 'fixture-user');
      assert.ok(fields.get('password')?.length > 30);
      assert.notEqual(fields.get('password'), 'fixture-password');
      submitted = true;
      response = redirect(market, {'Set-Cookie': 'CASTGC=school-session; Path=/; Secure; HttpOnly'});
    } else if (url.pathname === '/api/auth/checkLogin') {
      assert.equal(options.method, 'GET');
      response = options.headers.get('cookie')?.includes('x-csrf-token=app-session') ?
        Response.json({Result: {ID: 'fixture-person', FakeToken: 'fixture-token'}}) : new Response(null, {status: 401});
    } else if (url.origin === hiagent && url.pathname === '/login') {
      response = new Response(null);
    } else if (url.pathname === '/api/platform/config') {
      response = Response.json({Result: {Env: {DEFAULT_TENANT: 'fixture'}}});
    } else if (url.pathname === '/api/iam') {
      assert.equal(url.searchParams.get('Action'), 'ListTenantIDP');
      assert.equal(JSON.parse(options.body).TenantName, 'fixture');
      response = Response.json({Result: {List: [{IDPType: 'cas', Id: 'fixture-idp'}]}});
    } else if (url.pathname === '/api/auth/login') {
      assert.deepEqual(JSON.parse(options.body), {SSO: 'CAS', IdpID: 'fixture-idp', RedirectUrl: new URL(market).pathname});
      response = Response.json({redirect_uri: appCAS});
    } else if (url.href === appCAS) {
      response = redirect(appLogin);
    } else if (url.href === appLogin) {
      assert.equal(options.method, 'GET');
      assert.match(options.headers.get('cookie'), /CASTGC=school-session/);
      response = redirect(appCallback + '?ticket=fixture');
    } else if (url.pathname === '/api/auth/callback') {
      assert.equal(options.headers.get('cookie'), null);
      response = redirect(hiagent + '/login-success', {'Set-Cookie': 'x-csrf-token=app-session; Path=/; Secure'});
    } else if (url.pathname === '/login-success') {
      response = new Response(null);
    } else if (url.pathname === '/api/aigw') {
      assert.equal(options.headers.get('x-csrf-token'), 'app-session');
      assert.equal(options.headers.get('x-top-region'), 'cn-north-1');
      response = Response.json({Result: {Items: []}});
    }
    else assert.fail('unexpected request to ' + url.pathname);
    Object.defineProperty(response, 'url', {value: url.href});
    return response;
  });
  await session.startLogin();
  const initial = await session.password({username: 'fixture-user', password: 'fixture-password'});
  assert.equal(initial.state, 'slider');
  assert.equal((await session.publicState()).slider.id, initial.slider.id);
  assert.equal(initial.slider.piece, 'data:image/png;base64,' + image(12, 20).toString('base64'));
  assert.equal(submitted, false);
  const movement = {moveLength: 90, tracks: [
    {a: 0, b: 0, c: 0}, {a: 30, b: 2, c: 100}, {a: 90, b: 4, c: 350}
  ]};
  const retry = await session.submitSlider({...movement, id: initial.slider.id});
  assert.equal(retry.retry, true);
  assert.notEqual(retry.slider.id, initial.slider.id);
  assert.equal(submitted, false);
  await assert.rejects(session.submitSlider({...movement, id: initial.slider.id}), {status: 400});
  assert.equal(checks, 1);
  assert.deepEqual(await session.submitSlider({...movement, id: retry.slider.id}), {state: 'ready'});
  assert.equal(await session.workspace(), 'personal-fixture-person');
  assert.equal(submitted, true);
  assert.equal((await session.publicState()).slider, undefined);
});
