import {join} from 'node:path';
import {HttpError} from './protocol.js';
import {readPrivate, savePrivate} from './private-store.js';

const ranges = {limit:[1,1024], queue:[0,4096], body:[1,256], timeout:[5,3600], retries:[0,6], retention:[0,365]};
function validate(values) {
  for (const [name, value] of Object.entries(values)) {
    if (Object.hasOwn(ranges,name)) {
      const [min,max] = ranges[name];
      if (Number.isInteger(value) && value >= min && value <= max) continue;
      throw new HttpError(400, name + ' 应为 ' + min + ' 至 ' + max + ' 的整数');
    }
    if (['watermark','autoKeys'].includes(name) && typeof value === 'boolean') continue;
    if (name === 'aliases' && value && typeof value === 'object' && !Array.isArray(value) &&
        Object.keys(value).length <= 128 && Object.entries(value).every(([alias,id]) =>
          /^[\w.-]{1,128}$/.test(alias) && typeof id === 'string' && id.trim() && id.length <= 256 && !Object.hasOwn(value,id))) continue;
    throw new HttpError(400,'请检查开关和别名，别名须指向原始模型 ID');
  }
}

export async function settings(directory) {
  const file = join(directory,'settings.json');
  const defaults = {
    limit:Number(process.env.WS_CONCURRENCY ?? 32), queue:32, body:Number(process.env.WS_MAX_BODY_MIB || 256),
    timeout:120, retries:2, retention:7, watermark:false, autoKeys:(process.env.WS_AUTO_MODEL_KEYS || '1') === '1',
    aliases:JSON.parse(process.env.WS_MODEL_ALIASES || '{}')
  };
  let overrides = await readPrivate(file) ?? {};
  const values = {...defaults,...overrides};
  validate(values);
  let busy = false;
  return {values, async save(patch) {
    if (busy) throw new HttpError(409,'设置正在保存');
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new HttpError(400,'设置格式错误');
    validate(patch);
    const next = {...overrides,...patch};
    for (const key of Object.keys(next)) {
      if (JSON.stringify(next[key]) === JSON.stringify(defaults[key])) delete next[key];
    }
    busy = true;
    try {
      await savePrivate(file,next);
      overrides = next;
      Object.assign(values,defaults,next);
    } finally { busy = false; }
  }};
}
