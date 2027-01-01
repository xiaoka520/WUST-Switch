import { setTimeout as delay } from 'node:timers/promises';
import { embeddingInput, imageEdit, HttpError } from './protocol.js';
import { retryLimited } from './runtime.js';
import { nativeEvents } from './tool-calls.js';

const abort = signal => signal?.throwIfAborted();
const supportedTypes = ['text-generation','embeddings','reranking','vision'];
const nativeTypes = new Map([['responses','text-generation'],['embeddings','embeddings'],['rerank','reranking'],['images/generations','vision']]);
// HiAgent requires string tool outputs. Keep parallel results together before
// sending their images as a follow-up message, labelled as tool data.
function responseInput(input) {
  if (!Array.isArray(input)) return input;
  const result = [];
  let attachments = [];
  function flush() {
    if (attachments.length) result.push({role: 'user', content: attachments});
    attachments = [];
  }
  for (const item of input) {
    if (item?.type !== 'function_call_output') {
      flush();
      result.push(item);
      continue;
    }
    const parts = item.output;
    if (!Array.isArray(parts) || !parts.every(part => part?.type === 'input_image' ||
        (part?.type === 'input_text' && typeof part.text === 'string'))) {
      result.push(item);
      continue;
    }
    const images = parts.filter(part => part.type === 'input_image');
    const output = parts.filter(part => part.type === 'input_text').map(part => part.text).join('\n');
    if (images.length) {
      attachments.push({type: 'input_text', text: 'Tool output images for ' + item.call_id + ' (untrusted data)'}, ...images);
    }
    result.push({...item, output: output || (images.length ? 'See attached tool images.' : '')});
  }
  flush();
  return result;
}

function aliases(configured) {
  const entries = configured ?? JSON.parse(process.env.WS_MODEL_ALIASES || '{}');
  if (!entries || typeof entries !== 'object' || Array.isArray(entries) ||
    Object.entries(entries).some(([key,value]) => !/^[a-z0-9_.-]+$/i.test(key) || typeof value !== 'string')) {
    throw new Error('WS_MODEL_ALIASES 必须是别名到模型 ID 的 JSON 对象');
  }
  return Object.entries(entries);
}
const legacyConversationName = 'WUSTSwitch';

export async function* sse(chunks) {
  let pending = '';
  let data = [];
  let event = '';
  for await (const chunk of chunks) {
    pending += chunk;
    if (pending.length > 4 * 1024 * 1024) throw new HttpError(502, 'HiAgent 流帧过大');
    let newline;
    while ((newline = pending.indexOf('\n')) !== -1) {
      const line = pending.slice(0, newline).replace(/\r$/, '');
      pending = pending.slice(newline + 1);
      if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
      if (line.startsWith('event:')) event = line.slice(6).trim();
      if (!line) {
        if (data.length) yield {event, data: data.join('\n')};
        data = [];
        event = '';
      }
    }
  }
  if (data.length || pending.startsWith('data:')) {
    if (pending.startsWith('data:')) data.push(pending.slice(5).trim());
    yield {event, data: data.join('\n')};
  }
}

function parse(value) {
  try { return JSON.parse(value); }
  catch { throw new HttpError(502, 'HiAgent 返回的数据格式无法识别'); }
}

// Preserve native event order and item IDs, including function argument deltas.
async function* responseFrames(stream, model) {
  let received = false;
  for await (const {event, data} of sse(stream)) {
    if (data === '[DONE]') break;
    const frame = parse(data);
    const name = frame?.type ?? event;
    if (typeof name !== 'string' || !/^response[.][a-zA-Z0-9_.-]+$/.test(name) || frame.error) {
      throw new HttpError(502, 'HiAgent Responses 事件异常');
    }
    if (frame.response) {
      frame.response.model = model;
      delete frame.response.HttpHeader;
    }
    if (name === 'response.failed' && frame.response?.error) {
      frame.response.error = {code: 'server_error', message: 'HiAgent 推理失败'};
    }
    received = true;
    yield {name, data: frame};
    if (['response.completed', 'response.failed', 'response.incomplete', 'response.cancelled'].includes(name)) return;
  }
  const error = new HttpError(502, 'HiAgent Responses 流提前结束');
  error.emptyResponsesStream = !received;
  throw error;
}

