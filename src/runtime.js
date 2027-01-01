import {settings} from './settings.js';
import {createHash, randomBytes} from 'node:crypto';
import {join} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {HttpError} from './protocol.js';
import {readPrivate, savePrivate} from './private-store.js';

export function credentials(directory) {
  const file = join(directory, 'gateway-key.json');
  const digest = key => key && createHash('sha256').update(key).digest();
  let current = readPrivate(file).then(data => data ?? {extra: []});
  function update(fn) {
    const old = current;
    const writing = old.then(async data => {
      const next = fn(data);
      if (data !== next) await savePrivate(file, next);
      return next;
    });
    current = writing.catch(() => old);
    return writing;
  }
  const generate = () => 'ws-' + randomBytes(32).toString('hex');
  return {
    async digest() { const data = await current; return data.main?.paused ? undefined : digest(data.key); },
    async identify(matches) {
      return ((await current).extra ?? []).find(k => !k.paused && matches(Buffer.from(k.hash, 'hex')))?.id;
    },
    async issue() { return (await update(data => data.key ? data : {...data, main:{created:Date.now()}, key: generate()})).key; },
    async list() {
      const data = await current;
      const items = (data.extra ?? []).map(({id, name, created, paused}) => ({id, name, created, paused}));
      if (data.key) items.unshift({id: 'main', name: '默认密钥', ...data.main});
      return items;
    },
    async add(name) {
      if (typeof name !== 'string' || !name.trim() || name.length > 64) throw new HttpError(400, '请输入 1 至 64 字的名称');
      const key = generate();
      const item = {created:Date.now(), name: name.trim(), id: randomBytes(8).toString('hex'), hash: digest(key).toString('hex')};
      await update(data => {
        if ((data.extra?.length ?? 0) >= 100) throw new HttpError(400, '附加密钥已达上限');
        return {...data, extra: [...(data.extra ?? []), item]};
      });
      return {key};
    },
    async change({id, action, name}) {
      const key = action === 'rotate' ? generate() : null;
      await update(data => {
        const main = id === 'main';
        const item = main ? data.key && {...data.main} : data.extra?.find(k => k.id === id);
        if (!item) throw new HttpError(404,'密钥不存在');
        const next = {...item};
        if (key) {
          if (!main) next.hash = digest(key).toString('hex');
        } else if (action === 'rename' && typeof name === 'string' && name.trim() && name.length <= 64) {
          next.name = name.trim();
        } else if (['pause','resume'].includes(action)) next.paused = action === 'pause';
        else throw new HttpError(400,'请检查密钥操作或名称');
        return main ? {...data, main:next, key:key ?? data.key} :
          {...data, extra:data.extra.map(k => k.id === id ? next : k)};
      });
      return key ? {key} : {};
    },
    async revoke(id) {
      if (id === 'main') throw new HttpError(400, '默认密钥不可撤销');
      await update(data => ({...data, extra: (data.extra ?? []).filter(k => k.id !== id)}));
    }
  };
}

