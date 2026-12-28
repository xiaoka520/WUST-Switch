#!/usr/bin/env node
import { randomBytes, randomInt } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { SchoolSession, readPrivate, savePrivate } from './session.js';
import { DemoAgent, HiAgent } from './hiagent.js';
import { credentials, runtime } from './runtime.js';
import { gateway } from './server.js';
import { HttpError } from './protocol.js';

const help = `WUSTSwitch

  serve [--demo] [--port 8765] [--web-port 8766]   启动 API 和 Web UI
  update [check|status|vX.Y.Z]  检查版本、查看进度或安装更新
  update auto HH:MM [preview]   北京时间定时更新，使用 update off 关闭
  rollback                      回滚上一次更新
  admin-token                   显示 Web UI 管理令牌
  key                           登录后生成并显示网关 API 密钥
  status                        查看当前上游与会话状态
  check-aksk                    用当前学校会话对比加签前后的模型列表
  check-aksk --test-tools --model ID  诊断旧体验中心签名 Chat，与正式网关推理路径不同
  otp [--remove]                导入已有学校 OTP 密钥或移除本地 OTP
  cancel-login                  取消当前学校认证任务
  cleanup-history [--apply]     预览或删除当前工作区中标题恰为 WUSTSwitch 的旧会话
  logout [--forget-passkey]     退出学校会话，可移除本地通行密钥
  login [--passkey | --password] 学校登录，可选择通行密钥或账密
  passkey                       登录后登记学校通行密钥
  refresh                       向 HiAgent 刷新模型列表
  usage                         查看模型用量和请求状态
  check-model --model ID        发起一次实际调用检查模型，会消耗用量
  keys                          查看全部网关密钥
  key-add 名称                  生成附加密钥（仅显示一次）
  key-revoke ID                 撤销附加密钥
  models                        列出模型及登记 token 限制
  chat --model ID [--no-stream] 文本   通过 OpenAI 格式试用网关，默认流式输出

  API 默认监听 127.0.0.1:8765，Web UI 默认监听 127.0.0.1:8766。
  可用 WS_WEB_BIND_HOST 调整 Web UI 监听地址。
`;

function persistent(name, generate, directory) {
  mkdirSync(directory, {recursive: true, mode: 0o700});
  const file = join(directory, name);
  try { writeFileSync(file, generate() + '\n', {mode: 0o600, flag: 'wx'}); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  return readFileSync(file, 'utf8').trim();
}

function passkeyName() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return 'WS ' + Array.from({length: 6}, () => alphabet[randomInt(alphabet.length)]).join('');
}

async function terminalAuth(action) {
  let hide = false;
  const output = new Writable({write(chunk, encoding, done) {
    if (hide) done();
    else process.stdout.write(chunk, encoding, done);
  }});
  output.isTTY = true;
  output.columns = process.stdout.columns;
  const terminal = createInterface({input: process.stdin, output, terminal: true, historySize: 0});
  async function question(prompt, secret = false) {
    if (!secret) return (await terminal.question(prompt)).trim();
    process.stdout.write(prompt);
    hide = true;
    try { return await terminal.question(''); }
    finally { hide = false; process.stdout.write('\n'); }
  }
  try { return await action(question); } finally { terminal.close(); }
}

async function requestJSON(request, path, body) {
  return (await request(path, body)).json();
}

async function chooseMethod(question, methods, selected) {
  if (methods.length === 1) return methods[0].id;
  console.log(methods.map(method => method.id + ' · ' + method.name).join(' / '));
  const answer = await question('验证方式' + (selected ? ' [' + selected + ']' : '') + '：');
  const value = answer || selected;
  if (!methods.some(method => method.id === value)) throw new Error('学校未提供此验证方式');
  return value;
}

async function terminalLogin(request, question, passkey, webBase) {
  let result;
  if (passkey) {
    result = await requestJSON(request, '/admin/passkey/login', {});
  } else {
    const prep = await requestJSON(request, '/admin/login', {});
    if (prep.state !== 'password') { result = prep; }
    else {
      const username = await question('学校账号：');
      const password = await question('学校密码：', true);
      result = await requestJSON(request, '/admin/login/password', {username, password});
    }
  }
  if (result.slider) {
    console.log('自动校验未通过，请在面板手动拖动滑块继续登录：' + webBase);
    return;
  }
  if (result.verification) {
    if (!question) {
      console.log('在面板完成学校二次验证：' + webBase);
      return;
    }
    const method = await chooseMethod(question, result.verification.methods, result.verification.selected);
    if (method !== '10') await requestJSON(request, '/admin/login/code/send', {method});
    const code = await question('学校验证码：');
    result = await requestJSON(request, '/admin/login/code', {method, code});
  }
  if (result.state !== 'ready') throw new Error('学校未返回可用会话');
  console.log('已登录。运行 key 生成网关 API 密钥。');
}

