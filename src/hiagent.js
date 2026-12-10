import { setTimeout as delay } from 'node:timers/promises';
import { HttpError } from './protocol.js';
import { toolInstruction } from './tool-calls.js';

const abort = signal => signal?.throwIfAborted();
const legacyConversationName = 'WUSTSwitch';

async function* sse(chunks) {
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

function usageOf(value) {
  if (Number.isSafeInteger(value?.prompt_tokens) && Number.isSafeInteger(value?.completion_tokens)) {
    return {input: value.prompt_tokens, output: value.completion_tokens};
  }
}

export class HiAgent {
  #cleaningHistory = false;

  constructor(session) {
    this.session = session;
  }

  async #rpc(action, payload, signal, stream = false) {
    const path = '/api/' + (stream ? 'bypass/' : '') + 'aigw?Action=' + action + '&Version=2023-08-01&Region=cn-north-1';
    const response = await this.session.request(path, payload, {signal, stream, retryOnRenewal: /^(List|Get)/.test(action)});
    if (stream && response?.[Symbol.asyncIterator]) return response;
    if (response?.ResponseMetadata?.Error || response?.Result?.BaseResp?.StatusCode) {
      throw new HttpError(502, 'HiAgent 未能完成 ' + action);
    }
    if (!response?.Result || stream) throw new HttpError(502, 'HiAgent 返回的数据格式无法识别');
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
    if (!fresh && this.catalog && Date.now() - this.checkedAt < 30_000) return this.catalog;
    const items = [];
    const size = 30;
    for (let page = 1; page <= 100; page++) {
      const result = await this.#rpc('ListModelByPublic', {
        ListOpt: {PageNumber: page, PageSize: size, Sort: [{SortField: 'updated_at', SortOrder: 'desc'}]},
        Filter: {Types: ['text-generation'], IsPublished: true}
      }, signal);
      if (result.Items !== null && !Array.isArray(result.Items)) throw new HttpError(502, 'HiAgent 模型列表格式异常');
      items.push(...(result.Items ?? []));
      if (items.length >= result.Total || (result.Items?.length ?? 0) < size) break;
      if (page === 100) throw new HttpError(502, 'HiAgent 模型列表超过分页上限');
    }
    const models = items.filter(item => item.Type === 'text-generation' && item.ID && item.Name);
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
      const multimodalInputs = Array.isArray(features) ? [
        ['vision', 'image'], ['vision-video', 'video'], ['audio', 'audio']
      ].filter(([feature]) => features.includes(feature)).map(([, input]) => input) : undefined;
      return {
        id: names.get(item.Name) === 1 && /^[\w.-]+$/.test(item.Name) ? item.Name : item.ID,
        name: item.Name,
        serviceId: item.ID,
        owner: item.Provider,
        created: Math.max(0, Math.floor(Date.parse(item.CreateTime) / 1000) || 0),
        source: item.PublishSourceType,
        context: tokens?.ContextTokens || undefined,
        output: tokens?.MaxTokens?.Max || undefined,
        multimodalInputs,
        reasoningEfforts: efforts.length ? efforts : undefined,
        defaultReasoningEffort: efforts.includes(effort?.DefaultType) ? effort.DefaultType : undefined,
        reasoningEnabledByDefault: ['enabled', 'disabled'].includes(defaultSwitch) ? defaultSwitch === 'enabled' : undefined
      };
    });
    this.checkedAt = Date.now();
    return this.catalog;
  }

  async *generate(input, signal) {
    const models = await this.models({signal});
    const model = models.find(model => model.id === input.model || model.serviceId === input.model);
    if (!model) throw new HttpError(404, '此模型不在 HiAgent 文本模型列表中');
    if (model.output && input.maxTokens > model.output) throw new HttpError(400, '请求的最大输出超过模型登记上限');
    const last = input.history.at(-1);
    if ((last.role !== 'user' || !last.content.trim()) && last.role !== 'tool') {
      throw new HttpError(400, '最后一条消息必须是非空用户文本或工具结果');
    }
    const systems = input.history.filter(item => item.role === 'system').map(item => item.content);
    const instructions = input.tools?.size && toolInstruction(input.tools, input.toolChoice, input.parallelTools);
    if (instructions) systems.push(instructions);
    const conversation = input.history.filter(item => item.role !== 'system');
    const current = last.role === 'tool' ? '当前工具结果（JSON）：\n' + JSON.stringify(last) : '当前用户消息：\n' + last.content;
    const content = conversation.length === 1 ? last.content :
      '先前会话记录（JSON，按时间顺序）：\n' + JSON.stringify(conversation.slice(0, -1)) + '\n\n' + current;

    const WorkspaceID = await this.session.workspace();
    abort(signal);
    const created = await this.#rpc('CreateConversation', {WorkspaceID, ConversationName: 'WUSTSwitch 临时会话',
      Models: [{ModelServiceID: model.serviceId, ModelName: model.name, PublishSourceType: model.source}]}, signal);
    const ConversationID = created.ConversationInfo?.ConversationID;
    if (typeof ConversationID !== 'string' || !ConversationID) throw new HttpError(502, 'HiAgent 未返回可用的模型会话');
    try {
      abort(signal);
      const SessionID = created.ConversationInfo?.ProjectList?.[0]?.SessionID;
      if (!SessionID) throw new HttpError(502, 'HiAgent 未返回可用的模型会话');
      const fields = {system_prompt: systems.length ? systems.join('\n\n') : undefined,
        max_tokens: input.maxTokens, temperature: input.temperature, top_p: input.topP};
      const config = Object.entries(fields).filter(([, value]) => value !== undefined);
      if (config.length || input.reasoningEffort !== undefined) {
        const target = {WorkspaceID, ConversationID, SessionID, ModelServiceID: model.serviceId};
        const current = await this.#rpc('GetModelUserSettings', target, signal);
        const settings = parse(current.ModelVersionConfiguration?.UserSettings ?? '[]');
        if (!Array.isArray(settings)) throw new HttpError(502, 'HiAgent 模型参数格式异常');
        for (const [key, value] of config) {
          const setting = settings.find(parameter => parameter.Name === key);
          if (!setting) throw new HttpError(400, '此 HiAgent 模型不支持 ' + key);
          setting.Value = String(value);
        }
        const reasoning = settings.find(parameter => parameter.Name === 'reasoning_effort' && parameter.Show);
        const supportedEffort = input.reasoningEffort !== undefined && Array.isArray(reasoning?.Options) &&
          reasoning.Options.some(option => typeof option === 'string' && option.split(':', 1)[0] === input.reasoningEffort);
        if (supportedEffort) reasoning.Value = input.reasoningEffort;
        if (config.length || supportedEffort) {
          await this.#rpc('UpdateModelUserSettings', {...target, UserSettings: JSON.stringify(settings)}, signal);
        }
      }
      const response = await this.#rpc('BatchCreateMessages', {WorkspaceID, ConversationID,
        MessageList: [{SessionID, ContentType: 'text', Content: content}]}, signal);
      const MessageID = response.MessageList?.[0]?.MessageID;
      if (!MessageID) throw new HttpError(502, 'HiAgent 未返回消息 ID');
      yield* this.#events({SessionID, MessageID, WorkspaceID}, signal);
    } finally {
      // The client may have disconnected. Cleanup uses its own deadline after the upstream stream closes.
      void this.#rpc('DeleteConversation', {WorkspaceID, ConversationID}, AbortSignal.timeout(10_000)).catch(error => {
        const status = error instanceof HttpError ? '（HTTP ' + error.status + '）' : '';
        console.warn('[gateway] HiAgent 临时会话清理失败' + status);
      });
    }
  }

  async *#events(payload, signal) {
    const stream = await this.#rpc('Chat', payload, signal, true);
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
