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

function offeredTools(tools) {
  requireInput(Array.isArray(tools) && tools.length <= 128, 'tools 必须是不超过 128 项的数组');
  const definitions = new Map();
  for (const tool of tools) {
    const fn = tool?.function;
    requireInput(tool?.type === 'function' && typeof fn?.name === 'string' && /^[a-z0-9_-]{1,64}$/i.test(fn.name) &&
      (fn.description === undefined || typeof fn.description === 'string') &&
      (fn.parameters === undefined || object(fn.parameters)) && !definitions.has(fn.name), '工具必须有唯一的函数名及有效的参数定义');
    definitions.set(fn.name, {name: fn.name, description: fn.description,
      parameters: fn.parameters ?? {type: 'object', additionalProperties: false}});
  }
  return definitions;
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
  const outstanding = new Set();
  return items.map(item => {
    const roles = format === 'openai' ? ['user', 'assistant', 'system', 'developer', 'tool'] :
      format === 'gemini' ? ['user', 'model'] : ['user', 'assistant'];
    const contentKey = format === 'gemini' ? 'parts' : 'content';
    const extras = format !== 'openai' ? [] : item?.role === 'assistant' ? ['tool_calls', 'reasoning_content'] :
      item?.role === 'tool' ? ['tool_call_id', 'name'] : [];
    fields(item, ['role', contentKey, ...extras], '消息');
    requireInput(roles.includes(item.role), '消息角色不受支持');
    if (format === 'openai' && item.role === 'assistant' && item.tool_calls !== undefined) {
      requireInput(Array.isArray(item.tool_calls) && item.tool_calls.length <= 16, 'tool_calls 必须是不超过 16 项的数组');
      const calls = item.tool_calls.map(call => {
        fields(call, ['id', 'type', 'function'], '工具调用');
        fields(call.function, ['name', 'arguments'], '函数调用');
        requireInput(call.type === 'function' && typeof call.id === 'string' && /^[\w-]{1,128}$/.test(call.id) &&
          typeof call.function.name === 'string' && /^[\w-]{1,64}$/.test(call.function.name) &&
          typeof call.function.arguments === 'string' && !outstanding.has(call.id), '工具调用格式无效');
        outstanding.add(call.id);
        return call;
      });
      if (calls.length) return {role: 'assistant', content: item.content == null ? '' : textContent(item.content, format), tool_calls: calls};
    }
    if (item.role === 'tool') {
      requireInput(outstanding.delete(item.tool_call_id), '工具结果缺少对应的调用');
      return {role: 'tool', tool_call_id: item.tool_call_id, content: textContent(item.content, format)};
    }
    const role = { model: 'assistant', developer: 'system' }[item.role] ?? item.role;
    return { role, content: textContent(item[contentKey], format) };
  });
}

export function normalize(format, body, routeModel, routeStream) {
  const common = ['model', 'messages', 'stream', 'max_tokens', 'temperature', 'top_p'];
  let model, history, stream, maxTokens, temperature, topP, stop, includeUsage, reasoningEffort, tools, toolChoice, parallelTools;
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
      'tool_choice', 'parallel_tool_calls', 'reasoning_effort'] : ['system', 'stop_sequences'];
    fields(body, [...common, ...extras], '请求');
    ({model, stream = true, temperature, top_p: topP} = body);
    history = messages(body.messages, format);
    maxTokens = body.max_completion_tokens ?? body.max_tokens;
    stop = body.stop ?? body.stop_sequences;
    if (format === 'anthropic') {
      requireInput(maxTokens !== undefined, '必须提供 max_tokens');
      if (body.system !== undefined) history.unshift({role: 'system', content: textContent(body.system, format)});
    } else {
      requireInput(body.n === undefined || body.n === 1, '仅支持一个候选结果');
      requireInput(body.store == null || body.store === false, '网关不支持 OpenAI store=true');
      tools = offeredTools(body.tools ?? []);
      toolChoice = body.tool_choice ?? 'auto';
      const namedTool = toolChoice?.type === 'function' && tools.has(toolChoice.function?.name);
      requireInput(['auto', 'none'].includes(toolChoice) || (toolChoice === 'required' && tools.size) || namedTool,
        'tool_choice 必须是 auto、none、required 或已声明的函数');
      parallelTools = body.parallel_tool_calls ?? true;
      requireInput(typeof parallelTools === 'boolean', 'parallel_tool_calls 必须是布尔值');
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
  return { model, history, stream, maxTokens, temperature, topP, stop, includeUsage, reasoningEffort, tools, toolChoice, parallelTools };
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
    result(text, finish, usage, stopSequence, toolCalls) {
      if (anthropic) return message([block(text)], reason(finish, 1), usage, stopSequence);
      if (gemini) return {...candidate(text, reason(finish, 2)), usageMetadata: usageGemini(usage), modelVersion: model};
      const reply = toolCalls ? {content: text || null, tool_calls: toolCalls} : {content: text};
      return {...openai, object: 'chat.completion', choices: [{index: 0, message: {role: 'assistant', ...reply},
        finish_reason: finish === 'tool_calls' ? finish : reason(finish, 0)}], usage: usageOpenAI(usage)};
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
    toolCalls(calls) {
      return {data: delta({tool_calls: calls.map((call, index) => ({index, ...call}))})};
    },
    end(finish, usage, includeUsage, stopSequence) {
      if (anthropic) return [event('content_block_stop', {index: 0}), event('message_delta', {
        delta: {stop_reason: reason(finish, 1), stop_sequence: stopSequence ?? null}, usage: {input_tokens: usage?.input, output_tokens: usage?.output ?? 0}
      }), event('message_stop')];
      if (gemini) return [{data: {...candidate(undefined, reason(finish, 2)), usageMetadata: usageGemini(usage)}}];
      return [{data: delta({}, finish === 'tool_calls' ? finish : reason(finish, 0))},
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
  return {object: 'list', data: models.map(model => ({
    id: model.id, object: 'model', created: model.created ?? 0, owned_by: model.owner ?? 'hiagent',
    supported_reasoning_efforts: model.reasoningEfforts,
    default_reasoning_effort: model.defaultReasoningEffort,
    reasoning_enabled_by_default: model.reasoningEnabledByDefault,
    ...(model.reasoningEfforts?.length ? {
      architecture: {input_modalities: ['text']},
      supported_parameters: ['reasoning_effort']
    } : {})
  }))};
}

export function errorBody(format, status, message) {
  const type = ({400: 'invalid_request', 401: 'authentication', 403: 'permission', 404: 'not_found', 429: 'rate_limit', 502: 'upstream', 503: 'overloaded', 504: 'upstream'})[status] ?? 'api';
  if (format === 'anthropic') return {type: 'error', error: {type: (type === 'upstream' ? 'api' : type) + '_error', message}};
  if (format === 'gemini') return {error: {code: status, message, status: ({400: 'INVALID_ARGUMENT', 401: 'UNAUTHENTICATED',
    403: 'PERMISSION_DENIED', 404: 'NOT_FOUND', 429: 'RESOURCE_EXHAUSTED', 502: 'UNAVAILABLE', 503: 'UNAVAILABLE', 504: 'DEADLINE_EXCEEDED'})[status] ?? 'INTERNAL'}};
  return {error: {message, type: type + '_error', code: type}};
}
