const get = id => document.getElementById(id);
const base = location.origin;
get('address').textContent = base;
let key = '';
let mode;
let active = 'openai';
let catalog = [];
let loading = false;

const formats = {
  openai: {base: '/v1', method: 'POST /chat/completions', header: 'Authorization: Bearer'},
  anthropic: {base: '', method: 'POST /v1/messages', header: 'x-api-key'},
  gemini: {base: '/v1beta', method: 'POST /models/{model}:generateContent', header: 'x-goog-api-key'}
};
function choose(format) {
  active = format;
  const spec = formats[format];
  get('endpoint').textContent = base + spec.base;
  get('method').textContent = spec.method + ' · ' + spec.header;
  for (const tab of document.querySelectorAll('[data-format]')) {
    tab.setAttribute('aria-pressed', String(tab.dataset.format === active));
  }
}
for (const tab of document.querySelectorAll('[data-format]')) tab.addEventListener('click', () => choose(tab.dataset.format));
choose(active);

function feedback(message = '', error = false) {
  get('feedback').textContent = message;
  get('feedback').dataset.error = String(error);
}
function toggle() {
  get('refresh').disabled = loading || !mode;
  get('login').disabled = loading || mode !== 'hiagent';
  get('passkey').disabled = loading || mode !== 'hiagent';
  get('send').disabled = !catalog.length;
}
function setStatus(result) {
  mode = result.mode;
  const hiagent = mode === 'hiagent';
  const states = {stopped: '浏览器未启动', ready: '会话可用', connecting: '正在连接', verification: '等待学校验证', renewing: '正在续期'};
  const state = hiagent ? states[result.state] ?? '正在检查' : '本地演示';
  get('status').lastChild.textContent = state;
  get('status').dataset.ready = String(result.state === 'ready');
  get('school-state').textContent = state;
  get('credential').hidden = !hiagent;
  get('passkey-name').textContent = result.passkeyLabel ?? '';
  toggle();
}
async function call(path, body, header = 'Authorization') {
  const headers = {[header]: header === 'Authorization' ? 'Bearer ' + key : key};
  if (header === 'x-api-key') headers['anthropic-version'] = '2023-06-01';
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(path, {method: body === undefined ? 'GET' : 'POST', headers,
    body: body === undefined ? undefined : JSON.stringify(body)});
  const result = await response.json();
  if (!response.ok) throw new Error(result.error?.message ?? '网关请求失败');
  return result;
}
const display = new Intl.NumberFormat('zh-CN');
function renderModels(list) {
  catalog = list;
  get('catalog-info').textContent = list.length ? list.length + ' 个文本模型 · 单位为 token' : '未找到可用文本模型';
  const rows = get('models');
  const select = get('test-model');
  const current = select.value;
  rows.replaceChildren();
  select.replaceChildren();
  for (const model of list) {
    const row = rows.insertRow();
    for (const value of [model.name, model.context, model.output]) {
      row.insertCell().textContent = value == null ? '—' : typeof value === 'number' ? display.format(value) : value;
    }
    select.append(new Option(model.name, model.id));
  }
  if (list.some(model => model.id === current)) select.value = current;
  if (!list.length) select.append(new Option('请选择模型', ''));
  select.disabled = !list.length;
  toggle();
}

async function run(action) {
  loading = true;
  feedback();
  toggle();
  try { await action(); }
  catch (error) { feedback(error.message, true); }
  finally {
    if (!mode) get('status').lastChild.textContent = '等待连接';
    loading = false;
    toggle();
  }
}
function connect(value) {
  key = value;
  mode = undefined;
  get('status').lastChild.textContent = '正在验证';
  get('status').dataset.ready = 'false';
  get('school-state').textContent = '待连接';
  get('credential').hidden = true;
  renderModels([]);
  return run(async () => {
    const state = await call('/admin/status');
    setStatus(state);
    if (state.mode === 'hiagent' && state.state === 'stopped') {
      feedback('请点击「学校登录」，完成验证后刷新列表。');
      return;
    }
    const {models} = await call('/admin/models');
    renderModels(models);
    setStatus(await call('/admin/status'));
  });
}
get('connect').addEventListener('submit', event => { event.preventDefault(); void connect(get('key').value.trim()); });
get('login').addEventListener('click', () => run(async () => {
  await call('/admin/login', {});
  feedback('已打开网关浏览器。学校验证完成后点击「刷新列表」。');
  setStatus(await call('/admin/status'));
}));
get('passkey').addEventListener('click', () => run(async () => {
  const result = await call('/admin/passkey', {});
  feedback('请在学校个人中心登记录入名称 ' + result.label + '。');
}));
get('refresh').addEventListener('click', () => run(async () => {
  try {
    const result = mode === 'demo' ? await call('/admin/models') : await call('/admin/refresh', {});
    renderModels(result.models);
  } finally {
    setStatus(await call('/admin/status'));
  }
}));
get('copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(get('endpoint').textContent);
    get('copy').textContent = '已复制';
    setTimeout(() => { get('copy').textContent = '复制'; }, 1300);
  } catch { feedback('请选中地址并手动复制。', true); }
});
get('test').addEventListener('submit', async event => {
  event.preventDefault();
  const model = get('test-model').value;
  const text = get('prompt').value;
  const output = get('output');
  output.hidden = false;
  output.textContent = '等待模型回复…';
  get('send').disabled = true;
  try {
    const messages = [{role: 'user', content: text}];
    if (active === 'anthropic') {
      const data = await call('/v1/messages', {model, messages, max_tokens: 512}, 'x-api-key');
      output.textContent = data.content.map(item => item.text ?? '').join('');
    } else if (active === 'gemini') {
      const data = await call('/v1beta/models/' + encodeURIComponent(model) + ':generateContent', {
        contents: [{role: 'user', parts: [{text}]}], generationConfig: {maxOutputTokens: 512}
      }, 'x-goog-api-key');
      output.textContent = data.candidates[0].content.parts.map(part => part.text).join('');
    } else {
      const data = await call('/v1/chat/completions', {model, messages, max_completion_tokens: 512});
      output.textContent = data.choices[0].message.content;
    }
  } catch (error) { output.textContent = error.message; }
  finally { toggle(); }
});
