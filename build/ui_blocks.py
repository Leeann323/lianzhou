JS_BLOCK = r"""
/* ================= 实时画面 + 引擎对话（M2 接线） ================= */

const live = {
  canvas: null,
  ctx: null,
  drawing: false,
  pending: null,
  frames: 0,
  started: false,
  takeover: false,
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
  const r = await lz.agent.boot();
  if (!r.ok) {
    setAgentStatus('broken', '引擎 失败');
    showEmpty(true, '引擎没起来', r.message || '未知错误');
    return;
  }
  setAgentStatus('ready', '引擎 ' + (r.info && r.info.agentVersion ? r.info.agentVersion : 'ready'));
  if (r.browser && r.browser.url) $('addrInput').value = r.browser.url;
  if (state.setup.model) $('btnSend').disabled = false;
  addStep({ phase: 'ready', text: '浏览器已就绪：' + ((r.browser && r.browser.browserVersion) || 'Chrome') });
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
      showEmpty(false);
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
    addStep(d);
    if (d.phase === 'done') addMsg('sys', d.text || '完成');
    if (d.phase === 'error') addMsg('err', d.text || '出错');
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
  const btn = $('btnTakeover');
  const want = !live.takeover;
  const r = await lz.agent.takeover(want);
  if (!r.ok) return toast('接管失败：' + r.message);
  live.takeover = want;
  btn.textContent = want ? '收回' : '接管';
  btn.classList.toggle('on', want);
  toast(want ? '已切到真实窗口，你可以直接操作；点“收回”回来' : '已收回，画面回到面板里');
}

async function stopTask() {
  $('btnStop').hidden = true;
  await lz.agent.cancel();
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
}

async function sendFromChat() {
  const box = $('chatText');
  const text = box.value.trim();
  if (!text) return;
  if (!state.setup.model) return toast('先去设置里配好模型');
  const mode = $('sendMode').value;
  const label = { task: '指令', ask: '提问', inject: '注入' }[mode] || '指令';
  addMsg('user', '[' + label + '] ' + text);
  box.value = '';
  switchTab('chat');
  $('btnSend').disabled = true;
  $('btnStop').hidden = false;
  setAgentStatus('busy', '引擎 执行中…');
  addStep({ phase: 'start', text: '开始执行：' + text });
  let r;
  try {
    r = await lz.agent.task(text, mode);
  } catch (e) {
    r = { ok: false, message: e.message };
  }
  $('btnStop').hidden = true;
  $('btnSend').disabled = false;
  setAgentStatus('ready', '引擎 就绪');
  if (!r.ok) {
    addMsg('err', '[' + (r.code || 'E303') + '] ' + r.message + (r.detail ? '\n' + String(r.detail).slice(0, 400) : ''));
    addStep({ phase: 'error', text: r.message || '执行失败' });
    return;
  }
  if (r.text) addMsg('sys', r.text);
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
"""

CSS_BLOCK = r"""
/* ---------- 实时画面 / 地址栏 / 步骤 ---------- */
.viewport { position: relative; }
.viewport #liveCanvas {
  position: absolute; inset: 0; width: 100%; height: 100%;
  object-fit: contain; background: #0b0c11;
}
.viewport #smokeImg { max-width: 100%; max-height: 100%; object-fit: contain; }

.addr { flex: 1; display: flex; min-width: 0; }
.addr-input {
  width: 100%; height: 26px; padding: 0 10px;
  background: rgba(0, 0, 0, 0.22); border: 1px solid var(--line-2);
  border-radius: 8px; color: var(--text); font-size: 11.5px;
  font-family: "Cascadia Mono", Consolas, monospace;
}
.addr-input:focus { outline: none; border-color: rgba(242, 175, 200, 0.45); background: rgba(0, 0, 0, 0.32); }

.dot-live[data-state='starting'] { background: #e8c46a; box-shadow: 0 0 8px #e8c46a; }
.dot-live[data-state='busy'] { background: var(--accent); box-shadow: 0 0 8px var(--accent); }
.dot-live[data-state='broken'] { background: #e07a7a; box-shadow: 0 0 8px #e07a7a; }
.dot-live[data-state='ready'] { background: var(--jade); box-shadow: 0 0 8px var(--jade); }

#statusAgent[data-state='broken'] { color: #e08a8a; }
#statusAgent[data-state='busy'] { color: var(--accent); }

.chip.on { background: rgba(242, 175, 200, 0.18); border-color: rgba(242, 175, 200, 0.4); color: #f7dbe5; }

.hint-line { font-size: 12px; color: var(--muted); line-height: 1.8; }
.step-item {
  display: flex; gap: 8px; align-items: baseline;
  padding: 6px 8px; border-radius: 8px; font-size: 12px; color: #ccd2dc;
  border-left: 2px solid var(--line-2); margin-bottom: 6px;
  background: rgba(255, 255, 255, 0.02);
}
.step-item .step-time { font-size: 10.5px; color: var(--muted); font-family: "Cascadia Mono", Consolas, monospace; flex: none; }
.step-item.error { border-left-color: #e07a7a; color: #eeb4b4; }
.step-item.done { border-left-color: var(--jade); }
.step-item.start { border-left-color: var(--accent); }
.step-item.cancelled { border-left-color: #e8c46a; }
.artifact-item { padding: 8px 10px; border: 1px solid var(--line); border-radius: 8px; margin-bottom: 8px; }
.artifact-item code { font-size: 11.5px; color: var(--jade); word-break: break-all; }

.msg.err .msg-text { background: rgba(224, 122, 122, 0.12); border-color: rgba(224, 122, 122, 0.32); color: #eeb4b4; }
.btn.sm { height: 30px; padding: 0 14px; font-size: 12px; }
"""
