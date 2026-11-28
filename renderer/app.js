'use strict';

const LOGO_SVG = `
<svg viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="1.5"
     stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <g>
    <path d="M24 41C18.2 33.4 18.8 19.6 24 9.5c5.2 10.1 5.8 23.9 0 31.5Z"/>
    <path d="M24 41C18.2 33.4 18.8 19.6 24 9.5c5.2 10.1 5.8 23.9 0 31.5Z" transform="rotate(-27 24 41)"/>
    <path d="M24 41C18.2 33.4 18.8 19.6 24 9.5c5.2 10.1 5.8 23.9 0 31.5Z" transform="rotate(27 24 41)"/>
    <path d="M24 41C18.2 33.4 18.8 19.6 24 9.5c5.2 10.1 5.8 23.9 0 31.5Z" transform="rotate(-54 24 41)" opacity=".75"/>
    <path d="M24 41C18.2 33.4 18.8 19.6 24 9.5c5.2 10.1 5.8 23.9 0 31.5Z" transform="rotate(54 24 41)" opacity=".75"/>
  </g>
</svg>`;

const $ = (id) => document.getElementById(id);
const el = (sel, root = document) => root.querySelector(sel);

const state = {
  info: null,
  setup: { currentStep: 1 },
  settings: {},
  registry: null,
  step: 1,
  busy: false,
  running: false,
  bundled: null,
  smokeShot: sessionStorage.getItem('lz.smoke') || '',
};

/* ---------------- 初始化 ---------------- */

async function boot() {
  $('logoSlot').innerHTML = LOGO_SVG;
  $('logoBig').innerHTML = LOGO_SVG;

  bindChrome();
  bindWizard();
  bindShell();

  state.info = await lz.info();
  state.registry = state.info.registry;
  const s = await lz.setup();
  state.setup = s.setup;
  state.settings = s.settings;
  refreshSendEnabled();

  $('dataPath').textContent = state.info.paths.root;
  $('cftVer').textContent = state.registry.browser.version;
  $('cftMeta').textContent =
    `win64 · zip · ~${Math.round(state.registry.browser.size / 1048576)}MB · 解压即用`;
  $('agentVer').textContent = state.registry.agent.version;

  buildProviders();
  restoreModelForm();
  renderTicks();
  watchBundledAgent();

  if (state.setup.completedAt && state.setup.browser) {
    showShell();
  } else {
    // 以磁盘上的实际状态为准，避免 setup.json 里的 step 落后于已装好的组件
    const inferred = state.setup.agent ? 3 : state.setup.browser ? 2 : 1;
    gotoStep(Math.max(state.setup.currentStep || 1, inferred));
  }
  startLive();
  if (state.smokeShot) renderShot(state.smokeShot);
}

/* ---------------- 标题栏 / 通用 ---------------- */

function bindChrome() {
  $('btnMin').onclick = () => lz.min();
  $('btnMax').onclick = () => lz.max();
  $('btnClose').onclick = () => lz.close();
}

let toastTimer = null;
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 2600);
}

function showErr(boxId, code, message, detail) {
  const box = $(boxId);
  box.hidden = false;
  box.innerHTML = `<b>${escapeHtml(code)}</b> · ${escapeHtml(message)}${
    detail ? `<div class="detail">${escapeHtml(detail)}</div>` : ''
  }`;
}

