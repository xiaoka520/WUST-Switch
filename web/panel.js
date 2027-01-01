import {numbers,average,unit,beijing,liveStats,analytics,buckets} from './insights.js';
let logs = [], filtered = [], keyNames = new Map(), logPage = 0;
let retention = 7;
const get = (id) => document.getElementById(id);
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

const paths = {
  menu: 'M3 5h18M3 12h18M3 19h18',
  home: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
  box: 'M12 2 3 7v10l9 5 9-5V7z M3 7l9 5 9-5 M12 12v10 M7.5 4.5l9 5',
  log: 'M5 3h14v18H5z M9 8h6 M9 12h6 M9 16h3',
  chart: 'M4 20V10 M12 20V4 M20 20v-7',
  code: 'm7 7-5 5 5 5 M17 7l5 5-5 5 M14 4l-4 16',
  key: 'M14 14a6 6 0 1 0-4-4L3 17v4h4v-3h3z M16 8h.1',
  shield: 'M12 2 4 5v6q0 7 8 11 8-4 8-11V5z M8.5 11.5l2.5 2.5 5-5',
  settings:
    'M3 7h4m5 0h9M3 17h9m5 0h4 M12 7a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0 M17 17a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0',
  lock: 'M5 10h14v11H5z M8 10V7a4 4 0 0 1 8 0v3 M12 14v3',
  refresh: 'M20 10a8 8 0 0 0-14-3L3 10m0-6v6h6 M4 14a8 8 0 0 0 14 3l3-3m0 6v-6h-6',
  copy: 'M9 9h12v12H9z M5 15H3V3h12v2',
  arrow: 'M4 12h16m-6-6 6 6-6 6',
  speed: 'M3 18a10 10 0 1 1 18 0H3z M12 14l5-6 M12 14h.1',
  cache: 'M3 6a9 3 0 1 0 18 0 9 3 0 1 0-18 0v12a9 3 0 0 0 18 0V6 M3 12a9 3 0 0 0 18 0',
  activity: 'M2 12h5l3-8 4 16 3-8h5',
  layers: 'M2 7l10-5 10 5-10 5z M2 12l10 5 10-5 M2 17l10 5 10-5',
  check: 'M21 12a9 9 0 1 1-9-9q3 0 5 1 M8 11l4 4 9-10'
};
function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const path = document.createElementNS(svg.namespaceURI, 'path');
  path.setAttribute('d', paths[name]);
  svg.append(path);
  for (const [attr, value] of Object.entries({
    viewBox: '0 0 24 24',
    width: 18,
    height: 18,
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': 1.75,
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': true
  }))
    svg.setAttribute(attr, value);
  return svg;
}
for (const item of document.querySelectorAll('[data-icon]')) item.append(icon(item.dataset.icon));

// Draw the decorative mesh at display resolution, without external assets.
new ResizeObserver(() => {
  const canvas = get('wave');
  const w = canvas.clientWidth,
    h = canvas.clientHeight;
  if (!w) return;
  const scale = Math.min(2, devicePixelRatio);
  canvas.width = w * scale;
  canvas.height = h * scale;
  const ctx = canvas.getContext('2d');
  ctx.scale(scale, scale);
  const gradient = ctx.createLinearGradient(0, 0, w, 0);
  gradient.addColorStop(0.24, '#a19eff00');
  gradient.addColorStop(0.57, '#9990ff8a');
  gradient.addColorStop(0.8, '#dbd4ffcc');
  gradient.addColorStop(1, '#9abfff94');
  ctx.strokeStyle = gradient;
  ctx.lineWidth = 0.85;
  for (let j = 0; j < 61; j++) {
    ctx.beginPath();
    const t = j / 60;
    for (let x = 0; x <= w + 3; x += 3) {
      const u = x / w;
      const y = 0.58 + (t - 0.5) * 0.69 + 0.29 * Math.sin(u * 11 + t * 3.5 + 1.5) + 0.19 * Math.cos(u * 7 - t * 3);
      ctx.lineTo(x, y * h);
    }
    ctx.stroke();
  }
}).observe(get('wave'));

let catalog = [],
  recent = [],
  toast;
