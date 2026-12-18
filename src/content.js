import {Worker, isMainThread, workerData, parentPort} from 'node:worker_threads';
import {HttpError} from './protocol.js';

// Keep user-provided schemas, regular expressions and PDF parsing off the HTTP event loop.
export function isolated(job, milliseconds = 5000) {
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL(import.meta.url), {workerData: job, execArgv: [], resourceLimits: {maxOldGenerationSizeMb: 192}});
    const fail = () => reject(new HttpError(400, '文件或工具 Schema 无法处理，请检查格式和复杂度'));
    const timer = setTimeout(() => { fail(); void w.terminate(); }, milliseconds);
    w.once('message', resolve);
    w.once('error', fail);
    w.once('exit', code => { clearTimeout(timer); if (code !== 0) fail(); });
  });
}

async function extract(data) {
  const {getDocument} = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = getDocument({data: new Uint8Array(Buffer.from(data, 'base64')), isEvalSupported: false,
    useSystemFonts: false, disableFontFace: true, verbosity: 0});
  try {
    const doc = await task.promise;
    if (doc.numPages > 500) throw Error();
    let text = '';
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const {items} = await page.getTextContent();
      text += items.map(item => (item.str ?? '') + (item.hasEOL ? '\n' : '')).join('') + '\n';
      page.cleanup();
      if (text.length > 4_000_000) throw Error();
    }
    return text.trim();
  } finally { await task.destroy(); }
}

if (!isMainThread && workerData?.wsJob) {
  if (workerData.wsJob === 'pdf') parentPort.postMessage(await extract(workerData.data));
  if (workerData.wsJob === 'validate') {
    const {schema, args} = workerData;
    const draft = schema.$schema ?? '';
    const {default: Ajv} = await import(draft.includes('2020-12') ? 'ajv/dist/2020.js' :
      draft.includes('2019-09') ? 'ajv/dist/2019.js' : 'ajv');
    const validator = new Ajv({strict:false, ownProperties:true, validateFormats:false});
    parentPort.postMessage(validator.validate(schema,args));
  }
}

export async function documents(body) {
  const groups = [body?.messages, body?.contents, body?.input].filter(Array.isArray);
  for (const group of groups) for (const msg of group) {
    const parts = msg?.content ?? msg?.parts;
    if (!Array.isArray(parts)) continue;
    for (const [i, p] of parts.entries()) {
      const file = p?.type === 'file' ? p.file : p?.type === 'input_file' ? p : null;
      const source = p?.type === 'document' ? p.source : p?.inlineData ?? p?.inline_data;
      if (source?.type === 'text' && typeof source.data === 'string') {
        parts[i] = {type:'text', text:source.data};
        continue;
      }
      const mime = source?.media_type ?? source?.mimeType ?? source?.mime_type;
      if (!file && mime !== 'application/pdf' && !mime?.startsWith?.('text/')) continue;
      const raw = file?.file_data ?? source?.data;
      if (typeof raw !== 'string') throw new HttpError(400, '请提供 Base64 文件内容');
      const data = raw.replace(/^data:[^,]+;base64,/, '');
      if (data.length > 32 * 1024 * 1024) throw new HttpError(413, '单个文档超过 24 MiB');
      const pdf = mime === 'application/pdf' || data.startsWith('JVBER') || /\.pdf$/i.test(file?.filename);
      if (file && !pdf && !/\.(txt|csv|md|json|xml|log)$/i.test(file.filename) && !raw.startsWith('data:text/')) {
        throw new HttpError(400, '仅支持文本文件和 PDF');
      }
      const text = pdf ? await isolated({wsJob:'pdf',data},15000) : Buffer.from(data,'base64').toString('utf8');
      if (!text) throw new HttpError(400, '文档没有可提取文字，扫描件请转成图片');
      parts[i] = p.inlineData || p.inline_data ? {text:text+'\n'} : {type:p.type === 'input_file' ? 'input_text' : 'text',text:text+'\n'};
    }
  }
  return body;
}

let encoding;
export async function estimate(body) {
  const {getEncoding} = await import('js-tiktoken');
  encoding ??= getEncoding('o200k_base');
  const text = JSON.stringify([body.system ?? body.systemInstruction, body.messages ?? body.contents ?? body.input, body.tools],
    (key,value) => ['data','url','file_data'].includes(key) && typeof value === 'string' && value.length > 1024 ? '[media]' : value);
  if (text.length > 4_000_000) throw new HttpError(413, '待估算文本过长');
  let count = 0;
  for (let i=0; i<text.length; i+=4096) count += encoding.encode(text.slice(i,i+4096),[],[]).length;
  return count;
}