function clearErr(boxId) {
  const box = $(boxId);
  box.hidden = true;
  box.textContent = '';
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/* ---------------- 向导 ---------------- */

function bindWizard() {
  el('.steps').addEventListener('click', (e) => {
    const li = e.target.closest('.step');
    if (li) gotoStep(Number(li.dataset.step));
  });

  $('btnNext').onclick = () => {
    if (state.step >= 3) return finishSetup();
    gotoStep(state.step + 1);
  };
  $('btnBack').onclick = () => gotoStep(Math.max(1, state.step - 1));

  $('btnOpenCft').onclick = () => lz.openExternal(state.registry.browser.homepage);

  // 内核
  $('btnDownloadBrowser').onclick = downloadBrowser;
  $('btnPickBrowserZip').onclick = async () => {
    const p = await lz.pickFile('browser');
    if (p) installBrowser(p);
  };
  $('btnPickBrowserDir').onclick = async () => {
    const p = await lz.pickDir();
    if (p) installBrowser(p);
  };

  // 引擎
  $('btnPickAgent').onclick = async () => {
    const p = await lz.pickFile('agent');
    if (p) installAgent(p);
  };
  $('btnSkipAgent').onclick = () => gotoStep(3);

  // 模型
  $('btnTestModel').onclick = testModel;
  $('btnFinish').onclick = finishSetup;
  $('modelProvider').onchange = onProviderChange;

  // 拖拽
  setupDnd();
  lz.onProgress(onProgress);
}

function gotoStep(n) {
  state.step = Math.min(3, Math.max(1, n));
  document.querySelectorAll('.pane').forEach((p) => (p.hidden = Number(p.dataset.pane) !== state.step));
  document.querySelectorAll('.step').forEach((li) => {
    const s = Number(li.dataset.step);
    li.classList.toggle('active', s === state.step);
    li.classList.toggle('done', isStepDone(s));
  });
  $('btnBack').style.visibility = state.step === 1 ? 'hidden' : 'visible';
  $('btnNext').textContent = state.step === 3 ? '完成' : '下一步';
  $('btnNext').disabled = state.step === 1 && !state.setup.browser;
  $('footNote').textContent =
    state.step === 1 && !state.setup.browser
      ? '先把内核装好才能继续'
      : state.step === 3 && !state.setup.model
      ? '填完模型信息后点「完成」'
      : '';
  renderTicks();
}

function isStepDone(s) {
  if (s === 1) return !!state.setup.browser;
  if (s === 2) return !!state.setup.agent;
  if (s === 3) return !!state.setup.model;
  return false;
}

function renderTicks() {
  for (const n of [1, 2, 3]) {
    const t = document.querySelector(`[data-tick="${n}"]`);
    if (t) t.classList.toggle('on', isStepDone(n));
  }
  for (const li of document.querySelectorAll('.step')) {
    li.classList.toggle('done', isStepDone(Number(li.dataset.step)));
  }
}

function setBusy(v) {
  state.busy = v;
  ['btnDownloadBrowser', 'btnPickBrowserZip', 'btnPickBrowserDir', 'btnPickAgent', 'btnSkipAgent', 'btnNext', 'btnFinish'].forEach(
    (id) => {
      const b = $(id);
      if (b) b.disabled = v;
    },
  );
  if (!v) $('btnNext').disabled = state.step === 1 && !state.setup.browser;
}

/* ---------------- 进度 ---------------- */

let progressTarget = null; // 'browser' | 'agent'

function onProgress(p) {
  if (!progressTarget) return;
  const wrap = $(`${progressTarget}ProgressWrap`);
  const bar = $(`${progressTarget}Bar`);
  const txt = $(`${progressTarget}ProgressTxt`);
  if (!wrap) return;
  wrap.hidden = false;

  if (p.phase === 'download' && p.total) {
    const pct = Math.max(1, Math.min(100, (p.received / p.total) * 100));
    bar.style.width = `${pct.toFixed(1)}%`;
    txt.textContent = `${p.message}（${(p.received / 1048576).toFixed(1)}MB）`;
  } else if (p.phase === 'done') {
    bar.style.width = '100%';
    txt.textContent = p.message;
  } else {
    bar.style.width = '12%';
    txt.textContent = p.message || p.phase;
  }
}

/* ---------------- 安装内核 ---------------- */

async function downloadBrowser() {
  if (state.busy) return;
  clearErr('browserErr');
  setBusy(true);
  progressTarget = 'browser';
  $('browserProgressWrap').hidden = false;
  try {
    const r = await lz.downloadBrowser();
    if (!r.ok) return showErr('browserErr', r.code, r.message, r.detail);
    onBrowserInstalled(r);
    toast(`内核就绪：${r.record.version}`);
  } catch (e) {
    showErr('browserErr', 'E000', e.message);
  } finally {
    progressTarget = null;
    setBusy(false);
  }
}

async function installBrowser(filePath) {
  if (state.busy) return;
  clearErr('browserErr');
  setBusy(true);
  progressTarget = 'browser';
  $('browserProgressWrap').hidden = false;
  try {
    const r = await lz.installBrowser(filePath);
    if (!r.ok) return showErr('browserErr', r.code, r.message, r.detail);
    onBrowserInstalled(r);
    toast(`内核就绪：${r.record.version}`);
  } catch (e) {
    showErr('browserErr', 'E000', e.message);
  } finally {
    progressTarget = null;
    setBusy(false);
  }
}

function onBrowserInstalled(r) {
  state.setup.browser = r.record;
  state.setup.currentStep = Math.max(2, state.setup.currentStep || 1);
  if (r.smoke?.screenshot) {
    state.smokeShot = r.smoke.screenshot;
    sessionStorage.setItem('lz.smoke', state.smokeShot);
    renderShot(state.smokeShot);
  }
  $('cftVer').textContent = r.record.version;
  $('cftMeta').textContent = `已安装 · ${r.record.exe}`;
  $('btnNext').disabled = false;
  renderTicks();
  gotoStep(2);
}

/* ---------------- 安装引擎 ---------------- */

async function installAgent(filePath) {
  if (state.busy) return;
  clearErr('agentErr');
  setBusy(true);
  progressTarget = 'agent';
  $('agentProgressWrap').hidden = false;
  try {
    const r = await lz.installAgent(filePath);
    if (!r.ok) return showErr('agentErr', r.code, r.message, r.detail);
    state.setup.agent = r.record;
    state.setup.currentStep = Math.max(3, state.setup.currentStep || 1);
    renderAgentCard(r.record);
    renderTicks();
    toast(`引擎就绪：${r.record.name} ${r.record.version}`);
    gotoStep(3);
  } catch (e) {
    showErr('agentErr', 'E000', e.message);
  } finally {
    progressTarget = null;
    setBusy(false);
  }
}

/* ---------------- 内置引擎状态 ---------------- */

function watchBundledAgent() {
  lz.agent.onBundled((b) => applyBundledState(b));
  // 启动时先同步一次（窗口比展开快，通常能抓到 unpacking）
  lz.agent
    .bundled()
    .then(applyBundledState)
    .catch(() => {});
}

function applyBundledState(b) {
  if (!b) return;
  state.bundled = b;
  if (b.state === 'ready') {
    if (b.record) {
      state.setup.agent = b.record;
      state.setup.currentStep = Math.max(3, state.setup.currentStep || 1);
      renderAgentCard(b.record);
    } else {
      // 刚启动时 setup.json 里可能还没有 agent 记录（展开完成前），回来补一次
      lz.setup()
        .then((s) => {
          state.setup = s.setup;
          state.settings = s.settings;
          if (s.setup.agent) renderAgentCard(s.setup.agent);
          renderTicks();
        })
        .catch(() => {});
    }
    renderTicks();
    return;
  }
  if (b.state === 'unpacking') {
    showAgentUnpacking(b);
    return;
  }
  if (b.state === 'failed') {
    showAgentNote(`内置引擎展开失败：${b.code || ''} ${b.message || ''}`, true);
    return;
  }
  if (b.state === 'absent') {
    showAgentNote('这个版本没有带内置引擎包，请手动选择引擎包 zip。');
  }
}

function renderAgentCard(rec) {
  if (!rec) return;
  $('agentVer').textContent = rec.version || '—';
  $('agentMeta').textContent = rec.builtin
    ? '已内置 · 随应用分发，含 Python 运行时'
    : `已安装 · ${rec.dir || ''}`;
  const pill = $('agentPill');
  pill.textContent = '已就绪';
  pill.className = 'pill ok';
  $('dropAgent').hidden = true;
  if ($('btnPickAgent')) $('btnPickAgent').hidden = true;
  if ($('btnSkipAgent')) $('btnSkipAgent').hidden = true;
  if ($('agentHint')) $('agentHint').hidden = true;
  showAgentNote(
    rec.builtin
      ? `browser-use ${rec.version} 已内置，这一步不用做任何事，点「下一步」。`
      : `引擎已装好，点「下一步」。`,
  );
}

function showAgentUnpacking(b) {
  $('dropAgent').hidden = true;
  if ($('btnPickAgent')) $('btnPickAgent').hidden = true;
  if ($('btnSkipAgent')) $('btnSkipAgent').hidden = true;
  const pill = $('agentPill');
  pill.textContent = '展开中';
  pill.className = 'pill warn';
  $('agentMeta').textContent = '首次启动，正在展开内置引擎…';
  showAgentNote(`${b.message || '展开内置引擎…'}${b.progress ? ` ${b.progress}%` : ''}`);
}

function showAgentNote(text, isErr) {
  let n = $('agentBuiltinNote');
  if (!n) {
    n = document.createElement('p');
    n.id = 'agentBuiltinNote';
    n.className = 'hint-line';
    const anchor = $('dropAgent');
    anchor.parentNode.insertBefore(n, anchor);
  }
  n.hidden = false;
  n.textContent = text;
  n.classList.toggle('err', !!isErr);
}

/* ---------------- 模型 ---------------- */

function buildProviders() {
  const sel = $('modelProvider');
  sel.innerHTML = '';
  for (const m of state.registry.models) {
    const o = document.createElement('option');
    o.value = m.id;
    o.textContent = m.name;
    sel.appendChild(o);
  }
  onProviderChange();
}

function onProviderChange() {
  const id = $('modelProvider').value;
  const p = state.registry.models.find((m) => m.id === id);
  if (!p) return;
  if (p.baseUrl) $('modelBaseUrl').value = p.baseUrl;
  if (p.models.length) {
    $('modelName').value = p.models[0];
    const dl = $('modelList');
    dl.innerHTML = '';
    for (const m of p.models) {
      const opt = document.createElement('option');
      opt.value = m;
      dl.appendChild(opt);
    }
  }
  $('modelVision').checked = !!p.vision;
  $('modelResult').textContent = '';
  $('modelResult').className = 'testresult';
  if ($('keyNote')) updateKeyNote();
}

function restoreModelForm() {
  const mid = state.setup.model?.providerId;
  if (!mid) return;
  const sel = $('modelProvider');
  if ([...sel.options].some((o) => o.value === mid)) sel.value = mid;
  const p = state.registry.models.find((m) => m.id === mid);
  if (p) {
    $('modelBaseUrl').value = state.setup.model.baseUrl || p.baseUrl;
    $('modelName').value = state.setup.model.model || (p.models[0] || '');
    $('modelVision').checked = !!state.setup.model.vision;
  }
  if (state.setup.model?.hasKey) $('modelKey').placeholder = '已保存，留空即沿用';
  updateKeyNote();
}

/* API Key 不回显，但要让用户看得见「已经绑过了」，否则空输入框很像没配 */
function maskKey(k) {
  if (!k) return '';
  return k.length <= 8 ? '****' : k.slice(0, 3) + '****' + k.slice(-4);
}

function updateKeyNote() {
  const note = $('keyNote');
  if (!note) return;
  const id = $('modelProvider') ? $('modelProvider').value : '';
  const saved = ((state.settings || {}).providers || {})[id];
  const key = saved && saved.apiKey ? saved.apiKey : '';
  const has = !!key || !!state.setup.model?.hasKey;
  note.hidden = !has;
  if (!has) return;
  note.classList.remove('err');
  note.textContent = key
    ? '✓ 已绑定 Key：' + maskKey(key) + '（留空就是继续用它）'
    : '✓ 已经存过 Key（留空就是继续用它，想换直接填新的）';
}

function modelForm() {
  return {
    providerId: $('modelProvider').value,
    baseUrl: $('modelBaseUrl').value.trim(),
    model: $('modelName').value.trim(),
    apiKey: $('modelKey').value,
    vision: $('modelVision').checked,
  };
}

async function testModel() {
  const m = modelForm();
  const out = $('modelResult');
  out.className = 'testresult';
  out.textContent = '测试中…';
  const r = await lz.testModel(m);
  if (r.ok) {
    out.className = 'testresult ok';
    out.textContent = `✓ ${r.message} · ${m.model}`;
  } else {
    out.className = 'testresult bad';
    out.textContent = `✕ [${r.code}] ${r.message}`;
    if (r.detail) out.textContent += `\n${String(r.detail).slice(0, 200)}`;
  }
}

async function finishSetup() {
  const m = modelForm();
  if (!m.baseUrl || !m.model) {
    showErr('modelErr', 'E303', 'Base URL 和模型名都要填');
    return;
  }
  if (!m.apiKey && !state.setup.model?.hasKey) {
    showErr('modelErr', 'E302', '还没填 API Key：填一次就会存进设置里，之后不用再填');
    return;
  }
  if (!state.setup.browser) {
    showErr('modelErr', 'E100', '还没装内核');
    gotoStep(1);
    return;
  }
  clearErr('modelErr');
  const saved = await lz.saveModel(m);
  state.setup = saved.setup;
  try {
    const fresh = await lz.setup();
    state.settings = fresh.settings;
  } catch {}
  updateKeyNote();
  const done = await lz.finish();
  state.setup = done.setup;
  showShell();
}

/* ---------------- 拖拽 ---------------- */

function setupDnd() {
  const zones = [
    { node: $('dropBrowser'), kind: 'browser', fn: installBrowser },
    { node: $('dropAgent'), kind: 'agent', fn: installAgent },
  ];

  for (const z of zones) {
    z.node.addEventListener('dragover', (e) => {
      e.preventDefault();
      z.node.classList.add('over');
    });
    z.node.addEventListener('dragleave', () => z.node.classList.remove('over'));
    z.node.addEventListener('drop', (e) => {
      e.preventDefault();
      z.node.classList.remove('over');
      const f = e.dataTransfer.files?.[0];
      if (!f) return;
      const p = lz.pathForFile(f);
      if (p) z.fn(p);
    });
  }

  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    const f = e.dataTransfer.files?.[0];
    if (!f) return;
    const p = lz.pathForFile(f);
    if (!p) return;
    if (state.step === 1) installBrowser(p);
    else if (state.step === 2) installAgent(p);
  });
}

