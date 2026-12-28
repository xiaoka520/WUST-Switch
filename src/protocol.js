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
    requireInput(fn.strict === undefined || typeof fn.strict === 'boolean', 'strict 必须是布尔值');
    definitions.set(fn.name, {name: fn.name, description: fn.description, strict: fn.strict,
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

// Forward references only. The gateway never fetches user-supplied URLs.
function remoteMedia(url) {
  if (typeof url !== 'string' || !/^https?:[/][/]/i.test(url)) return false;
  const remote = URL.parse(url);
  return Boolean(remote && !remote.username && !remote.password);
}

const audioFormats = new Map([
  ['audio/mpeg', 'mp3'], ['audio/mp3', 'mp3'], ['audio/wav', 'wav'], ['audio/x-wav', 'wav']
]);

function audioPart(input) {
  const {data, format} = input ?? {};
  requireInput(['wav', 'mp3'].includes(format) && typeof data === 'string' && /^[a-z0-9+/]+=*$/i.test(data), '需要 Base64 WAV 或 MP3 音频');
  return {type: 'input_audio', input_audio: {data, format}};
}

function videoPart(input) {
  const {url, fps} = input ?? {};
  requireInput(remoteMedia(url) || (typeof url === 'string' && /^data:video[/](mp4|webm);base64,[a-z0-9+/]+=*$/i.test(url)), '视频地址无效');
  requireInput(fps === undefined || (Number.isFinite(fps) && fps > 0), '视频帧率无效');
  return {type: 'video_url', video_url: {url, fps}};
}

// HiAgent batches samples in the outer array and fuses parts in the inner one.
export function embeddingInput(input, multimodal) {
  function text(value) {
    requireInput(typeof value === 'string' && value.trim(), '向量文本不能为空');
    requireInput(!/^\s*data:(?:image|video)\//i.test(value) &&
      !(value.length > 48 && /^\s*(?:iVBORw0KGgo|\/9j\/|R0lGOD[lh]|UklGR.{6}XRUJQ)/.test(value)),
      '图片或视频请使用 image_url 或 video_url 对象，不能直接传入图片编码');
    return value;
  }
  if (!multimodal && typeof input === 'string') return text(input);
  requireInput(Array.isArray(input) && input.length, '向量输入必须是非空数组');
  if (!multimodal && input.every(v => typeof v === 'string')) return input.map(text);
  const samples = input.every(object) ? [input] : input;
  requireInput(!multimodal || samples.length === 1, '多模态接口每次仅返回一条向量，批量请使用 /v1/embeddings');
  return samples.map(parts => {
    requireInput(Array.isArray(parts) && parts.length, '每个向量样本须为非空内容数组');
    return parts.map(part => {
      if (part?.type === 'text') return {type: 'text', text: text(part.text)};
      if (part?.type === 'video_url') return videoPart(part.video_url);
      requireInput(part?.type === 'image_url', '向量内容仅支持 text、image_url 和 video_url');
      const url = part.image_url?.url;
      requireInput(remoteMedia(url) || (typeof url === 'string' &&
        /^data:image\/(png|jpeg|webp|gif);base64,[a-z0-9+/]+={0,2}$/i.test(url) &&
        url.slice(url.indexOf(',') + 1).length % 4 !== 1), '请提供 HTTP(S) 图片地址或 Base64 图片 Data URL');
      return part;
    });
  });
}

export function imageEdit(body) {
  fields(body, ['model','prompt','image','images','n','size','response_format','watermark','stream','user'], '图片编辑');
  requireInput(body.image == null || body.images == null, 'image 和 images 只能提供一个');
  const source = body.image ?? body.images;
  const images = (Array.isArray(source) ? source : [source]).map(item => {
    const url = typeof item === 'string' ? item : item?.image_url;
    requireInput(remoteMedia(url) || (typeof url === 'string' &&
      /^data:image\/(png|jpeg|webp);base64,[a-z0-9+/]+={0,2}$/i.test(url)), '请提供参考图文件、HTTP(S) 地址或图片 Data URL');
    return url;
  });
  requireInput(images.length, '图片编辑至少需要一张参考图');
  requireInput(body.n == null || Number.isSafeInteger(body.n) && body.n > 0, 'n 必须为正整数');
  requireInput(body.watermark == null || typeof body.watermark === 'boolean', 'watermark 必须为布尔值');
  const {images: _, ...payload} = body;
  return {...payload, image: images.length === 1 ? images[0] : images};
}

function userContent(value, format) {
  if (!Array.isArray(value)) return textContent(value, format);
  const parts = value.map(part => {
    const media = format === 'gemini' ? part?.inlineData ?? part?.inline_data :
      format === 'anthropic' && part?.type === 'image' ? part.source : null;
    const mime = media?.mimeType ?? media?.mime_type ?? media?.media_type;
    requireInput(mime == null || typeof mime === 'string', '媒体类型无效');
    const file = format === 'gemini' ? part?.fileData ?? part?.file_data : null;
    const fileMime = file?.mimeType ?? file?.mime_type;
    const uri = file?.fileUri ?? file?.file_uri;
    if (file) {
      requireInput(typeof fileMime === 'string', '请提供 fileData 的媒体类型');
      requireInput(remoteMedia(uri), 'fileData 需要 HTTP(S) 地址');
      if (fileMime.startsWith('video/')) return videoPart({url: uri});
      requireInput(fileMime.startsWith('image/'), 'fileData 仅支持图片和视频');
      return {type: 'image_url', image_url: {url: uri}};
    }
    if (format === 'gemini' && mime?.startsWith('audio/')) {
      return audioPart({data: media.data, format: audioFormats.get(mime)});
    }
    if (format === 'gemini' && mime?.startsWith('video/')) {
      requireInput(typeof media.data === 'string', '视频数据无效');
      return videoPart({url: 'data:' + mime + ';base64,' + media.data});
    }
    if (format === 'openai' && part?.type === 'input_audio') return audioPart(part.input_audio);
    if (format === 'openai' && part?.type === 'video_url') return videoPart(part.video_url);
    if (format === 'anthropic' && media?.type === 'url') {
      part = {type: 'image_url', image_url: {url: media.url}};
    } else if (media) {
      requireInput(format !== 'anthropic' || media.type === 'base64', '仅支持 base64 图片');
      requireInput(typeof media.data === 'string', '图片数据无效');
      part = {type: 'image_url', image_url: {url: 'data:' + mime + ';base64,' + media.data}};
    } else if (format !== 'openai' || part?.type !== 'image_url') {
      return {type: 'text', text: textContent([part], format)};
    }
    const {url, detail} = part.image_url ?? {};
    if (remoteMedia(url)) {
      return {type: 'image_url', image_url: {url, detail}};
    }
    requireInput(typeof url === 'string' && /^data:image\/(png|jpeg|webp|gif);base64,[a-z0-9+/]+=*$/i.test(url),
      '请使用 HTTP(S) 图片地址或 PNG、JPEG、WebP、GIF 的 base64 data URL');
    return {type: 'image_url', image_url: {url, detail}};
  });
  requireInput(parts.length, '用户消息不能为空');
  return parts.some(p => p.type !== 'text') ? parts : parts.map(p => p.text).join('');
}

// Translate tool history to OpenAI messages, retaining call IDs across turns.
function nativeHistory(items, format) {
  if (format === 'openai' || !Array.isArray(items)) return items;
  const gem = format === 'gemini';
  const pending = [];
  return items.flatMap(item => {
    fields(item, ['role', gem ? 'parts' : 'content'], '消息');
    requireInput(item.role === 'user' || item.role === (gem ? 'model' : 'assistant'), '消息角色不受支持');
    const parts = gem ? item.parts : item.content;
    if (!Array.isArray(parts)) {
      requireInput(!gem && typeof parts === 'string', '消息格式无效');
      return [item];
    }
    const calls = [], results = [], content = [];
    for (const p of parts) {
      if (gem && item.role === 'model' && p?.thought === true) continue;
      if (!gem && item.role === 'assistant' && ['thinking','redacted_thinking'].includes(p?.type)) continue;
      const fn = gem ? p?.functionCall : p?.type === 'tool_use' && p;
      const result = gem ? p?.functionResponse : p?.type === 'tool_result' && p;
      if (fn) {
        requireInput(item.role === (gem ? 'model' : 'assistant'), '工具调用角色错误');
        const id = fn.id ?? (gem ? 'call_' + randomUUID() : undefined);
        pending.push({id, name: fn.name});
        calls.push({id, type: 'function', function: {name: fn.name, arguments: JSON.stringify(gem ? fn.args ?? {} : fn.input)}});
      } else if (result) {
        requireInput(item.role === 'user', '工具结果角色错误');
        const id = gem ? result.id : result.tool_use_id;
        const index = pending.findIndex(c => id ? c.id === id : gem && c.name === result.name);
        requireInput(index >= 0, '工具结果缺少对应的调用');
        const [call] = pending.splice(index, 1);
        if (gem && Array.isArray(result.parts)) content.push(...result.parts);
        results.push({role: 'tool', tool_call_id: call.id, content: gem ?
          JSON.stringify(result.response) : userContent(result.content, format)});
      } else content.push(p);
    }
    if (calls.length) return [{role: 'assistant', content: content.length ? textContent(content, format) : null, tool_calls: calls}];
    if (results.length && !content.length) return results;
    const role = item.role === 'model' ? 'assistant' : item.role;
    const value = role === 'user' ? userContent(content, format) : textContent(content, format);
    return [...results, {role, content: value}];
  });
}

function messages(items, format) {
  items = nativeHistory(items, format);
  requireInput(Array.isArray(items) && items.length > 0, '至少需要一条消息');
  const outstanding = new Set();
  const attachments = [];
  const history = items.flatMap(item => {
    const roles = ['user', 'assistant', 'system', 'developer', 'tool'];
    const extras = item?.role === 'assistant' ? ['tool_calls', 'reasoning_content'] :
      item?.role === 'tool' ? ['tool_call_id', 'name'] : [];
    fields(item, ['role', 'content', ...extras], '消息');
    requireInput(roles.includes(item.role), '消息角色不受支持');
    requireInput(!outstanding.size || item.role === 'tool', '请先回传所有工具结果');
    if (item.role === 'assistant' && item.tool_calls !== undefined) {
      requireInput(Array.isArray(item.tool_calls) && item.tool_calls.length <= 128, 'tool_calls 必须是不超过 128 项的数组');
      const calls = item.tool_calls.map(call => {
        fields(call, ['id', 'type', 'function'], '工具调用');
        fields(call.function, ['name', 'arguments'], '函数调用');
        requireInput(call.type === 'function' && typeof call.id === 'string' && /^[\w-]{1,128}$/.test(call.id) &&
          typeof call.function.name === 'string' && /^[\w-]{1,64}$/.test(call.function.name) &&
          typeof call.function.arguments === 'string' && !outstanding.has(call.id), '工具调用格式无效');
        outstanding.add(call.id);
        return call;
      });
      if (calls.length) return {role: 'assistant', content: item.content == null ? null : textContent(item.content, 'openai'), tool_calls: calls,
        ...(typeof item.reasoning_content === 'string' ? {reasoning_content: item.reasoning_content} : {})};
    }
    if (item.role === 'tool') {
      requireInput(outstanding.delete(item.tool_call_id), '工具结果缺少对应的调用');
      const value = userContent(item.content, 'openai');
      if (typeof value === 'string') {
        const result = {role:'tool', tool_call_id:item.tool_call_id, content:value};
        return !outstanding.size && attachments.length ? [result, {role:'user', content:attachments.splice(0)}] : result;
      }
      attachments.push({type:'text', text:'附件来自工具调用 ' + item.tool_call_id}, ...value.filter(p => p.type !== 'text'));
      const text = value.filter(p => p.type === 'text').map(p => p.text).join('');
      const result = {role:'tool', tool_call_id:item.tool_call_id, content:text || '工具返回了附件'};
      return outstanding.size ? result : [result, {role:'user', content:attachments.splice(0)}];
    }
    const role = item.role === 'developer' ? 'system' : item.role;
    return {role, content: role === 'user' ? userContent(item.content, 'openai') : textContent(item.content, 'openai')};
  });
  requireInput(!outstanding.size, '缺少工具结果');
  return history;
}

const extraParameters = ['logprobs', 'top_logprobs', 'logit_bias', 'response_format', 'seed', 'frequency_penalty', 'presence_penalty', 'top_k', 'min_p', 'repetition_penalty'];

function gemSchema(schema) {
  if (!object(schema)) return schema;
  const result = {...schema};
  if (typeof schema.type === 'string') result.type = schema.type.toLowerCase();
  if (object(schema.properties)) result.properties = Object.fromEntries(
    Object.entries(schema.properties).map(([name,property]) => [name,gemSchema(property)]));
  if (schema.items) result.items = gemSchema(schema.items);
  for (const key of ['anyOf','allOf','oneOf']) if (Array.isArray(schema[key])) result[key] = schema[key].map(gemSchema);
  return result;
}

function optionsFor(format, body, config) {
  const options = {};
  if (format === 'openai') {
    if (body.n > 1) options.n = body.n;
    for (const key of extraParameters) if (Object.hasOwn(body, key)) options[key] = body[key];
  } else if (format === 'gemini') {
    if (config.topK !== undefined) options.top_k = config.topK;
    if (config.seed !== undefined) options.seed = config.seed;
    const schema = config.responseJsonSchema ?? gemSchema(config.responseSchema);
    requireInput(!config.responseMimeType || ['text/plain', 'application/json'].includes(config.responseMimeType), '不支持该输出类型');
    if (schema !== undefined) options.response_format = {type: 'json_schema', json_schema: {name: 'response', schema}};
    else if (config.responseMimeType === 'application/json') options.response_format = {type: 'json_object'};
  } else {
    if (body.top_k !== undefined) options.top_k = body.top_k;
    if (body.output_config !== undefined) {
      fields(body.output_config, ['effort', 'format'], 'output_config');
      const {effort, format: output} = body.output_config;
      if (effort !== undefined) {
        requireInput(typeof effort === 'string' && /^[a-z][a-z0-9_-]{0,23}$/.test(effort), '思考等级无效');
        options.reasoning_effort = effort;
      }
      if (output !== undefined) {
        requireInput(output?.type === 'json_schema', '需要 JSON Schema 输出格式');
        options.response_format = {type: 'json_schema', json_schema: {name: 'response', schema: output.schema, strict: true}};
      }
    }
  }
  const response = options.response_format;
  if (response != null) {
    requireInput(['text', 'json_object', 'json_schema'].includes(response.type), 'response_format 类型无效');
    if (response.type === 'json_schema') requireInput(object(response.json_schema?.schema) &&
      typeof response.json_schema.name === 'string' && response.json_schema.name.length, '请提供 JSON Schema 和名称');
  }
  if (format === 'gemini' && config.thinkingConfig !== undefined) {
    const thinking = config.thinkingConfig;
    fields(thinking, ['thinkingBudget', 'thinkingLevel', 'includeThoughts'], 'thinkingConfig');
    const budget = thinking.thinkingBudget;
    requireInput(budget === undefined || (Number.isSafeInteger(budget) && budget >= -1), '思考预算无效');
    if (budget > 0) options.thinking = {type:'enabled', budget_tokens:budget};
    else if (budget !== undefined) options.thinking = {type: budget === 0 ? 'disabled' : 'auto'};
    if (thinking.thinkingLevel !== undefined) {
      requireInput(budget === undefined && typeof thinking.thinkingLevel === 'string' &&
        /^[a-z0-9_-]{1,24}$/i.test(thinking.thinkingLevel), '思考等级无效或与预算冲突');
      options.reasoning_effort = thinking.thinkingLevel.toLowerCase();
    }
  } else if (body.thinking != null) {
    fields(body.thinking, ['type', 'budget_tokens'], 'thinking');
    requireInput(['enabled', 'disabled', 'auto', 'adaptive'].includes(body.thinking.type), 'thinking 类型无效');
    const budget = body.thinking.budget_tokens;
    requireInput(budget === undefined || (body.thinking.type === 'enabled' && Number.isSafeInteger(budget) && budget > 0), '思考预算无效');
    options.thinking = {...(budget !== undefined ? {budget_tokens:budget} : {}), type: body.thinking.type === 'adaptive' ? 'auto' : body.thinking.type};
  }
  return options;
}

export function normalize(format, body, routeModel, routeStream) {
  const config = body?.generationConfig ?? body?.generation_config ?? {};
  const common = ['thinking', 'model', 'messages', 'stream', 'max_tokens', 'temperature', 'top_p'];
  let model, history, stream, maxTokens, temperature, topP, stop, includeUsage, reasoningEffort, tools, toolChoice, parallelTools;
  if (format === 'gemini') {
    fields(body, ['contents', 'systemInstruction', 'system_instruction', 'generationConfig', 'generation_config', 'tools', 'toolConfig'], '请求');
    fields(config, ['maxOutputTokens', 'temperature', 'topP', 'stopSequences', 'candidateCount', 'thinkingConfig', 'topK', 'seed', 'responseMimeType', 'responseJsonSchema', 'responseSchema'], 'generationConfig');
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
      'tool_choice', 'parallel_tool_calls', 'reasoning_effort', ...extraParameters] : ['top_k', 'output_config', 'system', 'stop_sequences', 'tools', 'tool_choice'];
    fields(body, [...common, ...extras], '请求');
    ({model, stream = true, temperature, top_p: topP} = body);
    history = messages(body.messages, format);
    maxTokens = body.max_completion_tokens ?? body.max_tokens;
    stop = body.stop ?? body.stop_sequences;
    if (format === 'anthropic') {
      requireInput(maxTokens !== undefined, '必须提供 max_tokens');
      if (body.system !== undefined) history.unshift({role: 'system', content: textContent(body.system, format)});
    } else {
      requireInput(body.n === undefined || (Number.isSafeInteger(body.n) && body.n > 0 && body.n <= 128), 'n 必须为 1 到 128');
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
  if (format !== 'openai' && body.tools !== undefined) {
    requireInput(Array.isArray(body.tools), 'tools 必须是数组');
    const gem = format === 'gemini';
    const defs = gem ? body.tools.flatMap(t => t?.functionDeclarations ?? t?.function_declarations ?? [null]) : body.tools;
    tools = offeredTools(defs.map(fn => ({type: 'function', function: {name: fn?.name, description: fn?.description,
      parameters: gem ? gemSchema(fn?.parameters ?? fn?.parametersJsonSchema) : fn?.input_schema}})));
    const config = gem ? body.toolConfig?.functionCallingConfig : body.tool_choice;
    const mode = gem ? config?.mode?.toLowerCase?.() : config?.type;
    const name = gem ? config?.allowedFunctionNames?.[0] : config?.name;
    if (gem && config?.allowedFunctionNames) {
      requireInput(Array.isArray(config.allowedFunctionNames) && config.allowedFunctionNames.every(n => tools.has(n)), '工具名无效');
      tools = new Map([...tools].filter(([n]) => config.allowedFunctionNames.includes(n)));
    }
    toolChoice = mode === 'tool' || (mode === 'any' && name && tools.size === 1) ?
      {type: 'function', function: {name}} : mode === 'any' ? 'required' : mode ?? 'auto';
    requireInput(['auto', 'none', 'required'].includes(toolChoice) || tools.has(toolChoice.function?.name), '工具选择无效');
    parallelTools = !config?.disable_parallel_tool_use;
  }
  requireInput(typeof model === 'string' && model.trim(), '必须指定模型');
  requireInput(typeof stream === 'boolean', 'stream 必须是布尔值');
  requireInput(maxTokens === undefined || (Number.isSafeInteger(maxTokens) && maxTokens > 0), '最大输出长度必须是正整数');
  requireInput(temperature === undefined || (Number.isFinite(temperature) && temperature >= 0 && temperature <= 2), 'temperature 必须在 0 至 2 之间');
  requireInput(topP === undefined || (Number.isFinite(topP) && topP >= 0 && topP <= 1), 'top_p 必须在 0 至 1 之间');
  if (typeof stop === 'string' && format === 'openai') stop = [stop];
  requireInput(stop === undefined || (Array.isArray(stop) && stop.length <= 32 && stop.every(s => typeof s === 'string' && s.length && s.length <= 4096)), '停止序列须为不超过 32 项的字符串数组，每项限 1 至 4096 个字符');
  return { format, options: optionsFor(format, body, config), includeThoughts: config.thinkingConfig?.includeThoughts === true || (format === 'anthropic' && ['enabled','adaptive'].includes(body.thinking?.type)), model, history, stream, maxTokens, temperature, topP, stop, includeUsage, reasoningEffort, tools, toolChoice, parallelTools };
}

const reasons = {
  tool_calls: ['tool_calls', 'tool_use', 'STOP'],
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
  const anthropicUsage = u => ({input_tokens: u && Math.max(0, u.input - (u.cached ?? 0) - (u.created ?? 0)),
    output_tokens: u?.output, cache_read_input_tokens: u?.cached, cache_creation_input_tokens: u?.created});
  const message = (content, stop_reason, usage, stop_sequence = null) => ({
    id, type: 'message', role: 'assistant', model, content, stop_reason, stop_sequence,
    usage: anthropicUsage(usage)
  });
  const candidate = (text, finishReason) => ({
    candidates: [{ content: text === undefined ? undefined : {role: 'model', parts: [{text}]}, index: 0, finishReason }]
  });
  const block = text => ({type: 'text', text});
  const usageGemini = u => u && {promptTokenCount: u.input, candidatesTokenCount: Math.max(0, u.output - (u.thoughts ?? 0)),
    totalTokenCount: u.raw?.total_tokens ?? u.input + u.output, cachedContentTokenCount: u.cached, thoughtsTokenCount: u.thoughts};
  const usageOpenAI = u => u && (u.raw ?? {prompt_tokens: u.input, completion_tokens: u.output, total_tokens: u.input + u.output});
  const chunk = choices => ({ ...openai, object: 'chat.completion.chunk', choices });
  const delta = (value, finish_reason = null) => chunk([{ index: 0, delta: value, finish_reason }]);
  const event = (type, data = {}) => ({ name: type, data: { type, ...data } });

  let blockIndex = -1, activeBlock;
  function closeBlock() {
    if (!activeBlock) return [];
    activeBlock = undefined;
    return [event('content_block_stop', {index:blockIndex})];
  }
  function blockDelta(type, value) {
    const frames = [];
    if (activeBlock !== type) {
      frames.push(...closeBlock());
      activeBlock = type;
      frames.push(event('content_block_start',{index:++blockIndex,content_block:{type,[type]:''}}));
    }
    frames.push(event('content_block_delta',{index:blockIndex,delta:{type:type + '_delta',[type]:value}}));
    return frames;
  }
  const toolParts = calls => (calls ?? []).map(({id, function: fn}) => anthropic ?
    {type: 'tool_use', id, name: fn.name, input: JSON.parse(fn.arguments)} :
    {functionCall: {id, name: fn.name, args: JSON.parse(fn.arguments)}});
  return {
    result(text, finish, usage, stopSequence, toolCalls, reasoning) {
      if (anthropic) return message([...(reasoning ? [{type:'thinking',thinking:reasoning}] : []), ...(text || !toolCalls ? [block(text)] : []), ...toolParts(toolCalls)], reason(finish, 1), usage, stopSequence);
      if (gemini) {
        const value = candidate(text, reason(finish, 2));
        if (toolCalls) value.candidates[0].content.parts = [...(text ? [{text}] : []), ...toolParts(toolCalls)];
        if (reasoning) value.candidates[0].content.parts.unshift({thought: true, text: reasoning});
        return {...value, usageMetadata: usageGemini(usage), modelVersion: model};
      }
      const reply = toolCalls ? {content: text || null, tool_calls: toolCalls} : {content: text};
      if (reasoning) reply.reasoning_content = reasoning;
      return {...openai, object: 'chat.completion', choices: [{index: 0, message: {role: 'assistant', ...reply},
        finish_reason: finish === 'tool_calls' ? finish : reason(finish, 0)}], usage: usageOpenAI(usage)};
    },
    start(usage) {
      if (anthropic) return [event('message_start', {message: message([], null, {input: usage?.input ?? 0, output: 0})})];
      if (gemini) return [];
      return [{data: delta({role: 'assistant', content: ''})}];
    },
    text(text) {
      if (anthropic) return blockDelta('text',text);
      return {data: gemini ? candidate(text) : delta({content: text})};
    },
    reasoning(reasoning_content) {
      if (anthropic) return blockDelta('thinking',reasoning_content);
      if (gemini) return {data: {candidates: [{index: 0, content: {role: 'model', parts: [{thought: true, text: reasoning_content}]}}]}};
      return {data: delta({reasoning_content})};
    },
    toolDelta(parts) { return {data: delta({tool_calls: parts})}; },
    toolCalls(calls) {
      if (gemini) return [{data: {candidates: [{index: 0, content: {role: 'model', parts: toolParts(calls)}}]}}];
      if (anthropic) return [...closeBlock(), ...toolParts(calls).flatMap((part, i) => [
        event('content_block_start', {index: blockIndex + i + 1, content_block: {...part, input: {}}}),
        event('content_block_delta', {index: blockIndex + i + 1, delta: {type: 'input_json_delta', partial_json: JSON.stringify(part.input)}}),
        event('content_block_stop', {index: blockIndex + i + 1})
      ])];
      return [{data: delta({tool_calls: calls.map((call, index) => ({index, ...call}))})}];
    },
    end(finish, usage, includeUsage, stopSequence) {
      if (anthropic) return [...closeBlock(), event('message_delta', {
        delta: {stop_reason: reason(finish, 1), stop_sequence: stopSequence ?? null}, usage: anthropicUsage(usage ?? {output: 0})
      }), event('message_stop')];
      if (gemini) return [{data: {...candidate(undefined, reason(finish, 2)), usageMetadata: usageGemini(usage)}}];
      return [{data: delta({}, finish === 'tool_calls' ? finish : reason(finish, 0))},
        ...(includeUsage && usage ? [{data: {...chunk([]), usage: usageOpenAI(usage)}}] : []), {data: '[DONE]'}];
    }
  };
}

export function modelList(format, models) {
  if (format !== 'openai') models = models.filter(m => !m.type || m.type === 'text-generation');
  if (format === 'gemini') return { models: models.map(model => ({
    name: 'models/' + model.id, displayName: model.name, inputTokenLimit: model.context, outputTokenLimit: model.output, supportedGenerationMethods: ['generateContent', 'streamGenerateContent']
  })) };
  if (format === 'anthropic') return {
    data: models.map(model => ({id: model.id, type: 'model', display_name: model.name, max_input_tokens: model.context, max_tokens: model.output, created_at: new Date((model.created ?? 0) * 1000).toISOString()})),
    has_more: false, first_id: models[0]?.id ?? null, last_id: models.at(-1)?.id ?? null
  };
  return {object: 'list', data: models.map(model => model.type && model.type !== 'text-generation' ? {
    id: model.id, object: 'model', created: model.created ?? 0, owned_by: model.owner ?? 'hiagent',
    type: model.type, dimensions: model.dimensions, architecture: {input_modalities: ['text', ...(model.multimodalInputs ?? [])],
      output_modalities: [model.type === 'vision' ? 'image' : model.type]}
  } : ({
    id: model.id, object: 'model', created: model.created ?? 0, owned_by: model.owner ?? 'hiagent',
    context_length: model.context, max_output_tokens: model.output,
    supported_reasoning_efforts: model.reasoningEfforts,
    default_reasoning_effort: model.defaultReasoningEffort,
    reasoning_enabled_by_default: model.reasoningEnabledByDefault,
    architecture: {input_modalities: ['text', ...(model.multimodalInputs ?? [])]},
    supported_parameters: ['temperature', 'top_p', 'max_tokens', 'stop',
      ...(model.toolCall ? ['tools', 'tool_choice'] : []),
      ...(model.reasoningEfforts?.length ? ['reasoning_effort'] : []),
      ...(model.reasoningEnabledByDefault !== undefined ? ['thinking'] : [])]
  }))};
}

export function errorBody(format, status, message) {
  const type = ({400: 'invalid_request', 401: 'authentication', 403: 'permission', 404: 'not_found', 429: 'rate_limit', 502: 'upstream', 503: 'overloaded', 504: 'upstream'})[status] ?? 'api';
  if (format === 'anthropic') return {type: 'error', error: {type: (type === 'upstream' ? 'api' : type) + '_error', message}};
  if (format === 'gemini') return {error: {code: status, message, status: ({400: 'INVALID_ARGUMENT', 401: 'UNAUTHENTICATED',
    403: 'PERMISSION_DENIED', 404: 'NOT_FOUND', 429: 'RESOURCE_EXHAUSTED', 502: 'UNAVAILABLE', 503: 'UNAVAILABLE', 504: 'DEADLINE_EXCEEDED'})[status] ?? 'INTERNAL'}};
  return {error: {message, type: type + '_error', code: type}};
}