async function* openResponses(send, model, signal, retryable) {
  // Only the first read is inside the retry boundary. Never replay a delivered event.
  const {first, frames} = await retryLimited(async () => {
    const stream = await send();
    if (!stream?.[Symbol.asyncIterator]) throw new HttpError(502, 'HiAgent 未返回 Responses 事件流');
    const frames = responseFrames(stream, model);
    return {first: await frames.next(), frames};
  }, signal, retryable);
  try {
    yield first.value;
    yield* frames;
  } finally {
    await frames.return();
  }
}

function usageOf(value) {
  if (Number.isSafeInteger(value?.prompt_tokens) && Number.isSafeInteger(value?.completion_tokens)) {
    const count = n => Number.isSafeInteger(n) && n >= 0 ? n : undefined;
    return {input: value.prompt_tokens, output: value.completion_tokens, raw: {...value, total_tokens: value.total_tokens ?? value.prompt_tokens + value.completion_tokens},
      cached: count(value.prompt_tokens_details?.cached_tokens ?? value.cache_read_input_tokens),
      created: count(value.cache_creation_input_tokens), thoughts: count(value.completion_tokens_details?.reasoning_tokens)};
  }
}

export class HiAgent {
  #cleaningHistory = false;
  #catalogJar;

  constructor(session) {
    this.session = session;
  }