/* ---------------- 主界面 ---------------- */

function bindShell() {
  $('btnDiag').onclick = async () => {
    await lz.exportDiag();
    toast('诊断包已生成');
  };
  $('btnReset').onclick = async () => {
    await lz.reset();
    location.reload();
  };
  $('btnSettings').onclick = () => {
    $('shell').hidden = true;
    $('wizard').hidden = false;
    gotoStep(3);
  };
  $('btnShot').onclick = async () => {
    if (!state.setup.browser) return;
    toast('正在自检内核…');
    const r = await lz.smoke();
    if (!r.ok) return toast(`自检失败：${r.message}`);
    state.smokeShot = r.screenshot;
    sessionStorage.setItem('lz.smoke', r.screenshot);
    renderShot(r.screenshot);
    toast(`自检通过（截图 ${(r.bytes / 1024).toFixed(1)}KB）`);
  };
  bindAgentUx();
  
}

function renderShot(dataUrl) {
  const vp = $('viewport');
  if (!vp || !dataUrl) return;
  const img = $('smokeImg');
  img.src = dataUrl;
  img.hidden = live.frames > 0;
  if (!live.frames) $('vpEmpty').hidden = true;
}

function showShell() {
  $('wizard').hidden = true;
  $('shell').hidden = false;

  const b = state.setup.browser;
  const a = state.setup.agent;
  const m = state.setup.model;
  $('statusKernel').textContent = b ? `内核 Chrome ${b.version}` : '内核 —';
  $('statusAgent').textContent = a ? `引擎 ${a.name} ${a.version}` : '引擎 未接入';
  $('statusModel').textContent = m ? `模型 ${m.model}` : '模型 —';

  const name = m?.model || '本地模型';
  $('titlebarMid').textContent = `${b?.version ? 'Chrome ' + b.version : ''}${a ? ' · ' + a.name : ''}${m ? ' · ' + name : ''}`;
  $('chatBody').innerHTML = `
    <div class="msg sys">
      <div class="msg-role">莲舟</div>
      <div class="msg-text">一叶莲舟，渡你过这片海。<br/>
      左边是浏览器画面，右边直接下任务：说清你要什么，我来点、来填、来读。<br/>
      要我操作真实窗口时点“接管”，你手动改完点“收回”。</div>
    </div>`;
  startLive();
  if (state.smokeShot) renderShot(state.smokeShot);
  else
    lz.smoke().then((r) => {
      if (r.ok) {
        state.smokeShot = r.screenshot;
        sessionStorage.setItem('lz.smoke', r.screenshot);
        renderShot(r.screenshot);
      }
    });
}