export async function runtime(directory) {
  const config = await settings(directory);
  const opts = config.values;
  const detailFile = join(directory, 'requests.json');
  const {recent = [], totals = {}} = await readPrivate(detailFile) ?? {};
  const byKey = new Map(Object.entries(totals));
  function trim() {
    const cutoff = Date.now() - opts.retention * 86400000;
    while (recent.length && (!opts.retention || recent.length > 5000 || recent.at(-1).at < cutoff)) recent.pop();
  }
  const initialCount = recent.length;
  trim();
  if (initialCount !== recent.length) await savePrivate(detailFile,{recent,totals});
  const file = join(directory, 'usage.json');
  const rows = new Map(Object.entries(await readPrivate(file) ?? {}));
  // Keep the legacy all-time file intact. Daily counters use Beijing dates regardless of container TZ.
  const historyFile = join(directory, 'usage-daily.json');
  const day = at => new Date(at + 8 * 3600000).toISOString().slice(0, 10);
  const daily = new Map();
  for (const [date, groups] of Object.entries(await readPrivate(historyFile) ?? {})) {
    daily.set(date, Object.fromEntries(Object.entries(groups).map(([k, v]) => [k, new Map(Object.entries(v))])));
  }
  function prune(at) {
    const oldest = day(at - 29 * 86400000);
    for (const date of daily.keys()) if (date < oldest) daily.delete(date);
  }
  function serialize(groups) {
    return Object.fromEntries(Object.entries(groups).map(([key, values]) => [key, Object.fromEntries(values)]));
  }
  function history() {
    const at = Date.now();
    prune(at);
    return Array.from({length:30}, (_, i) => {
      const date = day(at - (29 - i) * 86400000);
      const groups = daily.get(date);
      return {date, ...serialize(groups ?? {})};
    });
  }
  if (!byKey.size) {
    for (const groups of daily.values()) for (const [id,row] of groups.key ?? []) {
      const total = byKey.get(id) ?? {requests:0,tokens:0};
      total.requests += row.requests;
      total.tokens += row.input + row.output;
      byKey.set(id,total);
    }
  }
  // Coalesce writes when several requests finish together.
  let writing = false, dirty = false;
  async function persist() {
    dirty = true;
    if (writing) return;
    writing = true;
    while (dirty) {
      dirty = false;
      try {
        const snapshot = Object.fromEntries(Array.from(daily, ([date, groups]) => [date, serialize(groups)]));
        await Promise.all([
          savePrivate(file, Object.fromEntries(rows)),
          savePrivate(historyFile, snapshot),
          savePrivate(detailFile,{recent,totals:Object.fromEntries(byKey)})
        ]);
      } catch { console.warn('用量保存失败'); }
    }
    writing = false;
  }
  const queue = [];
  let active = 0;
  function drain() {
    while (queue.length && active < opts.limit) { active++; queue.shift()(); }
  }
  // Keep rolling counters independent from optional request logging.
  const minutes = new Map();
  function tick(at,tokens) {
    const second = Math.floor(at/1000);
    const bucket = minutes.get(second) ?? {requests:0,tokens:0};
    bucket.requests++;
    bucket.tokens += tokens;
    minutes.set(second,bucket);
    for (const t of minutes.keys()) if (t <= second-60) minutes.delete(t);
  }
  for (const r of recent) if (r.at>Date.now()-60000) tick(r.at,r.input+r.output);
  const samples = [];
  const sample = () => {
    samples.push({at:Date.now(),active,queued:queue.length});
    if (samples.length > 60) samples.shift();
  };
  sample();
  setInterval(sample,10000).unref();
  const cleanup = setInterval(() => {
    const length = recent.length;
    trim();
    if (length !== recent.length) void persist();
  },60000);
  cleanup.unref();
  return {
    settings: opts,
    async flush() { while (writing) await wait(20); },
    async configure(patch) { await config.save(patch); drain(); trim(); await persist(); },
    logs() { trim(); return recent; },
    keyStats(id) { return byKey.get(id); },
    async enter(signal) {
      signal.throwIfAborted();
      if (active < opts.limit) active++;
      else {
        if (queue.length >= opts.queue) throw new HttpError(429, '网关等待队列已满');
        await new Promise((resolve, reject) => {
          const resume = () => { signal.removeEventListener('abort', cancel); resolve(); };
          const cancel = () => { queue.splice(queue.indexOf(resume), 1); reject(signal.reason); };
          queue.push(resume);
          signal.addEventListener('abort', cancel, {once:true});
        });
      }
      return () => { active--; drain(); };
    },
    history,
    status() {
      trim();
      const minute = [...minutes].filter(([t])=>t>Math.floor(Date.now()/1000)-60).map(([,v])=>v);
      return {active, limit:opts.limit, queued:queue.length, samples, uptime:process.uptime(),
        today:serialize(daily.get(day(Date.now())) ?? {}).model ?? {},
        rpm:minute.reduce((n,r)=>n+r.requests,0), tpm:minute.reduce((n,r)=>n+r.tokens,0),
        recent:recent.slice(0,100), models: Object.fromEntries(rows)}; },
    record(model, status, usage, details, timing) {
      const at = Date.now();
      const count = n => Number.isSafeInteger(n) && n >= 0 ? n : 0;
      // HiAgent emits both token dialects and fills the unused one with zeros.
      const input = count(usage?.input_tokens) || count(usage?.prompt_tokens) || count(usage?.input);
      const output = count(usage?.output_tokens) || count(usage?.completion_tokens) || count(usage?.output);
      const cached = [usage?.input_tokens_details?.cached_tokens, usage?.prompt_tokens_details?.cached_tokens,
        usage?.cache_read_input_tokens, usage?.cached, usage?.raw?.input_tokens_details?.cached_tokens,
        usage?.raw?.cache_read_input_tokens].filter(n => Number.isSafeInteger(n) && n >= 0);
      tick(at,input+output);
      const keyId = details?.keyId ?? 'main';
      const total = byKey.get(keyId) ?? {requests:0,tokens:0};
      total.lastAt = at;
      byKey.set(keyId,total);
      if (details && opts.retention) {
        recent.unshift({at,model,status,...details,input,output,cached:cached.length ? Math.min(input,Math.max(...cached)) : null,
          tps:timing?.ms >= 1 && output ? output * 1000 / timing.ms : null, kind:timing?.kind});
        trim();
      }
      if (!model || status === 404 || status === 400 || (!rows.has(model) && rows.size >= 512)) {
        void persist();
        return;
      }
      total.requests++;
      total.tokens += input + output;
      function accumulate(map, id) {
        const row = map.get(id) ?? {requests:0, errors:0, input:0, output:0, cached:0, measured:0};
        row.requests++;
        row.errors += Number(status >= 400);
        row.input += input;
        row.output += output;
        if (cached.length && input) {
          row.measured += input;
          row.cached += Math.min(input, Math.max(...cached));
        }
        map.set(id, row);
        return row;
      }
      const row = accumulate(rows, model);
      row.lastAt = at;
      row.lastStatus = status;
      if (timing && status < 400) {
        row.lastGeneration = {at, kind: timing.kind, tps: output && timing.ms >= 1 ? output * 1000 / timing.ms : null};
      }
      const date = day(at);
      const groups = daily.get(date) ?? {model:new Map(), key:new Map(), endpoint:new Map()};
      accumulate(groups.model, model);
      accumulate(groups.key, details?.keyId ?? 'main');
      accumulate(groups.endpoint, details?.endpoint ?? '其他');
      daily.set(date, groups);
      prune(at);
      persist();
    }
  };
}