function clearKey() {
  get('secret-value').value = '';
  get('secret-value').type = 'password';
  get('show-key').textContent = '显示';
  get('key-output').hidden = true;
}
function menu(open) {
  get('menu').setAttribute('aria-expanded', String(open));
  get('sidebar').classList.toggle('open', open);
}
get('menu').onclick = () => menu(!get('sidebar').classList.contains('open'));
get('sidebar').onclick = () => menu(false);
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') menu(false);
});
function route() {
  menu(false);
  get("drawer").close();
  feedback();
  const links = [...document.querySelectorAll('nav a')];
  const current = links.find((link) => link.hash === location.hash) ?? links[0];
  for (const link of links) {
    if (link === current) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  for (const page of document.querySelectorAll('.page')) page.hidden = '#' + page.id !== current.hash;
  get('title').textContent = current.textContent;
  if (current.hash !== '#key') clearKey();
  if (current.hash !== '#shield') {
    for (const id of ['school-secret', 'registration-code', 'mfa-code', 'otp-secret', 'otp-code']) get(id).value = '';
  }
  if (current.hash === '#key' && !get('app').hidden) void showKeys().catch((e) => feedback(e.message, true));
  if (['#chart','#log','#box','#home'].includes(current.hash) && !get('app').hidden && !loading) void showUsage().catch((e) => feedback(e.message, true));
  window.scrollTo(0, 0);
}
window.addEventListener('hashchange', route);
route();

const formats = {
  openai: {
    base: '/v1',
    method: 'POST /chat/completions · /responses · /embeddings · /embeddings/multimodal · /rerank · /images/generations · /images/edits',
    header: 'Authorization: Bearer'
  },
  anthropic: { base: '', method: 'POST /v1/messages', header: 'x-api-key' },
  gemini: { base: '/v1beta', method: 'POST /models/{model}:generateContent', header: 'x-goog-api-key' }
};
const schoolStates = {
  stopped: '等待学校登录',
  ready: '会话可用',
  restoring: '正在续期',
  unavailable: '上游服务暂不可用',
  interaction_required: '需要人工认证',
  handoff: '等待 HiAgent 会话',
  slider: '等待手动滑块验证',
  password: '等待学校账密',
  verification: '等待二次验证',
  passkey: '需要通行密钥登录'
};

function choose(format) {
  active = format;
  const spec = formats[format];
  get('operation').hidden = format !== 'openai' || mode === 'demo';
  const op = get('operation').hidden ? 'chat/completions' : get('operation').value;
  const type =
    { embeddings: 'embeddings', 'embeddings/multimodal': 'embeddings', rerank: 'reranking', 'images/generations': 'vision', 'images/edits': 'vision' }[op] ?? 'text-generation';
  const available = catalog.filter((m) => (m.type ?? 'text-generation') === type &&
    (!['embeddings/multimodal','images/edits'].includes(op) || m.multimodalInputs?.includes('image')));
  const select = get('sample-model');
  const previous = select.value;
  select.replaceChildren(...available.map((m) => new Option(m.id ?? m.name, m.id ?? m.name)));
  if (!available.length) select.add(new Option('请替换模型 ID', 'MODEL_ID'));
  if (available.some((m) => (m.id ?? m.name) === previous)) select.value = previous;
  const model = select.value;
  const payload = {
    responses: { model, input: '你好', stream: false },
    embeddings: { model, input: ['测试文本'] },
    'embeddings/multimodal': { model, input: [{ type: 'image_url', image_url: {
      url: 'https://asset.ark-doc-resources.cn/images/domain-models/tower.png'
    } }] },
    rerank: { model, query: '武汉', documents: ['武汉位于湖北', '杭州位于浙江'] },
    'images/edits': { model, prompt: '将天空改成日落时分，保留原有建筑', size: '2K',
      image: 'https://asset.ark-doc-resources.cn/images/domain-models/tower.png', response_format: 'b64_json' },
    'images/generations': { model, prompt: '武汉长江大桥夜景', size: '2K', response_format: 'b64_json' }
  };
  const messages = [{ role: 'user', content: '你好' }];
  const examples = {
    openai: ['/v1/' + op, 'Authorization: Bearer $WS_API_KEY', payload[op] ?? { model, messages, stream: false }],
    anthropic: ['/v1/messages', 'x-api-key: $WS_API_KEY', { model, messages, max_tokens: 512, stream: false }],
    gemini: [
      '/v1beta/models/' + encodeURIComponent(model) + ':generateContent',
      'x-goog-api-key: $WS_API_KEY',
      { contents: [{ role: 'user', parts: [{ text: '你好' }] }] }
    ]
  };
  const [path, header, body] = examples[format];
  const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
  get('example').textContent = [
    'curl ' + quote(apiBase + path),
    '-H "' + header + '"',
    "-H 'Content-Type: application/json'",
    '-d ' + quote(JSON.stringify(body))
  ].join(' \\\n  ');
  get('endpoint').textContent = apiBase ? apiBase + spec.base : '正在读取 API 地址';
  get('method').textContent = spec.method + ' · ' + spec.header;
  for (const tab of document.querySelectorAll('[data-format]'))
    tab.setAttribute('aria-pressed', String(tab.dataset.format === active));
}
for (const tab of document.querySelectorAll('[data-format]'))
  tab.addEventListener('click', () => choose(tab.dataset.format));
get('operation').onchange = get('sample-model').onchange = () => choose(active);

function feedback(message = '', error = false) {
  clearTimeout(toast);
  if (message) toast = setTimeout(() => feedback(), error ? 8000 : 4000);
  get('feedback').textContent = message;
  get('feedback').dataset.error = String(error);
}

function toggle() {
  get('cancel-login').hidden = !authPending && authenticating === 0;
  get('sync').disabled = loading;
  get('copy').disabled = !apiBase;
  get('login').disabled = loading || mode !== 'hiagent';
  get('refresh').disabled = loading || !ready;
  get('generate-key').disabled = get('add-key').disabled = loading || !ready;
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
  const detail =
    access.source === 'compose'
      ? '。在 Compose 的 .env 中修改 WS_WEB_PUBLISH_HOST'
      : access.source === 'environment'
        ? '。由 WS_WEB_BIND_HOST 配置'
        : local
          ? '。仅此设备可访问'
          : '。同一局域网内可通过此设备的 IP 地址访问';
  get('web-access-detail').textContent = access.host + detail + '。';
}

function setStatus(result) {
  mode = result.mode;
  ready = result.state === 'ready';
  const state = mode === 'demo' ? '本地演示' : (schoolStates[result.state] ?? '正在检查');
  get('status').lastChild.textContent = state;
  get('status').dataset.ready = String(ready);
  get('school-state').textContent = state;
  get('auth-help').textContent =
    mode === 'demo'
      ? '演示模式不连接学校服务。'
      : ready
        ? '学校会话已建立。可在密钥管理中生成 API 密钥。'
        : '首次登录使用学校账号和密码。登记通行密钥后，网关会尝试静默续期。';
  get('login').hidden = mode === 'demo';
  get('connected-actions').hidden = !ready || mode === 'demo';
  get('otp-state').textContent = result.otpConfigured
    ? '已配置。通行密钥登录需要 OTP 时自动验证。'
    : '可导入已在学校绑定的 OTP，补全通行密钥登录的二次验证。';
  get('forget-otp').hidden = !result.otpConfigured;
  authPending = result.authPending;
  get('logout').hidden = mode !== 'hiagent' || (!result.identity && !ready);
  get('forget-passkey').hidden = !result.passkeyRegistered && !result.passkeyNeedsRegistration;
  const layerNames = { cas: '学校认证', atrust: 'aTrust', hiagent: 'HiAgent' };
  const layerStates = {
    unknown: '待确认',
    checking: '检查中',
    authenticated: '已确认',
    required: '待认证',
    error: '服务异常',
    verification: '待验证',
    signed_out: '已退出'
  };
  const layers = Object.entries(result.layers ?? {}).map(
    ([key, value]) => layerNames[key] + ' ' + (layerStates[value] ?? value)
  );
  updateSession(result);
  get('auth-detail').textContent = [...layers, result.lastError?.message]
    .filter(Boolean)
    .join(' · ');
  if (!result.authPending) showForm();
  get('login').textContent = result.state === 'handoff' ? '重试连接 HiAgent' : '学校登录';

  get('passkey-login').hidden = !result.passkeyRegistered || ready;
  get('passkey').hidden = mode !== 'hiagent' || result.passkeyRegistered;
  get('passkey').textContent = result.passkeyNeedsRegistration ? '重新登记通行密钥' : '登记通行密钥';
  get('credential').hidden = !result.passkeyLabel;
  get('passkey-name').textContent = result.passkeyLabel ?? '';
  get('generate-key').textContent = result.apiKeyCreated ? '查看密钥' : '生成网关 API 密钥';
  if (result.state === 'password') showForm('school-password');
  else if (result.slider && sliderChallenge?.id !== result.slider.id) showSlider(result.slider);
  else if (result.verification && !ready && get('mfa').hidden) showMFA(result.verification);
  overview(result);
  showWebAccess(result.webAccess);
  toggle();
}

async function call(path, body) {
  const authentication = path !== '/admin/login/cancel' && /^\/admin\/(login|passkey)(?:\/|$)/.test(path);
  if (authentication) {
    authenticating++;
    toggle();
  }
  try {
    const headers = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(path, {
      method: body === undefined ? 'GET' : 'POST',
      headers,
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const result = await response.json();
    if (!response.ok)
      throw Object.assign(new Error(result.error?.message ?? '网关请求失败'), { status: response.status });
    return result;
  } finally {
    if (authentication) {
      authenticating--;
      toggle();
    }
  }
}

const number = new Intl.NumberFormat('zh-CN');

function renderModels(list) {
  catalog = list;
  options('client-model','选择模型',list.filter(m=>!m.type||m.type==='text-generation').map(m=>m.id));
  if (!get('client-model').value && get('client-model').options.length>1) get('client-model').selectedIndex=1;
  clientTemplate();
  metric(
    'available',
    ready ? number.format(list.length) : '—',
    ready
      ? '对话 ' +
          list.filter((m) => !m.type || m.type === 'text-generation').length +
          ' · 其他 ' +
          list.filter((m) => m.type && m.type !== 'text-generation').length
      : '登录后读取'
  );
  choose(active);
  const category = get('category').value;
  const query = get('search').value.trim().toLowerCase();
  list = list.filter(
    (m) =>
      [m.id, m.name].some((v) => v?.toLowerCase().includes(query)) &&
      (!category ||
        (m.type ?? 'text-generation') === category ||
        m.multimodalInputs?.includes(category) ||
        (category === 'tools' && m.toolCall) ||
        (category === 'edit' && m.type==='vision' && m.multimodalInputs?.includes('image')) ||
        (category === 'multi' && m.type==='embeddings' && m.multimodalInputs?.length) ||
        (category === 'thinking' && (m.reasoningEfforts?.length || typeof m.reasoningEnabledByDefault === 'boolean')))
  );
  get('catalog-info').textContent = list.length + ' / ' + catalog.length + ' 个模型 · 上下文和最大输出单位为 Token';
  get('catalog-note').hidden = !list.length;
  const rows = get('models');
  rows.replaceChildren();
  if (!list.length) empty(rows, ready ? '没有匹配的模型' : '登录学校后读取模型');
  for (const model of list) {
    const row = rows.insertRow();
    const efforts =
      model.reasoningEfforts?.join(' / ') || (typeof model.reasoningEnabledByDefault === 'boolean' ? '仅开关' : '—');
    for (const value of [model.id ?? model.name, efforts, '', model.context, model.output]) {
      row.insertCell().textContent = value == null ? '—' : typeof value === 'number' ? number.format(value) : value;
    }
    const button = document.createElement('button');
    button.className = 'plain';
    button.title = '复制模型 ID';
    button.append(icon('copy'));
    button.onclick = () => copy(model.id ?? model.name, button);
    row.cells[0].replaceChildren(actionButton(model.id ?? model.name,()=>modelDetails(model)),button);
    row.cells[2].replaceChildren(...capabilities(model).filter(c=>c[1]).map(chip));
  }
}

async function run(action) {
  if (loading) return;
  loading = true;
  feedback();
  toggle();
  try {
    await action();
  } catch (error) {
    feedback(error.message, true);
  } finally {
    loading = false;
    toggle();
  }
}

function showForm(form) {
  for (const id of ['school-password', 'school-slider', 'mfa', 'passkey-form']) get(id).hidden = id !== form;
}

function showMFA(mfa) {
  get('mfa-mode').replaceChildren(...mfa.methods.map((method) => new Option(method.name, method.id)));
  if (mfa.methods.some((method) => method.id === mfa.selected)) get('mfa-mode').value = mfa.selected;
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
  sliderThumb.style.transform = 'translateX(' + (move / 280) * get('slider-track').clientWidth + 'px)';
}

function showSlider(data, retry = false) {
  const picture = { ...data, background: new Image(), piece: new Image() };
  sliderChallenge = picture;
  sliderDrag = undefined;
  activePointer = undefined;
  showForm('school-slider');
  get('school-state').textContent = '等待手动滑块验证';
  get('slider-state').textContent = retry ? '学校未通过校验，已更换验证码。' : '';
  for (const [image, src] of [
    [picture.background, data.background],
    [picture.piece, data.piece]
  ]) {
    image.onload = () => {
      if (sliderChallenge === picture) drawSlider(sliderDrag?.moveLength);
    };
    image.src = src;
  }
  drawSlider();
  toggle();
}

sliderThumb.addEventListener('pointerdown', (event) => {
  if (
    !event.isTrusted ||
    event.button !== 0 ||
    !sliderChallenge ||
    loading ||
    !sliderChallenge.background.naturalWidth ||
    !sliderChallenge.piece.naturalWidth
  )
    return;
  const scale = 280 / get('slider-track').clientWidth;
  activePointer = {
    id: event.pointerId,
    x: event.clientX,
    y: event.clientY,
    t: event.timeStamp,
    scale,
    tracks: [{ a: 0, b: 0, c: 0 }]
  };
  sliderDrag = undefined;
  sliderThumb.setPointerCapture(event.pointerId);
  toggle();
});

function slide(event) {
  const pointer = activePointer;
  if (!event.isTrusted || !pointer || event.pointerId !== pointer.id || pointer.tracks.length >= 1000) return;
  const a = Math.min(240, Math.max(0, (event.clientX - pointer.x) * pointer.scale));
  pointer.tracks.push({
    a,
    b: (event.clientY - pointer.y) * pointer.scale,
    c: Math.max(0, Math.round(event.timeStamp - pointer.t))
  });
  pointer.t = event.timeStamp;
  drawSlider(a);
}
sliderThumb.addEventListener('pointermove', slide);
sliderThumb.addEventListener('pointerup', (event) => {
  if (!activePointer || event.pointerId !== activePointer.id || !event.isTrusted) return;
  slide(event);
  const { tracks } = activePointer;
  activePointer = undefined;
  const moveLength = tracks.at(-1).a;
  if (tracks.length > 2 && moveLength > 0) sliderDrag = { id: sliderChallenge.id, moveLength, tracks };
  toggle();
});
sliderThumb.addEventListener('pointercancel', () => {
  activePointer = undefined;
  sliderDrag = undefined;
  drawSlider();
  toggle();
});
get('slider-refresh').addEventListener('click', () =>
  run(async () => {
    await loggedIn(await call('/admin/login/slider/refresh', {}));
  })
);
get('school-slider').addEventListener('submit', (event) => {
  event.preventDefault();
  if (!sliderDrag) return;
  void run(async () => {
    const drag = sliderDrag;
    sliderDrag = undefined;
    try {
      await loggedIn(await call('/admin/login/slider', drag));
    } catch (error) {
      const current = await call('/admin/status').catch(() => null);
      if (current?.slider) setStatus(current);
      else await startLogin().catch(() => {});
      throw error;
    }
  });
});

async function loggedIn(result) {
  authPending = !!(result.state === 'password' || result.slider || result.verification);
  if (result.state === 'password') {
    showForm('school-password');
    return;
  }
  if (result.slider) {
    showSlider(result.slider, result.retry);
    return;
  }
  if (result.verification) {
    showMFA(result.verification);
    return;
  }
  showForm();
  setStatus(await call('/admin/status'));
  if (ready) {
    const result = await call('/admin/models');
    renderModels(result.models);
  }
}

async function startLogin() {
  const result = await call('/admin/login', {});
  await loggedIn(result);
}
get('login').addEventListener('click', () => run(startLogin));
get('school-password').addEventListener('submit', (event) => {
  event.preventDefault();
  void run(async () => {
    const input = { username: get('username').value.trim(), password: get('school-secret').value };
    get('school-secret').value = '';
    feedback('正在与学校登录服务校验…');
    let result;
    try {
      result = await call('/admin/login/password', input);
    } catch (error) {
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
get('mfa-mode').addEventListener('change', () => {
  get('send-code').hidden = get('mfa-mode').value === '10';
});
get('send-code').addEventListener('click', () =>
  run(async () => {
    await call('/admin/login/code/send', { method: get('mfa-mode').value });
    feedback('验证码已请求，请查收。');
  })
);
get('mfa').addEventListener('submit', (event) => {
  event.preventDefault();
  void run(async () => {
    const code = get('mfa-code').value.trim();
    get('mfa-code').value = '';
    try {
      await loggedIn(await call('/admin/login/code', { method: get('mfa-mode').value, code }));
    } catch (error) {
      const state = await call('/admin/status').catch(() => null);
      if (state?.state === 'handoff') {
        showForm();
        setStatus(state);
      }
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
  } catch (error) {
    feedback(error.message, true);
  } finally {
    get('cancel-login').disabled = false;
  }
});
for (const [id, forgetPasskey] of [
  ['logout', false],
  ['forget-passkey', true]
]) {
  get(id).addEventListener('click', () =>
    run(async () => {
      if (!confirm(forgetPasskey ? '确定退出并移除本地凭据？' : '退出学校会话后网关将暂停服务，确定退出？')) return;
      await call('/admin/logout', { forgetPasskey });
      showForm();
      get('secret-value').value = '';
      get('key-output').hidden = true;
      renderModels([]);
      setStatus(await call('/admin/status'));
      feedback(
        forgetPasskey ? '已退出并移除本地凭据。学校端设备记录可在个人中心管理。' : '已退出。可使用通行密钥重新登录。'
      );
    })
  );
}

get('passkey-login').addEventListener('click', () =>
  run(async () => {
    await loggedIn(await call('/admin/passkey/login', {}));
  })
);
get('passkey').addEventListener('click', () =>
  run(async () => {
    const data = await call('/admin/passkey', {});
    const names = { phone: '短信验证码', email: '邮箱验证码', otp: '安全令牌 OTP' };
    get('registration-mode').replaceChildren(...data.methods.map((method) => new Option(names[method], method)));
    get('registration-verification').hidden = !data.methods.length;
    get('registration-send').hidden = get('registration-mode').value === 'otp';
    authPending = true;
    showForm('passkey-form');
  })
);
get('registration-mode').addEventListener('change', () => {
  get('registration-send').hidden = get('registration-mode').value === 'otp';
});
get('registration-send').addEventListener('click', () =>
  run(async () => {
    await call('/admin/passkey/code', { method: get('registration-mode').value });
    feedback('登记验证码已请求。');
  })
);
get('passkey-form').addEventListener('submit', (event) => {
  event.preventDefault();
  void run(async () => {
    await call('/admin/passkey/finish', {
      method: get('registration-mode').value,
      code: get('registration-code').value
    });
    get('registration-code').value = '';
    showForm();
    setStatus(await call('/admin/status'));
    feedback('学校通行密钥已登记。');
  });
});

get('otp-form').addEventListener('submit', (event) => {
  event.preventDefault();
  void run(async () => {
    const secret = get('otp-secret').value;
    const code = get('otp-code').value;
    get('otp-secret').value = '';
    get('otp-code').value = '';
    await call('/admin/otp', { secret, code });
    setStatus(await call('/admin/status'));
    feedback('OTP 已通过学校校验并加密保存。');
  });
});
get('forget-otp').addEventListener('click', () =>
  run(async () => {
    await call('/admin/otp/forget', {});
    setStatus(await call('/admin/status'));
  })
);

get('generate-key').addEventListener('click', () =>
  run(async () => {
    const result = await call('/admin/key', {});
    if (get('key').hidden) return;
    clearKey();
    get('key-label').textContent = '默认密钥';
    get('secret-value').value = result.key;
    get('key-output').hidden = false;
    get('generate-key').textContent = '查看密钥';
    await showKeys();
    feedback('网关 API 密钥可用于三种协议。');
  })
);
get('refresh').addEventListener('click', () =>
  run(async () => {
    try {
      renderModels((await call('/admin/refresh', {})).models);
    } finally {
      setStatus(await call('/admin/status'));
    }
  })
);
async function copy(value, button, title) {
  try {
    await navigator.clipboard.writeText(value);
    if (!title) return feedback('已复制');
    button.textContent = '已复制';
    setTimeout(() => {
      button.textContent = title;
    }, 1300);
  } catch {
    const area = document.createElement('textarea');
    area.value = value;
    document.body.append(area);
    area.select();
    try {
      if (!document.execCommand('copy')) throw Error();
      feedback('已复制');
    } catch {
      feedback('浏览器没有复制权限，请手动复制。', true);
    } finally {
      area.remove();
    }
  }
}
get('copy').addEventListener('click', () => copy(get('endpoint').textContent, get('copy'), '复制'));
get('show-key').addEventListener('click', () => {
  const field = get('secret-value');
  field.type = field.type === 'password' ? 'text' : 'password';
  get('show-key').textContent = field.type === 'text' ? '隐藏' : '显示';
});
get('copy-key').addEventListener('click', () => copy(get('secret-value').value, get('copy-key'), '复制密钥'));

get('web-access-switch').addEventListener('click', () =>
  run(async () => {
    const lan = webAccess.host === '127.0.0.1';
    showWebAccess(await call('/admin/web-access', { lan }));
    feedback(lan ? '已允许局域网访问。' : '已切回仅本机访问。请在运行网关的设备上打开面板。');
  })
);

function cacheRate(cached, measured) {
  return measured ? ((100 * cached) / measured).toFixed(1) + '%' : '—';
}
function speedText(sample) {
  if (!sample?.tps) return '—';
  return number.format(Number(sample.tps.toFixed(1))) + ' tok/s' + (sample.kind === 'overall' ? ' · 全程' : '');
}
async function showUsage() {
  const [usage, details] = await Promise.all([call('/admin/usage'), call('/admin/logs?after='+encodeURIComponent(logs[0]?.requestId??''))]);
  logs = details.append ? [...details.items,...logs].slice(0,details.count) : details.items;
  retention = details.retention;
  keyNames = new Map(details.keys.map(k=>[k.id,k.name]));
  const ids = [...new Set([...keyNames.keys(),...logs.map(r=>r.keyId)])];
  options('log-model','全部模型',logs.map(r=>r.model));
  options('log-endpoint','全部接口',logs.map(r=>r.endpoint));
  options('log-key','全部密钥',ids,keyLabel);
  options('focus-key','全部密钥',ids,keyLabel);
  liveStats(usage,logs,retention);
  statistics(usage);
  get('usage').hidden = false;
  get('queue').textContent = '运行中 ' + usage.active + ' / ' + usage.limit + ' · 排队 ' + usage.queued;
  const rows = get('metrics');
  rows.replaceChildren();
  for (const [id, m] of Object.entries(usage.models).sort((a, b) => b[1].lastAt - a[1].lastAt)) {
    const row = rows.insertRow();
    row.title = new Date(m.lastAt).toLocaleString();
    const cached = m.cached ?? 0;
    const values = [
      id, m.requests, m.errors, m.input, m.output,
      m.measured ? cached : '—', m.measured ? m.measured - cached : '—', cacheRate(cached, m.measured),
      speedText(m.lastGeneration), 'HTTP ' + m.lastStatus
    ];
    for (const value of values) {
      row.insertCell().textContent = typeof value === 'number' ? number.format(value) : value;
    }
  }
  if (!rows.rows.length) empty(rows, '还没有调用记录');
  if (!get('chart').hidden) renderTrend(await call('/admin/usage/daily'));
}
async function showKeys() {
  const keys = await call('/admin/keys');
  const list = get('key-list');
  list.replaceChildren();
  get('main-key').hidden = keys.some(k=>k.id==='main');
  for (const k of keys) {
    const row = list.insertRow();
    row.insertCell().append(element('strong',k.name),element('small',k.id));
    row.insertCell().textContent = k.paused ? '已暂停' : '启用中';
    row.insertCell().textContent = stamp(k.created);
    row.insertCell().textContent = stamp(k.lastAt);
    row.insertCell().append(actionButton(number.format(k.requests??0)+' / '+compact.format(k.tokens??0),async()=>{
      await showUsage();
      get('focus-key').value = k.id;
      get('dimension').value = 'model';
      location.hash='chart';
    }));
    const cell = row.insertCell();
    const op = (label,action)=>actionButton(label,()=>changeKey(k,action),'secondary');
    if(k.id==='main') cell.append(actionButton('查看',()=>get('generate-key').click(),'secondary'));
    cell.append(op('改名','rename'),op(k.paused?'恢复':'暂停',k.paused?'resume':'pause'),op('轮换','rotate'));
    if(k.id!=='main') {
      const revoke=op('撤销','revoke');
      revoke.classList.add('danger');
      cell.append(revoke);
    }
  }
}
function changeKey(k,action) {
  const name = action==='rename' ? prompt('输入新名称',k.name)?.trim() : undefined;
  if(action==='rename' && !name) return;
  if(['rotate','revoke','pause'].includes(action) &&
      !confirm('确认'+({rotate:'轮换',revoke:'撤销',pause:'暂停'})[action]+'「'+k.name+'」？原密钥将立即无法调用。'+
      (action==='rotate'?'请复制新值并更新所有客户端。':''))) return;
  void run(async()=>{
    const result = await call('/admin/keys',action==='revoke'?{revoke:k.id}:{id:k.id,name,action});
    clearKey();
    if(result.key) {
      location.hash='key';
      get('key-label').textContent = k.name+' · 新密钥，请立即复制';
      get('secret-value').value = result.key;
      get('key-output').hidden=false;
    }
    await showKeys();
    feedback('密钥已更新');
  });
}
get('new-key').onsubmit = (event) => {
  event.preventDefault();
  void run(async () => {
    const name = get('key-name').value.trim();
    const { key } = await call('/admin/keys', { name });
    get('key-name').value = '';
    if (get('key').hidden) location.hash = 'key';
    clearKey();
    get('key-label').textContent = name + ' · 仅显示一次，请立即复制';
    get('secret-value').value = key;
    get('key-output').hidden = false;
    get('key-output').scrollIntoView({ block: 'nearest' });
    feedback('新增密钥只显示一次，请立即复制。');
    await showKeys();
  });
};
get('reload-usage').onclick = () => run(showUsage);
async function loadPanel() {
  const status = await call('/admin/status');
  get('gate').hidden = true;
  get('app').hidden = false;
  route();
  get('admin-form').hidden = true;
  get('school-controls').hidden = false;
  setStatus(status);
  await Promise.all([showUsage(),loadSettings(),pollUpdate()]);
  renderModels(ready ? (await call('/admin/models')).models : []);
}
get('admin-form').addEventListener('submit', (event) => {
  event.preventDefault();
  void run(async () => {
    const field = get('admin-token');
    const token = field.value.trim();
    field.value = '';
    await call('/admin/bootstrap', { token });
    await loadPanel();
  });
});
void run(async () => {
  const info = await call('/admin/info');
  const fallback = new URL(base);
  fallback.protocol = 'http:';
  fallback.port = info.apiPublicPort;
  apiBase = info.apiOrigin || fallback.origin;
  get('base-url').textContent = apiBase + '/v1';
  choose(active);
  try {
    await loadPanel();
  } catch (error) {
    if (error.status !== 401) throw error;
    get('status').lastChild.textContent = '面板未解锁';
    get('connecting').hidden = true;
    get('admin-form').hidden = false;
  }
});

function overview(state) {
  const labels = { cas: '统一身份认证', atrust: 'aTrust', hiagent: 'HiAgent' };
  const values = {
    unknown: '待确认',
    checking: '检查中',
    authenticated: '已连接',
    required: '待认证',
    error: '服务异常',
    verification: '待验证',
    signed_out: '已退出'
  };
  const layers = get('layers');
  layers.replaceChildren();
  for (const [key, label] of Object.entries(labels)) {
    const value = state.layers?.[key] ?? 'unknown';
    const row = document.createElement('div');
    row.className = 'label-row';
    const badge = document.createElement('span');
    badge.textContent = mode === 'demo' ? '演示模式' : (values[value] ?? value);
    badge.className = value === 'authenticated' ? 'ok' : value === 'error' ? 'bad' : '';
    row.append(label, badge);
    layers.append(row);
  }
  get('renewal').textContent =
    mode === 'demo'
      ? '本地演示不连接学校服务。'
      : state.lastError?.message ||
        (state.passkeyRegistered ? '已登记通行密钥，支持静默续期。' : '登记通行密钥后可自动续期。');
  get('connect').hidden = ready || mode === 'demo';
  get('connect').textContent = state.authPending ? '继续认证' : '登录学校';
  get('need-login').hidden = ready;
  get('add-key').disabled = !ready;
  get('preview').disabled = !ready || mode === 'demo';
  if (!ready) {
    clearKey();
    if (catalog.length) renderModels([]);
    get('clean').hidden = true;
  }
}
function metric(id, value, note) {
  get(id).textContent = value;
  get(id + '-note').textContent = note;
}
const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
function statistics(usage) {
  const rows = Object.values(usage.models);
  const sum = (key) => rows.reduce((n, row) => n + (row[key] || 0), 0);
  const count = sum('requests');
  metric('requests', number.format(count), '运行中 ' + usage.active + ' / ' + usage.limit + ' · 排队 ' + usage.queued);
  metric(
    'tokens',
    compact.format(sum('input') + sum('output')),
    '输入 ' + compact.format(sum('input')) + ' · 输出 ' + compact.format(sum('output'))
  );
  const cached = sum('cached'), measured = sum('measured');
  metric('cache', cacheRate(cached, measured), measured
    ? '命中 ' + compact.format(cached) + ' · 未命中 ' + compact.format(measured - cached)
    : '暂无缓存明细');
  const [model, latest] = Object.entries(usage.models)
    .filter(([, row]) => row.lastGeneration)
    .sort((a, b) => b[1].lastGeneration.at - a[1].lastGeneration.at)[0] ?? [];
  const sample = latest?.lastGeneration;
  metric('speed', sample?.tps ? number.format(Number(sample.tps.toFixed(1))) : '—', model ?? '等待对话请求');
  if (sample?.tps) {
    const unit = document.createElement('small');
    unit.textContent = sample.kind === 'overall' ? ' tok/s · 全程' : ' tok/s';
    get('speed').append(unit);
  }
  get('speed-note').title = model ? model + ' · ' + new Date(sample.at).toLocaleString() : '';
  recent = usage.recent ?? [];
  const errors = recent.filter((r) => r.status >= 400).length;
  metric(
    'success',
    recent.length ? (((recent.length - errors) * 100) / recent.length).toFixed(1) + '%' : '—',
    '最近 ' + recent.length + ' 次 · 失败 ' + errors + ' 次'
  );
  renderLog();
}
function empty(table, text) {
  const cell = table.insertRow().insertCell();
  cell.colSpan = table.closest('table').tHead.rows[0].cells.length;
  cell.textContent = text;
}
function renderLog() {
  const filter = get('filter').value;
  const diagnoses = {
    400: '参数被拒绝',
    401: '认证失败',
    403: '权限不足',
    404: '未找到资源',
    413: '请求过大',
    429: '请求受限',
    499: '客户端断开',
    502: '上游响应异常',
    504: '上游超时'
  };
  for (const id of ['latest', 'history']) {
    const table = get(id);
    table.replaceChildren();
    const entries = id === 'latest' ? recent.slice(0,5) : logEntries(filter);
    for (const r of entries) {
      const row = table.insertRow();
      row.tabIndex = 0;
      row.onclick = ()=>requestDetails(r);
      row.onkeydown = e=>{ if(e.key==='Enter') row.click(); };
      const time = new Date(r.at);
      const duration = r.duration < 1000 ? r.duration + ' ms' : (r.duration / 1000).toFixed(1) + ' s';
      const reason = r.reason === 'stream_ended' ? '上游流提前结束' : r.reason ?? (diagnoses[r.status] ?? '—');
      const fields =
        id === 'latest'
          ? [r.model, r.status, duration, time.toTimeString().slice(0, 8)]
          : [time.toLocaleString(), r.model, r.endpoint, r.status, duration, reason];
      for (const value of fields) {
        const cell = row.insertCell();
        if (value === r.status) {
          const badge = document.createElement('span');
          badge.className = 'badge ' + (r.status >= 400 ? 'bad' : 'ok');
          badge.textContent = value;
          badge.title = reason;
          cell.append(badge);
        } else cell.textContent = value;
      }
    }
    if (!entries.length) empty(table, recent.length ? '没有符合条件的请求' : '暂无请求明细');
  }
}
for (const id of ['filter','since','until','log-model','log-key','log-endpoint']) {
  get(id).onchange = ()=>{logPage=0;renderLog();};
}
get('back').onclick=()=>{ logPage--;renderLog(); };
get('more').onclick=()=>{ logPage++;renderLog(); };
get('search').oninput = get('category').onchange = () => renderModels(catalog);
get('copy-base').onclick = () => copy(get('base-url').textContent, get('copy-base'));
get('copy-example').onclick = () => copy(get('example').textContent, get('copy-example'), '复制命令');
const locks = typeof BroadcastChannel === 'function' ? new BroadcastChannel('ws-panel-lock') : null;
function hidePanel() {
  clearKey();
  get('app').hidden = true;
  location.reload();
}
if (locks) locks.onmessage = hidePanel;
get('lock').onclick = async () => {
  get('lock').disabled = true;
  clearKey();
  try {
    await call('/admin/lock', {});
    locks?.postMessage('lock');
    hidePanel();
  } catch (error) {
    get('lock').disabled = false;
    if (error.status === 401) hidePanel();
    else feedback('锁定失败，请检查连接并重试。', true);
  }
};
get('preview').onclick = () =>
  run(async () => {
    get('clean').hidden = true;
    const { matched } = await call('/admin/cleanup-history', { apply: false });
    get('matches').textContent = '匹配到 ' + matched + ' 条对话';
    get('clean').hidden = !matched;
  });
get('clean').onclick = () =>
  run(async () => {
    if (!confirm('将重新扫描并永久删除当前工作区全部名为 WUSTSwitch 的对话，确定继续？')) return;
    get('clean').hidden = true;
    const { deleted, failed } = await call('/admin/cleanup-history', { apply: true });
    get('matches').textContent = '已删除 ' + deleted + ' 条，失败 ' + failed + ' 条。';
  });
get('sync').onclick = () =>
  run(async () => {
    await loadPanel();
    feedback('数据已更新');
  });
let polling = false;
setInterval(async () => {
  if (loading || polling || document.hidden || get('app').hidden) return;
  polling = true;
  try {
    const status = await call('/admin/status');
    if (loading) return;
    if (status.version!==get('version').dataset.version && !updateBusy) return pollUpdate();
    if (!updateBusy && !get('settings').hidden) void pollUpdate();
    setStatus(status);
    if (ready && !catalog.length) renderModels((await call('/admin/models')).models);
    if (['', 'home', 'log', 'chart'].includes(location.hash.slice(1))) await showUsage();
  } catch (error) {
    if (error.status === 401) location.reload();
    else feedback('数据更新失败，当前显示上次结果', true);
  } finally {
    polling = false;
  }
}, 10000);

const measures = { total: '总 Token', input: '输入', output: '输出', cached: '缓存命中', requests: '请求', errors: '失败' };
const palette = ['#6556df', '#36b6d8', '#417df1', '#f9a23d', '#21ad86', '#df669b', '#949cb3'];
let trend, measure = 'total';
function element(tag, text) {
  const el = document.createElement(tag);
  el.textContent = text;
  return el;
}
for (const [id, label] of Object.entries(measures)) {
  const button = element('button', label);
  button.append(element('strong', '—'));
  button.onclick = () => {
    measure = id;
    renderTrend();
  };
  button.dataset.measure = id;
  get('trend-metrics').append(button);
}
for(const id of ['period','dimension','from-day','to-day','granularity','focus-key']) get(id).onchange=()=>renderTrend();

function renderTrend(data = trend) {
  if (!data) return;
  trend = data;
  const period=get('period').value;
  const all=data.days;
  get('date-range').hidden=period!=='custom';
  for(const id of ['from-day','to-day']) {
    const el=get(id);
    el.min=all[0].date; el.max=all.at(-1).date;
    if(!el.value) el.value=id==='from-day'?all.at(-7).date:el.max;
  }
  let days=period==='today'?all.slice(-1):period==='yesterday'?all.slice(-2,-1):
    period==='custom'?all.filter(d=>d.date>=get('from-day').value&&d.date<=get('to-day').value):all.slice(-Number(period));
  if (!days.length) {
    get('to-day').value=get('from-day').value=all.at(-1).date;
    days=all.slice(-1);
    feedback('日期无效，已切换为今天',true);
  }
  const hourly=get('granularity').value==='hour';
  if(hourly && days.length>1) {
    days=days.slice(-1);
  }
  const dates=hourly?Array.from({length:24},(_,i)=>days[0].date+' '+String(i).padStart(2,'0')):days.map(d=>d.date);
  const key=get('focus-key').value;
  const items=logs.filter(r=>(!key||r.keyId===key)&&beijing(r.at).slice(0,10)>=days[0].date&&beijing(r.at).slice(0,10)<=days.at(-1).date);
  analytics(items,dates,hourly);
  if(hourly||key) days=buckets(items,dates,hourly);
  get('scope-note').textContent=(hourly?'按小时显示所选范围最后一天 · '+dates[0].slice(0,10)+' · ':'')+
    (hourly||key?'基于已保留明细，最多 '+retention+' 天 / 5000 条':'北京时间 · 按日累计，不受明细清理影响');
  const dimension = get('dimension').value;
  const names = new Map(data.keys.map(k => [k.id, k.name]));
  const label = id => dimension !== 'key' ? id : id === 'main' ? names.get(id) ?? '默认密钥' :
    (names.get(id) ?? '已撤销') + ' · ' + id.slice(-6);
  const sums = new Map();
  const total = {};
  const fields = [...Object.keys(measures), 'measured'];
  for (const day of days) {
    for (const [id, row] of Object.entries(day[dimension] ?? {})) {
      const sum = sums.get(id) ?? {};
      for (const field of fields) {
        const value = field === 'total' ? row.input + row.output : row[field];
        sum[field] = (sum[field] ?? 0) + value;
        total[field] = (total[field] ?? 0) + value;
      }
      sums.set(id, sum);
    }
  }
  for (const button of get('trend-metrics').children) {
    const field = button.dataset.measure;
    const value = total[field] ?? 0;
    button.setAttribute('aria-pressed', field === measure);
    button.lastChild.textContent = field === 'cached' && !total.measured ? '—' : compact.format(value);
    button.title = button.lastChild.textContent === '—' ? '无缓存明细' : number.format(value);
  }
  const ids = [...sums.keys()].sort((a,b) => sums.get(b)[measure] - sums.get(a)[measure]);
  get('group-label').textContent = get('dimension').selectedOptions[0].text.slice(1);
  const table = get('breakdown');
  table.replaceChildren();
  for (const id of ids) {
    const m = sums.get(id);
    const row = table.insertRow();
    for (const value of [label(id), m.requests, m.errors, cacheRate(m.requests - m.errors, m.requests),
      m.total, m.input, m.output, m.measured ? m.cached : '—', m.measured ? m.measured - m.cached : '—',
      cacheRate(m.cached, m.measured)]) {
      row.insertCell().textContent = typeof value === 'number' ? number.format(value) : value;
    }
  }
  if (!ids.length) empty(table, '所选时段暂无请求');
  const series = ids.filter(id => sums.get(id)[measure] > 0).map(id => ({name:label(id), ids:[id]}));
  if (series.length > palette.length) {
    const rest = series.splice(palette.length - 1);
    series.push({name:'其他 ' + rest.length + ' 项', ids:rest.flatMap(s => s.ids)});
  }
  const points = days.map(day => {
    const values = series.map(group => group.ids.reduce((n, id) => {
      const row = day[dimension]?.[id];
      return n + (row ? measure === 'total' ? row.input + row.output : row[measure] : 0);
    }, 0));
    return {date:day.date, values, sum:values.reduce((a,b) => a+b, 0)};
  });
  drawBars(points, series, measure === 'cached' && !total.measured ? '上游未提供缓存明细' : '所选时段暂无该项用量');
}

function drawBars(points, series, emptyText) {
  const bars = get('bars'), tip = get('tip');
  const max = Math.max(...points.map(p => p.sum));
  const unit = 10 ** Math.floor(Math.log10(max || 1));
  const top = Math.ceil(max / unit) * unit;
  const legend = get('legend');
  bars.replaceChildren();
  legend.replaceChildren();
  tip.hidden = true;
  get('scale').replaceChildren(...(top ? [top, top / 2, 0].map(n => element('span', compact.format(n))) : []));
  get('dates').replaceChildren(...Array.from({length:Math.min(4,points.length)},(_,i) =>
    element('span', points[Math.round(i * (points.length - 1) / Math.max(1,Math.min(3,points.length-1)))].date.slice(5).replace('-', '/'))));
  if (!max) {
    bars.append(element('span', emptyText));
    return;
  }
  function marker(i) {
    const dot = document.createElement('i');
    dot.style.backgroundColor = palette[i];
    return dot;
  }
  series.forEach(({name}, i) => {
    const entry = element('span', name);
    entry.prepend(marker(i));
    legend.append(entry);
  });
  points.forEach(({date, values, sum}, index) => {
    const bar = document.createElement('button');
    bar.setAttribute('aria-label', date + ' ' + measures[measure] + ' ' + number.format(sum));
    values.forEach((value, i) => {
      if (!value) return;
      const segment = marker(i);
      segment.style.height = 100 * value / top + '%';
      bar.append(segment);
    });
    function show() {
      const heading = element('strong', date);
      heading.append(element('span', number.format(sum)));
      tip.replaceChildren(heading);
      values.forEach((value, i) => {
        if (!value) return;
        const item = element('div', series[i].name);
        item.prepend(marker(i));
        item.append(element('b', number.format(value)));
        tip.append(item);
      });
      tip.hidden = false;
      const x = bar.offsetLeft + (index < points.length / 2 ? bar.offsetWidth : -tip.offsetWidth);
      tip.style.left = Math.max(0, Math.min(x, get('plot').clientWidth - tip.offsetWidth)) + 'px';
    }
    bar.onmouseenter = bar.onfocus = bar.onclick = show;
    bar.onmouseleave = bar.onblur = () => { tip.hidden = true; };
    bar.onkeydown = e => { if (e.key === 'Escape') tip.hidden = true; };
    bars.append(bar);
  });
}

function stamp(at) {
  return at ? new Date(at).toLocaleString('zh-CN',{hour12:false}) : '—';
}
function keyLabel(id) {
  return (keyNames.get(id)??'已撤销')+' · '+id.slice(-6);
}
function options(id,title,values,label=x=>x) {
  const el=get(id), previous=el.value;
  const list=[...new Set(values.filter(Boolean))];
  el.replaceChildren(new Option(title,''),...list.map(v=>new Option(label(v),v)));
  if(list.includes(previous)) el.value=previous;
}
function actionButton(text,onclick,className='link-button') {
  const b=element('button',text);
  b.type='button';
  b.className=className;
  b.onclick=onclick;
  return b;
}
function drawer(title,pairs) {
  get('drawer-title').textContent=title;
  const body=get('drawer-content');
  body.replaceChildren();
  for(const [key,value] of Object.entries(pairs)) {
    const row=element('div',key);
    row.className='label-row';
    row.append(element('strong',value??'—'));
    body.append(row);
  }
  get('drawer').showModal();
  return body;
}
get('close-drawer').onclick=()=>get('drawer').close();
function logEntries(filter) {
  const start=Date.parse(get('since').value), end=Date.parse(get('until').value);
  filtered=logs.filter(r=>(!filter||(r.status>=400?'failed':'ok')===filter) &&
    (!Number.isFinite(start)||r.at>=start) && (!Number.isFinite(end)||r.at<end+60000) &&
    [['log-key','keyId'],['log-model','model'],['log-endpoint','endpoint']].every(([id,k])=>!get(id).value||get(id).value===r[k]));
  const pages=Math.max(1,Math.ceil(filtered.length/50));
  logPage=Math.min(logPage,pages-1);
  get('back').disabled=logPage===0;
  get('more').disabled=logPage===pages-1;
  get('page-info').textContent=(logPage+1)+' / '+pages+' 页 · '+filtered.length+' 条';
  get('log-note').textContent=retention?'保留 '+retention+' 天，最多 5000 条。按本机时间筛选，点击行查看详情。不记录消息、回复或密钥值。':'已关闭日志记录。';
  return filtered.slice(logPage*50,logPage*50+50);
}
function requestDetails(r) {
  const fields={'请求 ID':r.requestId,时间:stamp(r.at),模型:r.model,密钥:keyLabel(r.keyId),接口:r.endpoint,
    状态:'HTTP '+r.status,处理阶段:r.source,流式:r.streaming?'是':'否',排队:unit(r.queueMs),
    首Token:unit(r.ttft),总耗时:unit(r.duration),输出速度:unit(r.tps,' tok/s'),输入:r.input,输出:r.output,
    缓存命中:r.cached,命中率:r.cached==null?'—':cacheRate(r.cached,r.input),重试:r.retries,
    说明:r.reason==='stream_ended'?'上游流提前结束':r.reason??({400:'检查参数与模型能力',401:'请检查认证',413:'请求体过大',429:'请求受限',499:'客户端断开',502:'上游或转发异常',504:'上游超时'})[r.status]};
  drawer('请求详情',fields).append(actionButton('复制诊断信息',e=>copy(JSON.stringify(fields,null,2),e.currentTarget),'secondary'));
}
function download(name,rows) {
  const encode=x=>'"'+String(x??'').replace(/^([\s]*[=+@-])/,"'$1").replaceAll('"','""')+'"';
  const url=URL.createObjectURL(new Blob(['\uFEFF'+rows.map(r=>r.map(encode).join(',')).join('\r\n')],{type:'text/csv;charset=utf-8'}));
  const a=element('a'); a.href=url; a.download=name+'.csv'; a.click();
  setTimeout(()=>URL.revokeObjectURL(url),3000);
}
get('export-log').onclick=()=>{
  const columns=['requestId','at','model','keyId','endpoint','status','source','duration','queueMs','ttft','tps','input','output','cached','retries','streaming'];
  download('requests',[columns,...filtered.map(r=>columns.map(k=>k==='at'?new Date(r.at).toISOString():r[k]))]);
};
get('export-usage').onclick=()=>download('usage',[...get('breakdown').closest('table').rows].map(row=>[...row.cells].map(c=>c.textContent)));

// These labels describe the manual checks in docs/guide.md, not a live probe.
function capabilities(m) {
  const id=m.aliasOf??m.id;
  const media=m.multimodalInputs??[];
  const type=m.type??'text-generation';
  const chat=type==='text-generation';
  const seed=/^Doubao-Seed-2\.1-(pro|lite|pro-thinking)$/i.test(id);
  const flash=id==='DeepSeek-V4.1-Flash';
  const vector=id==='doubao-embedding-vision';
  const edit=/^Doubao-Seedream-5\.0-(pro|lite)$/i.test(id);
  return [
    ['文本',chat?(seed||flash||id==='DeepSeek-V4-Pro'?2:1):0],['视觉',vector||flash?2:chat&&media.includes('image')?1:0],
    ['视频',flash||seed&&id.endsWith('lite')?3:seed||vector?2:media.includes('video')?1:0],
    ['音频',seed?id.endsWith('lite')?2:3:media.includes('audio')?1:0],
    ['工具调用',chat&&m.toolCall?(seed||flash||id==='DeepSeek-V4-Pro'?2:1):0],
    ['思考',m.reasoningEfforts?.length||typeof m.reasoningEnabledByDefault==='boolean'?1:0],
    ['结构化输出',chat&&m.structuredOutput?1:0],['向量',type==='embeddings'?(vector||id==='Doubao-embedding'?2:1):0],
    ['重排',type==='reranking'?1:0],['生图',edit?2:type==='vision'?1:0],['图片编辑',edit?2:0]
  ];
}
function chip([label,status]) {
  const el=element('span',label);
  el.className='badge cap c'+status;
  el.title=['未确认','平台登记','实测可用','实测异常'][status];
  return el;
}
function modelDetails(model) {
  const rows=logs.filter(r=>r.model===model.id);
  const el=drawer(model.id,{'接口':({vision:'Images',reranking:'Rerank',embeddings:'Embeddings'})[model.type]??'OpenAI / Anthropic / Gemini',
    上下文:model.context,最大输出:model.output,向量维度:model.dimensions,最近状态:rows.length?'HTTP '+rows[0].status:'—',
    平均首字延迟:unit(average(rows,'ttft')),平均输出速度:unit(average(rows,'tps'),' tok/s'),明细样本:rows.length});
  el.append(element('h3','模型能力'),...capabilities(model).map(chip),element('p','绿色为历史实测可用，黄色为平台登记，橙色为实测异常，灰色为未确认。性能来自保留的请求明细。'));
  el.append(actionButton('复制模型 ID',e=>copy(model.id,e.currentTarget,'复制模型 ID'),'secondary'));
}
const settingFields={
  limit:['最大并发',1,1024],queue:['等待队列长度',0,4096],body:['请求体上限 · MiB',1,256],
  timeout:['上游空闲超时 · 秒',5,3600],retries:['重试上限（超时或空流最多一次）',0,6],retention:['日志保留天数',0,365],
  watermark:['生图默认显示水印'],autoKeys:['自动创建学校模型密钥']
};
for(const [name,[title,min,max]] of Object.entries(settingFields)) {
  const label=element('label',title);
  const input=element('input');
  input.name=name;
  if(max) Object.assign(input,{type:'number',min,max,required:true});
  else input.type='checkbox';
  label.append(input);
  get('settings-fields').append(label);
}
async function loadSettings() {
  const values=await call('/admin/settings');
  for(const name of Object.keys(settingFields)) {
    const field=get('runtime-form').elements[name];
    field[field.type==='checkbox'?'checked':'value']=values[name];
  }
  get('aliases').value=Object.entries(values.aliases).map(([k,v])=>k+' = '+v).join('\n');
}
get('runtime-form').onsubmit=e=>{
  e.preventDefault();
  const form=e.currentTarget;
  void run(async()=>{
    const aliases=Object.create(null);
    for(const line of get('aliases').value.split('\n').filter(s=>s.trim())) {
      const [name,target,...other]=line.split('=').map(s=>s.trim());
      if (!name||!target||other.length||Object.hasOwn(aliases,name)) throw Error('每行使用唯一的别名 = 原始模型 ID');
      if(catalog.some(m=>m.id===name&&!m.aliasOf)) throw Error('别名不能占用原模型名称');
      aliases[name]=target;
    }
    const values={aliases};
    for(const name of Object.keys(settingFields)){
      const f=form.elements[name];
      values[name]=f.type==='checkbox'?f.checked:f.valueAsNumber;
    }
    if(values.retention<retention && !confirm('缩短保留期会删除超期日志，确认保存？')) return;
    await call('/admin/settings',values);
    await showUsage();
    if(ready) renderModels((await call('/admin/models')).models);
    feedback('运行参数已应用');
  });
};
function updateSession(state) {
  const account=state.identity?.account;
  numbers('auth-overview',{'学校账号':account?String(account).slice(0,1)+'***'+String(account).slice(-2):'—',
    '工作空间':state.workspace,'通行密钥':state.passkeyRegistered?state.passkeyLabel:'未登记',
    '上次成功续期':stamp(state.renewedAt),'预计检查':stamp(state.nextCheck),
    '最近续期失败':state.renewalError?stamp(state.renewalError.at)+' · '+state.renewalError.message:'—'});
  get('renew-now').disabled=mode==='demo'||state.authPending||state.state==='stopped';
  get('overview-version').textContent='v'+state.version;
  get('version').textContent='WUSTSwitch · v'+state.version;
  get('version').dataset.version=state.version;
}
get('renew-now').onclick=()=>run(async()=>{
  const {ok}=await call('/admin/renew',{});
  const state=await call('/admin/status');
  setStatus(state);
  feedback(ok?'学校会话已续期':state.lastError?.message??'暂未续期，请检查验证任务或等待 30 秒后重试',!ok);
});
const phases={checking:'检查可用版本',installing:'下载、校验并安装依赖',draining:'等待请求与认证完成',
  backup:'备份状态数据',switching:'正在切换并检查服务',recovering:'新版未能启动，正在恢复'};
let releaseList=[], updateTimer,updateBusy=false,updatePolicy;
function selectRelease() {
  const release=releaseList.find(r=>r.tag===get('release-select').value);
  get('release-details').hidden=!release;
  get('release-notes').textContent=release?.notes||'该版本没有更新说明';
  const current='v'+get('version').dataset.version;
  get('install-release').disabled=updateBusy || !updatePolicy || Boolean(release&&(!release.digest||release.tag===current||
    (release.preview&&updatePolicy.channel!=='preview')));
  get('install-release').textContent=release?'安装 '+release.tag:'立即更新';
}
function updateView(state,reset=false) {
  if(reset || !updatePolicy) {
    updatePolicy=state.policy;
    get('auto-update').checked=state.policy.auto;
    get('release-channel').value=state.policy.channel;
    get('update-time').value=state.policy.time;
  }
  if(state.releases) {
    releaseList=state.releases;
    const select=get('release-select');
    select.replaceChildren(new Option('最新版本',''));
    for(const r of releaseList) {
      const opt=new Option(r.tag+(r.preview?' · 预发布':'')+(!r.digest?' · 无更新包':''),r.tag);
      select.add(opt);
    }
    const latest=releaseList.find(r=>!r.preview||state.policy.channel==='preview');
    if(latest) {
      if(latest.digest) select.value=latest.tag;
      get('release-link').textContent='最新发布 · '+latest.tag+(latest.digest?'':' · 无更新包')+' ↗';
    }
  }

  updateBusy=state.busy;
  get('rollback').textContent='回滚'+(state.previous?'至 '+state.previous:'');
  get('rollback').disabled=state.busy||!state.previous;
  for(const id of ['check-release','save-update','release-select']) get(id).disabled=state.busy;
  get('update-status').textContent=state.busy?(phases[state.phase]??'更新中')+' '+(state.target??''):
    (state.message||'更新器已就绪')+' · '+(state.policy.auto?'每日 '+state.policy.time:'自动更新已关闭');
  selectRelease();
  clearTimeout(updateTimer);
  if(state.busy) updateTimer=setTimeout(pollUpdate,1400);
  else if(state.current!=='v'+get('version').dataset.version) location.reload();
}
async function pollUpdate() {
  try { updateView(await call('/admin/update')); }
  catch(e) {
    if(e.status===401) return location.reload();
    if(e.status===404) {
      get('update-status').textContent='当前启动方式不提供自更新。';
      for(const id of ['save-update','check-release','install-release','rollback']) get(id).disabled=true;
      return;
    }
    get('update-status').textContent='正在重新连接网关…';
    clearTimeout(updateTimer);
    updateTimer=setTimeout(pollUpdate,3000);
  }
}
get('release-select').onchange=selectRelease;
get('check-release').onclick=()=>run(async()=>{
  updateView(await call('/admin/update',{action:'list'}));
});
get('save-update').onclick=()=>run(async()=>{
  updateView(await call('/admin/update',{action:'schedule',auto:get('auto-update').checked,
    time:get('update-time').value,channel:get('release-channel').value}),true);
  feedback('更新计划已保存');
});
get('install-release').onclick=()=>run(async()=>{
  const tag=get('release-select').value||undefined;
  updateView(await call('/admin/update',{action:'install',tag}));
});
get('rollback').onclick=()=>run(async()=>{
  updateView(await call('/admin/update',{action:'rollback'}));
});

function clientTemplate() {
  const model=get('client-model').value||'MODEL_ID';
  const url=apiBase+'/v1', json=v=>JSON.stringify(v,null,2);
  const form=['类型  OpenAI Compatible','API 地址  '+url,'API 密钥  <WS_API_KEY>','模型 ID  '+model];
  const templates={
    Codex:['合并到 ~/.codex/config.toml，并设置环境变量 WS_API_KEY。',[
      'model_provider = "wustswitch"','model = '+json(model),'','[model_providers.wustswitch]',
      'name = "WUSTSwitch"','base_url = '+json(url),'wire_api = "responses"','env_key = "WS_API_KEY"'
    ].join('\n')],
    'Claude Code':['合并到 ~/.claude/settings.json 的 env 中，替换密钥占位符。',json({env:{
      ANTHROPIC_BASE_URL:apiBase,ANTHROPIC_AUTH_TOKEN:'<WS_API_KEY>',ANTHROPIC_MODEL:model}})],
    'DeepSeek Harness':['在提供方管理中添加自定义提供方，按字段填写。',['协议  OpenAI Responses',...form.slice(1)].join('\n')],
    'Hermes Agent':['合并到 ~/.hermes/config.yaml，在 .env 中设置 WS_API_KEY。',[
      'model:', '  default: '+json(model),'  provider: wustswitch','  base_url: '+json(url),
      '  api_mode: codex_responses','  key_env: WS_API_KEY','providers:','  wustswitch:',
      '    base_url: '+json(url),'    api_mode: codex_responses','    key_env: WS_API_KEY','    model: '+json(model)
    ].join('\n')],
    'Cherry Studio':['在模型服务中添加 OpenAI 兼容服务，按字段填写。',form.join('\n')],
    OpenClaw:['合并到 openclaw.json，替换密钥占位符。',json({models:{mode:'merge',providers:{
      wustswitch:{baseUrl:url,apiKey:'<WS_API_KEY>',api:'openai-responses',models:[{id:model,name:model}]}
    }},agents:{defaults:{model:{primary:'wustswitch/'+model}}}})]
  };
  const [hint,code]=templates[get('client').value];
  get('client-help').textContent=hint+' 模板不含真实密钥。';
  get('client-code').textContent=code;
}
get('client').onchange=get('client-model').onchange=clientTemplate;
get('copy-client').onclick=e=>copy(get('client-code').textContent,e.currentTarget,'复制配置');
