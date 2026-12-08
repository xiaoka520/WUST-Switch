const get = id => document.getElementById(id);
const base = location.origin;
get('address').textContent = base;
let apiBase;
let mode;
let ready = false;
let key = '';
let checkedKey = false;
let loading = false;
let active = 'openai';
let catalog = [];
let sliderDrag;

const formats = {
  openai: {base: '/v1', method: 'POST /chat/completions', header: 'Authorization: Bearer'},
  anthropic: {base: '', method: 'POST /v1/messages', header: 'x-api-key'},
  gemini: {base: '/v1beta', method: 'POST /models/{model}:generateContent', header: 'x-goog-api-key'}
};
const schoolStates = {stopped: '等待学校登录', ready: '会话可用', restoring: '正在续期',
  handoff: '等待 HiAgent 会话', slider: '等待手动滑块验证', password: '等待学校账密', verification: '等待二次验证', passkey: '需要通行密钥登录'};

function choose(format) {
  active = format;
  const spec = formats[format];
  get('endpoint').textContent = apiBase ? apiBase + spec.base : '正在读取 API 地址';
  get('method').textContent = spec.method + ' · ' + spec.header;
  for (const tab of document.querySelectorAll('[data-format]')) tab.setAttribute('aria-pressed', String(tab.dataset.format === active));
}
for (const tab of document.querySelectorAll('[data-format]')) tab.addEventListener('click', () => choose(tab.dataset.format));
choose(active);

function feedback(message = '', error = false) {
  get('feedback').textContent = message;
  get('feedback').dataset.error = String(error);
}

function toggle() {
  get('copy').disabled = !apiBase;
  get('login').disabled = loading || mode !== 'hiagent';
  get('refresh').disabled = loading || !ready;
  get('generate-key').disabled = loading || !ready;
  get('passkey').disabled = loading || !ready;
  get('passkey-login').disabled = loading;
  get('submit-password').disabled = loading;
  get('slider-submit').disabled = loading || !sliderDrag;
  get('send').disabled = loading || !ready || !catalog.length || !key;
}

function setStatus(result) {
  mode = result.mode;
  ready = result.state === 'ready';
  const state = mode === 'demo' ? '本地演示' : schoolStates[result.state] ?? '正在检查';
  get('status').lastChild.textContent = state;
  get('status').dataset.ready = String(ready);
  get('school-state').textContent = state;
  get('login').textContent = result.state === 'handoff' ? '重试连接 HiAgent' : '学校登录';
  get('connected-actions').hidden = !ready;
  get('passkey-login').hidden = !result.passkeyRegistered || ready;
  get('passkey').hidden = mode !== 'hiagent' || result.passkeyRegistered;
  get('passkey').textContent = result.passkeyNeedsRegistration ? '重新登记通行密钥' : '登记通行密钥';
  get('credential').hidden = !result.passkeyLabel;
  get('passkey-name').textContent = result.passkeyLabel ?? '';
  checkedKey = result.apiKeyCreated;
  get('generate-key').textContent = checkedKey ? '显示网关 API 密钥' : '生成网关 API 密钥';
  if (result.slider) showSlider(result.slider);
  else if (result.verification && !ready) showMFA(result.verification);
  toggle();
}

async function call(path, body) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(path, {method: body === undefined ? 'GET' : 'POST', headers,
    body: body === undefined ? undefined : JSON.stringify(body)});
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error?.message ?? '网关请求失败'), {status: response.status});
  return result;
}

const number = new Intl.NumberFormat('zh-CN');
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
      row.insertCell().textContent = value == null ? '—' : typeof value === 'number' ? number.format(value) : value;
    }
    select.append(new Option(model.name, model.id));
  }
  if (list.some(model => model.id === current)) select.value = current;
  if (!list.length) select.append(new Option('请选择模型', ''));
  select.disabled = !list.length;
  toggle();
}

async function run(action) {
  if (loading) return;
  loading = true;
  feedback();
  toggle();
  try { await action(); }
  catch (error) { feedback(error.message, true); }
  finally { loading = false; toggle(); }
}

