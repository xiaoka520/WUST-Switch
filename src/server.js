import { randomUUID, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { ResponseCache } from './runtime.js';
import { documents, estimate } from './content.js';
import { errorBody, HttpError, modelList, normalize, output } from './protocol.js';

const {version} = JSON.parse(await readFile(new URL('../package.json',import.meta.url),'utf8'));
let releaseCheck;
async function latestVersion() {
  if (releaseCheck?.expires > Date.now()) return releaseCheck;
  try {
    const res = await fetch('https://api.github.com/repos/xiaoka520/WUST-Switch/releases/latest',
      {signal:AbortSignal.timeout(6000),headers:{'User-Agent':'WUSTSwitch'}});
    if (res.ok) {
      const tag = (await res.json()).tag_name;
      if (/^v?\d+\.\d+\.\d+$/.test(tag)) return releaseCheck = {tag,expires:Date.now()+3600000};
    }
  } catch {}
  throw new HttpError(503,'暂时无法读取 GitHub Release，请稍后再试');
}

const pages = new Map([
  ['/', ['index.html', 'text/html']],
  ['/style.css', ['style.css', 'text/css']],
  ['/insights.js', ['insights.js', 'text/javascript']],
  ['/panel.js', ['panel.js', 'text/javascript']]
]);
const openAIModels = new Set(['/v1/models', '/openai/v1/models']);
const openAIChat = new Set(['/v1/chat/completions', '/openai/v1/chat/completions']);
const nativePath = /^\/(?:openai\/)?v1\/(responses|embeddings(?:\/multimodal)?|rerank|images\/(?:generations|edits))$/;
const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]']);
const loopbackAddresses = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

function json(response, status, body) {
  response.writeHead(status, {'Content-Type': 'application/json; charset=utf-8'});
  response.end(JSON.stringify(body));
}

function hash(value) {
  return createHash('sha256').update(value).digest();
}

async function readBody(request, limitMiB = 8, edit = false) {
  const type = request.headers['content-type'] ?? '';
  const multipart = edit && /^multipart\/form-data;/i.test(type);
  if (!multipart && !/^application\/json(?:;|$)/i.test(type)) {
    throw new HttpError(400, '请求体须为 application/json');
  }
  const limit = limitMiB * 1024 * 1024;
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request.iterator({destroyOnReturn: false})) {
    bytes += chunk.length;
    if (bytes > limit) {
      request.resume();
      throw new HttpError(413, `请求体超过 ${limitMiB} MiB，请减少图片或历史消息`);
    }
    chunks.push(chunk);
  }
  if (multipart) {
    let form;
    try {
      form = await new Response(Buffer.concat(chunks), {headers: {'Content-Type': type}}).formData();
    } catch { throw new HttpError(400, '图片表单格式无效'); }
    const body = Object.create(null);
    const images = [];
    for (const [name, value] of form) {
      if (name === 'image' || name === 'image[]') {
        if (typeof value === 'string') images.push(value);
        else {
          const bytes = Buffer.from(await value.arrayBuffer());
          const mime = bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255 ? 'jpeg' :
            bytes.subarray(0,8).toString('hex') === '89504e470d0a1a0a' ? 'png' :
            bytes.toString('ascii',0,4) === 'RIFF' && bytes.toString('ascii',8,12) === 'WEBP' ? 'webp' : null;
          if (!mime) throw new HttpError(400, '参考图须为 JPEG、PNG 或 WebP');
          images.push('data:image/' + mime + ';base64,' + bytes.toString('base64'));
        }
      } else {
        if (typeof value !== 'string' || Object.hasOwn(body, name)) throw new HttpError(400, '仅 image 可重复或上传文件');
        body[name] = name === 'n' ? Number(value) : ['stream','watermark'].includes(name) &&
          ['true','false'].includes(value) ? value === 'true' : value;
      }
    }
    return {...body, image: images};
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new HttpError(400, 'JSON 请求体无效'); }
}

function formatFor(path, headers) {
  if (path.startsWith('/v1beta/')) return 'gemini';
  if (path.startsWith('/anthropic/') || path === '/v1/messages' || headers['anthropic-version']) return 'anthropic';
  return 'openai';
}

