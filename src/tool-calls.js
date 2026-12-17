import { isDeepStrictEqual } from 'node:util';
import { HttpError } from './protocol.js';

// Check common constraints without evaluating client-supplied regexes or resolving remote refs.
function matches(value, schema, depth = 0) {
  if (depth > 64 || schema === false) return false;
  if (!schema || typeof schema !== 'object') return true;
  if (schema.nullable && value === null) return true;
  const type = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  if (schema.type && !types.some(t => typeof t === 'string' &&
      (t.toLowerCase() === type || (t.toLowerCase() === 'integer' && Number.isInteger(value))))) return false;
  if (Array.isArray(schema.enum) && !schema.enum.some(option => isDeepStrictEqual(option, value))) return false;
  if (type === 'array' && !Array.isArray(schema.items) && schema.items !== undefined) {
    return value.every(item => matches(item, schema.items, depth + 1));
  }
  if (type === 'object') {
    if (Array.isArray(schema.required) && schema.required.some(k => typeof k === 'string' && !Object.hasOwn(value, k))) return false;
    const props = schema.properties ?? {};
    return Object.entries(value).every(([key, item]) => Object.hasOwn(props, key)
      ? matches(item, props[key], depth + 1)
      : schema.additionalProperties !== false || Boolean(schema.patternProperties));
  }
  return true;
}

// Only structured upstream deltas can become executable calls. Text stays text.
export async function* nativeEvents(events, input) {
  const calls = [];
  // Buffer strict calls and requests with local stop sequences until fully validated.
  const streaming = input.format === 'openai' && input.stream && !input.stop?.length &&
    input.tools?.size && input.toolChoice !== 'none' && ![...input.tools.values()].some(fn => fn.strict);
  const invalid = () => { throw new HttpError(502, 'HiAgent 原生工具调用不完整或与请求不匹配'); };
  for await (const event of events) {
    if (event.toolDelta) {
      if (!Array.isArray(event.toolDelta)) invalid();
      for (const part of event.toolDelta) {
        const index = part?.index ?? 0;
        if (!Number.isInteger(index) || index < 0 || index > calls.length || index >= 128) invalid();
        const call = calls[index] ??= {id: '', type: 'function', function: {name: '', arguments: ''}};
        if (!part || [part.id, part.function?.name, part.function?.arguments].some(x => x != null && typeof x !== 'string')) invalid();
        if (input.parallelTools === false && index > 0) invalid();
        if (part.type && part.type !== 'function') invalid();
        if (part.id) call.id += part.id;
        if (part.function?.name) call.function.name += part.function.name;
        if (part.function?.arguments) call.function.arguments += part.function.arguments;
        if (call.function.arguments.length > 8 * 1024 * 1024) invalid();
      }
      if (streaming && event.toolDelta.length) yield {toolDelta: event.toolDelta.map(part => ({index: 0, ...part}))};
      continue;
    }
    if (!event.finish) { yield event; continue; }
    if (event.finish === 'length' || event.finish === 'content_filter') { yield event; continue; }
    if (!calls.length) {
      if (event.finish === 'tool_calls' || input.toolChoice === 'required' || input.toolChoice?.function) {
        throw new HttpError(502, 'HiAgent 未返回要求的工具调用');
      }
      yield event;
      continue;
    }
    if (input.toolChoice === 'none' || (input.parallelTools === false && calls.length > 1)) invalid();
    const ids = new Set();
    for (const {id, function: fn} of calls) {
      const required = input.toolChoice?.function?.name;
      if (!/^[\w-]{1,128}$/.test(id) || ids.has(id) || !input.tools?.has(fn.name) ||
          (required && required !== fn.name)) invalid();
      ids.add(id);
      let args;
      try { args = JSON.parse(fn.arguments); } catch { invalid(); }
      if (!args || typeof args !== 'object' || Array.isArray(args)) invalid();
      if (!matches(args, input.tools.get(fn.name).parameters)) {
        throw new HttpError(502, 'HiAgent 返回的工具参数与声明不符（' + fn.name + '）');
      }
    }
    yield {...event, finish: 'tool_calls', toolCalls: streaming ? undefined : calls};
  }
}