boot().catch((e) => {
  document.body.innerHTML = `<pre style="color:#e88;padding:24px">启动失败：${escapeHtml(e.stack || e.message)}</pre>`;
});

/* ================= 实时画面 + 引擎对话（M2 接线） ================= */

const live = {
  canvas: null,
  ctx: null,
  drawing: false,
  pending: null,
  frames: 0,
  started: false,
  takeover: false,
  embedMode: false,
  embedded: false,
  steps: [],
};

function startLive() {
  if (live.started) return;
  live.started = true;
  live.canvas = $('liveCanvas');
  live.ctx = live.canvas.getContext('2d', { alpha: false });
  lz.agent.onFrame((d) => queueFrame(d));
  lz.agent.onEvent(onAgentEvent);
  bootAgent();
}

async function waitBundledReady(maxMs = 180000) {
  const t0 = Date.now();
  while (Date.now() - t0 < maxMs) {
    const b = await lz.agent.bundled().catch(() => null);
    if (!b) return null;
    if (b.state === 'ready' || b.state === 'failed' || b.state === 'absent') return b;
    showEmpty(
      true,
      '正在展开内置引擎…',
      `首次启动一次性展开 browser-use（45MB）${b.progress ? ` · ${b.progress}%` : ''}`,
    );
    await new Promise((r) => setTimeout(r, 1200));
  }
  return null;
}

