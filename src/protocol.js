import { randomUUID } from 'node:crypto';

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function requireInput(condition, message) {
  if (!condition) throw new HttpError(400, message);
}

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function fields(value, allowed, where) {
  requireInput(object(value), `${where} 必须是对象`);
  const unsupported = Object.keys(value).filter(key => !allowed.includes(key));
  if (unsupported.length) throw new HttpError(400, `${where} 不支持 ${unsupported.join(', ')}`);
}

function textContent(value, format) {
  if (typeof value === 'string') return value;
  requireInput(Array.isArray(value) && value.length > 0, '消息须包含文本');
  return value.map(part => {
    fields(part, format === 'gemini' ? ['text'] : ['type', 'text'], '消息片段');
    requireInput(typeof part.text === 'string' && (format === 'gemini' || part.type === 'text'), '仅支持文本片段');
    return part.text;
  }).join('');
}

function messages(items, format) {
  requireInput(Array.isArray(items) && items.length > 0, '至少需要一条消息');
  return items.map(item => {
    const roles = format === 'openai' ? ['user', 'assistant', 'system', 'developer'] :
      format === 'gemini' ? ['user', 'model'] : ['user', 'assistant'];
    const contentKey = format === 'gemini' ? 'parts' : 'content';
    fields(item, ['role', contentKey], '消息');
    requireInput(roles.includes(item.role), '消息角色不受支持');
    const role = { model: 'assistant', developer: 'system' }[item.role] ?? item.role;
    return { role, content: textContent(item[contentKey], format) };
  });
}

export function normalize(format, body, routeModel, routeStream) {
  const common = ['model', 'messages', 'stream', 'max_tokens', 'temperature', 'top_p'];
  let model, history, stream, maxTokens, temperature, topP, stop, includeUsage, reasoningEffort;
  if (format === 'gemini') {
    fields(body, ['contents', 'systemInstruction', 'system_instruction', 'generationConfig', 'generation_config'], '请求');
    const config = body.generationConfig ?? body.generation_config ?? {};
    fields(config, ['maxOutputTokens', 'temperature', 'topP', 'stopSequences', 'candidateCount'], 'generationConfig');
    requireInput(config.candidateCount === undefined || config.candidateCount === 1, '仅支持一个候选结果');
    model = routeModel;
    stream = routeStream;
    history = messages(body.contents, format);
    const system = body.systemInstruction ?? body.system_instruction;
    if (system !== undefined) {
      fields(system, ['role', 'parts'], 'systemInstruction');
      history.unshift({ role: 'system', content: textContent(system.parts, format) });
    }
    ({maxOutputTokens: maxTokens, temperature, topP, stopSequences: stop} = config);
  } else {
    const extras = format === 'openai' ? ['max_completion_tokens', 'stop', 'stream_options', 'n', 'store', 'tools',
      'tool_choice', 'reasoning_effort'] : ['system', 'stop_sequences'];
    fields(body, [...common, ...extras], '请求');
    ({model, stream = false, temperature, top_p: topP} = body);
    history = messages(body.messages, format);
    maxTokens = body.max_completion_tokens ?? body.max_tokens;
    stop = body.stop ?? body.stop_sequences;
    if (format === 'anthropic') {
      requireInput(maxTokens !== undefined, '必须提供 max_tokens');
      if (body.system !== undefined) history.unshift({role: 'system', content: textContent(body.system, format)});
    } else {
      requireInput(body.n === undefined || body.n === 1, '仅支持一个候选结果');
      requireInput(body.store == null || body.store === false, '网关不支持 OpenAI store=true');
      requireInput(body.tools == null || Array.isArray(body.tools), 'tools 必须是数组');
      requireInput(body.tool_choice == null || ['auto', 'none'].includes(body.tool_choice), 'HiAgent 文本接口不支持强制工具调用');
      reasoningEffort = body.reasoning_effort ?? undefined;
      requireInput(reasoningEffort === undefined || (typeof reasoningEffort === 'string' && /^[a-z][a-z0-9_-]{0,23}$/.test(reasoningEffort)),
        'reasoning_effort 必须是有效的思考等级');
      if (body.stream_options !== undefined) {
        fields(body.stream_options, ['include_usage'], 'stream_options');
        requireInput(stream === true && typeof body.stream_options.include_usage === 'boolean', 'stream_options 需要流式请求及 include_usage 布尔值');
        includeUsage = body.stream_options.include_usage;
      }
    }
  }
  requireInput(typeof model === 'string' && model.trim(), '必须指定模型');
  requireInput(typeof stream === 'boolean', 'stream 必须是布尔值');
  requireInput(maxTokens === undefined || (Number.isSafeInteger(maxTokens) && maxTokens > 0), '最大输出长度必须是正整数');
  requireInput(temperature === undefined || (Number.isFinite(temperature) && temperature >= 0 && temperature <= 2), 'temperature 必须在 0 至 2 之间');
  requireInput(topP === undefined || (Number.isFinite(topP) && topP >= 0 && topP <= 1), 'top_p 必须在 0 至 1 之间');
  if (typeof stop === 'string' && format === 'openai') stop = [stop];
  requireInput(stop === undefined || (Array.isArray(stop) && stop.length <= 32 && stop.every(s => typeof s === 'string' && s.length && s.length <= 4096)), '停止序列须为不超过 32 项的字符串数组，每项限 1 至 4096 个字符');
  return { model, history, stream, maxTokens, temperature, topP, stop, includeUsage, reasoningEffort };
}