// Share one retry budget across rate limits and pre-output failures.
export async function retryLimited(send, signal, retryBeforeOutput = false) {
  let recoveredOnce = false;
  for (let i = 0;; i++) {
    signal?.throwIfAborted();
    try { return await send(); }
    catch (e) {
      if (signal?.aborted || i >= (signal?.wsRetries ?? 2)) throw e;
      if (retryBeforeOutput && !recoveredOnce && (e.upstreamTimeout || e.emptyResponsesStream)) {
        recoveredOnce = true;
      } else if (e.status !== 429 || e.message.includes('额度不足')) throw e;
      const seconds = e.retryAfter == null ? 2 ** i :
        /^\d+$/.test(e.retryAfter) ? Number(e.retryAfter) : (Date.parse(e.retryAfter) - Date.now()) / 1000;
      if (!Number.isFinite(seconds) || seconds > 15) throw e;
      await wait(Math.max(1, seconds) * 1000, null, {signal});
      if (signal) signal.wsRetryCount = i + 1;
    }
  }
}

// The campus service accepts previous_response_id but has no GET endpoint.
// This cache holds only explicitly stored responses. Never write prompts to disk.
export class ResponseCache {
  #items = new Map();
  #bytes = 0;

  #drop(id) {
    this.#bytes -= this.#items.get(id)?.bytes ?? 0;
    this.#items.delete(id);
  }

  remember(scope, response, controller) {
    if (!response?.id) return;
    const id = scope + ':' + response.id;
    this.#drop(id);
    const bytes = Buffer.byteLength(JSON.stringify(response));
    if (bytes > 8 * 1024 * 1024) return;
    while (this.#items.size >= 128 || this.#bytes + bytes > 32 * 1024 * 1024) {
      this.#drop(this.#items.keys().next().value);
    }
    const item = {response, controller, bytes, expires:Date.now()+3600000};
    this.#items.set(id,item);
    this.#bytes += bytes;
    setTimeout(() => {
      if (this.#items.get(id)?.expires <= Date.now()) this.#drop(id);
    },3600001).unref();
  }

  access(scope, responseId, action) {
    const id = scope + ':' + responseId;
    const item = this.#items.get(id);
    if (!item || item.expires <= Date.now()) throw new HttpError(404,'本机没有该响应记录');
    if (action === 'DELETE') {
      this.#drop(id);
      return {id:responseId, object:'response.deleted', deleted:true};
    }
    if (action === 'cancel') {
      if (!item.controller) throw new HttpError(409,'该响应不在生成中');
      item.controller.abort();
      item.controller = undefined;
      item.response.status = 'cancelled';
    }
    return item.response;
  }
}
