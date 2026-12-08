import { createCipheriv, randomInt } from 'node:crypto';
import { parse } from 'parse5';
import { CookieJar } from 'tough-cookie';
import { HttpError } from './protocol.js';

export const school = 'https://auth.wust.edu.cn';
export const trust = 'https://atrust.wust.edu.cn';
export const hiagent = 'https://hiagent.wust.edu.cn';
export const market = hiagent + '/product/maas/model-market';
const allowed = new Set([school, trust, hiagent]);
const userAgent = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';

export function trustedURL(value, base) {
  let url;
  try { url = new URL(value, base); }
  catch { throw new HttpError(502, '学校返回了无法识别的地址'); }
  if (!allowed.has(url.origin) || url.username || url.password) throw new HttpError(502, '学校登录返回了未配置的站点');
  return url;
}

export async function fetchSchool(jar, address, options = {}) {
  let url = trustedURL(address);
  let {method = 'GET', body} = options;
  const headers = new Headers(options.headers);
  headers.set('User-Agent', userAgent);
  headers.set('Accept-Language', 'zh-CN,zh;q=0.9');
  const timeout = AbortSignal.timeout(options.timeout ?? 30_000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  for (let count = 0; count <= 12; count++) {
    const cookies = await jar.getCookieString(url.href);
    if (cookies) headers.set('Cookie', cookies);
    else headers.delete('Cookie');
    let response;
    try { response = await fetch(url, {method, headers, body, redirect: 'manual', signal}); }
    catch { throw new HttpError(502, '暂时无法连接学校服务'); }
    for (const item of response.headers.getSetCookie()) await jar.setCookie(item, url.href, {ignoreError: true});
    const location = response.headers.get('location');
    if (!options.follow || ![301, 302, 303, 307, 308].includes(response.status) || !location) return response;
    await response.body?.cancel();
    const next = trustedURL(location, url);
    if (method !== 'GET' && [301, 302, 303].includes(response.status)) {
      method = 'GET';
      body = undefined;
      headers.delete('Content-Type');
      headers.delete('Origin');
    }
    if (next.origin !== url.origin) {
      if (method !== 'GET') throw new HttpError(502, '学校要求跨站提交登录数据');
      for (const header of ['Origin', 'Referer', 'x-csrf-token', 'X-XSRF-TOKEN', 'refererToken', 'X-Requested-With']) headers.delete(header);
    }
    url = next;
  }
  throw new HttpError(502, '学校登录跳转次数过多');
}

export function newJar(saved) {
  return saved ? CookieJar.deserializeSync(saved) : new CookieJar();
}

export function ajax(referer) {
  return {'X-Requested-With': 'XMLHttpRequest', Accept: 'application/json', Referer: String(referer)};
}

export async function postForm(jar, url, fields, {referer = url, xhr = false, follow = false, signal} = {}) {
  return fetchSchool(jar, url, {method: 'POST', follow, signal,
    headers: {...(xhr ? ajax(referer) : {Referer: String(referer)}), Origin: school,
      'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8'},
    body: new URLSearchParams(fields).toString()});
}

export async function readJSON(response) {
  try { return await response.json(); }
  catch { throw new HttpError(502, '学校返回的数据格式异常'); }
}

export async function cookie(jar, url, name) {
  const row = (await jar.getCookies(url)).find(value => value.key === name);
  if (!row) return undefined;
  try { return decodeURIComponent(row.value); } catch { return row.value; }
}

export const nodes = function* visit(root) {
  yield root;
  for (const child of root.childNodes ?? []) yield* visit(child);
};

export function attributes(node) {
  return Object.fromEntries((node.attrs ?? []).map(attribute => [attribute.name, attribute.value]));
}

export function casForm(html, url, mode) {
  const document = parse(html);
  const id = mode === 'password' ? 'pwdFromId' : 'fidoLoginDiv';
  const scope = Array.from(nodes(document)).find(node => attributes(node).id === id);
  const form = scope && Array.from(nodes(scope)).find(node => node.tagName === 'form');
  const attr = form && attributes(form);
  if (!attr?.action || attr.method?.toLowerCase() !== 'post') throw new HttpError(502, '学校登录表单格式异常');
  const target = trustedURL(attr.action, url);
  if (target.origin !== school || target.pathname !== '/authserver/login') throw new HttpError(502, '学校登录表单地址异常');
  const inputs = Array.from(nodes(form)).filter(node => node.tagName === 'input').map(attributes);
  const fields = Object.fromEntries(inputs.filter(input => input.type === 'hidden' && input.name).map(input => [input.name, input.value ?? '']));
  if (!fields.execution || fields._eventId !== 'submit') throw new HttpError(502, '学校登录表单缺少会话字段');
  if (mode !== 'password') return {fields: Object.fromEntries(Object.entries(fields).filter(([key]) =>
    ['_eventId', 'cllt', 'dllt', 'lt', 'execution'].includes(key)))};
  const salt = inputs.find(input => input.id === 'pwdEncryptSalt')?.value;
  if (![16, 24, 32].includes(Buffer.byteLength(salt ?? ''))) throw new HttpError(502, '学校登录表单缺少加密参数');
  delete fields.passwordText;
  return {fields, salt};
}

export function encryptCAS(value, salt) {
  const key = Buffer.from(salt.trim());
  if (![16, 24, 32].includes(key.length)) throw new HttpError(502, '学校登录加密参数异常');
  const alphabet = 'ABCDEFGHJKMNPQRSTWXYZabcdefhijkmnprstwxyz2345678';
  const random = length => Array.from({length}, () => alphabet[randomInt(alphabet.length)]).join('');
  const cipher = createCipheriv('aes-' + key.length * 8 + '-cbc', key, Buffer.from(random(16)));
  return Buffer.concat([cipher.update(random(64) + value, 'utf8'), cipher.final()]).toString('base64');
}

const trustVerifyPath = '/controller/v1/public/verify';
const shortcutPath = '/portal/shortcut.html';

/** Recover the aTrust resource URL the portal remembers while CAS is in progress. */
export function trustContinuation(page) {
  if (page.origin !== trust || page.pathname !== shortcutPath) return null;
  const ticket = page.searchParams.get('t');
  if (ticket && /^[A-Za-z0-9._~%+=/-]{1,8192}$/.test(ticket)) {
    const next = new URL(trustVerifyPath, trust);
    next.searchParams.set('t', ticket);
    return next;
  }
  const resource = page.searchParams.get('appUrl');
  if (!resource?.startsWith(trustVerifyPath + '?')) return null;
  const next = new URL(resource, trust);
  if (next.origin !== trust || next.pathname !== trustVerifyPath || !next.searchParams.get('t') || next.hash) return null;
  return next;
}

export async function openHiAgent(jar, {continuation, referer, signal} = {}) {
  let response = await fetchSchool(jar, continuation ?? market, {
    follow: true, signal, headers: referer ? {Referer: String(referer)} : undefined
  });
  if (response.ok && new URL(response.url).origin === hiagent) return response;
  if (continuation) {
    // The portal ticket can expire while the user enters an OTP. Ask HiAgent for a fresh one.
    await response.body?.cancel();
    response = await fetchSchool(jar, market, {follow: true, signal});
  }
  const page = new URL(response.url);
  if (response.ok && page.origin === hiagent) return response;
  if (page.origin === trust && page.pathname === shortcutPath) {
    const nextService = page.searchParams.get('nextService');
    await response.body?.cancel();
    if (nextService) throw new HttpError(503, 'aTrust 要求继续验证，当前尚未授权访问 HiAgent');
    throw new HttpError(503, 'aTrust 仍返回门户登录页，尚未授权访问 HiAgent');
  }
  await response.body?.cancel();
  if (page.origin === school) throw new HttpError(503, '学校会话需要重新认证后才能访问 HiAgent');
  throw new HttpError(503, 'HiAgent 页面未通过会话校验（HTTP ' + response.status + '）');
}
