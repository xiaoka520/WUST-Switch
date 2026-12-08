import { createCipheriv, randomBytes, randomInt } from 'node:crypto';
import { parse } from 'parse5';
import { CookieJar } from 'tough-cookie';
import { HttpError } from './protocol.js';

export const school = 'https://auth.wust.edu.cn';
export const trust = 'https://atrust.wust.edu.cn';
export const hiagent = 'https://hiagent.wust.edu.cn';
export const market = hiagent + '/product/maas/model-market';
const hiAgentCASCallback = hiagent + '/api/auth/callback';
const hiAgentRegion = 'cn-north-1';
const allowed = new Set([school, trust, hiagent]);
const casPageAccept = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';
const casAjaxAccept = 'application/json, text/javascript, */*; q=0.01';
const userAgent = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';

export function trustedURL(value, base) {
  let url;
  try { url = new URL(value, base); }
  catch { throw new HttpError(502, '学校返回了无法识别的地址'); }
  if (!allowed.has(url.origin) || url.username || url.password) throw new HttpError(502, '学校登录返回了未配置的站点');
  return url;
}

const tracePaths = new Set(['/authserver/login', '/authserver/reAuthCheck/reAuthLoginView.do',
  '/authserver/checkNeedCaptcha.htl', '/authserver/common/openSliderCaptcha.htl', '/authserver/common/verifySliderCaptcha.htl',
  '/passport/v1/auth/cas', '/passport/v1/auth/authCheck', '/passport/v1/auth/accessCheck', '/passport/v1/public/casLogin',
  '/passport/v1/public/authConfig', '/controller/v1/public/verify', '/controller/v1/public/reportEnv', '/portal/shortcut.html',
  '/lyuapServer/login', '/product/maas/model-market', '/login', '/login-success', '/api/auth/login',
  '/api/auth/callback', '/api/auth/checkLogin', '/api/platform/config', '/api/iam', '/api/aigw']);
const traceParameters = ['service', 'ticket', 't', 'appUrl', 'source', 'dest', 'nextService', 'type', 'err_info', 'data'];
function traceAddress(url) {
  const fields = traceParameters.filter(key => url.searchParams.has(key));
  const directive = url.searchParams.get('nextService');
  const knownDirective = ['auth/accessCheck', 'auth/authCheck'].includes(directive) ? directive : undefined;
  return {host: url.hostname, path: tracePaths.has(url.pathname) ? url.pathname : '(other)', fields, directive: knownDirective};
}

function traceHop(url, method, response, location, cookies, setCookies) {
  if (process.env.WS_AUTH_TRACE !== '1' || !tracePaths.has(url.pathname)) return;
  let next;
  try { if (location) next = traceAddress(trustedURL(location, url)); } catch { next = 'external'; }
  // Only known paths, parameter names and cookie counts. Never log credentials, tickets or cookie values.
  console.info('[school-auth] ' + JSON.stringify({method, ...traceAddress(url), status: response.status,
    next, cookiesSent: cookies ? cookies.split(';').length : 0, cookiesReceived: setCookies.length}));
}

