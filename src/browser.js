import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { HttpError } from './protocol.js';

export const origin = 'https://hiagent.wust.edu.cn';
export const modelMarket = origin + '/product/maas/model-market';
const registration = 'https://auth.wust.edu.cn/personalInfo/personCenter/index.html#/accountsecurity';
const workspacePath = /\/(?:workspace|personal)\/([^/]+)\/experience(?:\/|$)/;
const chromeMac = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

export class ChromeSession {
  #launching;
  #process;
  #session;
  #target;
  #pending = new Map();
  #messageID = 0;
  #renewal;
  #lastRenewal = 0;
  #workspace;
  #workspaceDiscovery;
  #activeStreams = 0;

  constructor(directory) {
    this.profile = join(directory, 'chrome');
    this.status = 'stopped';
  }

  async start() {
    if (this.#session) return;
    this.#launching ??= this.#start().finally(() => { this.#launching = undefined; });
    return this.#launching;
  }

  async #start() {
    await mkdir(this.profile, {recursive: true, mode: 0o700});
    const binary = process.env.WS_CHROME ?? (process.platform === 'darwin' ? chromeMac : 'google-chrome');
    const child = spawn(binary, ['--remote-debugging-pipe', '--no-first-run', '--no-default-browser-check', '--restore-last-session',
      '--user-data-dir=' + this.profile], {stdio: ['ignore','ignore','ignore','pipe','pipe']});
    this.#process = child;
    this.status = 'connecting';

    let buffer = '';
    child.stdio[4].setEncoding('utf8');
    child.stdio[4].on('data', chunk => {
      buffer += chunk;
      for (let separator; (separator = buffer.indexOf('\0')) >= 0;) {
        const message = JSON.parse(buffer.slice(0, separator));
        buffer = buffer.slice(separator + 1);
        const call = this.#pending.get(message.id);
        if (call) call(message.error, message.result);
        if (message.method === 'Target.detachedFromTarget' && message.params.sessionId === this.#session) {
          this.#session = this.#target = this.#workspace = undefined;
          this.status = 'stopped';
          child.kill();
        }
      }
    });
    const disconnected = () => {
      if (this.#process !== child) return;
      this.#process = this.#session = this.#target = this.#workspace = undefined;
      this.status = 'stopped';
      for (const call of this.#pending.values()) call(true);
    };
    child.on('error', disconnected);
    child.on('exit', disconnected);
    child.stdio[3].on('error', disconnected);

    try {
      const {targetInfos} = await this.#call('Target.getTargets');
      const pages = targetInfos.filter(target => target.type === 'page');
      const existing = pages.find(target => target.url.startsWith(origin + '/') &&
        workspacePath.test(new URL(target.url).pathname));
      this.#target = existing?.targetId ?? pages.find(target => target.url === 'about:blank')?.targetId ?? pages[0]?.targetId;
      if (!this.#target) ({targetId: this.#target} = await this.#call('Target.createTarget', {url: 'about:blank'}));
      const {sessionId} = await this.#call('Target.attachToTarget', {targetId: this.#target, flatten: true});
      await this.#call('Page.enable', {}, sessionId);
      if (!existing) await this.#call('Page.navigate', {url: modelMarket}, sessionId);
      this.#session = sessionId;
    } catch {
      child.kill();
      throw new HttpError(503, '无法启动网关浏览器，请检查 Chrome 路径及专用浏览器是否已启动。');
    }
  }

  #call(method, params = {}, sessionId, timeout = 20_000) {
    const child = this.#process;
    if (!child) return Promise.reject(new HttpError(503, '网关浏览器未运行'));
    const id = ++this.#messageID;
    return new Promise((resolve, reject) => {
      const finish = (error, result) => {
        clearTimeout(timer);
        this.#pending.delete(id);
        if (error) reject(new HttpError(503, '网关浏览器连接暂不可用'));
        else resolve(result);
      };
      const timer = setTimeout(() => finish(true), timeout);
      this.#pending.set(id, finish);
      try { child.stdio[3].write(JSON.stringify({id, method, params, sessionId}) + '\0'); }
      catch { finish(true); }
    });
  }

  async #evaluate(fn, ...args) {
    const expression = '(' + fn.toString() + ')(...'+ JSON.stringify(args) + ')';
    const result = await this.#call('Runtime.evaluate', {expression, awaitPromise: true, returnByValue: true},
      this.#session, 125_000);
    if (result.exceptionDetails) throw new HttpError(502, 'HiAgent 页面请求失败');
    return result.result.value;
  }

  async location() {
    if (!this.#session) return null;
    try {
      return await this.#evaluate(() => ({origin: location.origin, path: location.pathname}));
    } catch {
      return null;
    }
  }

  async open() {
    await this.start();
    await this.#call('Target.activateTarget', {targetId: this.#target});
    const page = await this.location();
    if (page?.origin.endsWith('.wust.edu.cn') && page.origin !== origin) this.status = 'verification';
    return {state: this.status};
  }

  async enroll() {
    await this.start();
    const {targetId} = await this.#call('Target.createTarget', {url: registration});
    await this.#call('Target.activateTarget', {targetId});
  }

  async renew() {
    if (!this.#session || this.#activeStreams) return;
    if (this.#renewal) return this.#renewal;
    if (Date.now() - this.#lastRenewal < 30_000) return;
    this.#lastRenewal = Date.now();
    this.status = 'renewing';
    this.#workspace = undefined;
    this.#renewal = this.#call('Page.navigate', {url: modelMarket}, this.#session).finally(() => { this.#renewal = undefined; });
    return this.#renewal;
  }

  async workspace() {
    if (process.env.WS_WORKSPACE_ID) return process.env.WS_WORKSPACE_ID;
    if (this.#workspace) return this.#workspace;
    this.#workspaceDiscovery ??= this.#discoverWorkspace().finally(() => { this.#workspaceDiscovery = undefined; });
    return this.#workspaceDiscovery;
  }

  async #discoverWorkspace() {
    const page = await this.location();
    if (page?.origin !== origin) throw new HttpError(503, '请先完成学校验证');
    const current = page.path.match(workspacePath)?.[1];
    if (current) return this.#workspace = current;
    const locationOfMenu = await this.#evaluate(expected => {
      if (location.origin !== expected) return null;
      const menu = Array.from(document.querySelectorAll('[role="menuitem"],.arco-menu-item'))
        .find(item => (item.querySelector('.c-m-ellipsis-content')?.textContent ?? item.textContent).trim() === '模型体验');
      if (!menu) return null;
      menu.scrollIntoView({block: 'nearest'});
      const rect = menu.getBoundingClientRect();
      return rect.width && rect.height ? {x: rect.x + rect.width / 2, y: rect.y + rect.height / 2} : null;
    }, origin);
    if (locationOfMenu) {
      const mouse = {...locationOfMenu, button: 'left', clickCount: 1};
      await this.#call('Input.dispatchMouseEvent', {type: 'mousePressed', ...mouse}, this.#session);
      await this.#call('Input.dispatchMouseEvent', {type: 'mouseReleased', ...mouse}, this.#session);
    }
    for (let attempt = 0; attempt < 16; attempt++) {
      const currentPage = await this.location();
      const currentWorkspace = currentPage?.path.match(workspacePath)?.[1];
      if (currentPage?.origin === origin && currentWorkspace) return this.#workspace = currentWorkspace;
      const {targetInfos} = await this.#call('Target.getTargets');
      for (const target of targetInfos) {
        if (target.type !== 'page' || !target.url.startsWith(origin + '/')) continue;
        const id = new URL(target.url).pathname.match(workspacePath)?.[1];
        if (id) return this.#workspace = id;
      }
      await delay(250);
    }
    throw new HttpError(503, '请在网关浏览器里打开「模型体验」，以确认 HiAgent 工作空间。');
  }

  async request(path, payload, {stream = false, signal, retryOnRenewal = false} = {}) {
    await this.start();
    signal?.throwIfAborted();
    const id = randomUUID();
    const stop = () => this.#evaluate(requestID => {
      const transfer = globalThis.__wustSwitchTransfers?.get(requestID);
      if (transfer) {
        clearTimeout(transfer.timeout);
        transfer.controller.abort();
      }
      globalThis.__wustSwitchTransfers?.delete(requestID);
    }, id).catch(() => {});
    const abort = () => { void stop(); };
    signal?.addEventListener('abort', abort, {once: true});
    let keep = false;
    try {
      const page = await this.location();
      signal?.throwIfAborted();
      if (page?.origin !== origin) {
        this.status = 'verification';
        throw new HttpError(503, '请在网关浏览器完成学校登录或通行密钥验证。');
      }
      const response = await this.#evaluate(async (expected, path, body, stream, id) => {
        if (location.origin !== expected) return {login: true};
        const token = document.cookie.split(/;\s*/).find(item => item.startsWith('x-csrf-token='))?.slice(13);
        if (!token) return {login: true};
        const transfers = globalThis.__wustSwitchTransfers ??= new Map();
        const controller = new AbortController();
        transfers.set(id, {controller});
        const timeout = setTimeout(() => controller.abort(), 110_000);
        try {
          const response = await fetch(path, {method: 'POST', credentials: 'same-origin', redirect: 'manual',
            headers: {'Content-Type': 'application/json', 'x-csrf-token': decodeURIComponent(token),
              Accept: stream ? 'text/event-stream' : 'application/json'},
            body: JSON.stringify(body), signal: controller.signal});
          const type = response.headers.get('content-type') ?? '';
          if (response.type === 'opaqueredirect' || [401, 403].includes(response.status) || type.includes('text/html')) {
            return {login: true};
          }
          if (stream && response.ok && type.includes('text/event-stream') && response.body) {
            transfers.set(id, {controller, read: response.body.getReader(), decoder: new TextDecoder(), timeout});
            return {stream: true};
          }
          if (type.includes('json')) return {status: response.status, json: await response.json()};
          return {status: response.ok ? 502 : response.status};
        } finally {
          if (!transfers.get(id)?.read) {
            clearTimeout(timeout);
            transfers.delete(id);
          }
        }
      }, origin, path, payload, stream, id);
      signal?.throwIfAborted();
      if (response.login) {
        this.status = 'verification';
        await this.renew().catch(() => {});
        if (retryOnRenewal) {
          for (let attempt = 0; attempt < 8; attempt++) {
            await delay(375, undefined, {signal});
            const refreshed = await this.location();
            if (refreshed?.origin === origin && refreshed.path.startsWith('/product/')) {
              return await this.request(path, payload, {stream, signal});
            }
          }
        }
        throw new HttpError(503, '学校会话需要续期，请检查网关浏览器。');
      }
      if (response.stream) {
        this.status = 'ready';
        keep = true;
        this.#activeStreams++;
        return this.#read(id, signal, async () => {
          signal?.removeEventListener('abort', abort);
          this.#activeStreams--;
          await stop();
        });
      }
      if (response.status >= 400) {
        throw new HttpError(response.status === 429 ? 429 : 502, 'HiAgent 拒绝模型请求');
      }
      this.status = 'ready';
      return response.json;
    } finally {
      if (!keep) {
        signal?.removeEventListener('abort', abort);
        await stop();
      }
    }
  }

  async *#read(id, signal, cleanup) {
    try {
      while (!signal?.aborted) {
        const part = await this.#evaluate(async key => {
          const transfer = globalThis.__wustSwitchTransfers?.get(key);
          if (!transfer) return null;
          const {done, value} = await transfer.read.read();
          if (done) {
            globalThis.__wustSwitchTransfers.delete(key);
            clearTimeout(transfer.timeout);
          }
          return {done, text: transfer.decoder.decode(value, {stream: !done})};
        }, id);
        if (!part) return;
        if (part.text) yield part.text;
        if (part.done) return;
      }
    } finally {
      await cleanup();
    }
  }

  async close() {
    if (this.#process) await this.#call('Browser.close', {}, undefined, 2_000).catch(() => this.#process?.kill());
  }
}
