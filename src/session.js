import { randomBytes, randomUUID } from 'node:crypto';
import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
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

export async function readPrivate(file) {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

export async function savePrivate(file, data) {
  const temporary = file + '.' + randomUUID();
  try {
    await writeFile(temporary, JSON.stringify(data), {mode: 0o600, flag: 'wx'});
    await rename(temporary, file);
  } finally { await unlink(temporary).catch(() => {}); }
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

  get #hasPasskey() { return Boolean(this.#credential?.binding && this.#credential?.privateKey); }

  constructor(directory, label) {
    this.label = label;
    this.cookieFile = join(directory, 'school-session.json');
    this.passkeyFile = join(directory, 'school-passkey.json');
    this.ready = this.#restore();
  }

  async #restore() {
    const saved = await readPrivate(this.cookieFile);
    if (saved) {
      this.jar = newJar(saved.cookies);
      this.#trustedSession = true;
      this.#workspace = saved.workspace;
      this.status = 'restoring';
    }
    this.#credential = await readPrivate(this.passkeyFile);
    if (this.#hasPasskey) this.status = 'restoring';
  }

  async publicState() {
    await this.ready;
    return {state: this.status, passkeyRegistered: this.#hasPasskey,
      passkeyNeedsRegistration: Boolean(this.#credential?.binding && !this.#hasPasskey),
      slider: this.#pending?.expires > Date.now() ? this.#pending.slider?.display : undefined,
      verification: this.#pending?.reauth && this.#publicMFA(this.#pending.reauth)};
  }

  #publicMFA(mfa) {
    return {methods: mfa.methods.map(id => ({id, name: modes[id]})), selected: mfa.method};
  }

  async #exclusive(work) {
    await this.ready;
    if (this.#renewal) await this.#renewal;
    if (this.#working) throw new HttpError(409, '学校认证正在处理，请稍后重试');
    const operation = work();
    this.#working = operation;
    try { return await operation; } finally { this.#working = undefined; }
  }

  async #cas(jar) {
    let landing = await fetchSchool(jar, market, {follow: true});
    let url = new URL(landing.url);
    const continuation = trustContinuation(url);
    if (url.origin === trust) {
      await landing.body?.cancel();
      const config = await fetchSchool(jar, trust + '/passport/v1/public/authConfig?clientType=SDPBrowserClient&platform=Mac&lang=zh-CN&mod=1&needTicket=1',
        {headers: ajax(url)});
      const data = (await readJSON(config)).data;
      if (continuation && Number(data?.isLogin) === 1) {
        const app = await openHiAgent(jar, {continuation, referer: url});
        await app.body?.cancel();
        const url = new URL(app.url);
        return {jar, url, verifiedLanding: url};
      }
      const candidates = [...(Array.isArray(data?.firstAuth) ? data.firstAuth : []),
        ...(Array.isArray(data?.authServerInfoList) ? data.authServerInfoList.map(item => item.loginUrl) : [])];
      let cas;
      for (const item of candidates) {
        if (typeof item !== 'string' || !item.includes('/casLogin?')) continue;
        const candidate = trustedURL(item, trust);
        if (candidate.origin === trust && candidate.pathname === '/passport/v1/public/casLogin') { cas = candidate; break; }
      }
      if (!cas) throw new HttpError(502, '学校 aTrust 未提供 CAS 登录入口');
      landing = await fetchSchool(jar, cas, {follow: true, headers: {Referer: url.href}});
      url = new URL(landing.url);
    }
    if (url.origin === school && url.pathname === loginPath) {
      casService(url.searchParams.get('service'));
      const fingerprint = await cookie(jar, school + '/authserver/bfp/info', 'MULTIFACTOR_BROWSER_FINGERPRINT');
      if (!fingerprint) {
        const bfp = await fetchSchool(jar, school + '/authserver/bfp/info?bfp=' + randomBytes(16).toString('hex'),
          {headers: ajax(url)});
        await bfp.body?.cancel();
      }
      return {jar, url, continuation, html: await landing.text()};
    }
    const verifiedLanding = landing.ok && url.origin === hiagent ? url : undefined;
    const returnedFromCAS = landing.ok && url.origin === trust && url.pathname === '/portal/shortcut.html' &&
      ['nextService', 'data', 'err_info'].some(field => url.searchParams.has(field));
    const handoff = returnedFromCAS ? {referer: url, expires: Date.now() + 120_000} : undefined;
    await landing.body?.cancel();
    return {jar, url, continuation, verifiedLanding, handoff};
  }

  async #mfa(pending, html, url) {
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
    this.status = 'verification';
    return {state: 'verification', verification: this.#publicMFA(mfa)};
  }

  async #land(pending, response) {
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
      throw new HttpError(...action);
    }
    await response.body?.cancel();
    if (!response.ok || url.origin === school) throw new HttpError(503, '学校登录回调未完成（HTTP ' + response.status + '）');
    if (url.origin === hiagent) pending.verifiedLanding = url;
    // CAS accepted the sign-in. Keep the candidate jar temporarily for a handoff retry.
    pending.handoff = {referer: url, expires: Date.now() + 120_000};
    this.#pending = pending;
    if (this.status !== 'ready') this.status = 'handoff';
    return this.#activate(pending);
  }

  async #activate(pending) {
    if (!pending.verifiedLanding) {
      const landing = await openHiAgent(pending.jar, {continuation: pending.continuation,
        referer: pending.handoff?.referer, handoff: pending.handoff});
      pending.verifiedLanding = new URL(landing.url);
      await landing.body?.cancel();
    }
    const referer = pending.verifiedLanding.href;
    const user = await establishHiAgentLogin(pending.jar, referer);
    const probe = await this.#hiagent(pending.jar, modelsURL,
      {Filter: {Types: ['text-generation'], IsPublished: true}, ListOpt: {PageNumber: 1, PageSize: 1}}, {referer});
    if (!probe.ok || !probe.headers.get('content-type')?.includes('json')) {
      await probe.body?.cancel();
      throw new HttpError(503, 'HiAgent 登录已确认，但模型接口拒绝请求（HTTP ' + probe.status + '）');
    }
    const models = await readJSON(probe);
    if ((models.Result?.Items !== null && !Array.isArray(models.Result?.Items)) ||
        models.ResponseMetadata?.Error || models.Result.BaseResp?.StatusCode) {
      throw new HttpError(503, 'HiAgent 登录已确认，但模型接口未返回模型结果');
    }
    const workspace = typeof user.ID === 'string' && /^[A-Za-z0-9_-]{5,100}$/.test(user.ID) ? 'personal-' + user.ID : undefined;
    await savePrivate(this.cookieFile, {cookies: pending.jar.serializeSync(), workspace});
    this.jar = pending.jar;
    this.#trustedSession = true;
    this.#workspace = workspace;
    this.#pending = undefined;
    this.#registration = undefined;
    this.status = 'ready';
    return {state: this.status};
  }

  async startLogin() {
    return this.#exclusive(async () => {
      if (this.#pending?.handoff?.expires > Date.now()) return this.#activate(this.#pending);
      if (this.#pending?.expires > Date.now() && this.#pending.slider) {
        return {state: 'slider', slider: this.#pending.slider.display};
      }
      // Try a separate jar so a failed sign-in cannot replace a working session.
      this.#pending = undefined;
      const pending = await this.#cas(newJar());
      if (pending.verifiedLanding || pending.handoff) return this.#activate(pending);
      if (pending.url.origin !== school || pending.url.pathname !== loginPath) {
        throw new HttpError(502, '学校未返回统一认证表单');
      }
      pending.form = casForm(pending.html, pending.url, 'password');
      pending.expires = Date.now() + 300_000;
      this.#pending = pending;
      if (this.status !== 'ready') this.status = 'password';
      return {state: 'password'};
    });
  }

  async password(input, signal) {
    return this.#exclusive(async () => {
      const pending = this.#pending;
      if (!pending?.form || pending.expires < Date.now()) {
        throw new HttpError(400, '学校登录已失效，请重新准备');
      }
      const username = requireText(input?.username);
      const password = requireText(input?.password, 4096);
      const body = {...pending.form.fields, username, password: encryptCAS(password, pending.form.salt), captcha: ''};
      if (await schoolNeedsSlider(pending.jar, pending.url, username, signal)) {
        try { await verifySchoolSlider(pending.jar, pending.url, signal); }
        catch (error) {
          if (!(error instanceof SchoolSliderRejected)) throw error;
          const result = await this.#showSlider(pending, signal);
          // Retain the encrypted CAS form in memory only, until this login is completed or expires.
          pending.submission = body;
          setTimeout(() => {
            delete pending.submission;
            delete pending.slider;
            if (this.#pending === pending && this.status === 'slider') this.status = 'stopped';
          }, Math.max(0, pending.expires - Date.now())).unref();
          return result;
        }
      }
      return this.#submitPassword(pending, body, signal);
    });
  }

  async #showSlider(pending, signal) {
    const challenge = await prepareManualSlider(pending.jar, pending.url, signal);
    pending.slider = {secret: challenge.secret, display: {...challenge.display, id: randomUUID()}};
    if (this.status !== 'ready') this.status = 'slider';
    return {state: 'slider', slider: pending.slider.display};
  }

  #sliderPending() {
    const pending = this.#pending;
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
      const verified = await verifyManualSlider(pending.jar, pending.url, slider.secret, input, signal);
      if (!verified) return {...await this.#showSlider(pending, signal), retry: true};
      const body = pending.submission;
      delete pending.slider;
      delete pending.submission;
      return this.#submitPassword(pending, body, signal);
    });
  }

  async #submitPassword(pending, body, signal) {
    return this.#land(pending, await postForm(pending.jar, pending.url, body, {follow: true, signal}));
  }

  async #mfaMethod(pending, method) {
    const mfa = pending?.reauth;
    if (!mfa?.methods.includes(method)) throw new HttpError(400, '学校未提供该验证选项');
    if (mfa.method !== method) {
      const switched = await postForm(pending.jar, school + '/authserver/reAuthCheck/changeReAuthType.do',
        {isMultifactor: mfa.multifactor, reAuthType: method, service: mfa.service.href}, {referer: mfa.url, xhr: true});
      if (String((await readJSON(switched)).code) !== '1') throw new HttpError(400, '学校未切换二次验证方式');
      mfa.method = method;
    }
    return mfa;
  }

  async sendCode({method} = {}) {
    return this.#exclusive(async () => {
      const pending = this.#pending;
      const mfa = await this.#mfaMethod(pending, method);
      if (!codeNames[method]) return {state: 'verification', verification: this.#publicMFA(mfa)};
      const response = await postForm(pending.jar, school + '/authserver/dynamicCode/getDynamicCodeByReauth.do',
        {userName: mfa.user, authCodeTypeName: codeNames[method]}, {referer: mfa.url, xhr: true});
      const result = await readJSON(response);
      if (!['success', 'wechat_success', 'other_success', 'code_time_fail'].includes(result.res)) throw new HttpError(400, '学校未发送验证码');
      return {state: 'verification', retryAfter: result.codeTime, verification: this.#publicMFA(mfa)};
    });
  }

  async verifyCode({method, code} = {}) {
    return this.#exclusive(async () => {
      if (typeof code !== 'string' || !/^\d{4,12}$/.test(code)) throw new HttpError(400, '请输入学校验证码');
      const pending = this.#pending;
      const mfa = await this.#mfaMethod(pending, method);
      const result = await postForm(pending.jar, school + '/authserver/reAuthCheck/reAuthSubmit.do', {
        service: mfa.service.href, reAuthType: method, isMultifactor: mfa.multifactor, password: '', uuid: '', answer1: '', answer2: '',
        dynamicCode: method === '10' ? '' : code, otpCode: method === '10' ? code : ''
      }, {referer: mfa.url, xhr: true});
      const answer = (await readJSON(result)).code;
      if (!answer || ['reAuth_failed', 'reAuth_unauthorized'].includes(answer)) throw new HttpError(400, '学校未接受验证码');
      const url = new URL(loginPath, school);
      url.searchParams.set('service', mfa.service.href);
      return this.#land(pending, await fetchSchool(pending.jar, url, {follow: true}));
    });
  }

  async #hiagent(jar, url, payload, {signal, stream = false, referer = market} = {}) {
    return fetchSchool(jar, url, {method: 'POST', signal, timeout: stream ? 120_000 : 30_000,
      headers: {'Content-Type': 'application/json', Origin: hiagent, Referer: referer,
        Accept: stream ? 'text/event-stream' : 'application/json', ...await hiAgentHeaders(jar, url)},
      body: JSON.stringify(payload)});
  }

  async #ensure() {
    await this.ready;
    if (this.status === 'ready') return;
    if (this.status === 'restoring' || this.status === 'passkey') await this.renew();
    if (this.status !== 'ready') throw new HttpError(503, '请先在网关面板登录学校');
  }

  async request(path, payload, {signal, stream, retryOnRenewal} = {}) {
    await this.#ensure();
    const url = trustedURL(path, hiagent);
    if (url.origin !== hiagent || !url.pathname.startsWith('/api/')) throw new HttpError(400, 'HiAgent 地址错误');
    let response = await this.#hiagent(this.jar, url, payload, {signal, stream});
    if ([301, 302, 401, 403].includes(response.status) || response.headers.get('content-type')?.includes('text/html')) {
      await response.body?.cancel();
      this.status = 'restoring';
      const renewed = await this.renew();
      if (!renewed || !retryOnRenewal) throw new HttpError(503, '学校会话需要续期，请检查面板');
      response = await this.#hiagent(this.jar, url, payload, {signal, stream});
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new HttpError(response.status === 429 ? 429 : 502, 'HiAgent 拒绝模型请求');
    }
    if (stream && response.headers.get('content-type')?.includes('text/event-stream') && response.body) {
      return response.body.pipeThrough(new TextDecoderStream());
    }
    return readJSON(response);
  }

  async renew() {
    if (this.#renewal) return this.#renewal;
    if ((!this.#trustedSession && !this.#hasPasskey) || this.#working || this.#pending || Date.now() - this.#lastRenewal < 30_000) return false;
    this.#lastRenewal = Date.now();
    this.#renewal = (async () => {
      try {
        const pending = await this.#cas(newJar(this.jar.serializeSync()));
        if (pending.verifiedLanding || pending.handoff) return (await this.#activate(pending)).state === 'ready';
        if (this.#hasPasskey) return (await this.#loginWithPasskey(pending, false)).state === 'ready';
      } catch {}
      if (this.status !== 'handoff') this.status = this.#hasPasskey ? 'passkey' : 'stopped';
      return false;
    })().finally(() => { this.#renewal = undefined; });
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

  async #personal(path, {fields, get = false} = {}) {
    const url = new URL('/personalInfo' + path, school);
    if (get) url.searchParams.set('t', String(Math.floor(Date.now() / 1000)));
    const xsrf = await cookie(this.jar, url.href, 'XSRF-TOKEN');
    const referer = await cookie(this.jar, url.href, 'REFERERCE_TOKEN');
    const response = await fetchSchool(this.jar, url, {method: get ? 'GET' : 'POST',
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
      const page = await fetchSchool(this.jar, personal, {follow: true});
      await page.body?.cancel();
      if (new URL(page.url).pathname !== '/personalInfo/personCenter/index.html') throw new HttpError(503, '学校个人中心需要重新认证');
      await this.#personalOK('/common/getUserConf');
      const necessity = await this.#personal('/common/isUserRecheckNecessary', {get: true});
      const code = String(necessity.code);
      if (code === '0') {
        this.#registration = {verified: true, methods: []};
      } else if (code === '2106010002') {
        const approach = await this.#personalOK('/common/recheckApproach');
        const methods = (approach?.approachName ?? '').split(',').map(item => item.trim())
          .filter(item => ['phone', 'email', 'otp'].includes(item));
        if (!methods.length) throw new HttpError(400, '学校未提供短信、邮箱或 OTP 登记验证');
        this.#registration = {verified: false, methods};
      } else throw new HttpError(502, '个人中心没有返回可识别的登记状态');
      return {label: this.label, methods: this.#registration.methods};
    });
  }

  async passkeyCode({method} = {}) {
    return this.#exclusive(async () => {
      if (!this.#registration?.methods.includes(method) || !['phone', 'email'].includes(method)) {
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
      const pending = {...record, uncertain: true};
      await savePrivate(this.passkeyFile, pending);
      this.#credential = pending;
      const result = await this.#personal('/accountSecurity/finishRegister', {fields: {
        deviceName: this.label, anonbiometricsd: null, response: JSON.stringify({requestId: start.requestId,
          sessionToken: start.sessionToken ?? null, credential})
      }});
      if (String(result.code) !== '0') {
        if (previous) await savePrivate(this.passkeyFile, previous);
        else await unlink(this.passkeyFile);
        this.#credential = previous;
        throw new HttpError(400, '学校拒绝登记通行密钥');
      }
      const {result: userID, anonbiometricsd: deviceID} = result.datas ?? {};
      if (!userID || !deviceID) throw new HttpError(502, '学校没有返回完整登记结果，请在个人中心核对');
      const saved = {...record, binding: {userID: String(userID), deviceID: String(deviceID)}};
      await savePrivate(this.passkeyFile, saved);
      this.#credential = saved;
      this.#registration = undefined;
      return {label: this.label, registered: true};
    });
  }

  async passkeyLogin() {
    return this.#exclusive(async () => {
      if (!this.#hasPasskey) throw new HttpError(400, '请先用学校账号登录并登记通行密钥');
      const pending = await this.#cas(newJar(this.jar.serializeSync()));
      if (pending.verifiedLanding || pending.handoff) return this.#activate(pending);
      return this.#loginWithPasskey(pending, true);
    });
  }

  async #loginWithPasskey(pending, userPresent) {
    const record = this.#credential;
    if (pending.url.origin !== school || pending.url.pathname !== loginPath) throw new HttpError(502, '学校未返回通行密钥登录表单');
    const form = casForm(pending.html, pending.url, 'passkey');
    const response = await fetchSchool(pending.jar, school + '/authserver/startAssertion', {method: 'POST',
      headers: {...ajax(pending.url), 'Content-Type': 'application/json;charset=utf-8'},
      body: JSON.stringify({userId: record.binding.userID, id: record.binding.deviceID})});
    const challenge = (await readJSON(response)).result?.request;
    if (!challenge?.requestId) throw new HttpError(502, '学校未返回通行密钥挑战');
    const credential = assertPasskey(challenge.publicKeyCredentialRequestOptions, record, {userPresent});
    return this.#land(pending, await postForm(pending.jar, pending.url, {...form.fields, username: record.binding.userID,
      responseJson: JSON.stringify({requestId: challenge.requestId, sessionToken: challenge.sessionToken ?? null, credential})},
    {follow: true}));
  }
}