function setAgentStatus(kind, text) {
  const el = $('statusAgent');
  if (text) el.textContent = text;
  el.dataset.state = kind;
  const dot = document.querySelector('.dot-live');
  if (dot) dot.dataset.state = kind;
}

async function bootAgent() {
  setAgentStatus('starting', '引擎 启动中…');
  showEmpty(true, '正在唤醒浏览器…', '第一次启动要几秒：拉起 Chrome for Testing，再把自己接上。');
  let r = await lz.agent.boot();
  if (!r.ok && r.code === 'E200') {
    // 内置引擎还在展开（首次启动），等它好了再来一次
    setAgentStatus('starting', '引擎 展开中…');
    const b = await waitBundledReady();
    if (b && b.state === 'ready') r = await lz.agent.boot();
    else if (b && b.state === 'failed') {
      setAgentStatus('broken', '引擎 展开失败');
      showEmpty(true, '内置引擎展开失败', `${b.code || ''} ${b.message || ''}`.trim());
      return;
    }
  }
  if (!r.ok) {
    setAgentStatus('broken', '引擎 失败');
    showEmpty(true, '引擎没起来', r.message || '未知错误');
    return;
  }
  setAgentStatus('ready', '引擎 ' + (r.info && r.info.agentVersion ? r.info.agentVersion : 'ready'));
  if (r.browser && r.browser.url) $('addrInput').value = r.browser.url;
  refreshSendEnabled();
  addStep({ phase: 'ready', text: '浏览器已就绪：' + ((r.browser && r.browser.browserVersion) || 'Chrome') });
  await enterCast();
}