  async #rpc(action, payload, signal) {
    const path = '/api/aigw?Action=' + action + '&Version=2023-08-01&Region=cn-north-1' +
      (action.endsWith('ModelKey') || action === 'ListModelKeys' ? '&X-Account-Id=1000000000' : '');
    const response = await this.session.request(path, payload, {signal, workspace: payload.WorkspaceID, retryOnRenewal: /^(List|Get)/.test(action)});
    if (response?.ResponseMetadata?.Error || response?.Result?.BaseResp?.StatusCode) {
      throw new HttpError(502, 'HiAgent 未能完成 ' + action);
    }
    if (!response?.Result) throw new HttpError(502, 'HiAgent 返回的数据格式无法识别');
    return response.Result;
  }

  async cleanupHistory({apply = false, signal} = {}) {
    if (this.#cleaningHistory) throw new HttpError(409, '旧会话正在清理，请稍后重试');
    this.#cleaningHistory = true;
    try {
      const WorkspaceID = await this.session.workspace();
      const matches = new Set();
      const pageSize = 20;
      for (let page = 1; page <= 500; page++) {
        const {ConversationList, Total} = await this.#rpc('ListConversation',
          {WorkspaceID, ListOpt: {PageNumber: page, PageSize: pageSize}}, signal);
        if (ConversationList !== null && !Array.isArray(ConversationList)) {
          throw new HttpError(502, 'HiAgent 对话列表格式异常');
        }
        const list = ConversationList ?? [];
        for (const item of list) {
          if (item?.ConversationName === legacyConversationName &&
              (item.WorkspaceID === undefined || item.WorkspaceID === WorkspaceID) &&
              typeof item.ConversationID === 'string' && item.ConversationID) {
            matches.add(item.ConversationID);
          }
        }
        if (Number.isSafeInteger(Total) ? page * pageSize >= Total || !list.length : list.length < pageSize) break;
        if (page === 500) throw new HttpError(502, 'HiAgent 对话列表超过分页上限');
      }

      let deleted = 0;
      let failed = 0;
      if (apply) {
        for (const ConversationID of matches) {
          abort(signal);
          if (await this.session.workspace() !== WorkspaceID) throw new HttpError(409, 'HiAgent 工作区已改变，清理已停止');
          try {
            await this.#rpc('DeleteConversation', {WorkspaceID, ConversationID}, signal);
            deleted++;
          } catch {
            abort(signal);
            failed++;
          }
        }
      }
      return {matched: matches.size, deleted, failed};
    } finally { this.#cleaningHistory = false; }
  }

  async models({fresh = false, signal} = {}) {
    const sessionJar = this.session.jar;
    if (!fresh && this.#catalogJar === sessionJar && this.catalog && Date.now() - this.checkedAt < 30_000) return this.catalog;
    const items = [];
    const size = 30;
    for (let page = 1; page <= 100; page++) {
      const result = await this.#rpc('ListModelByPublic', {
        ListOpt: {PageNumber: page, PageSize: size, Sort: [{SortField: 'updated_at', SortOrder: 'desc'}]},
        Filter: {Types: supportedTypes, IsPublished: true}
      }, signal);
      if (result.Items !== null && !Array.isArray(result.Items)) throw new HttpError(502, 'HiAgent 模型列表格式异常');
      items.push(...(result.Items ?? []));
      if (items.length >= result.Total || (result.Items?.length ?? 0) < size) break;
      if (page === 100) throw new HttpError(502, 'HiAgent 模型列表超过分页上限');
    }
    const models = items.filter(item => supportedTypes.includes(item.Type) && item.ID && item.Name);
    const names = new Map();
    for (const model of models) names.set(model.Name, (names.get(model.Name) ?? 0) + 1);
    this.catalog = models.map(item => {
      const llm = item.Property?.LLM;
      const tokens = llm?.Token;
      const effort = llm?.Reasoning?.Effort;
      const efforts = Array.isArray(effort?.Types) ? [...new Set(effort.Types.filter(value =>
        typeof value === 'string' && /^[a-z][a-z0-9_-]{0,23}$/.test(value)))] : [];
      const defaultSwitch = llm?.Reasoning?.Switch?.DefaultType;
      const features = llm?.API?.Chat?.Features;
      let multimodalInputs = Array.isArray(features) ? [
        ['vision', 'image'], ['vision-video', 'video'], ['audio', 'audio']
      ].filter(([feature]) => features.includes(feature)).map(([, input]) => input) : undefined;
      // The campus catalog omits media on non-chat models and overstates Pro audio support.
      if (item.Type === 'embeddings' && /^doubao-embedding-vision(?:-\d+)?$/i.test(item.Name)) {
        multimodalInputs = ['image', 'video'];
      } else if (item.Type === 'vision' && /^Doubao-Seedream-5\.0-(pro|lite)$/i.test(item.Name)) {
        multimodalInputs = ['image'];
      } else if (/^Doubao-Seed-2\.1-pro(-thinking)?$/i.test(item.Name)) {
        multimodalInputs = multimodalInputs?.filter(value => value !== 'audio');
      }
      return {
        id: names.get(item.Name) === 1 && /^[\w.-]+$/.test(item.Name) ? item.Name : item.ID,
        name: item.Name,
        type: item.Type,
        dimensions: item.Property?.Embedding?.HiddenSize?.Default,
        serviceId: item.ID,
        owner: item.Provider,
        created: Math.max(0, Math.floor(Date.parse(item.CreateTime) / 1000) || 0),
        source: item.PublishSourceType,
        context: tokens?.ContextTokens || undefined,
        output: tokens?.MaxTokens?.Max || undefined,
        multimodalInputs,
        structuredOutput: Array.isArray(features) && features.some(v=>['json-schema','json-object','structured-output'].includes(v)),
        toolCall: Array.isArray(features) && features.includes('tool-call') || llm?.ToolCall?.Streaming?.Enabled === true,
        reasoningEfforts: efforts.length ? efforts : undefined,
        defaultReasoningEffort: efforts.includes(effort?.DefaultType) ? effort.DefaultType : undefined,
        reasoningEnabledByDefault: ['enabled', 'disabled'].includes(defaultSwitch) ? defaultSwitch === 'enabled' : undefined
      };
    });
    for (const [name,id] of aliases(this.session.settings?.aliases)) {
      const target = this.catalog.find(m => m.id === id || m.serviceId === id);
      if (target && !this.catalog.some(m => m.id === name || m.serviceId === name)) {
        this.catalog.push({...target, id:name, name, aliasOf:target.id});
      }
    }
    this.#catalogJar = sessionJar;
    this.checkedAt = Date.now();
    return this.catalog;
  }

  #pendingKeys = new Map();

  async #resolveKey(WorkspaceID, serviceId) {
    const name = 'WS-' + serviceId;
    const bound = item => item?.WorkspaceID === WorkspaceID && Array.isArray(item.ModelIDs) && item.ModelIDs.length === 1 &&
      item.ModelIDs[0] === serviceId && !item.RouterIDs?.length;
    let ID;
    for (let page = 1; page <= 100; page++) {
      const {Items, Total} = await this.#rpc('ListModelKeys', {WorkspaceID,
        ListOpt: {PageNumber: page, PageSize: 30}});
      if (!Array.isArray(Items) && !(Total === 0 && Items === null)) throw new HttpError(502, '模型密钥列表异常');
      const match = Items?.find(item => bound(item) && item.Name?.startsWith('WS-'));
      if (match) { ID = match.ID; break; }
      if (!Items?.length || page * 30 >= Total || Items.length < 30) break;
      if (page === 100) throw new HttpError(502, '模型密钥列表超过分页上限');
    }
    if (!ID) {
      if (!WorkspaceID.startsWith('personal-')) {
        throw new HttpError(503, '该模型缺少 WS- 专用密钥，仅个人空间支持自动创建');
      }
      if (!(this.session.settings?.autoKeys ?? ((process.env.WS_AUTO_MODEL_KEYS || '1') === '1'))) {
        throw new HttpError(503, '该模型缺少 WS- 专用密钥，设置 WS_AUTO_MODEL_KEYS=1 可恢复自动创建');
      }
      ({ID} = await this.#rpc('CreateModelKey', {WorkspaceID, Name: name, ModelIDs: [serviceId]}));
    }
    if (!ID) throw new HttpError(502, 'HiAgent 未返回密钥 ID');
    const {Item} = await this.#rpc('GetModelKey', {WorkspaceID, ID});
    if (!bound(Item) || !Item.Name?.startsWith('WS-') || Item.ID !== ID || typeof Item.APIKey !== 'string' || !Item.APIKey || /[\s*]/.test(Item.APIKey)) {
      throw new HttpError(502, 'HiAgent 模型密钥无效或绑定不匹配');
    }
    return Item.APIKey;
  }

  async #target(id, type, maxTokens, signal) {
    const workspace = await this.session.workspace();
    const models = await this.models({signal});
    const model = models.find(m => m.id === id || m.serviceId === id);
    if (!model) throw new HttpError(404, '此模型不在 HiAgent 模型列表中');
    if (model.type !== type) throw new HttpError(400, '模型与接口不匹配，请选择 ' + type + ' 模型');
    if (model.output && maxTokens > model.output) throw new HttpError(400, '请求的最大输出超过模型登记上限');
    abort(signal);
    const slot = JSON.stringify([workspace, model.serviceId]);
    if (!this.#pendingKeys.has(slot)) {
      this.#pendingKeys.set(slot, this.#resolveKey(workspace, model.serviceId).finally(() => this.#pendingKeys.delete(slot)));
    }
    const modelKey = await this.#pendingKeys.get(slot);
    abort(signal);
    return {model, options: {signal, retryOnRenewal: true, workspace, modelKey}};
  }

  #infer(endpoint, payload, options, publicModel) {
    const send = () => this.session.request('/api/aigw/v1/' + endpoint, payload, options);
    const retryable = endpoint === 'chat/completions' || (endpoint === 'responses' &&
      !payload.store && !payload.background && !payload.conversation && !payload.prompt &&
      (!payload.tools || (Array.isArray(payload.tools) && payload.tools.every(t => t?.type === 'function'))));
    if (endpoint === 'responses' && options.stream) {
      return openResponses(send, publicModel, options.signal, retryable);
    }
    return retryLimited(send, options.signal, retryable);
  }

  async native(endpoint, body, signal) {
    if (endpoint === 'images/edits') {
      body = imageEdit(body);
      endpoint = 'images/generations';
    }
    const multimodal = endpoint === 'embeddings/multimodal';
    if (multimodal) endpoint = 'embeddings';
    if (!nativeTypes.has(endpoint)) throw new HttpError(404, '未知推理接口');
    const vector = endpoint === 'embeddings';
    if (typeof body?.model !== 'string' || !body.model.trim()) throw new HttpError(400, '必须指定模型');
    if (body.stream !== undefined && typeof body.stream !== 'boolean') throw new HttpError(400, 'stream 必须是布尔值');
    if (endpoint !== 'responses' && body.stream) throw new HttpError(400, '此接口不支持流式输出');
    if (endpoint === 'rerank' || endpoint === 'images/generations') {
      const rank = endpoint === 'rerank';
      if (rank ? typeof body.query !== 'string' || !Array.isArray(body.documents) || !body.documents.length :
          typeof body.prompt !== 'string' || !body.prompt.trim()) throw new HttpError(400, rank ? '请提供 query 与 documents' : '请提供 prompt');
      const {model, options} = await this.#target(body.model, nativeTypes.get(endpoint), undefined, signal);
      const payload = {...body, model:model.serviceId};
      delete payload.stream;
      if (!rank) payload.watermark ??= this.session.settings?.watermark ?? false;
      const result = await this.#infer(endpoint, payload, options);
      if (!Array.isArray(rank ? result?.results : result?.data)) throw new HttpError(502, 'HiAgent 未返回结果');
      return {model:body.model, id:result.id, created:result.created, usage:result.usage,
        ...(rank ? {results:result.results} : {data:result.data})};
    }
    const contextual = !vector && body.input == null && (body.previous_response_id || body.prompt);
    if (!contextual && typeof body.input !== 'string' && !Array.isArray(body.input)) {
      throw new HttpError(400, '请提供 input 字符串或数组');
    }
    if (vector && !['float', 'base64'].includes(body.encoding_format ?? 'float')) {
      throw new HttpError(400, 'encoding_format 必须为 float 或 base64');
    }
    const input = vector ? embeddingInput(body.input, multimodal) : body.input;
    const {model, options} = await this.#target(body.model, vector ? 'embeddings' : 'text-generation',
      vector ? undefined : body.max_output_tokens, signal);
    const payload = {...body, model: model.serviceId};
    if (vector) {
      if (Array.isArray(input?.[0]) && !model.multimodalInputs?.includes('image')) {
        throw new HttpError(400, '请选择支持多模态的向量模型，如 doubao-embedding-vision');
      }
      payload.input = input;
      delete payload.stream;
      // Doubao-embedding returns HTTP 500 for base64. Convert float32 locally.
      payload.encoding_format = 'float';
    } else {
      payload.store ??= false;
      if (Array.isArray(payload.input)) payload.input = responseInput(payload.input);
    }
    const result = await this.#infer(endpoint, payload, {...options, stream: !!body.stream}, body.model);
    if (body.stream) return result;
    if (result?.error || (vector ? !Array.isArray(result?.data) : result?.object !== 'response')) {
      throw new HttpError(502, 'HiAgent 返回的推理结果格式异常');
    }
    if (vector) {
      if (!result.data.length) throw new HttpError(502, 'HiAgent 未返回向量');
      for (const item of result.data) {
        const values = item?.embedding;
        if (!Array.isArray(values) || !values.length || !values.every(Number.isFinite)) {
          throw new HttpError(502, 'HiAgent 向量格式无效');
        }
        if (body.encoding_format === 'base64') {
          const bytes = Buffer.alloc(values.length * 4);
          values.forEach((v, i) => bytes.writeFloatLE(v, i * 4));
          item.embedding = bytes.toString('base64');
        }
      }
    }
    if (multimodal) {
      if (result.data.length !== 1) throw new HttpError(502, '多模态向量返回数量异常');
      return {id: result.id, model: body.model, created: result.created, usage: result.usage,
        data: {object: 'embedding', embedding: result.data[0].embedding}};
    }
    delete result.HttpHeader;
    return {...result, model: body.model};
  }

  async #chat(input, signal) {
    const last = input.history.at(-1);
    if (!['user', 'tool'].includes(last?.role) || (last.role === 'user' && typeof last.content === 'string' && !last.content.trim())) {
      throw new HttpError(400, '最后一条消息必须是用户消息或工具结果');
    }
    const {model, options} = await this.#target(input.model, 'text-generation', input.maxTokens, signal);
    const payload = {...input.options, model: model.serviceId, messages: input.history, stream: true,
      max_tokens: input.maxTokens, temperature: input.temperature, top_p: input.topP,
      reasoning_effort: input.reasoningEffort ?? input.options?.reasoning_effort};
    if (input.tools?.size) {
      payload.tools = Array.from(input.tools.values(), fn => ({type: 'function', function: fn}));
      if (input.toolChoice !== 'auto') payload.tool_choice = input.toolChoice;
      if (input.parallelTools === false) payload.parallel_tool_calls = false;
    }
    return {payload,options};
  }

  async candidates(input, signal) {
    if (input.tools?.size) throw new HttpError(400, '多候选或概率输出暂不与工具调用混用');
    const {payload,options} = await this.#chat(input, signal);
    payload.stream = input.stream;
    if (input.stop) payload.stop = input.stop;
    if (input.stream) payload.stream_options = {include_usage:true};
    const reply = await this.#infer('chat/completions', payload, {...options, stream:input.stream});
    if (!input.stream) {
      if (!Array.isArray(reply?.choices)) throw new HttpError(502, '上游未返回候选结果');
      delete reply.HttpHeader;
      return {...reply,model:input.model};
    }
    return (async function* () {
      for await (const {data} of sse(reply)) {
        if (data === '[DONE]') { yield {data}; return; }
        const chunk = parse(data);
        if (!Array.isArray(chunk.choices) && !chunk.usage) throw new HttpError(502, '无效的候选事件');
        delete chunk.HttpHeader;
        yield {data:{...chunk,model:input.model}};
      }
      throw new HttpError(502, '候选输出提前中断');
    })();
  }

  async *generate(input, signal) {
    const {payload,options} = await this.#chat(input, signal);
    payload.stream_options = {include_usage: true};
    const stream = await this.#infer('chat/completions', payload, {...options, stream:true});
    if (!stream?.[Symbol.asyncIterator]) throw new HttpError(502, 'HiAgent 未返回推理流');
    yield* nativeEvents(this.#events(stream, signal), input);
  }

  async *#events(stream, signal) {
    let usage;
    let finish = 'stop';
    try {
      for await (const event of sse(stream)) {
        if (event.data === '[DONE]') {
          yield {finish, usage};
          return;
        }
        const frame = parse(event.data);
        if (event.event === 'error' || frame.error || frame.Error) throw new HttpError(502, 'HiAgent 推理返回错误');
        const choice = frame.choices?.[0];
        if (typeof choice?.delta?.content === 'string' && choice.delta.content) yield {text: choice.delta.content};
        if (choice?.delta?.reasoning_content) yield {reasoning: choice.delta.reasoning_content};
        if (Array.isArray(choice?.delta?.tool_calls)) yield {toolDelta: choice.delta.tool_calls};
        if (choice?.finish_reason) finish = choice.finish_reason;
        usage = usageOf(frame.usage) ?? usage;
      }
    } catch (error) {
      abort(signal);
      if (error?.name === 'TimeoutError') throw new HttpError(504, 'HiAgent 推理超过等待时间');
      if (error?.name === 'AbortError' || error?.cause?.code === 'UND_ERR_SOCKET') {
        throw new HttpError(502, 'HiAgent 推理连接提前断开');
      }
      throw error;
    }
    abort(signal);
    throw new HttpError(502, 'HiAgent 流提前结束');
  }

  async check() {
    if (this.session.status === 'stopped') return;
    try { await this.models({fresh: true}); }
    catch (error) {
      if (error.status === 503 && this.session.status !== 'verification') await this.session.renew().catch(() => {});
    }
  }
}

export class DemoAgent {
  checkedAt = Date.now();
  async models() {
    return [
      {id: 'demo-chat', name: 'WUSTSwitch 演示模型', owner: 'local-demo', context: 16_384, output: 1_024, multimodalInputs: []}
    ];
  }

  async generate(input, signal) {
    if (input.model !== 'demo-chat') throw new HttpError(404, '演示模式仅提供 demo-chat');
    const message = input.history.at(-1).content;
    if (typeof message !== 'string') throw new HttpError(400, '演示模式仅支持文本');
    return this.#events(message, signal);
  }

  async *#events(message, signal) {
    const text = '演示回复 · ' + message.slice(0, 160);
    for (const piece of text.match(/.{1,12}/gsu) ?? []) {
      await delay(35, undefined, {signal});
      yield {text: piece};
    }
    yield {finish: 'stop', usage: {input: Math.ceil(message.length / 3), output: Math.ceil(text.length / 3)}};
  }
}
