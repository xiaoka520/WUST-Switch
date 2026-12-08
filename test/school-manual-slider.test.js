import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PNG } from 'pngjs';
import { school, trust, market } from '../src/school-http.js';
import { SchoolSession } from '../src/session.js';

test('自动匹配失败后用手动滑块继续，学校校验通过前不会提交密码', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'wust-manual-slider-test-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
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
  const form = '<form id="pwdFromId" method="post" action="/authserver/login">' +
    '<input type="hidden" id="pwdEncryptSalt" value="abcdefghijklmnop">' +
    '<input name="execution" type="hidden" value="fixture"><input name="_eventId" type="hidden" value="submit"></form>';
  const redirect = target => new Response(null, {status: 302, headers: {Location: target}});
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
      response = redirect(market);
    } else if (url.pathname === '/api/aigw') response = Response.json({Result: {}});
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
  assert.equal(submitted, true);
  assert.equal((await session.publicState()).slider, undefined);
});