function showForm(form) {
  for (const id of ['school-password', 'school-slider', 'mfa', 'passkey-form']) get(id).hidden = id !== form;
}

function showMFA(mfa) {
  get('mfa-mode').replaceChildren(...mfa.methods.map(method => new Option(method.name, method.id)));
  if (mfa.methods.some(method => method.id === mfa.selected)) get('mfa-mode').value = mfa.selected;
  get('send-code').hidden = get('mfa-mode').value === '10';
  showForm('mfa');
}

const sliderThumb = get('slider-thumb');
const sliderCanvas = get('slider-picture');
const sliderContext = sliderCanvas.getContext('2d');
let sliderChallenge;
let activePointer;

function drawSlider(move = 0) {
  const picture = sliderChallenge;
  sliderContext.clearRect(0, 0, 280, 155);
  if (picture?.background.complete && picture.background.naturalWidth) {
    sliderContext.drawImage(picture.background, 0, 0, 280, 155);
  }
  if (picture?.piece.complete && picture.piece.naturalWidth) {
    sliderContext.drawImage(picture.piece, move, picture.pieceY, picture.pieceWidth, picture.pieceHeight);
  }
  sliderThumb.style.transform = 'translateX(' + move / 280 * get('slider-track').clientWidth + 'px)';
}

function showSlider(data, retry = false) {
  const picture = {...data, background: new Image(), piece: new Image()};
  sliderChallenge = picture;
  sliderDrag = undefined;
  activePointer = undefined;
  showForm('school-slider');
  get('school-state').textContent = '等待手动滑块验证';
  get('slider-state').textContent = retry ? '学校未通过校验，已更换验证码。' : '';
  for (const [image, src] of [[picture.background, data.background], [picture.piece, data.piece]]) {
    image.onload = () => { if (sliderChallenge === picture) drawSlider(sliderDrag?.moveLength); };
    image.src = src;
  }
  drawSlider();
  toggle();
}

sliderThumb.addEventListener('pointerdown', event => {
  if (!event.isTrusted || event.button !== 0 || !sliderChallenge || loading ||
      !sliderChallenge.background.naturalWidth || !sliderChallenge.piece.naturalWidth) return;
  const scale = 280 / get('slider-track').clientWidth;
  activePointer = {id: event.pointerId, x: event.clientX, y: event.clientY, t: event.timeStamp, scale,
    tracks: [{a: 0, b: 0, c: 0}]};
  sliderDrag = undefined;
  sliderThumb.setPointerCapture(event.pointerId);
  toggle();
});

function slide(event) {
  const pointer = activePointer;
  if (!event.isTrusted || !pointer || event.pointerId !== pointer.id || pointer.tracks.length >= 1000) return;
  const a = Math.min(240, Math.max(0, (event.clientX - pointer.x) * pointer.scale));
  pointer.tracks.push({a, b: (event.clientY - pointer.y) * pointer.scale,
    c: Math.max(0, Math.round(event.timeStamp - pointer.t))});
  pointer.t = event.timeStamp;
  drawSlider(a);
}
sliderThumb.addEventListener('pointermove', slide);
sliderThumb.addEventListener('pointerup', event => {
  if (!activePointer || event.pointerId !== activePointer.id || !event.isTrusted) return;
  slide(event);
  const {tracks} = activePointer;
  activePointer = undefined;
  const moveLength = tracks.at(-1).a;
  if (tracks.length > 2 && moveLength > 0) sliderDrag = {id: sliderChallenge.id, moveLength, tracks};
  toggle();
});
sliderThumb.addEventListener('pointercancel', () => {
  activePointer = undefined;
  sliderDrag = undefined;
  drawSlider();
  toggle();
});
get('slider-refresh').addEventListener('click', () => run(async () => {
  await loggedIn(await call('/admin/login/slider/refresh', {}));
}));
get('school-slider').addEventListener('submit', event => {
  event.preventDefault();
  if (!sliderDrag) return;
  void run(async () => {
    const drag = sliderDrag;
    sliderDrag = undefined;
    try { await loggedIn(await call('/admin/login/slider', drag)); }
    catch (error) {
      const current = await call('/admin/status').catch(() => null);
      if (current?.slider) setStatus(current);
      else await startLogin().catch(() => {});
      throw error;
    }
  });
});

