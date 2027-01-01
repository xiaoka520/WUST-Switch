import { randomBytes, randomUUID } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { otpCode, parseOTP } from './school-otp.js';
import { CredentialStore } from './private-store.js';
export { readPrivate, savePrivate } from './private-store.js';
import { join } from 'node:path';
import { parse } from 'parse5';
import { HttpError } from './protocol.js';
import { ajax, attributes, casForm, cookie, encryptCAS, establishHiAgentLogin, fetchSchool, hiagent, hiAgentHeaders, market, newJar, nodes,
  openHiAgent, postForm, readJSON, school, schoolLoginRejection, trust, trustContinuation, trustedURL } from './school-http.js';
import { assertPasskey, createPasskey } from './school-passkey.js';
import { prepareManualSlider, SchoolSliderRejected, schoolNeedsSlider, verifyManualSlider, verifySchoolSlider } from './school-slider.js';

const loginPath = '/authserver/login';
const reauthPath = '/authserver/reAuthCheck/reAuthLoginView.do';
const personal = school + '/personalInfo/personCenter/index.html';
const modelsURL = hiagent + '/api/aigw?Action=ListModelByPublic&Version=2023-08-01&Region=cn-north-1';
const modes = {'3': '短信验证码', '4': '企业微信验证码', '10': '安全令牌 OTP'};
const codeNames = {'3': 'reAuthDynamicCodeType', '4': 'reAuthWChatDynamicCodeType'};
const inferencePaths = new Set(['/api/aigw/v1/chat/completions', '/api/aigw/v1/responses', '/api/aigw/v1/embeddings', '/api/aigw/v1/rerank', '/api/aigw/v1/images/generations']);

function inferenceTimeout(seconds = 120) {
  const controller = new AbortController();
  let timer;
  const stop = () => clearTimeout(timer);
  const refresh = () => {
    stop();
    timer = setTimeout(() => controller.abort(new DOMException('HiAgent 推理超过等待时间', 'TimeoutError')), seconds * 1000).unref();
  };
  refresh();
  return {signal: controller.signal, refresh, stop};
}

async function* readInferenceStream(body, timeout) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      timeout.refresh();
      const text = decoder.decode(value, {stream: true});
      if (text) yield text;
    }
    const tail = decoder.decode();
    if (tail) yield tail;
  } finally {
    timeout.stop();
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function findJsonValue(script, key) {
  const found = script.match(new RegExp('"' + key + '"\\s*:\\s*("(?:[^"\\\\]|\\\\.)*"|true|false|[0-9]+)'))?.[1];
  if (!found) return undefined;
  try { return String(JSON.parse(found)); } catch { return undefined; }
}

function requireText(value, limit = 128) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) throw new HttpError(400, '请填写有效的输入');
  return value;
}

function casService(value) {
  const service = trustedURL(value);
  if (!(service.origin === trust && service.pathname === '/passport/v1/auth/cas') && service.origin !== hiagent) {
    throw new HttpError(502, '学校返回的 CAS 服务与 HiAgent 不对应');
  }
  return service;
}

export class SchoolSession {
  jar = newJar();
  status = 'stopped';
  #pending;
  #registration;
  #working;
  #workspace;
  #trustedSession = false;
  #renewal;
  #lastRenewal = 0;
  #credential;
  #identity;
  #controller;
  #cancelling = false;
  #layers = {cas: 'unknown', atrust: 'unknown', hiagent: 'unknown'};
  #lastError;
  #store;
  #recovery;
  #otp;
  #legacyExpected;

