const get = id => document.getElementById(id);
const base = location.origin;
get('address').textContent = base;
let apiBase;
let mode;
let ready = false;
let loading = false;
let sliderDrag;
let active = 'openai';
let authPending = false;
let authenticating = 0;
let webAccess;

const formats = {
  openai: {base: '/v1', method: 'POST /chat/completions · /responses · /embeddings · /rerank · /images/generations', header: 'Authorization: Bearer'},
  anthropic: {base: '', method: 'POST /v1/messages', header: 'x-api-key'},
  gemini: {base: '/v1beta', method: 'POST /models/{model}:generateContent', header: 'x-goog-api-key'}
};
const schoolStates = {stopped: '等待学校登录', ready: '会话可用', restoring: '正在续期',
  unavailable: '上游服务暂不可用', interaction_required: '需要人工认证', handoff: '等待 HiAgent 会话', slider: '等待手动滑块验证', password: '等待学校账密', verification: '等待二次验证', passkey: '需要通行密钥登录'};

function choose(format) {
  active = format;
  const spec = formats[format];
  get('endpoint').textContent = apiBase ? apiBase + spec.base : '正在读取 API 地址';
  get('method').textContent = spec.method + ' · ' + spec.header;
  for (const tab of document.querySelectorAll('[data-format]')) tab.setAttribute('aria-pressed', String(tab.dataset.format === active));
}
for (const tab of document.querySelectorAll('[data-format]')) tab.addEventListener('click', () => choose(tab.dataset.format));
choose('openai');

function feedback(message = '', error = false) {
  get('feedback').textContent = message;
  get('feedback').dataset.error = String(error);
}

function toggle() {
  get('cancel-login').hidden = !authPending && authenticating === 0;
  get('copy').disabled = !apiBase;
  get('login').disabled = loading || mode !== 'hiagent';
  get('refresh').disabled = loading || !ready;
  get('generate-key').disabled = loading || !ready;
  get('passkey').disabled = loading || !ready;
  get('passkey-login').disabled = loading;
  get('logout').disabled = loading;
  get('forget-passkey').disabled = loading;
  get('submit-password').disabled = loading;
  get('slider-submit').disabled = loading || !sliderDrag;
  get('web-access-switch').disabled = loading || webAccess?.source !== 'panel';
}

function showWebAccess(access) {
  webAccess = access;
  get('web-access').hidden = !access;
  if (!access) return;
  const local = ['127.0.0.1', 'localhost', '::1'].includes(access.host);
  const button = get('web-access-switch');
  button.setAttribute('aria-checked', String(!local));
  button.textContent = local ? '关闭' : '开启';
  const detail = access.source === 'compose' ? '。在 Compose 的 .env 中修改 WS_WEB_PUBLISH_HOST'
    : access.source === 'environment' ? '。由 WS_WEB_BIND_HOST 配置'
    : local ? '。仅此设备可访问' : '。同一局域网内可通过此设备的 IP 地址访问';
  get('web-access-detail').textContent = access.host + detail + '。';
}

function setStatus(result) {
  mode = result.mode;
  ready = result.state === 'ready';
  const state = mode === 'demo' ? '本地演示' : schoolStates[result.state] ?? '正在检查';
  get('status').lastChild.textContent = state;
  get('status').dataset.ready = String(ready);
  get('school-state').textContent = state;
  get('otp-state').textContent = result.otpConfigured ? '已配置。通行密钥登录需要 OTP 时自动验证。' : '可导入已在学校绑定的 OTP，补全通行密钥登录的二次验证。';
  get('forget-otp').hidden = !result.otpConfigured;
  authPending = result.authPending;
  get('logout').hidden = mode !== 'hiagent' || (!result.identity && !ready);
  get('forget-passkey').hidden = !result.passkeyRegistered && !result.passkeyNeedsRegistration;
  const layerNames = {cas: '学校认证', atrust: 'aTrust', hiagent: 'HiAgent'};
  const layerStates = {unknown: '待确认', checking: '检查中', authenticated: '已确认', required: '待认证',
    error: '服务异常', verification: '待验证', signed_out: '已退出'};
  const layers = Object.entries(result.layers ?? {}).map(([key, value]) => layerNames[key] + ' ' + (layerStates[value] ?? value));
  get('auth-detail').textContent = [result.identity?.account, ...layers, result.lastError?.message].filter(Boolean).join(' · ');
  if (!result.authPending) showForm();
  get('login').textContent = result.state === 'handoff' ? '重试连接 HiAgent' : '学校登录';
  get('connected-actions').hidden = !ready;
  get('passkey-login').hidden = !result.passkeyRegistered || ready;
  get('passkey').hidden = mode !== 'hiagent' || result.passkeyRegistered;
  get('passkey').textContent = result.passkeyNeedsRegistration ? '重新登记通行密钥' : '登记通行密钥';
  get('credential').hidden = !result.passkeyLabel;
  get('passkey-name').textContent = result.passkeyLabel ?? '';
  get('generate-key').textContent = result.apiKeyCreated ? '显示网关 API 密钥' : '生成网关 API 密钥';
  if (result.state === 'password') showForm('school-password');
  else if (result.slider && sliderChallenge?.id !== result.slider.id) showSlider(result.slider);
  else if (result.verification && !ready) showMFA(result.verification);
  showWebAccess(result.webAccess);
  toggle();
}

async function call(path, body) {
  const authentication = path !== '/admin/login/cancel' && /^\/admin\/(login|passkey)(?:\/|$)/.test(path);
  if (authentication) { authenticating++; toggle(); }
  try {
    const headers = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(path, {method: body === undefined ? 'GET' : 'POST', headers,
      body: body === undefined ? undefined : JSON.stringify(body)});
    const result = await response.json();
    if (!response.ok) throw Object.assign(new Error(result.error?.message ?? '网关请求失败'), {status: response.status});
    return result;
  } finally {
    if (authentication) { authenticating--; toggle(); }
  }
}