async function* withStops(events, stops) {
  if (!stops?.length) {
    yield* events;
    return;
  }
  const window = Math.max(...stops.map(stop => stop.length)) - 1;
  let pending = '';
  let stopSequence;
  for await (const event of events) {
    if (event.reasoning && !stopSequence) yield event;
    if (event.text && !stopSequence) {
      pending += event.text;
      const first = stops.map(stop => ({stop, at: pending.indexOf(stop)}))
        .filter(match => match.at >= 0).sort((a, b) => a.at - b.at)[0];
      if (first) {
        if (first.at) yield {text: pending.slice(0, first.at)};
        pending = '';
        stopSequence = first.stop;
      } else if (pending.length > window) {
        let end = pending.length - window;
        const previous = pending.charCodeAt(end - 1);
        if (previous >= 0xd800 && previous <= 0xdbff) end--;
        if (end) yield {text: pending.slice(0, end)};
        pending = pending.slice(end);
      }
    }
    if (event.finish) {
      if (pending) yield {text: pending};
      yield stopSequence ? {finish: 'stop_sequence', stopSequence, usage: event.usage} : event;
    }
  }
}

function safeURL(request) {
  const host = request.headers.host ?? '';
  if (!/^(?:[a-z0-9.-]+|\[[a-f0-9:]+\])(?::[0-9]+)?$/i.test(host)) throw new HttpError(400, '无效的服务器地址');
  let base;
  try { base = new URL('http://' + host); }
  catch { throw new HttpError(400, '无效的服务器地址'); }
  if (!request.url?.startsWith('/') || request.url.startsWith('//')) throw new HttpError(400, '无效请求地址');
  const url = new URL(request.url, base);
  if (url.origin !== base.origin) throw new HttpError(400, '无效请求地址');
  return url;
}

function checkOrigin(request, desktopAPI) {
  const raw = request.headers.origin;
  if (desktopAPI && ['null', 'file://', 'app://', 'app://chatbox'].includes(raw)) return;
  let origin;
  try { if (raw) origin = new URL(raw); }
  catch { throw new HttpError(403, '请求来源无效'); }
  const webOrigin = origin && ['http:', 'https:'].includes(origin.protocol) && origin.origin === raw;
  if (desktopAPI && webOrigin && loopbackHosts.has(origin.hostname)) return;
  if (request.headers['sec-fetch-site'] === 'cross-site' ||
      (origin && (!webOrigin || new URL(origin.protocol + '//' + request.headers.host).host !== origin.host))) {
    throw new HttpError(403, '跨站请求已拒绝');
  }
}

async function writeFrame(response, frame, signal) {
  const data = typeof frame.data === 'string' ? frame.data : JSON.stringify(frame.data);
  const contents = (frame.name ? 'event: ' + frame.name + '\n' : '') + 'data: ' + data + '\n\n';
  if (!response.write(contents)) await once(response, 'drain', {signal});
}

function formatError(response, format, status, message) {
  if (!response.headersSent) return json(response, status, errorBody(format, status, message));
  if (response.destroyed) return;
  if (format === 'responses') {
    response.end('event: error\ndata: ' + JSON.stringify({type: 'error', code: 'server_error', message, param: null}) + '\n\n');
    return;
  }
  const event = format === 'anthropic' ? 'event: error\n' : '';
  response.end(event + 'data: ' + JSON.stringify(errorBody(format, status, message)) + '\n\n');
}