/* 默认：真实 Chrome 窗口留在屏幕外，面板看 screencast 帧，桌面上不会冒出浏览器窗口。
   点「接管」才把真窗口挪到屏幕上给用户操作，再点「收回」放回去。 */
async function enterCast() {
  const r = await lz.agent.takeover(false);
  live.takeover = false;
  live.embedMode = false;
  live.embedded = false;
  live.placed = false;
  setTakeoverUi(false);
  if (!r.ok) {
    // 移不出屏幕就退回「摆进面板」，至少画面是活的
    toast('浏览器窗口没能移出屏幕：' + r.message);
    await placeBrowser();
    return;
  }
  live.canvas.hidden = false;
  showEmpty(false);
  // 让浏览器视口跟面板一样大：投屏帧刚好填满，不出现黑边
  const pr = paneRect();
  lz.agent.resize(pr.width, pr.height, pr.dpr).catch(() => {});
}

function setTakeoverUi(on) {
  const btn = $('btnTakeover');
  if (!btn) return;
  btn.textContent = on ? '收回' : '接管';
  btn.classList.toggle('on', on);
}


/* ---------- 把真实 Chrome 窗口嵌进面板（Win32 SetParent） ---------- */

function paneRect() {
  // 相对客户区的 CSS 像素；主进程再换算成屏幕物理像素
  const r = $('viewport').getBoundingClientRect();
  return {
    left: r.left,
    top: r.top,
    width: Math.max(240, r.width),
    height: Math.max(240, r.height),
    dpr: window.devicePixelRatio || 1,
  };
}

let placeTimer = null;
async function placeBrowser() {
  const r = await lz.agent.place(paneRect());
  if (!r.ok) {
    toast('浏览器窗口摆放失败：' + r.message);
    return;
  }
  live.embedMode = true;
  live.placed = true;
  live.canvas.hidden = true;
  showEmpty(false);
  // Chrome 主窗口偶尔晚一点才定型，2 秒后再对齐一次
  setTimeout(() => {
    if (live.placed && !live.takeover) lz.agent.place(paneRect());
  }, 2000);
}

function watchPlace() {
  const again = () => {
    // 默认是投屏模式：窗口尺寸变了让浏览器视口跟着面板走
    if (live.takeover) return;
    clearTimeout(placeTimer);
    placeTimer = setTimeout(() => {
      if (live.embedded) return lz.agent.embed(paneRect());
      if (live.embedMode) return placeBrowser();
      const pr = paneRect();
      lz.agent.resize(pr.width, pr.height, pr.dpr).catch(() => {});
    }, 150);
  };
  window.addEventListener('resize', again);
  window.addEventListener('focus', again);
  document.addEventListener('visibilitychange', again);
  // 主进程在「窗口恢复 / 重新获得焦点 / resize」时会推一次，避免 Chrome 被系统
  // 最小化过之后丢了 WS_POPUP 样式，面板变黑
  lz.agent.onReplace(again);
}