export async function fetchSchool(jar, address, options = {}) {
  let url = trustedURL(address);
  let {method = 'GET', body} = options;
  const headers = new Headers(options.headers);
  headers.set('User-Agent', userAgent);
  headers.set('Accept-Language', 'zh-CN,zh-Hans;q=0.9,en;q=0.8');
  if (url.origin === school && !headers.has('Accept')) headers.set('Accept', casPageAccept);
  const timeout = options.timeoutSignal ?? AbortSignal.timeout(options.timeout ?? 30_000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  for (let count = 0; count <= 12; count++) {
    const cookies = await jar.getCookieString(url.href);
    if (cookies) headers.set('Cookie', cookies);
    else headers.delete('Cookie');
    let response;
    try { response = await fetch(url, {method, headers, body, redirect: 'manual', signal}); }
    catch {
      options.signal?.throwIfAborted();
      const error = new HttpError(timeout.aborted ? 504 : 502,
        timeout.aborted ? '连接学校服务超时，请稍后重试' : '暂时无法连接学校服务');
      error.authLayer = url.origin === trust ? 'atrust' : url.origin === hiagent ? 'hiagent' : 'cas';
      throw error;
    }
    const setCookies = response.headers.getSetCookie();
    for (const item of setCookies) await jar.setCookie(item, url.href, {ignoreError: true});
    const location = response.headers.get('location');
    traceHop(url, method, response, location, cookies, setCookies);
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
    headers: {...(xhr ? {...ajax(referer), Accept: casAjaxAccept} : {Referer: String(referer), Accept: casPageAccept}), Origin: school,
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

const credentialMessages = new Set(['用户名或密码错误', '用户名或密码有误', '用户名密码错误', '账号或密码错误',
  '账户或密码错误', '密码错误', '密码不正确', 'invalid username or password', 'invalid credentials']);

export function schoolLoginRejection(html) {
  if (html.length > 12_000_000) return 'unclassified';
  const document = parse(html);
  const messages = [];
  const elements = Array.from(nodes(document));
  const visible = node => {
    for (let current = node; current; current = current.parentNode) {
      const data = attributes(current);
      const style = (data.style ?? '').replace(/\s/g, '').toLowerCase();
      if (Object.hasOwn(data, 'hidden') || /display:none|visibility:hidden/.test(style)) return false;
    }
    return true;
  };
  for (const node of elements) {
    const data = attributes(node);
    const classes = (data.class ?? '').split(/\s+/);
    if (!['showErrorTip', 'msg', 'captchaErrorTip'].includes(data.id) &&
        data.role !== 'alert' && !classes.includes('login-error') && !classes.includes('form-error')) continue;
    if (!visible(node)) continue;
    const message = Array.from(nodes(node)).filter(child => child.nodeName === '#text' && visible(child) &&
      !['script', 'style'].includes(child.parentNode?.tagName)).map(child => child.value).join('').trim().toLowerCase();
    if (message) messages.push(message);
  }
  const entries = messages.join('\n');
  if (/锁定|冻结|禁用|停用|locked|disabled/.test(entries)) return 'locked';
  if (/密码.{0,6}(过期|到期|失效)|password.{0,16}expired/.test(entries)) return 'passwordExpired';
  if (/验证码|滑块|captcha/.test(entries)) return 'verification';
  if (/二次认证|二次验证|多因素|two.factor/.test(entries)) return 'multifactor';
  if (/过期|失效|超时|expired/.test(entries)) return 'expired';
  if (elements.some(node => attributes(node).id === 'pwdFromId') &&
      messages.some(message => credentialMessages.has(message.split(/[，,。.!！；;\n]/, 1)[0].trim()))) {
    return 'credentials';
  }
  return 'unclassified';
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
const trustBrowserQuery = '?clientType=SDPBrowserClient&platform=Mac&lang=zh-CN';
const browserDeviceId = randomBytes(32).toString('hex');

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

async function trustPortalConfig(jar, page, signal) {
  const response = await fetchSchool(jar,
    trust + '/passport/v1/public/authConfig' + trustBrowserQuery + '&mod=1&needTicket=1',
    {headers: ajax(page), signal});
  if (!response.ok) {
    await response.body?.cancel();
    return null;
  }
  const result = await readJSON(response).catch(() => null);
  return String(result?.code) === '0' ? result.data : null;
}

async function completeTrustAccessCheck(jar, page, csrf, signal) {
  const request = token => fetchSchool(jar, trust + '/passport/v1/auth/accessCheck' + trustBrowserQuery, {method: 'POST', signal,
    headers: {...ajax(page), Origin: trust, 'Content-Type': 'application/x-www-form-urlencoded',
      'x-csrf-token': token, 'x-sdp-traceid': randomBytes(8).toString('hex')}, body: ''});
  let response = await request(csrf);
  // The portal retries once when the service returns a replacement CSRF token.
  let outcome = await readJSON(response).catch(() => null);
  const replacement = outcome?.data?.csrfToken;
  if (String(outcome?.code) !== '0' && typeof replacement === 'string' && replacement !== csrf && replacement) {
    response = await request(replacement);
    outcome = await readJSON(response).catch(() => null);
  }
  if (!response.ok || String(outcome?.code) !== '0' || outcome?.nextService || outcome?.data?.nextService) {
    throw new HttpError(503, 'aTrust 访问校验未通过，请在学校门户确认是否还有设备或二次验证');
  }
}

async function completeTrustChecks(jar, page, signal, handoff) {
  let callback;
  try { callback = JSON.parse(page.searchParams.get('data')); }
  catch { throw new HttpError(502, 'aTrust 回调数据格式异常'); }
  let nextService = page.searchParams.get('nextService') || callback?.nextService;
  if (!nextService && callback?.env?.need !== true) return;
  if (nextService && !['auth/authCheck', 'auth/accessCheck'].includes(nextService)) {
    throw new HttpError(503, '学校登录已通过，aTrust 仍要求额外验证');
  }
  const config = await trustPortalConfig(jar, page, signal);
  const csrf = config?.security?.csrfToken;
  if (typeof csrf !== 'string' || !csrf) throw new HttpError(503, 'aTrust 未向当前会话发放校验令牌');
  const headers = {...ajax(page), 'x-csrf-token': csrf, 'x-sdp-traceid': randomBytes(8).toString('hex')};
  if (callback?.env?.need === true && handoff?.reportedPage !== page.href) {
    if (typeof callback.ticket !== 'string' || !callback.ticket) {
      throw new HttpError(502, 'aTrust 要求环境上报，但回调缺少上报票据');
    }
    const response = await fetchSchool(jar, trust + '/controller/v1/public/reportEnv' + trustBrowserQuery,
      {method: 'POST', signal, headers: {...headers, 'x-sdp-traceid': randomBytes(8).toString('hex'),
        Origin: trust, 'Content-Type': 'application/json'}, body: JSON.stringify({ticket: callback.ticket,
        deviceId: browserDeviceId, env: {endpoint: {device_id: browserDeviceId, device: {type: 'browser'}}}})});
    await checkTrustResult(response, 'reportEnv', 'aTrust 浏览器环境上报未通过');
    if (handoff) handoff.reportedPage = page.href;
  }
  if (nextService === 'auth/authCheck') {
    const response = await fetchSchool(jar, trust + '/passport/v1/auth/authCheck' + trustBrowserQuery,
      {headers, signal});
    const result = await checkTrustResult(response, 'authCheck', '学校登录已通过，但 aTrust 会话校验未通过');
    nextService = result.data?.nextService ?? result.nextService;
  }
  if (nextService === 'auth/accessCheck') {
    await completeTrustAccessCheck(jar, page, csrf, signal);
  } else if (nextService) {
    throw new HttpError(503, '学校登录已通过，aTrust 仍要求额外验证');
  }
}

async function checkTrustResult(response, step, message) {
  const result = await readJSON(response).catch(() => null);
  const rawCode = String(result?.code);
  const code = /^\d{1,8}$/.test(rawCode) ? rawCode : undefined;
  if (process.env.WS_AUTH_TRACE === '1') {
    console.info('[school-auth] ' + JSON.stringify({event: step, code}));
  }
  if (!response.ok || code !== '0') throw new HttpError(503, code ? `${message}（${code}）` : message);
  return result;
}

export async function openHiAgent(jar, {continuation, referer, signal, handoff} = {}) {
  let pageChecked = false;
  if (referer) {
    const callback = trustedURL(referer);
    if (callback.origin === trust && callback.pathname === shortcutPath) {
      const nextService = callback.searchParams.get('nextService');
      if (callback.searchParams.has('err_info')) {
        throw new HttpError(503, 'aTrust 拒绝了学校 CAS 回调，请检查学校门户认证');
      } else if (nextService || callback.searchParams.has('data')) {
        await completeTrustChecks(jar, callback, signal, handoff);
        pageChecked = true;
      }
    }
  }
  let response = await fetchSchool(jar, continuation ?? market, {
    follow: true, signal, headers: referer ? {Referer: String(referer)} : undefined
  });
  if (response.ok && new URL(response.url).origin === hiagent) return response;
  let page = new URL(response.url);
  if (continuation && !(page.origin === trust && (page.searchParams.get('nextService') || page.searchParams.has('data')))) {
    // The portal ticket can expire while the user enters an OTP. Ask HiAgent for a fresh one.
    await response.body?.cancel();
    response = await fetchSchool(jar, market, {follow: true, signal});
    page = new URL(response.url);
    if (response.ok && page.origin === hiagent) return response;
  }
  if (page.origin === trust && page.pathname === shortcutPath) {
    const needsCheck = page.searchParams.get('nextService') || page.searchParams.has('data');
    await response.body?.cancel();
    if (!pageChecked && needsCheck) {
      await completeTrustChecks(jar, page, signal, handoff);
    } else if (needsCheck) {
      throw new HttpError(503, 'aTrust 要求继续验证，当前尚未授权访问 HiAgent');
    } else {
      const config = await trustPortalConfig(jar, page, signal);
      if (Number(config?.isLogin) === 0) throw new HttpError(503, '学校回调已返回，但 aTrust 仍将该会话识别为未登录');
      if (Number(config?.isLogin) !== 1) throw new HttpError(503, 'aTrust 未返回可确认的门户登录状态');
    }
    const resume = trustContinuation(page) ?? continuation;
    response = await fetchSchool(jar, resume ?? market, {follow: true, signal, headers: {Referer: page.href}});
    page = new URL(response.url);
    if (response.ok && page.origin === hiagent) return response;
    if (page.origin === trust) {
      await response.body?.cancel();
      throw new HttpError(503, 'aTrust 已建立门户会话，但当前会话仍未获准访问 HiAgent');
    }
  }
  await response.body?.cancel();
  if (page.origin === school) throw new HttpError(503, '学校会话需要重新认证后才能访问 HiAgent');
  throw new HttpError(503, 'HiAgent 页面未通过会话校验（HTTP ' + response.status + '）');
}

export async function hiAgentHeaders(jar, url) {
  const token = await cookie(jar, url, 'x-csrf-token');
  return {'x-top-region': hiAgentRegion, ...(token ? {'x-csrf-token': token} : {})};
}

async function readHiAgentLogin(jar, referer, signal) {
  const response = await fetchSchool(jar, hiagent + '/api/auth/checkLogin', {
    signal, headers: {Accept: 'application/json', Referer: referer, 'x-top-region': hiAgentRegion}
  });
  if ([401, 403].includes(response.status)) {
    await response.body?.cancel();
    return null;
  }
  if (!response.ok || !response.headers.get('content-type')?.includes('json')) {
    await response.body?.cancel();
    throw new HttpError(503, `HiAgent 登录状态接口异常（HTTP ${response.status}）`);
  }
  const user = (await readJSON(response)).Result;
  if (user?.FirstLogin === true || user?.PasswordExpired === true) {
    throw new HttpError(503, 'HiAgent 要求在学校网页处理首次登录或密码更新');
  }
  return typeof user?.FakeToken === 'string' && user.FakeToken && user.ID ? user : null;
}

export async function establishHiAgentLogin(jar, referer, {signal} = {}) {
  const existing = await readHiAgentLogin(jar, referer, signal);
  if (existing) return {user: existing};

  const redirectPath = new URL(market).pathname;
  const loginPage = hiagent + '/login?redirect_uri=' + encodeURIComponent(redirectPath);
  const page = await fetchSchool(jar, loginPage, {signal, headers: {Referer: referer}});
  await page.body?.cancel();
  if (!page.ok) throw new HttpError(503, `HiAgent 登录页无法打开（HTTP ${page.status}）`);

  const request = async (path, payload) => {
    const url = hiagent + path;
    const headers = {Accept: 'application/json', Referer: loginPage, ...await hiAgentHeaders(jar, url)};
    const response = await fetchSchool(jar, url, payload === undefined ? {signal, headers} : {
      signal, method: 'POST', headers: {...headers, Origin: hiagent, 'Content-Type': 'application/json'},
      body: JSON.stringify(payload)
    });
    if (!response.ok || !response.headers.get('content-type')?.includes('json')) {
      await response.body?.cancel();
      throw new HttpError(503, `HiAgent CAS 登录请求失败（${new URL(url).pathname}，HTTP ${response.status}）`);
    }
    return readJSON(response);
  };
  const platform = await request('/api/platform/config?returnEnvs=true&returnSetting=true');
  const tenant = platform.Result?.Env?.DEFAULT_TENANT;
  if (typeof tenant !== 'string' || !tenant) throw new HttpError(503, 'HiAgent 未提供默认登录租户');
  const providers = await request('/api/iam?Action=ListTenantIDP&Version=2024-12-25',
    {TenantName: tenant, Offset: 0, Limit: 4, Status: 1});
  const casProviders = Array.isArray(providers.Result?.List) ? providers.Result.List.filter(provider =>
    typeof provider?.IDPType === 'string' && provider.IDPType.toLowerCase() === 'cas' &&
    typeof provider.Id === 'string' && provider.Id) : [];
  if (casProviders.length !== 1) throw new HttpError(503, 'HiAgent 未提供唯一可用的学校 CAS 登录方式');

  const login = await request('/api/auth/login', {SSO: 'CAS', IdpID: casProviders[0].Id, RedirectUrl: redirectPath});
  const entry = trustedURL(login.redirect_uri ?? login.Result?.redirect_uri, hiagent);
  if (entry.origin !== school || !['/lyuapServer/login', '/authserver/login'].includes(entry.pathname) ||
      entry.searchParams.get('service') !== hiAgentCASCallback) {
    throw new HttpError(502, 'HiAgent 未返回预期的学校 CAS 回调地址');
  }
  const callback = await fetchSchool(jar, entry, {signal, follow: true, headers: {Referer: loginPage}});
  const landed = new URL(callback.url);
  if (callback.ok && landed.origin === school && landed.pathname === '/authserver/login' &&
      landed.searchParams.get('service') === hiAgentCASCallback) {
    return {login: {url: landed, html: await callback.text()}};
  }
  await callback.body?.cancel();
  if (!callback.ok || landed.origin !== hiagent) {
    throw new HttpError(503, 'aTrust 已通过，但学校未完成 HiAgent 的 CAS 回调');
  }
  const user = await readHiAgentLogin(jar, landed.href, signal);
  if (!user) throw new HttpError(503, 'HiAgent CAS 回调已返回，登录状态接口仍未确认会话');
  return {user};
}