const reasons = {
  stop: ['stop', 'end_turn', 'STOP'],
  stop_sequence: ['stop', 'stop_sequence', 'STOP'],
  length: ['length', 'max_tokens', 'MAX_TOKENS'],
  content_filter: ['content_filter', 'refusal', 'SAFETY']
};

export function output(format, model) {
  const uuid = randomUUID().replaceAll('-', '');
  const anthropic = format === 'anthropic';
  const gemini = format === 'gemini';
  const id = (anthropic ? 'msg_' : 'chatcmpl-') + uuid;
  const created = Math.floor(Date.now() / 1000);
  const openai = { id, created, model };
  const reason = (value, index) => (reasons[value] ?? reasons.stop)[index];
  const message = (content, stop_reason, usage, stop_sequence = null) => ({
    id, type: 'message', role: 'assistant', model, content, stop_reason, stop_sequence,
    usage: { input_tokens: usage?.input, output_tokens: usage?.output }
  });
  const candidate = (text, finishReason) => ({
    candidates: [{ content: text === undefined ? undefined : {role: 'model', parts: [{text}]}, index: 0, finishReason }]
  });
  const block = text => ({type: 'text', text});
  const usageGemini = u => u && {promptTokenCount: u.input, candidatesTokenCount: u.output, totalTokenCount: u.input + u.output};
  const usageOpenAI = u => u && {prompt_tokens: u.input, completion_tokens: u.output, total_tokens: u.input + u.output};
  const chunk = choices => ({ ...openai, object: 'chat.completion.chunk', choices });
  const delta = (value, finish_reason = null) => chunk([{ index: 0, delta: value, finish_reason }]);
  const event = (type, data = {}) => ({ name: type, data: { type, ...data } });

  return {
    result(text, finish, usage, stopSequence) {
      if (anthropic) return message([block(text)], reason(finish, 1), usage, stopSequence);
      if (gemini) return {...candidate(text, reason(finish, 2)), usageMetadata: usageGemini(usage), modelVersion: model};
      return {...openai, object: 'chat.completion', choices: [{index: 0, message: {role: 'assistant', content: text},
        finish_reason: reason(finish, 0)}], usage: usageOpenAI(usage)};
    },
    start(usage) {
      if (anthropic) return [event('message_start', {message: message([], null, {input: usage?.input ?? 0, output: 0})}),
        event('content_block_start', {index: 0, content_block: block('')})];
      if (gemini) return [];
      return [{data: delta({role: 'assistant', content: ''})}];
    },
    text(text) {
      if (anthropic) return event('content_block_delta', {index: 0, delta: {type: 'text_delta', text}});
      return {data: gemini ? candidate(text) : delta({content: text})};
    },
    end(finish, usage, includeUsage, stopSequence) {
      if (anthropic) return [event('content_block_stop', {index: 0}), event('message_delta', {
        delta: {stop_reason: reason(finish, 1), stop_sequence: stopSequence ?? null}, usage: {input_tokens: usage?.input, output_tokens: usage?.output ?? 0}
      }), event('message_stop')];
      if (gemini) return [{data: {...candidate(undefined, reason(finish, 2)), usageMetadata: usageGemini(usage)}}];
      return [{data: delta({}, reason(finish, 0))},
        ...(includeUsage && usage ? [{data: {...chunk([]), usage: usageOpenAI(usage)}}] : []), {data: '[DONE]'}];
    }
  };
}

export function modelList(format, models) {
  if (format === 'gemini') return { models: models.map(model => ({
    name: 'models/' + model.id, displayName: model.name, supportedGenerationMethods: ['generateContent', 'streamGenerateContent']
  })) };
  if (format === 'anthropic') return {
    data: models.map(model => ({id: model.id, type: 'model', display_name: model.name, created_at: new Date((model.created ?? 0) * 1000).toISOString()})),
    has_more: false, first_id: models[0]?.id ?? null, last_id: models.at(-1)?.id ?? null
  };
  return {object: 'list', data: models.map(model => ({id: model.id, object: 'model', created: model.created ?? 0, owned_by: model.owner ?? 'hiagent'}))};
}

export function errorBody(format, status, message) {
  const type = ({400: 'invalid_request', 401: 'authentication', 403: 'permission', 404: 'not_found', 429: 'rate_limit', 502: 'upstream', 503: 'overloaded'})[status] ?? 'api';
  if (format === 'anthropic') return {type: 'error', error: {type: (status === 502 ? 'api' : type) + '_error', message}};
  if (format === 'gemini') return {error: {code: status, message, status: ({400: 'INVALID_ARGUMENT', 401: 'UNAUTHENTICATED',
    403: 'PERMISSION_DENIED', 404: 'NOT_FOUND', 429: 'RESOURCE_EXHAUSTED', 502: 'UNAVAILABLE', 503: 'UNAVAILABLE'})[status] ?? 'INTERNAL'}};
  return {error: {message, type: type + '_error', code: type}};
}