export function gateway({agent, usage, schoolSession, key, keys, adminToken, label, listener = 'api', apiOrigin, apiPublicPort,
  webAccess, setWebAccess, lifecycle}) {
  const cache = new ResponseCache();
  const defaultSize = Number(process.env.WS_MAX_BODY_MIB || 256);
  if (!Number.isSafeInteger(defaultSize) || defaultSize < 1 || defaultSize > 256) {
    throw new Error('WS_MAX_BODY_MIB 必须是 1 到 256 的整数');
  }
  const upstream = schoolSession;
  const adminHash = adminToken && hash(adminToken);
  const webSession = adminToken && createHmac('sha256', adminToken).update('wustswitch-web-session').digest('base64url');
  const webHash = webSession && hash(webSession);
  const matchSecret = (value, digest) => typeof value === 'string' && digest && timingSafeEqual(hash(value), digest);
  return createServer(async (request, response) => {
    let format = 'openai';
    const started = Date.now();
    let counted = false;
    let keyId = 'main', release, measuredModel, counts, failed, endpoint, reason;
    const maxBodyMiB = usage?.settings?.body ?? defaultSize;
    const requestId = randomUUID();
    response.setHeader('X-Request-ID',requestId);
    let inferenceStart, firstDelta, lastDelta, queueMs = 0, streaming = false;
    function markDelta() {
      lastDelta = performance.now();
      firstDelta ??= lastDelta;
    }
    function timing() {
      if (inferenceStart == null || signal.aborted || failed) return;
      // Buffered chunks can arrive together. Use the whole inference interval in that case.
      const span = lastDelta - firstDelta;
      return span >= 100 ? {ms: span, kind: 'stream'} :
        {ms: performance.now() - inferenceStart, kind: 'overall'};
    }
    async function begin() {
      if (!usage) return;
      const before = performance.now();
      release = await usage.enter(signal);
      queueMs = Math.round(performance.now()-before);
    }
    function measure(model) {
      if (usage && typeof model === 'string' && model.length <= 256) measuredModel = model;
    }
    const controller = new AbortController();
    response.on('close', () => { if (!response.writableFinished) controller.abort(); });
    const signal = controller.signal;
    signal.wsRetries = usage?.settings?.retries;
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    try {
      const url = safeURL(request);
      const path = url.pathname;
      const isAdmin = path.startsWith('/admin/');
      const method = request.method;
      const bearer = request.headers.authorization?.match(/^Bearer (.+)$/i)?.[1];
      const desktopAPI = listener === 'api' && Boolean(bearer) &&
        loopbackAddresses.has(request.socket.localAddress) && loopbackAddresses.has(request.socket.remoteAddress) &&
        loopbackHosts.has(url.hostname) &&
        ((method === 'GET' && (openAIModels.has(path) || /^\/(?:openai\/)?v1\/models\/[^/:]+$/.test(path))) || (method === 'POST' && (openAIChat.has(path) || nativePath.test(path))));
      // Desktop origin handling is scoped to OpenAI endpoints with explicit bearer authentication.
      checkOrigin(request, desktopAPI);
      format = formatFor(path, request.headers);
      const isPage = pages.has(path);
      if ((listener === 'api' && (isAdmin || isPage)) ||
          (listener === 'web' && !isAdmin && !isPage)) {
        throw new HttpError(404, '此端口未提供该端点');
      }
      if (!isAdmin && method === 'GET' && isPage) {
        const [file, type] = pages.get(path);
        const body = await readFile(new URL('../web/' + file, import.meta.url));
        response.writeHead(200, {'Content-Type': type + '; charset=utf-8'});
        response.end(body);
        return;
      }

      if (path === '/admin/info' && method === 'GET') return json(response, 200, {apiOrigin, apiPublicPort});
      if (path === '/admin/bootstrap' && method === 'POST' && adminToken) {
        const input = await readBody(request);
        if (!matchSecret(input?.token, adminHash)) throw new HttpError(401, '面板管理令牌无效');
        const secure = request.socket.encrypted || request.headers.origin?.startsWith('https://');
        response.setHeader('Set-Cookie', 'ws_admin=' + webSession + '; HttpOnly; SameSite=Strict; Path=/admin' + (secure ? '; Secure' : ''));
        return json(response, 200, {});
      }
      const supplied = bearer ??
        request.headers['x-api-key'] ?? request.headers['x-goog-api-key'] ?? (format === 'gemini' ? url.searchParams.get('key') : null);
      const expected = keys ? await keys.digest() : key && hash(key);
      if (isAdmin && adminHash) {
        const cookieToken = request.headers.cookie?.split(/;\s*/).find(item => item.startsWith('ws_admin='))?.slice(9);
        if (!matchSecret(request.headers['x-ws-admin'], adminHash) && !matchSecret(cookieToken, webHash)) {
          throw new HttpError(401, '请先打开网关管理面板');
        }
      } else if (!matchSecret(supplied, expected)) {
        keyId = !isAdmin && await keys?.identify?.(digest => matchSecret(supplied, digest));
        if (!keyId) throw new HttpError(401, '网关 API 密钥无效');
      }

      if (path === '/admin/update' && adminHash && lifecycle && listener === 'web') {
        const command = method === 'GET' ? {action:'status'} : method === 'POST' ? await readBody(request,1) : null;
        if (!command) throw new HttpError(400,'更新请求无效');
        return json(response,200,await lifecycle.control(command));
      }
      if (lifecycle && (method !== 'GET' || path.endsWith('/models'))) {
        if (lifecycle.draining) throw new HttpError(503,'网关正在切换版本，请稍后重试');
        lifecycle.active++;
        counted = true;
      }

      if (method === 'POST' && path === '/admin/lock' && adminHash) {
        response.setHeader('Set-Cookie', 'ws_admin=; Max-Age=0; HttpOnly; SameSite=Strict; Path=/admin');
        return json(response, 200, {});
      }
      if (path === '/admin/version' && method === 'GET' && adminHash) return json(response,200,await latestVersion());
      if (path === '/admin/renew' && method === 'POST' && adminHash && schoolSession) {
        await readBody(request);
        const ok = await schoolSession.renew();
        return json(response,200,{ok});
      }
      if (path === '/admin/settings' && adminHash && usage?.settings) {
        if (method === 'POST') {
          const patch = await readBody(request);
          await usage.configure(patch);
          agent.checkedAt = 0;
        }
        if (['GET','POST'].includes(method)) return json(response,200,usage.settings);
      }
      if (method === 'GET' && path === '/admin/logs' && adminHash && usage?.logs) {
        const items = usage.logs();
        const cursor = url.searchParams.get('after');
        const offset = cursor ? items.findIndex(r=>r.requestId===cursor) : -1;
        return json(response,200,{items:offset<0?items:items.slice(0,offset),append:offset>=0,
          count:items.length,keys:await keys.list(),retention:usage.settings.retention});
      }
      if (method === 'GET' && path === '/admin/usage/daily' && usage) {
        return json(response, 200, {days: usage.history(), keys: await keys?.list?.() ?? []});
      }
      if (method === 'GET' && path === '/admin/usage' && usage) return json(response, 200, usage.status());
      if (path === '/admin/keys' && keys?.list) {
        if (method === 'GET') return json(response, 200, (await keys.list()).map(k=>({...k,...usage?.keyStats?.(k.id)})));
        if (method === 'POST') {
          const data = await readBody(request);
          if (data?.action && adminHash) return json(response,200,await keys.change(data));
          if (data?.revoke) { await keys.revoke(data.revoke); return json(response, 200, {}); }
          if (schoolSession && schoolSession.status !== 'ready') throw new HttpError(403, '请先登录学校');
          return json(response, 200, await keys.add(data?.name));
        }
      }
      if (method === 'GET' && path === '/admin/status') {
        const current = await schoolSession?.publicState() ?? {state: upstream?.status ?? 'ready'};
        return json(response, 200, {mode: upstream ? 'hiagent' : 'demo', ...current,
          passkeyLabel: upstream ? label : null, version, apiKeyCreated: Boolean(expected) || Boolean((await keys?.list?.())?.some(k=>k.id==='main')), checkedAt: agent.checkedAt ?? null,
          webAccess: webAccess?.()});
      }
      if (method === 'POST' && path === '/admin/web-access' && adminHash && setWebAccess) {
        const {lan} = await readBody(request) ?? {};
        if (typeof lan !== 'boolean') throw new HttpError(400, '请选择面板访问范围');
        return json(response, 200, await setWebAccess(lan));
      }
      if (method === 'POST' && path === '/admin/key' && keys) {
        await readBody(request);
        if (schoolSession && schoolSession.status !== 'ready') await schoolSession.renew();
        if (schoolSession && schoolSession.status !== 'ready') throw new HttpError(403, '请先登录学校，再生成网关 API 密钥');
        return json(response, 200, {key: await keys.issue()});
      }
      if (method === 'POST' && path === '/admin/refresh') {
        await readBody(request);
        const models = await agent.models({fresh: true, signal});
        return json(response, 200, {models});
      }
      if (method === 'POST' && path === '/admin/cleanup-history' && adminHash && listener === 'web' && schoolSession) {
        const {apply} = await readBody(request) ?? {};
        if (typeof apply !== 'boolean') throw new HttpError(400, '请指定预览或删除旧会话');
        return json(response, 200, await agent.cleanupHistory({apply, signal}));
      }
      const actions = {
        '/admin/otp': 'importOTP', '/admin/otp/forget': 'forgetOTP',
        '/admin/login/cancel': 'cancelLogin', '/admin/logout': 'logout',
        '/admin/login': 'startLogin', '/admin/login/password': 'password', '/admin/login/code/send': 'sendCode',
        '/admin/login/code': 'verifyCode', '/admin/login/slider': 'submitSlider',
        '/admin/login/slider/refresh': 'refreshSlider', '/admin/passkey': 'preparePasskey', '/admin/passkey/code': 'passkeyCode',
        '/admin/passkey/finish': 'enroll', '/admin/passkey/login': 'passkeyLogin'
      };
      if (method === 'POST' && Object.hasOwn(actions, path)) {
        if (!schoolSession) throw new HttpError(400, '演示模式使用本地模型');
        const data = await readBody(request);
        return json(response, 200, await schoolSession[actions[path]](data, signal));
      }
      if (method === 'GET' && path === '/admin/models') {
        return json(response, 200, {models: await agent.models({signal})});
      }
      if (method === 'GET' && (openAIModels.has(path) || path === '/anthropic/v1/models' || path === '/v1beta/models')) {
        return json(response, 200, modelList(format, await agent.models({signal})));
      }

      const detail = /^\/(?:openai\/|anthropic\/)?(?:v1|v1beta)\/models\/([^/:]+)$/.exec(path);
      if (detail && method === 'GET') {
        const list = modelList(format, await agent.models({signal}));
        const id = decodeURIComponent(detail[1]);
        const item = (list.data ?? list.models).find(m => m.id === id || m.name === 'models/' + id);
        if (!item) throw new HttpError(404, '未找到该模型');
        return json(response, 200, item);
      }
      if (method === 'POST' && (['/v1/messages/count_tokens','/anthropic/v1/messages/count_tokens','/v1/responses/input_tokens'].includes(path) ||
          /^\/v1beta\/models\/[^/:]+:countTokens$/.test(path))) {
        await begin();
        const tokens = await estimate(await documents(await readBody(request, maxBodyMiB)));
        response.setHeader('X-WS-Token-Estimate', 'o200k_base');
        return json(response, 200, format === 'gemini' ? {totalTokens:tokens} : {input_tokens:tokens});
      }
      const scope = async () => hash(supplied).toString('hex') + ':' + (await schoolSession?.workspace() ?? '');
      const saved = /^\/(?:openai\/)?v1\/responses\/([\w.-]+)(\/cancel)?$/.exec(path);
      if (saved && (saved[2] ? method === 'POST' : ['GET','DELETE'].includes(method))) {
        response.setHeader('X-WS-Response-Storage', 'local');
        return json(response,200,cache.access(await scope(),saved[1],saved[2] ? 'cancel' : method));
      }
      const native = nativePath.exec(path);
      if (method === 'POST' && native) {
        format = native[1] === 'responses' ? 'responses' : 'openai';
        if (!agent.native) throw new HttpError(400, '演示模式不支持原生推理接口');
        await begin();
        endpoint = native[1];
        const body = await readBody(request, maxBodyMiB, endpoint === 'images/edits');
        streaming = body?.stream === true;
        measure(body?.model);
        if (native[1] === 'responses') await documents(body);
        const owner = native[1] === 'responses' && body?.store === true ? await scope() : null;
        if (endpoint === 'responses') inferenceStart = performance.now();
        const result = await agent.native(native[1], body, signal);
        if (!body.stream) {
          if (owner) cache.remember(owner,result);
          counts = result.usage;
          return json(response, 200, result);
        }
        for await (const frame of result) {
          if (frame.name.endsWith('.delta') && frame.data.delta) markDelta();
          if (owner && frame.data.response) cache.remember(owner,frame.data.response,
            ['response.created','response.in_progress'].includes(frame.name) ? controller : undefined);
          if (frame.data.response?.usage) counts = frame.data.response.usage;
          if (frame.name === 'response.failed') failed = 502;
          if (!response.headersSent) response.writeHead(200, {'Content-Type': 'text/event-stream; charset=utf-8',
            'X-Accel-Buffering': 'no'});
          await writeFrame(response, frame, signal);
        }
        return response.end();
      }

      let match;
      const chat = openAIChat.has(path) || path === '/v1/messages' || path === '/anthropic/v1/messages';
      if (method === 'POST' && (chat || (match = /^\/v1beta\/models\/([^/:]+):(generateContent|streamGenerateContent)$/.exec(path)))) {
        let routeModel;
        try { routeModel = match ? decodeURIComponent(match[1]) : undefined; }
        catch { throw new HttpError(400, '模型标识格式无效'); }
        const routeStream = match?.[2] === 'streamGenerateContent';
        await begin();
        const body = await readBody(request, maxBodyMiB);
        endpoint = match ? match[2] : format === 'anthropic' ? 'messages' : 'chat/completions';
        measure(routeModel ?? body?.model);
        const input = normalize(format, await documents(body), routeModel, routeStream);
        streaming = input.stream;
        inferenceStart = performance.now();
        if (format === 'openai' && (body.n > 1 || body.logprobs || body.top_logprobs != null)) {
          if (!agent.candidates) throw new HttpError(400, '演示模式不支持候选输出');
          const reply = await agent.candidates(input,signal);
          if (!input.stream) { counts = reply.usage; return json(response,200,reply); }
          for await (const frame of reply) {
            if (frame.data.choices?.some(c => c.delta?.content || c.delta?.reasoning_content)) markDelta();
            if (frame.data.usage) counts = frame.data.usage;
            if (!response.headersSent) response.writeHead(200, {'Content-Type':'text/event-stream; charset=utf-8','X-Accel-Buffering':'no'});
            await writeFrame(response,frame,signal);
          }
          return response.end();
        }
        const result = output(format, input.model);
        const iterator = withStops(await agent.generate(input, signal), input.stop)[Symbol.asyncIterator]();
        try {
          let next = await iterator.next();
          if (next.done) throw new HttpError(502, '模型未返回数据');
          if (input.stream) {
            response.writeHead(200, {'Content-Type': 'text/event-stream; charset=utf-8', 'X-Accel-Buffering': 'no'});
            for (const frame of result.start(next.value.usage)) await writeFrame(response, frame, signal);
          }
          let combined = '', reasoning = '';
          for (; !next.done; next = await iterator.next()) {
            const event = next.value;
            if (event.text || event.reasoning || event.toolDelta?.length) markDelta();
            if (event.toolDelta) await writeFrame(response, result.toolDelta(event.toolDelta), signal);
            if (event.reasoning && (format === 'openai' || input.includeThoughts)) {
              if (input.stream) { for (const f of [result.reasoning(event.reasoning)].flat()) await writeFrame(response, f, signal); }
              else reasoning += event.reasoning;
            }
            if (event.text) {
              if (input.stream) { for (const f of [result.text(event.text)].flat()) await writeFrame(response, f, signal); }
              else combined += event.text;
            }
            if (event.finish) {
              counts = event.usage;
              if (!input.stream) return json(response, 200, result.result(combined, event.finish, event.usage, event.stopSequence, event.toolCalls, reasoning));
              if (event.toolCalls) {
                for (const frame of result.toolCalls(event.toolCalls)) await writeFrame(response, frame, signal);
              }
              for (const frame of result.end(event.finish, event.usage, input.includeUsage, event.stopSequence)) {
                await writeFrame(response, frame, signal);
              }
              response.end();
              return;
            }
          }
          throw new HttpError(502, '模型响应未完整结束');
        } finally {
          await iterator.return();
        }
      }
      throw new HttpError(404, '此网关未提供该端点');
    } catch (error) {
      if (signal.aborted || response.destroyed) return response.destroy();
      const status = error instanceof HttpError ? error.status : 502;
      failed = status;
      if (error instanceof HttpError) {
        // Persist only fixed diagnostics, never upstream text or parameter values.
        reason = ['流提前结束','可用额度不足','并发请求超限','每分钟 Token 数超限','每分钟请求数超限',
          '上下文超限','请求体超过','请检查工具定义','请检查思考设置','当前模型不支持音频输入',
          '当前上游账号未开通联网搜索','模型密钥','请检查结构化输出设置','模型与接口不匹配']
          .find(label=>error.message.includes(label));
        if (reason === '流提前结束') reason = 'stream_ended';
      }
      if (process.env.WS_API_TRACE === '1' && !(error instanceof HttpError)) {
        const frames = String(error?.stack ?? '').split('\n').slice(1).flatMap(line => line.match(/\/src\/[a-z-]+\.js:\d+:\d+/g) ?? []);
        const cause = error?.cause?.code;
        console.info('[gateway] ' + JSON.stringify({event: 'request_failed', type: error?.name,
          cause: typeof cause === 'string' && /^[A-Z_]{2,40}$/.test(cause) ? cause : undefined, frames: frames.slice(0, 4)}));
      }
      if (!response.headersSent && error?.retryAfter) response.setHeader('Retry-After', error.retryAfter);
      formatError(response, format, status, error instanceof HttpError ? error.message : '模型网关暂不可用');
    } finally {
      if (counted) lifecycle.active--;
      release?.();
      if (measuredModel) usage.record(measuredModel, signal.aborted ? 499 : failed ?? response.statusCode, counts,
        {endpoint, keyId, requestId, queueMs, streaming, retries:signal.wsRetryCount ?? 0,
          source:signal.aborted ? '客户端' : signal.wsUpstream ? 'HiAgent' : '网关',
          ttft:firstDelta == null ? null : Math.round(firstDelta-inferenceStart), duration: Date.now() - started, reason: signal.aborted ? undefined : reason}, timing());
    }
  });
}