async function terminalEnroll(request, question) {
  const result = await requestJSON(request, '/admin/passkey', {});
  const labels = {phone: '短信验证码', email: '邮箱验证码', otp: '安全令牌 OTP'};
  const methods = result.methods.map(id => ({id, name: labels[id]}));
  let method, code;
  if (methods.length) {
    method = await chooseMethod(question, methods, methods[0].id);
    if (method !== 'otp') await requestJSON(request, '/admin/passkey/code', {method});
    code = await question('登记验证码：');
  }
  const enrolled = await requestJSON(request, '/admin/passkey/finish', {method, code});
  console.log('学校通行密钥已登记 · ' + enrolled.label);
}

function portNumber(value, name) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(name + ' 须在 1 至 65535 之间');
  return port;
}

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

async function main() {
  const {values, positionals} = parseArgs({allowPositionals: true, options: {
    'test-tools': {type: 'boolean'},
    port: {type: 'string'}, 'web-port': {type: 'string'}, demo: {type: 'boolean'}, stream: {type: 'boolean'}, 'no-stream': {type: 'boolean'},
    remove: {type: 'boolean'}, apply: {type: 'boolean'}, 'forget-passkey': {type: 'boolean'}, model: {type: 'string'}, passkey: {type: 'boolean'}, password: {type: 'boolean'}, help: {type: 'boolean', short: 'h'}
  }});
  const [command, ...rest] = positionals;
  if (values.help || !command) return console.log(help);
  const port = portNumber(values.port ?? process.env.WS_API_PORT ?? process.env.WS_PORT ?? '8765', 'API 端口');
  const webPort = portNumber(values['web-port'] ?? process.env.WS_WEB_PORT ?? '8766', 'Web UI 端口');
  const directory = resolve(process.env.WS_STATE_DIR || '.wustswitch');
  if (command === 'check-aksk') {
    if (Boolean(values['test-tools']) !== Boolean(values.model?.trim())) {
      throw new Error('工具验证请同时指定 --test-tools 和 --model ID');
    }
    if (rest.length || !process.stdin.isTTY || !process.stdout.isTTY) {
      throw new Error('请在交互终端执行 check-aksk，勿将密钥放入命令行');
    }
    const {checkAKSK} = await import('./check-aksk.js');
    const result = await terminalAuth(question => checkAKSK(directory, question, values.model?.trim()));
    console.log('统一认证，未加签：HTTP %d，首页 %d 个模型服务', result.baseline.status, result.baseline.models.length);
    console.log('统一认证 + AK/SK：HTTP %d，首页 %d 个模型服务', result.signed.status, result.signed.models.length);
    console.table(result.signed.models);
    console.log(result.same ? '两次返回的服务 ID 一致。' : '两次返回的服务 ID 不同。');
    console.log('两次目录请求都带学校会话，无法据此判断 AK/SK 能否单独登录。');
    if (result.tools) {
      const {supported, enabled, status, frames, received, valid} = result.tools;
      console.log('目录声明流式工具支持 %s，启用 %s。', supported ?? '未知', enabled ?? '未知');
      console.log('签名 Chat 返回 HTTP %d，共 %d 个 SSE 数据帧。', status, frames);
      console.log(valid ? '收到正确的原生工具调用，未执行。' : received
        ? '收到 tool_calls，但函数名或参数未通过检查。' : '本次未收到原生 tool_calls。');
      if (!valid) process.exitCode = 2;
    }
    return;
  }
  const adminToken = persistent('admin-token', () => randomBytes(32).toString('base64url'), directory);
  if (command === 'admin-token') return console.log(adminToken);
  const apiBase = 'http://127.0.0.1:' + port;
  const webBase = 'http://127.0.0.1:' + webPort;
  if (command === 'serve') {
    if (port === webPort) throw new Error('API 和 Web UI 需要使用不同的端口');
    if (!process.send || process.env.WS_SUPERVISED !== '1') {
      return (await import('./updater.js')).supervise(directory);
    }
    process.once('disconnect',()=>process.exit(1));
    const {updateBridge} = await import('./updater.js');
    const lifecycle = {active:0,draining:true,control:updateBridge()};
    const apiHost = process.env.WS_API_BIND_HOST ?? process.env.WS_BIND_HOST ?? '127.0.0.1';
    const webHostOverride = process.env.WS_WEB_BIND_HOST;
    const webPublishHost = process.env.WS_WEB_PUBLISH_HOST;
    const webSettings = join(directory, 'web-access.json');
    let webHost = webHostOverride ?? ((await readPrivate(webSettings))?.lan ? '0.0.0.0' : '127.0.0.1');
    const apiPublicPort = portNumber(process.env.WS_API_PUBLIC_PORT || port, 'API 对外端口');
    let apiOrigin;
    if (process.env.WS_API_ORIGIN) {
      const url = new URL(process.env.WS_API_ORIGIN);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
        throw new Error('WS_API_ORIGIN 须为 HTTP(S) 源地址，不含路径或凭证');
      }
      apiOrigin = url.origin;
    }
    const label = values.demo ? null : persistent('passkey-label', passkeyName, directory);
    const session = values.demo ? null : new SchoolSession(directory, label);
    const agent = session ? new HiAgent(session) : new DemoAgent();
    const keys = credentials(directory);
    const usage = await runtime(directory);
    if (session) session.settings = usage.settings;
    const options = {lifecycle, agent, usage, schoolSession: session, keys, adminToken, label, apiOrigin, apiPublicPort};
    const api = gateway({...options, listener: 'api'});
    const webAccess = () => ({host: webPublishHost ?? webHost, source: webPublishHost !== undefined ? 'compose'
      : webHostOverride !== undefined ? 'environment' : 'panel'});
    const webServers = new Set();
    const openWeb = async host => {
      const server = gateway({...options, listener: 'web', webAccess, setWebAccess});
      await listen(server, webPort, host);
      webServers.add(server);
      return server;
    };
    const retire = server => server.close(() => webServers.delete(server));
    let web;
    let changingWebAccess = false;
    let stopping = false;
    async function setWebAccess(lan) {
      if (webHostOverride !== undefined || webPublishHost !== undefined) throw new HttpError(409, '请通过部署配置修改面板访问范围');
      if (changingWebAccess || stopping) throw new HttpError(409, '面板监听正在切换，请稍后重试');
      const host = lan ? '0.0.0.0' : '127.0.0.1';
      if (host === webHost) return webAccess();
      changingWebAccess = true;
      try {
        retire(web);
        web = undefined;
        web = await openWeb(host);
        await savePrivate(webSettings, {lan});
        webHost = host;
        return webAccess();
      } catch (error) {
        if (web) retire(web);
        if (!stopping) {
          try { web = await openWeb(webHost); }
          catch (restoreError) { console.error('无法恢复 Web UI 监听', restoreError.message); }
        }
        console.error('无法修改 Web UI 监听', error.message);
        throw new HttpError(503, '无法切换面板访问范围，请检查监听端口和状态目录');
      } finally {
        if (stopping && web) {
          web.close();
          web.closeAllConnections();
        }
        changingWebAccess = false;
      }
    }
    const close = () => {
      stopping = true;
      for (const server of [api, ...webServers]) {
        server.close();
        server.closeAllConnections();
      }
    };
    try {
      await listen(api, port, apiHost);
      web = await openWeb(webHost);
    } catch (error) { close(); throw error; }
    let timer, checking = false, activated = false;
    function activate() {
      lifecycle.draining = false;
      if (activated) return;
      activated = true;
      console.log('WUSTSwitch API · ' + apiBase + '\nWUSTSwitch Web UI · ' + webBase);
      if (!session) return;
      if (session.status === 'restoring') void session.renew().catch(()=>{});
      const interval = 3 * 60_000;
      session.nextCheck = Date.now() + interval;
      timer = setInterval(async () => {
        session.nextCheck = Date.now() + interval;
        if (lifecycle.draining || checking) return;
        checking = true;
        try { await agent.check(); } finally { checking = false; }
      }, interval);
      timer.unref();
    }
    async function stop() {
      clearInterval(timer);
      close();
      await usage.flush();
      process.exit(0);
    }
    for (const signal of ['SIGINT','SIGTERM']) process.once(signal,stop);
    process.on('message',async msg=>{
      if (msg.type==='stop') return stop();
      if (msg.type==='activate') activate();
      if (msg.type==='drain') {
        lifecycle.draining=true;
        while (lifecycle.draining) {
          if (!lifecycle.active && !checking && !(await session?.publicState())?.authPending) {
            await usage.flush();
            if (lifecycle.draining) process.send({type:'drained'});
            break;
          }
          await new Promise(resolve=>setTimeout(resolve,250));
        }
      }
    });
    // Exercise both listeners without sending a school request.
    async function probe(server,path,expected) {
      const {address,port} = server.address();
      const host = address==='0.0.0.0'?'127.0.0.1':address==='::'?'[::1]':address.includes(':')?'['+address+']':address;
      const response=await fetch('http://'+host+':'+port+path,{signal:AbortSignal.timeout(5000)});
      if(response.status!==expected) throw Error('服务健康检查未通过');
      await response.arrayBuffer();
    }
    try {
      await Promise.all([session?.ready,keys.list(),probe(api,'/v1/models',401),probe(web,'/',200),probe(web,'/panel.js',200)]);
      process.send({type:'ready',tag:(await import('./releases.js')).baseTag});
    } catch (error) {
      close();
      throw error;
    }
    return;
  }
  const request = async (path, body) => {
    const headers = {'Content-Type': 'application/json'};
    if (path.startsWith('/admin/')) headers['x-ws-admin'] = adminToken;
    else {
      const saved = await readPrivate(join(directory, 'gateway-key.json'));
      if (!saved?.key) throw new Error('请先登录，再运行 key 生成网关 API 密钥');
      headers.Authorization = 'Bearer ' + saved.key;
    }
    const response = await fetch((path.startsWith('/admin/') ? webBase : apiBase) + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers,
      body: body === undefined ? undefined : JSON.stringify(body)
    }).catch(() => { throw new Error('无法连接 WUSTSwitch，请检查网关和端口'); });
    if (!response.ok) throw new Error((await response.json()).error?.message ?? '网关请求失败');
    return response;
  };
  if (command === 'update' || command === 'rollback') {
    const [arg,time,channel] = rest;
    if (command==='rollback' && rest.length) throw Error('用法：rollback');
    if (arg==='auto' && !time) throw Error('用法：update auto HH:MM [stable|preview]');
    const send=body=>requestJSON(request,'/admin/update',body);
    if (arg==='check') {
      const state=await send({action:'list'});
      console.log('当前版本',state.current);
      console.table(state.releases.map(r=>({version:r.tag,channel:r.preview?'preview':'stable',installable:!!r.digest})));
      return;
    }
    if (arg==='status') return console.log(await send());
    if (arg==='auto'||arg==='off') {
      const {policy}=await send();
      return console.log((await send({action:'schedule',auto:arg==='auto',time:time??policy.time,channel:channel??policy.channel})).policy);
    }
    const state=await send({action:command==='rollback'?'rollback':'install',tag:arg});
    console.log('已提交更新任务',state.target??'');
    let last;
    for(let n=0;n<800;n++) {
      await new Promise(resolve=>setTimeout(resolve,1000));
      const progress=await send().catch(()=>null);
      if(!progress) continue;
      if(progress.phase!==last) console.log(progress.phase,progress.message??'');
      last=progress.phase;
      if(progress.phase==='failed') throw Error(progress.message);
      if(!progress.busy) return console.log('当前版本',progress.current);
    }
    throw Error('等待超时，请使用 update status 查看进度');
  }
  if (command === 'status') console.log(JSON.stringify(await (await request('/admin/status')).json(), null, 2));
  else if (command === 'check-model') {
    const model = values.model;
    if (!model) throw new Error('请指定 --model ID');
    const info = await requestJSON(request, '/v1/models/' + encodeURIComponent(model));
    const start = Date.now();
    const routes = {
      embeddings: ['/v1/embeddings',{input:'ok'}],
      vision: ['/v1/images/generations',{prompt:'A blue cup',n:1,size:'2K'}],
      reranking: ['/v1/rerank',{query:'blue',documents:['blue','red'],top_n:1}]
    };
    const [path,body] = routes[info.type] ?? ['/v1/chat/completions',{messages:[{role:'user',content:'Reply OK'}],max_tokens:64,stream:false}];
    const result = await requestJSON(request,path,{model,...body});
    if (!(result.choices ?? result.data ?? result.results)?.length) throw new Error('上游未返回有效结果');
    console.log(model, '请求成功', Date.now() - start, 'ms');
  }
  else if (command === 'usage') console.table((await requestJSON(request, '/admin/usage')).models);
  else if (command === 'keys') console.table(await requestJSON(request, '/admin/keys'));
  else if (command === 'key-add') console.log((await requestJSON(request,'/admin/keys',{name:rest.join(' ')})).key);
  else if (command === 'key-revoke') {
    if (!rest[0]) throw new Error('请指定附加密钥 ID');
    await requestJSON(request,'/admin/keys',{revoke:rest[0]});
  }
  else if (command === 'cleanup-history') {
    const {matched, deleted, failed} = await requestJSON(request, '/admin/cleanup-history', {apply: Boolean(values.apply)});
    console.log(values.apply ? '找到 ' + matched + ' 条旧会话，已删除 ' + deleted + ' 条，失败 ' + failed + ' 条。'
      : '找到 ' + matched + ' 条旧会话。');
    if (failed) process.exitCode = 1;
  }
  else if (command === 'otp') {
    if (values.remove) await requestJSON(request, '/admin/otp/forget', {});
    else {
      if (!process.stdin.isTTY) throw new Error('请在交互终端或面板导入 OTP');
      await terminalAuth(async question => {
        const secret = await question('学校 OTP 密钥或 otpauth 链接：', true);
        const code = await question('验证器中的六位 OTP：');
        await requestJSON(request, '/admin/otp', {secret, code});
      });
    }
    console.log(values.remove ? '已移除本地 OTP。' : 'OTP 已校验并保存，通行密钥登录需要二次验证时将自动使用。');
  } else if (command === 'cancel-login' || command === 'logout') {
    const path = command === 'logout' ? '/admin/logout' : '/admin/login/cancel';
    console.log(JSON.stringify(await requestJSON(request, path, {forgetPasskey: Boolean(values['forget-passkey'])}), null, 2));
  } else if (command === 'key') {
    console.log((await (await request('/admin/key', {})).json()).key);
  } else if (command === 'login' || command === 'passkey') {
    if (values.passkey && values.password) throw new Error('请选择一种学校登录方式');
    const state = await requestJSON(request, '/admin/status');
    if (command === 'passkey' && state.state !== 'ready') throw new Error('请先登录学校');
    const usePasskey = !values.password && (values.passkey || state.passkeyRegistered);
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      if (command === 'login' && usePasskey) await terminalLogin(request, null, true, webBase);
      else console.log(command === 'login' ? '在面板完成学校登录：' + webBase : '在面板登记学校通行密钥：' + webBase);
    } else if (command === 'login') {
      if (state.state === 'ready') console.log('学校会话可用。运行 key 生成网关 API 密钥。');
      else await terminalAuth(question => terminalLogin(request, question, usePasskey, webBase));
    } else await terminalAuth(question => terminalEnroll(request, question));
  } else if (['models', 'refresh'].includes(command)) {
    const response = command === 'refresh' ? await request('/admin/refresh', {}) : await request('/admin/models');
    const {models} = await response.json();
    console.table(models.map(({id, name, type, context, output}) => ({id, name, type, context, output})));
  } else if (command === 'chat') {
    if (!values.model || !rest.length) throw new Error('用法：chat --model ID [--no-stream] 文本');
    if (values.stream && values['no-stream']) throw new Error('请选择一种输出方式');
    const stream = !values['no-stream'];
    const response = await request('/v1/chat/completions', {model: values.model, stream,
      messages: [{role: 'user', content: rest.join(' ')}]});
    if (!stream) return console.log((await response.json()).choices[0].message.content);
    const decoder = new TextDecoder();
    let pending = '';
    let finished = false;
    for await (const bytes of response.body) {
      pending += decoder.decode(bytes, {stream: true});
      for (let end; (end = pending.indexOf('\n\n')) >= 0;) {
        const frame = pending.slice(0, end);
        pending = pending.slice(end + 2);
        if (!frame.startsWith('data: ')) continue;
        if (frame === 'data: [DONE]') { finished = true; break; }
        const payload = JSON.parse(frame.slice(6));
        if (payload.error) throw new Error(payload.error.message);
        process.stdout.write(payload.choices?.[0]?.delta?.content ?? '');
      }
    }
    if (!finished) throw new Error('流式响应未完整结束');
    process.stdout.write('\n');
  } else throw new Error('未知命令\n' + help);
}

main().catch(error => { console.error(error.message); if (process.send) process.exit(1); process.exitCode = 1; });