  #matches(left, right) {
    return Boolean(left?.hiagentUserID && left.hiagentUserID === right?.hiagentUserID &&
      (!left.account || !right.account || left.account === right.account) &&
      (!left.schoolUserID || !right.schoolUserID || left.schoolUserID === right.schoolUserID));
  }

  #active() {
    if (this.#controller?.signal.aborted) throw new HttpError(409, '认证任务已取消或超时，请重新开始');
    if (this.#registration && this.#registration.expires <= Date.now()) {
      this.#registration = undefined;
      throw new HttpError(400, '通行密钥登记任务已过期，请重新准备');
    }
  }

  #expire() {
    if (this.#pending && this.#pending.expires <= Date.now()) {
      this.#pending = undefined;
      if (['password', 'slider', 'verification', 'handoff'].includes(this.status)) {
        this.status = this.#trustedSession ? 'restoring' : this.#hasPasskey ? 'passkey' : 'stopped';
      }
    }
    if (this.#registration?.expires <= Date.now()) this.#registration = undefined;
  }

  #task() {
    this.#active();
    this.#expire();
    if (!this.#pending) throw new HttpError(400, '学校认证任务已过期或取消，请重新登录');
    return this.#pending;
  }

  async #fetch(jar, address, options = {}) {
    this.#active();
    return fetchSchool(jar, address, {...options, signal: this.#signal(options.signal)});
  }

  #signal(signal) {
    const current = this.#controller?.signal;
    return current && signal ? AbortSignal.any([current, signal]) : current ?? signal;
  }

  async #post(jar, address, fields, options = {}) {
    this.#active();
    if (this.#pending?.jar === jar) this.#task();
    return postForm(jar, address, fields, {...options, signal: this.#signal(options.signal)});
  }

  #failure(error, layer) {
    if (this.#controller?.signal.aborted && this.#controller.signal.reason?.name !== 'TimeoutError') return;
    layer = error.authLayer ?? layer;
    this.#layers[layer] = error.authRequired ? 'required' : 'error';
    this.#lastError = {layer, kind: error.authRequired ? 'interaction_required' : 'service_error',
      message: this.#controller?.signal.reason?.name === 'TimeoutError' ? '认证处理超时，请稍后重试' :
        error instanceof HttpError ? error.message : '暂时无法连接认证服务', at: Date.now()};
  }

  get #hasPasskey() {
    return Boolean(this.#credential?.binding && this.#credential?.privateKey &&
      this.#matches(this.#identity, this.#credential.identity ?? this.#legacyExpected));
  }

  constructor(directory, label) {
    this.label = label;
    this.#store = new CredentialStore(directory);
    this.cookieFile = join(directory, 'school-session.json');
    this.passkeyFile = join(directory, 'school-passkey.json');
    this.otpFile = join(directory, 'school-otp.json');
    this.ready = this.#restore();
  }

  async #restore() {
    const saved = await this.#store.read(this.cookieFile);
    if (saved && !saved.signedOut) {
      this.jar = newJar(saved.cookies);
      this.#trustedSession = true;
      this.#workspace = saved.workspace;
      this.#identity = saved.identity;
      if (!this.#identity && /^personal-[A-Za-z0-9_-]{5,100}$/.test(saved.workspace ?? '')) {
        this.#identity = {hiagentUserID: saved.workspace.slice('personal-'.length)};
        this.#legacyExpected = this.#identity;
      }
      this.status = 'restoring';
    }
    this.#credential = await this.#store.read(this.passkeyFile);
    this.#otp = await this.#store.read(this.otpFile);
    this.#identity ??= saved?.identity ?? this.#credential?.identity;
    if (!this.#credential?.identity && this.#identity?.hiagentUserID && saved?.workspace === 'personal-' + this.#identity.hiagentUserID) {
      this.#legacyExpected = this.#identity;
    }
    if (!saved?.signedOut && this.#hasPasskey) this.status = 'restoring';
  }

  async publicState() {
    await this.ready;
    this.#expire();
    return {workspace: process.env.WS_WORKSPACE_ID || this.#workspace, renewedAt:this.renewedAt,
      nextCheck:this.status === 'stopped' ? undefined : this.nextCheck, renewalError:this.renewalError,
      state: this.status, identity: this.#identity, layers: {...this.#layers}, lastError: this.#lastError,
      authPending: Boolean(this.#pending || this.#registration || this.#working || this.#renewal),
      otpConfigured: this.#matches(this.#identity, this.#otp?.identity), passkeyRegistered: this.#hasPasskey,
      passkeyNeedsRegistration: Boolean(this.#credential && !this.#hasPasskey),
      passkeyBindingPending: Boolean(this.#hasPasskey && !this.#credential.identity),
      slider: this.#pending?.slider?.display,
      verification: this.#pending?.reauth && this.#publicMFA(this.#pending.reauth)};
  }

  #publicMFA(mfa) {
    return {methods: mfa.methods.map(id => ({id, name: modes[id]})), selected: mfa.method};
  }

  async #exclusive(work) {
    await this.ready;
    if (this.#renewal) await this.#renewal;
    if (this.#working || this.#cancelling) throw new HttpError(409, '学校认证正在处理，请稍后重试');
    this.#expire();
    const previousJar = this.jar;
    const previousLayers = {...this.#layers};
    const previousError = this.#lastError;
    const wasReady = this.status === 'ready';
    this.#controller = new AbortController();
    const timer = setTimeout(() => this.#controller?.abort(new DOMException('认证处理超时', 'TimeoutError')), 120_000);
    timer.unref();
    const operation = Promise.resolve().then(work);
    this.#working = operation;
    try { return await operation; }
    catch (error) {
      this.#active();
      throw error;
    }
    finally {
      clearTimeout(timer);
      this.#working = undefined;
      this.#controller = undefined;
      // A candidate sign-in uses its own jar. Its intermediate CAS/MFA state
      // must not downgrade the active account or interrupt inference requests.
      if (wasReady && this.jar === previousJar) {
        this.#layers = previousLayers;
        this.#lastError = previousError;
      }
    }
  }

  async cancelLogin() {
    await this.ready;
    if (this.#cancelling) throw new HttpError(409, '正在取消学校认证，请稍后重试');
    this.#cancelling = true;
    try {
      this.#controller?.abort();
      await Promise.allSettled([this.#working, this.#renewal]);
      this.#pending = undefined;
      this.#recovery = undefined;
      this.#registration = undefined;
      if (this.status !== 'ready') this.status = this.#trustedSession ? 'restoring' : this.#hasPasskey ? 'passkey' : 'stopped';
      return {state: this.status};
    } finally { this.#cancelling = false; }
  }

  async logout({forgetPasskey = false} = {}) {
    await this.cancelLogin();
    return this.#exclusive(async () => {
      await this.#store.save(this.cookieFile, {signedOut: true, identity: this.#identity, workspace: this.#workspace});
      if (forgetPasskey) {
        await unlink(this.passkeyFile).catch(error => { if (error.code !== 'ENOENT') throw error; });
        this.#credential = undefined;
        await unlink(this.otpFile).catch(error => { if (error.code !== 'ENOENT') throw error; });
        this.#otp = undefined;
      }
      this.jar = newJar();
      this.#trustedSession = false;
      this.#workspace = undefined;
      this.#layers = {cas: 'signed_out', atrust: 'signed_out', hiagent: 'signed_out'};
      this.#lastError = undefined;
      this.status = 'stopped';
      return {state: this.status};
    });
  }

  async #cas(jar) {
    let landing = await this.#fetch(jar, market, {follow: true});
    if (!landing.ok) {
      await landing.body?.cancel();
      const error = new HttpError(503, '认证入口暂不可用（HTTP ' + landing.status + '）');
      error.authLayer = new URL(landing.url).origin === hiagent ? 'hiagent' : new URL(landing.url).origin === trust ? 'atrust' : 'cas';
      throw error;
    }
    let url = new URL(landing.url);
    const continuation = trustContinuation(url);
    if (url.origin === trust) {
      this.#layers.atrust = 'checking';
      await landing.body?.cancel();
      const config = await this.#fetch(jar, trust + '/passport/v1/public/authConfig?clientType=SDPBrowserClient&platform=Mac&lang=zh-CN&mod=1&needTicket=1',
        {headers: ajax(url)});
      const data = (await readJSON(config)).data;
      if (continuation && Number(data?.isLogin) === 1) {
        const app = await openHiAgent(jar, {continuation, referer: url, signal: this.#controller?.signal});
        await app.body?.cancel();
        const url = new URL(app.url);
        this.#layers.atrust = 'authenticated';
        return {jar, url, hiAgentLanding: url};
      }
      const candidates = [...(Array.isArray(data?.firstAuth) ? data.firstAuth : []),
        ...(Array.isArray(data?.authServerInfoList) ? data.authServerInfoList.map(item => item.loginUrl) : [])];
      let cas;
      for (const item of candidates) {
        if (typeof item !== 'string' || !item.includes('/casLogin?')) continue;
        const candidate = trustedURL(item, trust);
        if (candidate.origin === trust && candidate.pathname === '/passport/v1/public/casLogin') { cas = candidate; break; }
      }
      if (!cas) {
        const error = new HttpError(503, '学校 aTrust 未提供 CAS 登录入口，请检查访问授权');
        error.authLayer = 'atrust';
        throw error;
      }
      landing = await this.#fetch(jar, cas, {follow: true, headers: {Referer: url.href}});
      url = new URL(landing.url);
      if (!landing.ok) {
        await landing.body?.cancel();
        const error = new HttpError(503, 'CAS 回调服务暂不可用（HTTP ' + landing.status + '）');
        error.authLayer = url.origin === trust ? 'atrust' : url.origin === hiagent ? 'hiagent' : 'cas';
        throw error;
      }
    }
    if (url.origin === school && url.pathname === loginPath) {
      await this.#prepareCASPage(jar, url);
      return {jar, url, continuation, html: await landing.text()};
    }
    if (landing.ok && (url.origin === hiagent || url.origin === trust) && this.#layers.atrust === 'checking') this.#layers.cas = 'authenticated';
    const hiAgentLanding = landing.ok && url.origin === hiagent ? url : undefined;
    const returnedFromCAS = landing.ok && url.origin === trust && url.pathname === '/portal/shortcut.html' &&
      ['nextService', 'data', 'err_info'].some(field => url.searchParams.has(field));
    const handoff = returnedFromCAS ? {referer: url, expires: Date.now() + 120_000} : undefined;
    await landing.body?.cancel();
    return {jar, url, continuation, hiAgentLanding, handoff};
  }

  async #prepareCASPage(jar, url) {
    casService(url.searchParams.get('service'));
    const fingerprint = await cookie(jar, school + '/authserver/bfp/info', 'MULTIFACTOR_BROWSER_FINGERPRINT');
    if (!fingerprint) {
      const bfp = await this.#fetch(jar, school + '/authserver/bfp/info?bfp=' + randomBytes(16).toString('hex'),
        {headers: ajax(url)});
      await bfp.body?.cancel();
    }
    this.#layers.cas = 'required';
  }

  async #mfa(pending, html, url) {
    this.#active();
    pending.expires = Date.now() + 300_000;
    this.#layers.cas = 'verification';
    const doc = parse(html);
    const elements = Array.from(nodes(doc));
    const script = elements.filter(item => item.tagName === 'script').flatMap(item => item.childNodes ?? [])
      .map(item => item.value ?? '').find(value => value.includes('reAuthParams')) ?? '';
    const user = findJsonValue(script, 'reAuthUserId');
    const service = casService(findJsonValue(script, 'service') ?? url.searchParams.get('service'));
    if (service.href !== casService(pending.url.searchParams.get('service')).href) {
      throw new HttpError(502, '二次验证返回了不同的 CAS 服务');
    }
    const method = findJsonValue(script, 'reAuthType');
    const methods = [...new Set([method, ...elements.map(attributes).map(item =>
      item['data-type'] ?? (item.class?.includes('reauth-tab-more-item') && item.id))])].filter(id => Object.hasOwn(modes, id));
    if (!user || !methods.length) throw new HttpError(502, '学校要求目前无法处理的二次验证');
    const mfa = {user, service, url, method, methods,
      multifactor: findJsonValue(script, 'isMultifactor') ?? url.searchParams.get('isMultifactor') ?? 'false'};
    pending.reauth = mfa;
    this.#pending = pending;
    if (this.status !== 'ready') this.status = 'verification';
    if (methods.includes('10') && this.#matches(pending.expected, this.#otp?.identity)) return this.#automaticOTP(pending);
    return {state: 'verification', verification: this.#publicMFA(mfa)};
  }

  async #land(pending, response) {
    this.#active();
    const url = new URL(response.url);
    if (url.origin === school && url.pathname === reauthPath) return this.#mfa(pending, await response.text(), url);
    if (url.origin === school && url.pathname === loginPath) {
      const outcome = schoolLoginRejection(await response.text());
      this.#pending = undefined;
      if (this.status !== 'ready') this.status = 'stopped';
      if (process.env.WS_AUTH_TRACE === '1') {
        console.info('[school-auth] ' + JSON.stringify({event: 'cas-form-returned', status: response.status, outcome}));
      }
      const action = {
        locked: [403, '学校提示账号已锁定或停用，请在统一认证门户处理'],
        passwordExpired: [403, '学校提示密码已过期，请在统一认证门户更新'],
        verification: [400, '学校返回了验证码错误或要求重新验证'],
        multifactor: [503, '学校要求二次验证，但返回的页面未提供可识别的验证跳转'],
        expired: [400, '学校登录表单或会话已过期，请重新登录'],
        credentials: [401, '学校明确返回账号或密码错误']
      }[outcome] ?? [502, 'CAS 返回了登录表单，学校没有给出可识别的失败原因'];
      this.#layers.cas = 'required';
      const error = new HttpError(...action);
      error.authRequired = true;
      throw error;
    }
    await response.body?.cancel();
    if (!response.ok || url.origin === school) throw new HttpError(503, '学校登录回调未完成（HTTP ' + response.status + '）');
    if (url.origin === hiagent) pending.hiAgentLanding = url;
    this.#layers.cas = 'authenticated';
    // CAS accepted the sign-in. Keep the candidate jar temporarily for a handoff retry.
    pending.expires = Date.now() + 120_000;
    pending.handoff = {referer: url, expires: pending.expires};
    if (pending.automatic) this.#recovery = pending;
    else this.#pending = pending;
    if (this.status !== 'ready') this.status = 'handoff';
    return this.#activate(pending);
  }

  async #activate(pending, method) {
    this.#active();
    let layer = 'atrust';
    try {
      if (!pending.hiAgentLanding) {
        const landing = await openHiAgent(pending.jar, {continuation: pending.continuation,
          referer: pending.handoff?.referer, handoff: pending.handoff, signal: this.#controller?.signal});
        pending.hiAgentLanding = new URL(landing.url);
        await landing.body?.cancel();
      }
      this.#layers.atrust = 'authenticated';
      layer = 'hiagent';
      const referer = pending.hiAgentLanding.href;
      const {user, login} = await establishHiAgentLogin(pending.jar, referer, {signal: this.#controller?.signal});
      if (login) {
        layer = 'cas';
        this.#layers.hiagent = 'required';
        const next = {jar: pending.jar, ...login, automatic: pending.automatic, expected: pending.expected,
          expires: Date.now() + 300_000};
        if (this.#recovery === pending) this.#recovery = undefined;
        if (method === 'password' || (pending.form && casService(pending.url.searchParams.get('service')).href !==
            casService(next.url.searchParams.get('service')).href)) {
          await this.#prepareCASPage(next.jar, next.url);
          return this.#preparePassword(next);
        }
        if (this.#hasPasskey && !pending.passkeyID && (method === 'passkey' || pending.automatic)) {
          await this.#prepareCASPage(next.jar, next.url);
          return this.#loginWithPasskey(next, method === 'passkey');
        }
        const error = new HttpError(503, 'HiAgent 仍需要学校认证，请重新登录');
        error.authRequired = true;
        throw error;
      }
      const identity = {account: pending.account ?? pending.expected?.account, hiagentUserID: String(user.ID),
        schoolUserID: pending.expected?.schoolUserID};
      if (pending.expected && !this.#matches(pending.expected, identity)) {
        const error = new HttpError(409, '续期返回了不同的 HiAgent 账号，请重新登录并登记通行密钥');
        error.authRequired = true;
        throw error;
      }
      this.#layers.hiagent = 'authenticated';
      const probe = await this.#hiagent(pending.jar, modelsURL,
        {Filter: {Types: ['text-generation'], IsPublished: true}, ListOpt: {PageNumber: 1, PageSize: 1}}, {referer, signal: this.#controller?.signal});
      if (!probe.ok || !probe.headers.get('content-type')?.includes('json')) {
        await probe.body?.cancel();
        throw new HttpError(503, 'HiAgent 登录已确认，但模型接口拒绝请求（HTTP ' + probe.status + '）');
      }
      const models = await readJSON(probe);
      if ((models.Result?.Items !== null && !Array.isArray(models.Result?.Items)) ||
          models.ResponseMetadata?.Error || models.Result?.BaseResp?.StatusCode) {
        throw new HttpError(503, 'HiAgent 登录已确认，但模型接口未返回模型结果');
      }
      const workspace = typeof user.ID === 'string' && /^[A-Za-z0-9_-]{5,100}$/.test(user.ID) ? 'personal-' + user.ID : undefined;
      if (pending.passkeyID && this.#credential?.id === pending.passkeyID && !this.#credential.identity) {
        // Older versions persisted the confirmed HiAgent ID in workspace. Bind a
        // legacy key only after its assertion returns that exact business identity.
        const record = {...this.#credential, identity: {...identity, schoolUserID: this.#credential.binding.userID}};
        this.#active();
        await this.#store.save(this.passkeyFile, record);
        this.#credential = record;
        identity.schoolUserID = record.binding.userID;
        this.#legacyExpected = undefined;
      } else await this.#bindLegacyPasskey(pending.jar, identity);
      this.#active();
      await this.#store.save(this.cookieFile, {cookies: pending.jar.serializeSync(), workspace, identity});
      // Identity is persisted before dropping old credentials. An interrupted cleanup
      // remains safe because restore and every assertion check the same binding.
      if (!this.#matches(identity, this.#identity)) this.renewedAt = this.renewalError = undefined;
      this.#identity = identity;
      if (this.#credential?.identity && !this.#matches(identity, this.#credential.identity)) {
        this.#credential = undefined;
        await unlink(this.passkeyFile).catch(error => { if (error.code !== 'ENOENT') throw error; });
      }
      if (this.#otp && !this.#matches(identity, this.#otp.identity)) {
        this.#otp = undefined;
        await unlink(this.otpFile).catch(error => { if (error.code !== 'ENOENT') throw error; });
      }
      this.jar = pending.jar;
      this.#trustedSession = true;
      this.#workspace = workspace;
      this.#pending = undefined;
      this.#recovery = undefined;
      this.#registration = undefined;
      this.#layers.hiagent = 'authenticated';
      this.#lastError = undefined;
      this.status = 'ready';
      return {state: this.status};
    } catch (error) { this.#failure(error, layer); throw error; }
  }

  async #bindLegacyPasskey(jar, identity) {
    const record = this.#credential;
    if (!record?.binding || record.identity || !record.privateKey) return;
    try {
      const page = await this.#fetch(jar, personal, {follow: true});
      await page.body?.cancel();
      if (!page.ok || new URL(page.url).pathname !== '/personalInfo/personCenter/index.html') return;
      await this.#personalOK('/common/getUserConf', {jar});
      for (let pageNumber = 1; pageNumber <= 20; pageNumber++) {
        const rows = await this.#personalOK('/accountSecurity/queryAllDevices', {jar, fields: {pageNumber, pageSize: 10}});
        if (!Array.isArray(rows)) return;
        const matches = rows.filter(row => String(row.id) === record.binding.deviceID);
        if (matches.length === 1 && String(matches[0].userId) === record.binding.userID) {
          identity.schoolUserID = record.binding.userID;
          this.#active();
          const bound = {...record, identity: {...identity}};
          await this.#store.save(this.passkeyFile, bound);
          this.#credential = bound;
          this.#legacyExpected = undefined;
          return;
        }
        if (rows.length < 10) return;
      }
    } catch { this.#active(); }
  }

  async startLogin() {
    return this.#exclusive(async () => {
      if (this.#pending?.handoff?.expires > Date.now()) return this.#activate(this.#pending, 'password');
      if (this.#pending?.expires > Date.now() && this.#pending.slider) {
        return {state: 'slider', slider: this.#pending.slider.display};
      }
      // Try a separate jar so a failed sign-in cannot replace a working session.
      this.#pending = undefined;
      const pending = await this.#cas(newJar());
      if (pending.hiAgentLanding || pending.handoff) return this.#activate(pending, 'password');
      return this.#preparePassword(pending);
    });
  }

  #preparePassword(pending) {
    const {url, html} = pending;
    if (url.origin !== school || url.pathname !== loginPath) throw new HttpError(502, '学校未返回统一认证表单');
    this.#pending = {...pending, form: casForm(html, url, 'password'), expires: Date.now() + 300_000};
    if (this.status !== 'ready') this.status = 'password';
    return {state: 'password'};
  }

  async password(input, signal) {
    return this.#exclusive(async () => {
      const pending = this.#task();
      if (!pending?.form || pending.expires < Date.now()) {
        throw new HttpError(400, '学校登录已失效，请重新准备');
      }
      const username = requireText(input?.username).trim();
      pending.account = username;
      const password = requireText(input?.password, 4096);
      const body = {...pending.form.fields, username, password: encryptCAS(password, pending.form.salt), captcha: ''};
      signal = this.#signal(signal);
      if (await schoolNeedsSlider(pending.jar, pending.url, username, signal)) {
        try { await verifySchoolSlider(pending.jar, pending.url, this.#signal(signal)); }
        catch (error) {
          if (!(error instanceof SchoolSliderRejected)) throw error;
          const result = await this.#showSlider(pending, signal);
          // Retain the encrypted CAS form in memory only, until this login is completed or expires.
          pending.submission = body;
          setTimeout(() => {
            delete pending.submission;
            delete pending.slider;
            this.#expire();
          }, Math.max(0, pending.expires - Date.now())).unref();
          return result;
        }
      }
      return this.#submitPassword(pending, body, signal);
    });
  }

  async #showSlider(pending, signal) {
    const challenge = await prepareManualSlider(pending.jar, pending.url, this.#signal(signal));
    pending.slider = {secret: challenge.secret, display: {...challenge.display, id: randomUUID()}};
    if (this.status !== 'ready') this.status = 'slider';
    return {state: 'slider', slider: pending.slider.display};
  }

  #sliderPending() {
    const pending = this.#task();
    if (!pending?.submission || pending.expires < Date.now()) {
      throw new HttpError(400, '学校登录已过期，请重新登录');
    }
    return pending;
  }

  async refreshSlider(_input, signal) {
    return this.#exclusive(async () => this.#showSlider(this.#sliderPending(), signal));
  }

  async submitSlider(input, signal) {
    return this.#exclusive(async () => {
      const pending = this.#sliderPending();
      const slider = pending.slider;
      if (!slider || input?.id !== slider.display.id) throw new HttpError(400, '验证码已更新，请使用新滑块');
      const verified = await verifyManualSlider(pending.jar, pending.url, slider.secret, input, this.#signal(signal));
      if (!verified) return {...await this.#showSlider(pending, signal), retry: true};
      const body = pending.submission;
      delete pending.slider;
      delete pending.submission;
      return this.#submitPassword(pending, body, signal);
    });
  }

  async #submitPassword(pending, body, signal) {
    return this.#land(pending, await this.#post(pending.jar, pending.url, body, {follow: true, signal}));
  }

  async #mfaMethod(pending, method) {
    const mfa = pending?.reauth;
    if (!mfa?.methods.includes(method)) throw new HttpError(400, '学校未提供该验证选项');
    if (mfa.method !== method) {
      const switched = await this.#post(pending.jar, school + '/authserver/reAuthCheck/changeReAuthType.do',
        {isMultifactor: mfa.multifactor, reAuthType: method, service: mfa.service.href}, {referer: mfa.url, xhr: true});
      if (String((await readJSON(switched)).code) !== '1') throw new HttpError(400, '学校未切换二次验证方式');
      mfa.method = method;
    }
    return mfa;
  }

  async sendCode({method} = {}) {
    return this.#exclusive(async () => {
      const pending = this.#task();
      const mfa = await this.#mfaMethod(pending, method);
      if (!codeNames[method]) return {state: 'verification', verification: this.#publicMFA(mfa)};
      const response = await this.#post(pending.jar, school + '/authserver/dynamicCode/getDynamicCodeByReauth.do',
        {userName: mfa.user, authCodeTypeName: codeNames[method]}, {referer: mfa.url, xhr: true});
      const result = await readJSON(response);
      if (!['success', 'wechat_success', 'other_success', 'code_time_fail'].includes(result.res)) throw new HttpError(400, '学校未发送验证码');
      return {state: 'verification', retryAfter: result.codeTime, verification: this.#publicMFA(mfa)};
    });
  }

  async #submitCode(pending, method, code) {
    const mfa = await this.#mfaMethod(pending, method);
    const result = await this.#post(pending.jar, school + '/authserver/reAuthCheck/reAuthSubmit.do', {
      service: mfa.service.href, reAuthType: method, isMultifactor: mfa.multifactor, password: '', uuid: '', answer1: '', answer2: '',
      dynamicCode: method === '10' ? '' : code, otpCode: method === '10' ? code : ''
    }, {referer: mfa.url, xhr: true});
    const answer = (await readJSON(result)).code;
    if (answer === 'reAuth_failed') return false;
    if (answer === 'reAuth_unauthorized') {
      this.#pending = undefined;
      if (this.status !== 'ready') this.status = 'interaction_required';
      this.#layers.cas = 'required';
      this.#lastError = {layer: 'cas', kind: 'interaction_required', message: '学校二次验证已过期，请重新登录', at: Date.now()};
      throw new HttpError(400, '学校二次验证已过期，请重新登录');
    }
    if (typeof answer !== 'string' || !answer.trim()) throw new HttpError(502, '学校未返回有效的二次验证结果');
    return true;
  }

  async #continueCode(pending) {
    const url = new URL(loginPath, school);
    url.searchParams.set('service', pending.reauth.service.href);
    return this.#land(pending, await this.#fetch(pending.jar, url, {follow: true}));
  }

  async #automaticOTP(pending) {
    // The passkey remains the primary credential. OTP only completes an offered
    // second factor for that same bound identity, at most once per challenge.
    if (pending.otpAttempted) return {state: 'verification', verification: this.#publicMFA(pending.reauth)};
    pending.otpAttempted = true;
    const secret = this.#otp;
    const now = Date.now();
    for (const offset of [0, -1, 1]) {
      this.#task();
      if (await this.#submitCode(pending, '10', otpCode(secret, now + offset * secret.period * 1000))) {
        return this.#continueCode(pending);
      }
    }
    this.#lastError = {layer: 'cas', kind: 'interaction_required', message: '自动 OTP 验证未通过，请手动完成二次验证', at: Date.now()};
    return {state: 'verification', verification: this.#publicMFA(pending.reauth)};
  }

  async verifyCode({method, code} = {}) {
    return this.#exclusive(async () => {
      if (typeof code !== 'string' || !/^\d{4,12}$/.test(code)) throw new HttpError(400, '请输入学校验证码');
      const pending = this.#task();
      if (!await this.#submitCode(pending, method, code)) throw new HttpError(400, '学校未接受验证码');
      return this.#continueCode(pending);
    });
  }

  async importOTP({secret, code} = {}) {
    await this.#ensure();
    return this.#exclusive(async () => {
      if (typeof code !== 'string' || !/^\d{6}$/.test(code)) throw new HttpError(400, '请输入验证器中的六位 OTP');
      const parsed = parseOTP(secret);
      const now = Date.now();
      if (![0, -1, 1].some(offset => otpCode(parsed, now + offset * parsed.period * 1000) === code)) {
        throw new HttpError(400, 'OTP 与密钥不一致，请核对验证器和时间');
      }
      const page = await this.#fetch(this.jar, personal, {follow: true});
      await page.body?.cancel();
      if (!page.ok || new URL(page.url).pathname !== '/personalInfo/personCenter/index.html') throw new HttpError(503, '学校个人中心需要重新认证');
      await this.#personalOK('/common/getUserConf');
      await this.#personalOK('/common/recheckUserInfo', {fields: {reauthType: 'otp', captcha: code}});
      const record = {...parsed, identity: {...this.#identity}};
      this.#active();
      await this.#store.save(this.otpFile, record);
      this.#otp = record;
      return {configured: true};
    });
  }

  async forgetOTP() {
    return this.#exclusive(async () => {
      await unlink(this.otpFile).catch(error => { if (error.code !== 'ENOENT') throw error; });
      this.#otp = undefined;
      return {configured: false};
    });
  }

  async #hiagent(jar, url, payload, {signal, stream = false, referer = market, timeoutSignal, modelKey} = {}) {
    try {
      return await fetchSchool(jar, url, {method: 'POST', signal, timeoutSignal,
        headers: {'Content-Type': 'application/json', Origin: hiagent, Referer: referer,
          Accept: stream ? 'text/event-stream' : 'application/json', ...await hiAgentHeaders(jar, url),
          ...(modelKey ? {Authorization: `Bearer ${modelKey}`} : {})},
        body: JSON.stringify(payload)});
    } catch (error) {
      if (!signal?.aborted) this.#failure(error, 'hiagent');
      throw error;
    }
  }

  async #ensure() {
    await this.ready;
    if (this.status === 'ready') return;
    if (['restoring', 'passkey', 'unavailable', 'interaction_required', 'handoff'].includes(this.status)) await this.renew();
    if (this.status !== 'ready') throw new HttpError(503, this.#lastError?.message ?? '请先在网关面板登录学校');
  }

  async request(path, payload, {signal, stream, retryOnRenewal, modelKey, workspace} = {}) {
    await this.#ensure();
    const url = trustedURL(path, hiagent);
    if (url.origin !== hiagent || !url.pathname.startsWith('/api/')) throw new HttpError(400, 'HiAgent 地址错误');
    if (modelKey && (!inferencePaths.has(url.pathname) || url.search || !workspace)) {
      throw new HttpError(400, '模型密钥只能用于当前空间的推理接口');
    }
    if (signal && modelKey) signal.wsUpstream = true;
    const timeout = stream || modelKey ? inferenceTimeout(this.settings?.timeout) : undefined;
    const options = {signal, stream, timeoutSignal: timeout?.signal, modelKey, workspace};
    let readingStream = false;
    try {
      const response = await this.#requestHiAgent(url, payload, options, retryOnRenewal);
      if (stream && response.headers.get('content-type')?.includes('text/event-stream') && response.body) {
        timeout.refresh();
        readingStream = true;
        return readInferenceStream(response.body, timeout);
      }
      return await readJSON(response);
    } finally {
      if (!readingStream) timeout?.stop();
    }
  }

  async #requestHiAgent(url, payload, options, retryOnRenewal) {
    const send = async () => {
      const jar = this.jar;
      if (options.workspace && (await this.workspace() !== options.workspace || jar !== this.jar)) {
        throw new HttpError(409, '工作空间已改变，请重新请求');
      }
      return this.#hiagent(jar, url, payload, options);
    };
    let response = await send();
    if ([301, 302, 303, 307, 308].includes(response.status) ||
        (!options.modelKey && [401, 403].includes(response.status)) ||
        (response.status < 500 && response.status !== 429 && response.headers.get('content-type')?.includes('text/html'))) {
      await response.body?.cancel();
      this.#layers.hiagent = 'required';
      this.status = 'restoring';
      const renewed = await this.renew();
      if (!renewed || !retryOnRenewal) throw new HttpError(503, this.#lastError?.message ?? '会话已续期，请重试当前请求');
      response = await send();
    }
    if (options.modelKey && ([400, 413, 422, 429].includes(response.status) ||
        (response.status === 404 && url.pathname.endsWith('/responses')) ||
        (response.status === 500 && url.pathname.endsWith('/embeddings')))) {
      throw await inferenceError(response);
    }
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 504) {
        const error = new HttpError(504, 'HiAgent 上游网关超时（HTTP 504）');
        error.upstreamTimeout = true;
        throw error;
      }
      if (options.modelKey && [401, 403].includes(response.status)) {
        throw new HttpError(502, 'HiAgent 拒绝模型密钥，请检查当前空间的模型授权');
      }
      const error = new HttpError(response.status === 429 ? 429 : 502, 'HiAgent 拒绝模型请求（HTTP ' + response.status + '）');
      this.#failure(error, 'hiagent');
      throw error;
    }
    this.#layers.hiagent = 'authenticated';
    if (this.#lastError?.layer === 'hiagent') this.#lastError = undefined;
    return response;
  }

  async renew() {
    await this.ready;
    if (this.#renewal) return this.#renewal;
    this.#expire();
    if ((!this.#trustedSession && !this.#hasPasskey) || this.status === 'stopped' ||
        this.#working || this.#cancelling || this.#pending || Date.now() - this.#lastRenewal < 30_000) return false;
    this.#lastRenewal = Date.now();
    this.#controller = new AbortController();
    const timer = setTimeout(() => this.#controller?.abort(new DOMException('认证处理超时', 'TimeoutError')), 120_000);
    timer.unref();
    this.#renewal = (async () => {
      const layer = 'cas';
      try {
        if (this.#recovery?.expires > Date.now()) return (await this.#activate(this.#recovery)).state === 'ready';
        this.#recovery = undefined;
        const pending = await this.#cas(newJar(this.jar.serializeSync()));
        pending.automatic = true;
        pending.expected = this.#identity;
        pending.expires = Date.now() + 300_000;
        if (pending.hiAgentLanding || pending.handoff) return (await this.#activate(pending)).state === 'ready';
        // A reusable school session is tried first. When fresh authentication is
        // required, the bound passkey is the first unattended credential.
        if (this.#hasPasskey) return (await this.#loginWithPasskey(pending, false)).state === 'ready';
        this.#layers.cas = 'required';
        this.#lastError = {layer, kind: 'interaction_required', message: '学校会话已过期，请登录并登记本账号通行密钥', at: Date.now()};
      } catch (error) {
        // #activate has already attributed aTrust and HiAgent failures.
        if (!this.#lastError || this.#lastError.at < this.#lastRenewal) this.#failure(error, layer);
      }
      this.#expire();
      if (!this.#pending) this.status = this.#lastError?.kind === 'interaction_required' ? 'interaction_required' : 'unavailable';
      return false;
    })().then(ok => {
      if (ok) this.renewedAt = Date.now();
      else this.renewalError = this.#lastError ?? {at:Date.now(),message:'需要继续验证'};
      return ok;
    }).finally(() => { clearTimeout(timer); this.#renewal = undefined; this.#controller = undefined; });
    return this.#renewal;
  }

  async workspace() {
    await this.#ensure();
    if (process.env.WS_WORKSPACE_ID) return process.env.WS_WORKSPACE_ID;
    if (this.#workspace) return this.#workspace;
    const url = hiagent + '/api/iam?Action=GetSelfInfo&Version=2024-12-25';
    const response = await this.#hiagent(this.jar, url, {});
    const result = (await readJSON(response)).Result;
    const user = result?.UserInfo ?? result?.User ?? result;
    const id = user?.UserID ?? user?.UserId ?? user?.ID;
    if (typeof id === 'string' && /^[A-Za-z0-9_-]{5,100}$/.test(id)) {
      this.#workspace = 'personal-' + id;
      return this.#workspace;
    }
    throw new HttpError(503, '未识别到 HiAgent 个人空间。可用 WS_WORKSPACE_ID 指定空间。');
  }

  async #personal(path, {fields, get = false, jar = this.jar} = {}) {
    const url = new URL('/personalInfo' + path, school);
    if (get) url.searchParams.set('t', String(Math.floor(Date.now() / 1000)));
    const xsrf = await cookie(jar, url.href, 'XSRF-TOKEN');
    const referer = await cookie(jar, url.href, 'REFERERCE_TOKEN');
    const response = await this.#fetch(jar, url, {method: get ? 'GET' : 'POST',
      headers: {...ajax(personal), ...(xsrf ? {'X-XSRF-TOKEN': xsrf} : {}),
        ...(referer ? {refererToken: referer} : {}), ...(!get ? {Origin: school, 'Content-Type': 'application/json'} : {})},
      body: get ? undefined : JSON.stringify({...fields, n: String(Math.random())})});
    if (!response.ok) {
      await response.body?.cancel();
      throw new HttpError(502, '学校个人中心未接受请求');
    }
    return readJSON(response);
  }

  async #personalOK(path, options) {
    const data = await this.#personal(path, options);
    if (String(data.code) !== '0') throw new HttpError(400, '学校个人中心未接受通行密钥操作');
    return data.datas;
  }

  async preparePasskey() {
    await this.#ensure();
    return this.#exclusive(async () => {
      if (this.#hasPasskey) throw new HttpError(409, '此网关已登记学校通行密钥');
      if (this.#credential?.uncertain) throw new HttpError(409, '上次登记未返回结果，请先核对学校设备记录');
      const page = await this.#fetch(this.jar, personal, {follow: true});
      await page.body?.cancel();
      if (new URL(page.url).pathname !== '/personalInfo/personCenter/index.html') throw new HttpError(503, '学校个人中心需要重新认证');
      await this.#personalOK('/common/getUserConf');
      const necessity = await this.#personal('/common/isUserRecheckNecessary', {get: true});
      const code = String(necessity.code);
      if (code === '0') {
        this.#registration = {verified: true, methods: [], identity: this.#identity, expires: Date.now() + 300_000};
      } else if (code === '2106010002') {
        const approach = await this.#personalOK('/common/recheckApproach');
        const methods = (approach?.approachName ?? '').split(',').map(item => item.trim())
          .filter(item => ['phone', 'email', 'otp'].includes(item));
        if (!methods.length) throw new HttpError(400, '学校未提供短信、邮箱或 OTP 登记验证');
        this.#registration = {verified: false, methods, identity: this.#identity, expires: Date.now() + 300_000};
      } else throw new HttpError(502, '个人中心没有返回可识别的登记状态');
      return {label: this.label, methods: this.#registration.methods};
    });
  }

  async passkeyCode({method} = {}) {
    return this.#exclusive(async () => {
      if (!this.#registration || !this.#matches(this.#registration.identity, this.#identity) || !this.#registration.methods.includes(method) || !['phone', 'email'].includes(method)) {
        throw new HttpError(400, '学校未提供此验证码方式');
      }
      const sign = await this.#personalOK('/common/getSign', {fields: {type: method === 'phone' ? '1' : '2'}});
      await this.#personalOK(method === 'phone' ? '/common/sendReAuthPhoneDynamicCode' : '/common/sendReauthEmailCode',
        {fields: {sign}});
      return {sent: true};
    });
  }

  async enroll({method, code} = {}) {
    return this.#exclusive(async () => {
      const flow = this.#registration;
      if (flow && !this.#matches(flow.identity, this.#identity)) throw new HttpError(409, '登记账号已改变，请重新准备');
      const previous = this.#credential;
      if (!flow || this.#hasPasskey || previous?.uncertain) throw new HttpError(400, '请重新准备通行密钥登记');
      if (!flow.verified) {
        if (!flow.methods.includes(method) || typeof code !== 'string' || !/^\d{4,12}$/.test(code)) {
          throw new HttpError(400, '学校需要登记验证码');
        }
        await this.#personalOK('/common/recheckUserInfo', {fields: {reauthType: method, captcha: code}});
        flow.verified = true;
      }
      const start = (await this.#personalOK('/accountSecurity/startRegister'))?.request;
      if (!start?.requestId) throw new HttpError(502, '学校未提供通行密钥注册挑战');
      const {record, credential} = createPasskey(start.publicKeyCredentialCreationOptions);
      const pending = {...record, identity: this.#identity, uncertain: true};
      this.#active();
      await this.#store.save(this.passkeyFile, pending);
      this.#credential = pending;
      const result = await this.#personal('/accountSecurity/finishRegister', {fields: {
        deviceName: this.label, anonbiometricsd: null, response: JSON.stringify({requestId: start.requestId,
          sessionToken: start.sessionToken ?? null, credential})
      }});
      if (String(result.code) !== '0') {
        if (previous) await this.#store.save(this.passkeyFile, previous);
        else await unlink(this.passkeyFile);
        this.#credential = previous;
        throw new HttpError(400, '学校拒绝登记通行密钥');
      }
      const {result: userID, anonbiometricsd: deviceID} = result.datas ?? {};
      if (!userID || !deviceID) throw new HttpError(502, '学校没有返回完整登记结果，请在个人中心核对');
      const identity = {...this.#identity, schoolUserID: String(userID)};
      const saved = {...record, identity, binding: {userID: String(userID), deviceID: String(deviceID)}};
      await this.#store.save(this.passkeyFile, saved);
      this.#credential = saved;
      this.#legacyExpected = undefined;
      this.#identity = identity;
      await this.#store.save(this.cookieFile, {cookies: this.jar.serializeSync(), workspace: this.#workspace, identity});
      this.#registration = undefined;
      return {label: this.label, registered: true};
    });
  }

  async passkeyLogin() {
    return this.#exclusive(async () => {
      if (!this.#hasPasskey) throw new HttpError(400, '请先用学校账号登录并登记通行密钥');
      const pending = await this.#cas(newJar(this.jar.serializeSync()));
      pending.expected = this.#identity;
      pending.expires = Date.now() + 300_000;
      if (pending.hiAgentLanding || pending.handoff) return this.#activate(pending, 'passkey');
      return this.#loginWithPasskey(pending, true);
    });
  }

  async #loginWithPasskey(pending, userPresent) {
    const record = this.#credential;
    if (!this.#hasPasskey) throw new HttpError(409, '通行密钥未与当前账号绑定，请重新登记');
    pending.expected = record.identity ?? this.#legacyExpected;
    pending.passkeyID = record.id;
    if (pending.url.origin !== school || pending.url.pathname !== loginPath) throw new HttpError(502, '学校未返回通行密钥登录表单');
    const form = casForm(pending.html, pending.url, 'passkey');
    const response = await this.#fetch(pending.jar, school + '/authserver/startAssertion', {method: 'POST',
      headers: {...ajax(pending.url), 'Content-Type': 'application/json;charset=utf-8'},
      body: JSON.stringify({userId: record.binding.userID, id: record.binding.deviceID})});
    const challenge = (await readJSON(response)).result?.request;
    if (!challenge?.requestId) throw new HttpError(502, '学校未返回通行密钥挑战');
    let credential;
    try { credential = assertPasskey(challenge.publicKeyCredentialRequestOptions, record); }
    catch (error) { error.authRequired = true; throw error; }
    try {
      return await this.#land(pending, await this.#post(pending.jar, pending.url, {...form.fields, username: record.binding.userID,
        responseJson: JSON.stringify({requestId: challenge.requestId, sessionToken: challenge.sessionToken ?? null, credential})},
      {follow: true}));
    } catch (error) {
      if (error.authRequired && !userPresent) {
        error.message = '学校未接受静默通行密钥认证，请在面板手动登录。' + error.message;
      }
      throw error;
    }
  }
}