async function loggedIn(result) {
  if (result.slider) { showSlider(result.slider, result.retry); return; }
  if (result.verification) { showMFA(result.verification); return; }
  showForm();
  setStatus(await call('/admin/status'));
  if (ready) {
    const result = await call('/admin/models');
    renderModels(result.models);
  }
}

async function startLogin() {
  const result = await call('/admin/login', {});
  if (result.state === 'password') showForm('school-password');
  else await loggedIn(result);
}
get('login').addEventListener('click', () => run(startLogin));
get('school-password').addEventListener('submit', event => {
  event.preventDefault();
  void run(async () => {
    const input = {username: get('username').value.trim(), password: get('school-secret').value};
    get('school-secret').value = '';
    feedback('正在与学校登录服务校验…');
    let result;
    try { result = await call('/admin/login/password', input); }
    catch (error) {
      const state = await call('/admin/status').catch(() => null);
      if (state?.state === 'handoff') {
        showForm();
        setStatus(state);
      } else await startLogin().catch(() => {});
      feedback(error.message, true);
      return;
    }
    await loggedIn(result);
  });
});
get('mfa-mode').addEventListener('change', () => { get('send-code').hidden = get('mfa-mode').value === '10'; });
get('send-code').addEventListener('click', () => run(async () => {
  await call('/admin/login/code/send', {method: get('mfa-mode').value});
  feedback('验证码已请求，请查收。');
}));
get('mfa').addEventListener('submit', event => {
  event.preventDefault();
  void run(async () => {
    const code = get('mfa-code').value.trim();
    get('mfa-code').value = '';
    try { await loggedIn(await call('/admin/login/code', {method: get('mfa-mode').value, code})); }
    catch (error) {
      const state = await call('/admin/status').catch(() => null);
      if (state?.state === 'handoff') { showForm(); setStatus(state); }
      throw error;
    }
  });
});

get('passkey-login').addEventListener('click', () => run(async () => {
  await loggedIn(await call('/admin/passkey/login', {}));
}));
get('passkey').addEventListener('click', () => run(async () => {
  const data = await call('/admin/passkey', {});
  const names = {phone: '短信验证码', email: '邮箱验证码', otp: '安全令牌 OTP'};
  get('registration-mode').replaceChildren(...data.methods.map(method => new Option(names[method], method)));
  get('registration-verification').hidden = !data.methods.length;
  get('registration-send').hidden = get('registration-mode').value === 'otp';
  showForm('passkey-form');
}));
get('registration-mode').addEventListener('change', () => {
  get('registration-send').hidden = get('registration-mode').value === 'otp';
});
get('registration-send').addEventListener('click', () => run(async () => {
  await call('/admin/passkey/code', {method: get('registration-mode').value});
  feedback('登记验证码已请求。');
}));
get('passkey-form').addEventListener('submit', event => {
  event.preventDefault();
  void run(async () => {
    await call('/admin/passkey/finish', {method: get('registration-mode').value, code: get('registration-code').value});
    get('registration-code').value = '';
    showForm();
    setStatus(await call('/admin/status'));
    feedback('学校通行密钥已登记。');
  });
});