const number = new Intl.NumberFormat('zh-CN');
const modalityNames = {image: '图片', video: '视频', audio: '音频'};
function renderModels(list) {
  get('catalog-info').textContent = list.length ? list.length + ' 个模型 · 上下文和最大输出单位为 token' : '未找到可用模型';
  get('catalog-note').hidden = !list.some(model => model.multimodalInputs?.length);
  const rows = get('models');
  rows.replaceChildren();
  for (const model of list) {
    const row = rows.insertRow();
    const efforts = model.reasoningEfforts?.join(' / ') ||
      (typeof model.reasoningEnabledByDefault === 'boolean' ? '仅开关' : '—');
    const modalities = ({embeddings:'向量模型',reranking:'重排',vision:'图像生成'})[model.type] ?? model.multimodalInputs?.map(input => modalityNames[input]).filter(Boolean).join('、');
    for (const value of [model.id ?? model.name, efforts, modalities === '' ? '纯文本' : modalities, model.context, model.output]) {
      row.insertCell().textContent = value == null ? '—' : typeof value === 'number' ? number.format(value) : value;
    }
  }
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
  if (result.state === 'password') { showForm('school-password'); return; }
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

get('cancel-login').addEventListener('click', async () => {
  get('cancel-login').disabled = true;
  try {
    await call('/admin/login/cancel', {});
    showForm();
    setStatus(await call('/admin/status'));
    feedback('已取消学校认证任务。');
  } catch (error) { feedback(error.message, true); }
  finally { get('cancel-login').disabled = false; }
});
for (const [id, forgetPasskey] of [['logout', false], ['forget-passkey', true]]) {
  get(id).addEventListener('click', () => run(async () => {
    await call('/admin/logout', {forgetPasskey});
    showForm();
    get('key').value = '';
    get('key-output').hidden = true;
    renderModels([]);
    setStatus(await call('/admin/status'));
    feedback(forgetPasskey ? '已退出并移除本地凭据。学校端设备记录可在个人中心管理。' : '已退出。可使用通行密钥重新登录。');
  }));
}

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

get('otp-form').addEventListener('submit', event => {
  event.preventDefault();
  void run(async () => {
    const secret = get('otp-secret').value;
    const code = get('otp-code').value;
    get('otp-secret').value = '';
    get('otp-code').value = '';
    await call('/admin/otp', {secret, code});
    setStatus(await call('/admin/status'));
    feedback('OTP 已通过学校校验并加密保存。');
  });
});
get('forget-otp').addEventListener('click', () => run(async () => {
  await call('/admin/otp/forget', {});
  setStatus(await call('/admin/status'));
}));

get('generate-key').addEventListener('click', () => run(async () => {
  get('key').value = (await call('/admin/key', {})).key;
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
get('copy-key').addEventListener('click', () => copy(get('key').value, get('copy-key'), '复制密钥'));

get('web-access-switch').addEventListener('click', () => run(async () => {
  const lan = webAccess.host === '127.0.0.1';
  showWebAccess(await call('/admin/web-access', {lan}));
  feedback(lan ? '已允许局域网访问。' : '已切回仅本机访问。请在运行网关的设备上打开面板。');
}));

async function showUsage() {
  const usage = await call('/admin/usage');
  get('usage').hidden = false;
  get('queue').textContent = '运行中 ' + usage.active + ' / ' + usage.limit + ' · 排队 ' + usage.queued;
  const rows = get('metrics');
  rows.replaceChildren();
  for (const [id, m] of Object.entries(usage.models).sort((a,b) => b[1].lastAt - a[1].lastAt)) {
    const row = rows.insertRow();
    row.title = new Date(m.lastAt).toLocaleString();
    const hit = m.measured ? (100*m.cached/m.measured).toFixed(1) + '%' : '—';
    for (const value of [id,m.requests,m.errors,m.input,m.output,hit,'HTTP ' + m.lastStatus]) {
      row.insertCell().textContent = typeof value === 'number' ? number.format(value) : value;
    }
  }
  if (!rows.rows.length) {
    const empty = rows.insertRow().insertCell();
    empty.colSpan = 7;
    empty.textContent = '还没有调用记录';
  }
}
async function showKeys() {
  const keys = await call('/admin/keys');
  get('key-list').replaceChildren(...keys.map(({name,id}) => {
    const row = document.createElement('div');
    row.className = 'label-row';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'secondary';
    button.textContent = '撤销';
    button.onclick = () => {
      if (!confirm('撤销密钥「' + name + '」？使用它的客户端将无法继续请求。')) return;
      void run(async () => {
        await call('/admin/keys',{revoke:id});
        get('key-output').hidden = true;
        get('key').value = '';
        await showKeys();
      });
    };
    row.append(name,button);
    return row;
  }));
}
get('add-key').onclick = () => run(async () => {
  const {key} = await call('/admin/keys',{name:get('key-name').value});
  get('key-name').value = '';
  get('key').value = key;
  get('key-output').hidden = false;
  feedback('附加密钥只显示一次，请立即复制。');
  await showKeys();
});
get('extra-keys').ontoggle = () => { if (get('extra-keys').open) void run(showKeys); };
get('reload-usage').onclick = () => run(showUsage);
async function loadPanel() {
  const status = await call('/admin/status');
  get('admin-form').hidden = true;
  get('school-controls').hidden = false;
  setStatus(status);
  await showUsage();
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

setInterval(() => {
  if (!loading && get('admin-form').hidden) void call('/admin/status').then(setStatus).catch(() => {});
}, 5000);
