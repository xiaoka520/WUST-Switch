#!/usr/bin/env node
import { randomBytes, randomInt } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { ChromeSession } from './browser.js';
import { DemoAgent, HiAgent } from './hiagent.js';
import { gateway } from './server.js';

const help = `WUSTSwitch

  serve [--demo] [--port 8765]   启动网关和 Web UI
  key                           显示本机网关 API 密钥
  status                        查看当前上游与会话状态
  login                         打开学校登录页面
  passkey                       打开学校个人中心并显示登记名称
  refresh                       向 HiAgent 刷新模型列表
  models                        列出模型及登记 token 限制
  chat --model ID [--stream] 文本   通过 OpenAI 格式试用网关

  所有命令均可指定 --port，亦可用 WS_PORT。默认监听 127.0.0.1。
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

async function main() {
  const {values, positionals} = parseArgs({allowPositionals: true, options: {
    port: {type: 'string'}, demo: {type: 'boolean'}, stream: {type: 'boolean'},
    model: {type: 'string'}, help: {type: 'boolean', short: 'h'}
  }});
  const [command, ...rest] = positionals;
  if (values.help || !command) return console.log(help);
  const port = Number(values.port ?? process.env.WS_PORT ?? '8765');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('端口须在 1 至 65535 之间');
  const directory = resolve(process.env.WS_STATE_DIR || '.wustswitch');
  const key = process.env.WS_API_KEY || persistent('api-key', () => 'ws_' + randomBytes(32).toString('base64url'), directory);
  const base = 'http://127.0.0.1:' + port;
  if (command === 'key') return console.log(key);
  if (command === 'serve') {
    const bindHost = process.env.WS_BIND_HOST ?? '127.0.0.1';
    const browser = values.demo ? null : new ChromeSession(directory);
    const agent = browser ? new HiAgent(browser) : new DemoAgent();
    const label = browser ? persistent('passkey-label', passkeyName, directory) : null;
    const server = gateway({agent, browser, key, label});
    server.listen(port, bindHost);
    server.on('error', error => { console.error(error.message); process.exitCode = 1; });
    server.on('listening', () => console.log('WUSTSwitch · ' + base + (values.demo ? ' · 演示模式' : ' · HiAgent')));
    const timer = browser && setInterval(() => agent.check(), 3 * 60_000);
    timer?.unref();
    for (const signal of ['SIGINT', 'SIGTERM']) {
      process.once(signal, async () => {
        clearInterval(timer);
        server.close();
        server.closeAllConnections();
        await browser?.close();
      });
    }
    return;
  }
  const request = async (path, body) => {
    const response = await fetch(base + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {Authorization: 'Bearer ' + key, 'Content-Type': 'application/json'},
      body: body === undefined ? undefined : JSON.stringify(body)
    }).catch(() => { throw new Error('无法连接 WUSTSwitch，请检查网关和端口'); });
    if (!response.ok) throw new Error((await response.json()).error?.message ?? '网关请求失败');
    return response;
  };
  if (command === 'status') console.log(JSON.stringify(await (await request('/admin/status')).json(), null, 2));
  else if (command === 'login') {
    await request('/admin/login', {});
    console.log('学校认证页面已打开。首次请用账密和验证码，后续可用学校登记的通行密钥。');
  } else if (command === 'passkey') {
    const result = await (await request('/admin/passkey', {})).json();
    console.log('学校个人中心已打开。登记时将设备名称设为 ' + result.label);
  } else if (['models', 'refresh'].includes(command)) {
    const response = command === 'refresh' ? await request('/admin/refresh', {}) : await request('/admin/models');
    const {models} = await response.json();
    console.table(models.map(({id, name, context, output}) => ({id, name, context, output})));
  } else if (command === 'chat') {
    if (!values.model || !rest.length) throw new Error('用法：chat --model ID [--stream] 文本');
    const response = await request('/v1/chat/completions', {model: values.model, stream: values.stream ?? false,
      messages: [{role: 'user', content: rest.join(' ')}]});
    if (!values.stream) return console.log((await response.json()).choices[0].message.content);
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

main().catch(error => { console.error(error.message); process.exitCode = 1; });