get('generate-key').addEventListener('click', () => run(async () => {
  key = (await call('/admin/key', {})).key;
  get('key').value = key;
  get('key-output').hidden = false;
  get('generate-key').textContent = '显示网关 API 密钥';
  feedback('网关 API 密钥可用于三种协议。');
}));
get('refresh').addEventListener('click', () => run(async () => {
  try { renderModels((await call('/admin/refresh', {})).models); }
  finally { setStatus(await call('/admin/status')); }
}));
async function copy(value, button, title) {
  try {
    await navigator.clipboard.writeText(value);
    button.textContent = '已复制';
    setTimeout(() => { button.textContent = title; }, 1300);
  } catch { feedback('浏览器没有复制权限。', true); }
}
get('copy').addEventListener('click', () => copy(get('endpoint').textContent, get('copy'), '复制'));
get('show-key').addEventListener('click', () => {
  const field = get('key');
  field.type = field.type === 'password' ? 'text' : 'password';
  get('show-key').textContent = field.type === 'text' ? '隐藏' : '显示';
});
get('copy-key').addEventListener('click', () => copy(key, get('copy-key'), '复制密钥'));

async function streamTrial(path, body, format, output) {
  const response = await fetch(path, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
  if (!response.ok) throw new Error((await response.json()).error?.message ?? '模型请求失败');
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = '';
  let text = '';
  let finished = false;
  try {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      pending += chunk.value;
      for (let end; (end = pending.indexOf('\n\n')) >= 0;) {
        const frame = pending.slice(0, end);
        pending = pending.slice(end + 2);
        const data = frame.split('\n').find(line => line.startsWith('data: '))?.slice(6);
        if (data === undefined) continue;
        if (data === '[DONE]') { finished = true; continue; }
        const event = JSON.parse(data);
        if (event.error) throw new Error(event.error.message);
        let delta;
        if (format === 'anthropic') {
          if (event.type === 'content_block_delta') delta = event.delta.text;
          if (event.type === 'message_stop') finished = true;
        } else if (format === 'gemini') {
          const candidate = event.candidates?.[0];
          delta = candidate?.content?.parts?.map(part => part.text ?? '').join('');
          if (candidate?.finishReason) finished = true;
        } else delta = event.choices?.[0]?.delta?.content;
        if (delta) {
          text += delta;
          output.textContent = text;
        }
      }
    }
    if (!finished) throw new Error('流式响应未完整结束');
    if (!text) output.textContent = '';
  } finally {
    await reader.cancel().catch(() => {});
  }
}

get('test').addEventListener('submit', event => {
  event.preventDefault();
  void run(async () => {
    const model = get('test-model').value;
    const text = get('prompt').value;
    const format = active;
    const output = get('output');
    output.hidden = false;
    output.textContent = '等待模型回复…';
    try {
      const messages = [{role: 'user', content: text}];
      if (format === 'anthropic') {
        await streamTrial('/admin/test/v1/messages', {model, messages, max_tokens: 512}, format, output);
      } else if (format === 'gemini') {
        await streamTrial('/admin/test/v1beta/models/' + encodeURIComponent(model) + ':streamGenerateContent?alt=sse', {
          contents: [{role: 'user', parts: [{text}]}], generationConfig: {maxOutputTokens: 512}
        }, format, output);
      } else {
        await streamTrial('/admin/test/v1/chat/completions', {model, messages, max_completion_tokens: 512}, format, output);
      }
    } catch (error) { output.textContent = error.message; }
  });
});
async function loadPanel() {
  const status = await call('/admin/status');
  get('admin-form').hidden = true;
  get('school-controls').hidden = false;
  setStatus(status);
  if (ready) renderModels((await call('/admin/models')).models);
}
get('admin-form').addEventListener('submit', event => {
  event.preventDefault();
  void run(async () => {
    const field = get('admin-token');
    const token = field.value.trim();
    field.value = '';
    await call('/admin/bootstrap', {token});
    await loadPanel();
  });
});
void run(async () => {
  const info = await call('/admin/info');
  const fallback = new URL(base);
  fallback.protocol = 'http:';
  fallback.port = info.apiPublicPort;
  apiBase = info.apiOrigin || fallback.origin;
  choose(active);
  try { await loadPanel(); }
  catch (error) {
    if (error.status !== 401) throw error;
    get('status').lastChild.textContent = '面板未解锁';
    get('admin-form').hidden = false;
  }
});
