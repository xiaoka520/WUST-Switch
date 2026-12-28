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
    async digest() { return digest((await current).key); },
    async identify(matches) {
      return ((await current).extra ?? []).find(k => matches(Buffer.from(k.hash, 'hex')))?.id;
    },
    async issue() { return (await update(data => data.key ? data : {...data, key: generate()})).key; },
    async list() {
      const data = await current;
      const items = (data.extra ?? []).map(({id, name}) => ({id, name}));
      if (data.key) items.unshift({id: 'main', name: '默认密钥'});
      return items;
    },
    async add(name) {
      if (typeof name !== 'string' || !name.trim() || name.length > 64) throw new HttpError(400, '请输入 1 至 64 字的名称');
      const key = generate();
      const item = {name: name.trim(), id: randomBytes(8).toString('hex'), hash: digest(key).toString('hex')};
      await update(data => {
        if ((data.extra?.length ?? 0) >= 100) throw new HttpError(400, '附加密钥已达上限');
        return {...data, extra: [...(data.extra ?? []), item]};
      });
      return {key};
    },
    async revoke(id) {
      if (id === 'main') throw new HttpError(400, '默认密钥不可撤销');
      await update(data => ({...data, extra: (data.extra ?? []).filter(k => k.id !== id)}));
    }
  };
}

export async function runtime(directory) {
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
          savePrivate(historyFile, snapshot)
        ]);
      } catch { console.warn('用量保存失败'); }
    }
    writing = false;
  }
  const limit = Number(process.env.WS_CONCURRENCY ?? 32);
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('WS_CONCURRENCY 必须为正整数');
  const queue = [];
  const recent = [];
  let active = 0;
  return {
    async enter(signal) {
      signal.throwIfAborted();
      if (active < limit) active++;
      else {
        if (queue.length >= 32) throw new HttpError(429, '网关等待队列已满');
        await new Promise((resolve, reject) => {
          const resume = () => { signal.removeEventListener('abort', cancel); resolve(); };
          const cancel = () => { queue.splice(queue.indexOf(resume), 1); reject(signal.reason); };
          queue.push(resume);
          signal.addEventListener('abort', cancel, {once:true});
        });
      }
      return () => { if (queue.length) queue.shift()(); else active--; };
    },
    history,
    status() { return {active, limit, queued: queue.length, recent, models: Object.fromEntries(rows)}; },
    record(model, status, usage, details, timing) {
      // Keep only bounded diagnostic metadata in memory, including rejected requests.
      if (details) {
        recent.unshift({at: Date.now(), model, status, ...details});
        if (recent.length > 100) recent.pop();
      }
      if (!model || status === 404 || status === 400 || (!rows.has(model) && rows.size >= 512)) return;
      const at = Date.now();
      const count = n => Number.isSafeInteger(n) && n >= 0 ? n : 0;
      // HiAgent emits both token dialects and fills the unused one with zeros.
      const input = count(usage?.input_tokens) || count(usage?.prompt_tokens) || count(usage?.input);
      const output = count(usage?.output_tokens) || count(usage?.completion_tokens) || count(usage?.output);
      const cached = [usage?.input_tokens_details?.cached_tokens, usage?.prompt_tokens_details?.cached_tokens,
        usage?.cache_read_input_tokens, usage?.cached, usage?.raw?.input_tokens_details?.cached_tokens,
        usage?.raw?.cache_read_input_tokens].filter(n => Number.isSafeInteger(n) && n >= 0);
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

// Only retry an explicit upstream rejection, before any inference data has been delivered.
export async function retryLimited(send, signal) {
  for (let i = 0;; i++) {
    try { return await send(); }
    catch (e) {
      if (e.status !== 429 || i >= 2 || e.message.includes('额度不足')) throw e;
      const seconds = e.retryAfter == null ? 2 ** i :
        /^\d+$/.test(e.retryAfter) ? Number(e.retryAfter) : (Date.parse(e.retryAfter) - Date.now()) / 1000;
      if (!Number.isFinite(seconds) || seconds > 15) throw e;
      await wait(Math.max(1, seconds) * 1000, null, {signal});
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
