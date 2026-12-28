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
  if (current.hash === '#chart' && !get('app').hidden && !loading) void showUsage().catch((e) => feedback(e.message, true));
  window.scrollTo(0, 0);
}
window.addEventListener('hashchange', route);
route();

const formats = {
  openai: {
    base: '/v1',
    method: 'POST /chat/completions · /responses · /embeddings · /embeddings/multimodal · /rerank · /images/generations',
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
    { embeddings: 'embeddings', 'embeddings/multimodal': 'embeddings', rerank: 'reranking', 'images/generations': 'vision' }[op] ?? 'text-generation';
  const available = catalog.filter((m) => (m.type ?? 'text-generation') === type &&
    (op !== 'embeddings/multimodal' || m.multimodalInputs?.includes('image')));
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
  get('auth-detail').textContent = [result.identity?.account, ...layers, result.lastError?.message]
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
const modalityNames = { image: '图片', video: '视频', audio: '音频' };
function renderModels(list) {
  catalog = list;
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
        (category === 'thinking' && (m.reasoningEfforts?.length || typeof m.reasoningEnabledByDefault === 'boolean')))
  );
  get('catalog-info').textContent = list.length + ' / ' + catalog.length + ' 个模型 · 上下文和最大输出单位为 Token';
  get('catalog-note').hidden = !list.some((model) => model.multimodalInputs?.length);
  const rows = get('models');
  rows.replaceChildren();
  if (!list.length) empty(rows, ready ? '没有匹配的模型' : '登录学校后读取模型');
  for (const model of list) {
    const row = rows.insertRow();
    const efforts =
      model.reasoningEfforts?.join(' / ') || (typeof model.reasoningEnabledByDefault === 'boolean' ? '仅开关' : '—');
    const modalities =
      { embeddings: model.multimodalInputs?.includes('image') ? '图文向量' : '文本向量', reranking: '重排', vision: '图像生成' }[model.type] ??
      model.multimodalInputs
        ?.map((input) => modalityNames[input])
        .filter(Boolean)
        .join('、');
    for (const value of [model.id ?? model.name, efforts, modalities || '纯文本', model.context, model.output]) {
      row.insertCell().textContent = value == null ? '—' : typeof value === 'number' ? number.format(value) : value;
    }
    const button = document.createElement('button');
    button.className = 'plain';
    button.title = '复制模型 ID';
    button.append(icon('copy'));
    button.onclick = () => copy(model.id ?? model.name, button);
    row.cells[0].append(button);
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
  const usage = await call('/admin/usage');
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
  for (const { name, id } of keys) {
    if (id === 'main') continue;
    const row = list.insertRow();
    row.insertCell().textContent = name;
    row.insertCell().textContent = id;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'secondary';
    button.textContent = '撤销';
    button.onclick = () => {
      if (!confirm('撤销密钥「' + name + '」？使用它的客户端将无法继续请求。')) return;
      void run(async () => {
        await call('/admin/keys', { revoke: id });
        clearKey();
        await showKeys();
      });
    };
    row.insertCell().append(button);
  }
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
  await showUsage();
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
    const entries =
      id === 'latest'
        ? recent.slice(0, 5)
        : recent.filter((r) => !filter || (r.status >= 400 ? 'failed' : 'ok') === filter);
    for (const r of entries) {
      const row = table.insertRow();
      const time = new Date(r.at);
      const duration = r.duration < 1000 ? r.duration + ' ms' : (r.duration / 1000).toFixed(1) + ' s';
      const reason = r.reason === 'stream_ended' ? '上游流提前结束' : (diagnoses[r.status] ?? '—');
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
    if (!entries.length) empty(table, recent.length ? '没有符合条件的请求' : '本次启动后暂无请求');
  }
}
get('filter').onchange = renderLog;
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
get('period').onchange = get('dimension').onchange = () => renderTrend();

function renderTrend(data = trend) {
  if (!data) return;
  trend = data;
  const days = data.days.slice(-Number(get('period').value));
  const dimension = get('dimension').value;
  const names = new Map(data.keys.map(k => [k.id, k.name]));
  const label = id => dimension !== 'key' ? id : id === 'main' ? '默认密钥' :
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
  get('dates').replaceChildren(...[0, 1, 2, 3].map(i =>
    element('span', points[Math.round(i * (points.length - 1) / 3)].date.slice(5).replace('-', '/'))));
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