async function embedBrowser() {
  const r = await lz.agent.embed(paneRect());  if (!r.ok) {
    // 嵌入失败就退回截屏模式
    toastyEmbedFailed(r.message);
    return;
  }
  live.embedded = true;
  showEmpty(false);
  live.canvas.hidden = true;
}

function toastyEmbedFailed(msg) {
  console.warn('[embed] failed:', msg);
  live.embedded = false;
  toast('嵌入失败，改用画面同步模式');
}

let resizeTimer = null;
function watchResize() {
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (live.embedded) embedBrowser();
    }, 180);
  });
}

function showEmpty(on, title, sub) {
  const box = $('vpEmpty');
  $('smokeImg').hidden = true;
  if (!on) {
    box.hidden = true;
    live.canvas.hidden = false;
    return;
  }
  box.hidden = false;
  live.canvas.hidden = true;
  if (title) box.querySelector('.empty-title').textContent = title;
  if (sub !== undefined) $('vpEmptySub').textContent = sub;
}

async function queueFrame(d) {
  if (!d || !d.jpeg) return;
  live.pending = d;
  if (live.drawing) return;
  live.drawing = true;
  while (live.pending) {
    const f = live.pending;
    live.pending = null;
    try {
      const bin = atob(f.jpeg);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      const bmp = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
      if (live.canvas.width !== bmp.width || live.canvas.height !== bmp.height) {
        live.canvas.width = bmp.width;
        live.canvas.height = bmp.height;
      }
      live.ctx.drawImage(bmp, 0, 0);
      bmp.close();
      live.frames += 1;
      if (!live.takeover) showEmpty(false);
    } catch (e) {
      /* 单帧解码失败不影响下一帧 */
    }
  }
  live.drawing = false;
}

function onAgentEvent(msg) {
  const d = msg.data || {};
  if (msg.event === 'navigated' || msg.event === 'loaded') {
    if (document.activeElement !== $('addrInput')) $('addrInput').value = d.url || '';
    if (msg.event === 'navigated') setAgentStatus('ready', '引擎 浏览中');
  } else if (msg.event === 'step') {
    // 最终结果/错误由 sendFromChat 在 task 返回后统一渲染，这里只记步骤，避免同样的话出现两遍
    addStep(d);
  } else if (msg.event === 'status') {
    if (d.status === 'broken') {
      setAgentStatus('broken', '引擎 断开');
      toast('引擎进程断了，正在重连…');
    }
  } else if (msg.event === 'warn') {
    toast(d.message || '引擎警告');
  }
}

function addStep(d) {
  live.steps.push(Object.assign({ at: new Date().toLocaleTimeString('zh-CN', { hour12: false }) }, d));
  renderSteps();
}

function renderSteps() {
  const box = $('stepsBody');
  if (!live.steps.length) return;
  box.innerHTML = live.steps
    .map(
      (s) =>
        '<div class="step-item ' +
        escapeHtml(s.phase || '') +
        '"><span class="step-time">' +
        escapeHtml(s.at) +
        '</span><span class="step-text">' +
        escapeHtml(String(s.text || s.phase || '')) +
        '</span></div>'
    )
    .join('');
  box.scrollTop = box.scrollHeight;
}

function addMsg(kind, text) {
  const body = $('chatBody');
  const node = document.createElement('div');
  node.className = 'msg ' + kind;
  node.innerHTML =
    '<div class="msg-role">' +
    (kind === 'user' ? '你' : kind === 'err' ? '错误' : '莲舟') +
    '</div><div class="msg-text">' +
    escapeHtml(text).replace(/\n/g, '<br/>') +
    '</div>';
  body.appendChild(node);
  body.scrollTop = body.scrollHeight;
}

function switchTab(name) {
  for (const b of document.querySelectorAll('.tab')) b.classList.toggle('active', b.dataset.tab === name);
  $('chatBody').hidden = name !== 'chat';
  $('stepsBody').hidden = name !== 'steps';
  $('artifactBody').hidden = name !== 'artifacts';
}

function bindAddr() {
  const form = $('addrForm');
  if (!form || form.dataset.bound) return;
  form.dataset.bound = '1';
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const url = $('addrInput').value.trim();
    if (!url) return;
    setAgentStatus('starting', '引擎 打开中');
    const r = await lz.agent.goto(url);
    if (!r.ok) toast('打开失败：' + r.message);
    else if (r.errorText) toast('打开失败：' + r.errorText);
    setAgentStatus('ready', '引擎 就绪');
    $('addrInput').blur();
  });
}