// Never forward free-form upstream errors. They may echo prompts, keys or account IDs.
export async function inferenceError(response) {
  const limited = response.status === 429;
  const retry = response.headers.get('retry-after');
  let detail = '';
  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      if ((size += chunk.length) > 16384) break;
      chunks.push(chunk);
    }
    const data = JSON.parse(Buffer.concat(chunks).toString());
    const error = data?.error ?? data;
    const info = [error?.code, error?.type, error?.message].filter(v => typeof v === 'string').join(' ');
    const rules = limited ? [
      [/quota|余额|配额|额度/i, '可用额度不足'], [/concurr|并发/i, '并发请求超限'],
      [/\btpm\b|tokens?[ _-]*per[ _-]*minute/i, '每分钟 Token 数超限'],
      [/\brpm\b|requests?[ _-]*per[ _-]*minute/i, '每分钟请求数超限']
    ] : [
      [/has not activated web search/i, '当前上游账号未开通联网搜索，请关闭 web_search 或改用客户端搜索工具'],
      [/audio input is not supported/i, '当前模型不支持音频输入，可改用 Doubao-Seed-2.1-lite'],
      [/input (?:slice )?type not support/i, '向量服务不接受该输入类型，请使用文本或文本数组'],
      [/does not support n > 1.*logprobs/i, '该模型不支持多候选或概率输出'],
      [/context_length|context window|上下文/i, '上下文超限'],
      [/response_format|json_schema/i, '请检查结构化输出设置'],
      [/thinking|reasoning_effort/i, '请检查思考设置'],
      [/tool_choice|tools|function.call/i, '请检查工具定义']
    ];
    detail = rules.find(([pattern]) => pattern.test(info))?.[1] ?? '';
  } catch { /* A non-JSON error still has a useful HTTP status. */ }
  if (response.status === 404 || response.status === 500) {
    if (detail) return new HttpError(400, detail);
    return new HttpError(502, 'HiAgent 拒绝模型请求（HTTP ' + response.status + '）');
  }
  const message = limited ? 'HiAgent 拒绝模型请求（HTTP 429）' : 'HiAgent 不接受此次推理参数';
  const error = new HttpError(response.status, message + (detail ? '，' + detail : ''));
  if (limited && retry && (/^\d{1,10}$/.test(retry) || new Date(retry).toUTCString() === retry && Number.isFinite(Date.parse(retry)))) {
    error.retryAfter = retry;
  }
  return error;
}