async function toggleTakeover() {
  if (!live.takeover) {
    // 弹出窗口按屏幕可用区域自适应，别比屏幕还大
    const aw = Math.max(720, (window.screen && screen.availWidth) || 1280);
    const ah = Math.max(520, (window.screen && screen.availHeight) || 800);
    const pw = Math.min(1280, aw - 120);
    const ph = Math.min(900, ah - 100);
    let r = await lz.agent.popout({
      x: Math.round((aw - pw) / 2),
      y: Math.round((ah - ph) / 2),
      width: Math.round(pw),
      height: Math.round(ph),
    });
    if (!r.ok) r = await lz.agent.takeover(true);
    if (!r.ok) return toast('接管失败：' + r.message);
    live.takeover = true;
    live.embedded = false;
    live.placed = false;
    setTakeoverUi(true);
    showEmpty(true, '浏览器已弹出为独立窗口', '在那边手动操作（登录、验证码、点击都可以），做完点「收回」回到面板。');
    toast('已弹出浏览器窗口；操作完点「收回」');
  } else {
    live.takeover = false;
    await enterCast();
    toast('已收回面板');
  }
}

async function stopTask() {
  $('btnStop').hidden = true;
  await lz.agent.cancel();
  state.running = false;
  refreshSendEnabled();
  addStep({ phase: 'cancelled', text: '已请求停止' });
}

function bindAgentUx() {
  bindAddr();
  for (const b of document.querySelectorAll('.tab')) b.onclick = () => switchTab(b.dataset.tab);
  const tk = $('btnTakeover');
  if (tk && !tk.dataset.bound) {
    tk.dataset.bound = '1';
    tk.onclick = toggleTakeover;
  }
  const st = $('btnStop');
  if (st && !st.dataset.bound) {
    st.dataset.bound = '1';
    st.onclick = stopTask;
  }
  const ta = $('chatText');
  if (ta && !ta.dataset.bound) {
    ta.dataset.bound = '1';
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) sendFromChat();
    });
  }
  const sd = $('btnSend');
  if (sd && !sd.dataset.bound) {
    sd.dataset.bound = '1';
    sd.onclick = () => sendFromChat();
  }
  refreshSendEnabled();
}

/* 发送按钮只在「没配模型」或「正在跑」时禁用。
   之前禁用状态还绑在 bootAgent 是否成功上，引擎没起来就永远点不动、也不给提示。 */
function refreshSendEnabled() {
  const sd = $('btnSend');
  if (!sd) return;
  sd.disabled = !!state.running || !state.setup.model;
}

async function sendFromChat() {
  if (state.running) return;
  const box = $('chatText');
  const text = box.value.trim();
  if (!text) return;
  if (!state.setup.model) return toast('先去设置里配好模型');
  const mode = $('sendMode').value;
  const label = { task: '指令', ask: '提问', inject: '注入' }[mode] || '指令';
  addMsg('user', '[' + label + '] ' + text);
  box.value = '';
  switchTab('chat');
  state.running = true;
  refreshSendEnabled();
  $('btnStop').hidden = false;
  setAgentStatus('busy', '引擎 执行中…');
  addStep({ phase: 'start', text: '开始执行：' + text });
  let r;
  try {
    r = await lz.agent.task(text, mode);
  } catch (e) {
    r = { ok: false, message: e.message };
  }
  state.running = false;
  $('btnStop').hidden = true;
  refreshSendEnabled();
  setAgentStatus('ready', '引擎 就绪');
  if (!r.ok) {
    addMsg('err', '[' + (r.code || 'E303') + '] ' + (r.message || '任务执行失败') + (r.detail ? '\n' + String(r.detail).slice(0, 400) : ''));
    addStep({ phase: 'error', text: r.message || '执行失败' });
    return;
  }
  if (r.text) addMsg('sys', r.text);
  else addMsg('sys', r.status === 'completed' ? '完成' : '任务结束：' + (r.status || '未知'));
  addStep({
    phase: r.status,
    text:
      '结束：' +
      r.status +
      (r.steps ? ' · ' + r.steps + ' 步' : '') +
      (r.durationS ? ' · ' + r.durationS + 's' : ''),
  });
  if (r.downloads && r.downloads.length) {
    $('artifactBody').innerHTML = r.downloads
      .map((p) => '<div class="artifact-item"><code>' + escapeHtml(p) + '</code></div>')
      .join('');
    switchTab('artifacts');
  }
}
