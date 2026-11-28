'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, nativeTheme, screen } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const https = require('node:https');
const http = require('node:http');
const { URL } = require('node:url');

const { paths, ensureDirs } = require('./src/paths');
const { getSetup, patchSetup, getSettings, patchSettings, writeJson } = require('./src/state');
const { download } = require('./src/downloader');
const installer = require('./src/installer');
const { AgentHost } = require('./src/agenthost');
const bundled = require('./src/bundled');

const REGISTRY = JSON.parse(fs.readFileSync(path.join(__dirname, 'src', 'registry.json'), 'utf8'));

let win = null;

function createWindow() {
  win = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 1040,
    minHeight: 700,
    show: false,
    frame: false,
    titleBarStyle: 'hidden',
    backgroundMaterial: 'acrylic',
    backgroundColor: '#00000000',
    icon: path.join(__dirname, 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
    },
  });

  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.once('ready-to-show', () => win.show());
  win.on('closed', () => (win = null));
  // 从最小化恢复 / 重新获得焦点时，让渲染层重新把浏览器窗口摆回面板
  // （Chrome 被系统最小化过一次后会丢掉我们设的 WS_POPUP 样式和位置）
  const nudge = () => send('agent:replace', {});
  win.on('restore', nudge);
  win.on('focus', nudge);
  win.on('resize', nudge);  if (process.env.LIANZHOU_DEV) win.webContents.openDevTools({ mode: 'detach' });
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}
const progress = (p) => send('install:progress', p);

/* ---------------- IPC ---------------- */

ipcMain.handle('win:min', () => win?.minimize());
ipcMain.handle('win:max', () => (win?.isMaximized() ? win.unmaximize() : win?.maximize()));
ipcMain.handle('win:close', () => win?.close());

ipcMain.handle('app:info', () => ({
  version: app.getVersion(),
  electron: process.versions.electron,
  node: process.versions.node,
  chrome: process.versions.chrome,
  paths: paths(),
  registry: REGISTRY,
  os: { release: os.release(), arch: process.arch, platform: process.platform },
  isAdmin: false,
}));

ipcMain.handle('setup:get', () => {
  ensureDirs();
  const s = getSetup();
  // 校验磁盘上是否真的还在
  if (s.browser && !fs.existsSync(s.browser.exe)) s.browser = null;
  if (s.agent && !(s.agent.dir && fs.existsSync(s.agent.dir))) s.agent = patchSetup({ agent: null }).agent;
  return { setup: s, settings: getSettings() };
});

ipcMain.handle('setup:pick-file', async (_e, { kind }) => {
  const filters =
    kind === 'browser'
      ? [{ name: 'Chrome for Testing 压缩包', extensions: ['zip'] }]
      : [{ name: '引擎包', extensions: ['zip'] }];
  const r = await dialog.showOpenDialog(win, {
    title: kind === 'browser' ? '选择 chrome-win64.zip' : '选择引擎包 zip',
    properties: ['openFile'],
    filters,
  });
  return r.canceled ? null : r.filePaths[0];
});

ipcMain.handle('setup:pick-dir', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: '选择解压后的 chrome 目录',
    properties: ['openDirectory'],
  });
  return r.canceled ? null : r.filePaths[0];
});

ipcMain.handle('setup:install-browser', async (_e, { filePath }) => {
  try {
    progress({ phase: 'start', message: '开始装配内核' });
    const isDir = fs.statSync(filePath).isDirectory();
    const { record, smoke } = isDir
      ? await installer.installBrowserFromDir(filePath, REGISTRY.browser, progress)
      : await installer.installBrowserFromZip(filePath, REGISTRY.browser, progress);
    const setup = patchSetup({ browser: record, currentStep: Math.max(2, getSetup().currentStep) });
    progress({ phase: 'done', message: `内核就绪：${record.version}` });
    return { ok: true, record, smoke, setup };
  } catch (e) {
    return { ok: false, code: e.code || 'E100', message: e.message, detail: e.detail };
  }
});

ipcMain.handle('setup:download-browser', async () => {
  const reg = REGISTRY.browser;
  const dest = path.join(paths().tmp, `chrome-win64-${reg.version}.zip`);
  try {
    progress({ phase: 'download', message: '开始下载', received: 0, total: reg.size });
    const { url } = await download(reg.urls, dest, (p) => {
      if (p.phase === 'download') {
        progress({
          phase: 'download',
          message: `下载中 ${(p.received / 1048576).toFixed(0)}MB / ${(p.total / 1048576).toFixed(0)}MB`,
          received: p.received,
          total: p.total || reg.size,
          url: p.url,
        });
      } else {
        progress({ phase: 'connect', message: '连接下载源…', url: p.url });
      }
    });
    progress({ phase: 'verify', message: '下载完成，开始校验' });
    const { record, smoke } = await installer.installBrowserFromZip(dest, reg, progress);
    const setup = patchSetup({ browser: record, currentStep: Math.max(2, getSetup().currentStep) });
    progress({ phase: 'done', message: `内核就绪：${record.version}` });
    return { ok: true, record, smoke, setup, source: url };
  } catch (e) {
    return { ok: false, code: e.code || 'E010', message: e.message, detail: e.detail };
  }
});

ipcMain.handle('setup:install-agent', async (_e, { filePath }) => {
  try {
    progress({ phase: 'start', message: '开始装配引擎' });
    const { record } = await installer.installAgentFromZip(filePath, progress);
    const setup = patchSetup({ agent: record, currentStep: Math.max(3, getSetup().currentStep) });
    progress({ phase: 'done', message: `引擎就绪：${record.name} ${record.version}` });
    return { ok: true, record, setup };
  } catch (e) {
    return { ok: false, code: e.code || 'E200', message: e.message, detail: e.detail };
  }
});

ipcMain.handle('setup:save-model', async (_e, model) => {
  const cur = getSettings();
  const providers = { ...(cur.providers || {}) };
  const id = model.providerId || 'custom';
  const prev = providers[id] || {};
  // 设置页不回显 Key（保存时输入框通常是空的）。空串不能覆盖掉已经存好的 Key，
  // 否则用户只是进设置看一眼再点「完成」，Key 就没了，发任务必然 E302。
  const apiKey = String(model.apiKey || '').trim() || String(prev.apiKey || '');
  providers[id] = { ...prev, ...model, apiKey };
  patchSettings({ providers, activeProvider: id });
  const setup = patchSetup({
    model: { providerId: id, baseUrl: model.baseUrl, model: model.model, vision: !!model.vision, hasKey: !!apiKey },
    currentStep: 4,
  });
  return { ok: true, setup, keptKey: !model.apiKey && !!prev.apiKey };
});

ipcMain.handle('setup:finish', async () => {
  const setup = patchSetup({ completedAt: new Date().toISOString() });
  return { ok: true, setup };
});

ipcMain.handle('setup:reset', async () => {
  writeJson(paths().setup, { schema: 1, currentStep: 1 });
  return { ok: true };
});

ipcMain.handle('browser:smoke', async () => {
  const b = getSetup().browser;
  if (!b || !fs.existsSync(b.exe)) {
    return { ok: false, code: 'E100', message: '内核还没装好' };
  }
  try {
    const s = await installer.smokeTest(b.exe);
    return { ok: true, screenshot: s.screenshot, bytes: s.bytes };
  } catch (e) {
    return { ok: false, code: e.code || 'E105', message: e.message, detail: e.detail };
  }
});

ipcMain.handle('model:test', async (_e, { baseUrl, apiKey, model }) => {
  try {
    if (!baseUrl || !/^https?:\/\//.test(baseUrl)) {
      return { ok: false, code: 'E303', message: 'base_url 必须是 http(s) 地址' };
    }
    if (!model) return { ok: false, code: 'E303', message: '请填写模型名' };
    const url = new URL(baseUrl.replace(/\/+$/, '') + '/chat/completions');
    const body = JSON.stringify({
      model,
      messages: [{ role: 'user', content: 'ping' }],
      max_tokens: 1,
      stream: false,
    });
    const started = Date.now();
    const res = await httpJson(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey || ''}`,
      },
      body,
      timeout: 25000,
    });
    const ms = Date.now() - started;
    if (res.status >= 200 && res.status < 300) {
      return { ok: true, message: `连接成功（${ms}ms）`, model, raw: String(res.text).slice(0, 400) };
    }
    if (res.status === 401 || res.status === 403) {
      return { ok: false, code: 'E301', message: `鉴权失败（HTTP ${res.status}），检查 API Key` };
    }
    if (res.status === 404) {
      return { ok: false, code: 'E303', message: `HTTP 404，检查 base_url 与模型名：${baseUrl}` };
    }
    return {
      ok: false,
      code: 'E302',
      message: `HTTP ${res.status}`,
      detail: String(res.text).slice(0, 600),
    };
  } catch (e) {
    const code = /timeout|超时/i.test(e.message) ? 'E302' : 'E304';
    return { ok: false, code, message: `请求失败：${e.message}` };
  }
});

function httpJson(url, { method = 'GET', headers = {}, body, timeout = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === 'http:' ? http : https;
    const req = mod.request(
      u,
      { method, headers: { ...headers, 'Content-Length': body ? Buffer.byteLength(body) : 0 }, timeout },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (d) => (text += d));
        res.on('end', () => resolve({ status: res.statusCode, text }));
      },
    );
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

ipcMain.handle('sheet:open-external', async (_e, { url }) => {
  await shell.openExternal(url);
  return true;
});

ipcMain.handle('sheet:reveal', async (_e, { p }) => {
  shell.showItemInFolder(p);
  return true;
});

ipcMain.handle('diag:export', async () => {
  const p = paths();
  const name = `lianzhou-diag-${new Date().toISOString().replace(/[:.]/g, '-')}.txt`;
  const out = path.join(p.root, name);
  const info = {
    time: new Date().toISOString(),
    app: app.getVersion(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    os: os.release(),
    arch: process.arch,
    setup: getSetup(),
    registry: REGISTRY,
    dirs: p,
  };
  fs.writeFileSync(out, JSON.stringify(info, null, 2), 'utf8');
  shell.showItemInFolder(out);
  return out;
});

/* ---------------- 智能体宿主 ---------------- */

let agent = null;

function resolveAgentDir() {
  const s = getSetup();
  // 用户自己装过（或内置包已展开）就用他的
  if (s.agent && s.agent.dir && fs.existsSync(path.join(s.agent.dir, 'adapter.py'))) return s.agent.dir;
  // setup.json 被清过：agentRoot 里还有就直接认
  const found = bundled.scanInstalledAgent(paths().agentRoot);
  if (found) {
    patchSetup({ agent: found, currentStep: Math.max(3, s.currentStep || 1) });
    return found.dir;
  }
  return null;
}

/* ---- 首次启动：把内置引擎 zip 展开到数据目录 ---- */

let bundledPrep = { state: 'idle', message: '', progress: 0, version: null };

function setBundledPrep(patch) {
  bundledPrep = { ...bundledPrep, ...patch };
  send('bundled:state', bundledPrep);
}

/* 已展开的引擎是否比内置 zip 旧。升级 exe 时内置包会变新，旧目录要重装一次，
   否则会继续用着上一版 adapter.py。 */
function installedIsStale(dir, zip) {
  try {
    return fs.statSync(path.join(dir, 'adapter.py')).mtimeMs < fs.statSync(zip).mtimeMs;
  } catch {
    return false;
  }
}

async function prepareBundledAgent() {
  const s = getSetup();
  const zip = bundled.payloadZip();
  if (s.agent && s.agent.dir && fs.existsSync(path.join(s.agent.dir, 'adapter.py'))) {
    if (!zip || !installedIsStale(s.agent.dir, zip)) {
      setBundledPrep({
        state: 'ready',
        message: '引擎就绪',
        progress: 100,
        version: s.agent.version,
        record: s.agent,
      });
      return;
    }
    // 启动阶段还没有人拉起 adapter，可以安全删旧目录
    setBundledPrep({ state: 'unpacking', message: '内置引擎有更新，正在重装', progress: 5 });
    try {
      fs.rmSync(s.agent.dir, { recursive: true, force: true });
    } catch {}
    patchSetup({ agent: null });
  }
  if (!zip) {
    setBundledPrep({ state: 'absent', message: '没有内置引擎包' });
    return;
  }
  setBundledPrep({ state: 'unpacking', message: '展开内置引擎（首次启动，一次性）', progress: 5 });
  try {
    const { record, probe } = await installer.installAgentFromZip(zip, (p) => {
      const pct = p.phase === 'extract' ? 45 : p.phase === 'probe' ? 92 : 12;
      setBundledPrep({ message: p.message || bundledPrep.message, progress: pct });
    });
    const rec = { ...record, builtin: true, source: 'bundled' };
    patchSetup({ agent: rec, currentStep: Math.max(3, getSetup().currentStep || 1) });
    setBundledPrep({
      state: 'ready',
      message: `引擎就绪：${rec.name} ${rec.version}`,
      progress: 100,
      version: rec.version,
      record: rec,
      probe: probe && probe.message,
    });
  } catch (e) {
    setBundledPrep({ state: 'failed', message: e.message, code: e.code || 'E202', detail: e.detail });
  }
}

function activeModel() {
  const st = getSettings();
  const id = st.activeProvider;
  const p = id && st.providers ? st.providers[id] : null;
  if (!p || !p.baseUrl || !p.apiKey || !p.model) return null;
  return { baseUrl: p.baseUrl, apiKey: p.apiKey, model: p.model, vision: !!p.vision };
}

function getAgent() {
  if (agent) return agent;
  const dir = resolveAgentDir();
  const browser = getSetup().browser;
  if (!dir) return null;
  if (!browser || !fs.existsSync(browser.exe)) return null;
  const p = paths();
  agent = new AgentHost({
    agentDir: dir,
    chromeExe: browser.exe,
    profileDir: path.join(p.runtime, 'chrome-profile'),
    logDir: p.logs,
    width: 1280,
    height: 860,
  });
  agent.on('event', (msg) => {
    if (msg.event === 'frame') send('agent:frame', msg.data);
    else send('agent:event', msg);
  });
  return agent;
}

ipcMain.handle('agent:bundled', () => ({
  ...bundledPrep,
  payload: bundled.payloadZip(),
  agentRoot: paths().agentRoot,
}));

ipcMain.handle('agent:status', async () => {
  const a = getAgent();
  if (!a) {
    return {
      ok: false,
      code: 'E200',
      message: getSetup().browser ? '引擎未安装' : '内核未安装',
      agentDir: resolveAgentDir(),
    };
  }
  return {
    ok: true,
    agentDir: a.agentDir,
    status: a.status,
    booted: a.booted,
    taskRunning: a.taskRunning,
    info: a.info,
    model: activeModel() ? { model: activeModel().model, baseUrl: activeModel().baseUrl } : null,
  };
});

ipcMain.handle('agent:boot', async () => {
  const a = getAgent();
  if (!a) return { ok: false, code: 'E200', message: '引擎或内核缺失' };
  try {
    const info = await a.start();
    const b = await a.ensureBrowser();
    return { ok: true, info, browser: b, embed: process.env.LIANZHOU_EMBED === '1' };
  } catch (e) {
    return { ok: false, code: e.code || 'E201', message: e.message, detail: e.detail };
  }
});

ipcMain.handle('agent:goto', async (_e, { url }) => {
  const a = getAgent();
  if (!a) return { ok: false, code: 'E200', message: '引擎未运行' };
  try {
    return { ok: true, ...(await a.goto(url)) };
  } catch (e) {
    return { ok: false, code: e.code || 'E202', message: e.message, detail: e.detail };
  }
});

/* 挪 Chrome 窗口时 Windows 偶尔会连我们的主窗口一起收起来，这里兜一下 */
function keepWindowUp() {
  if (!win || win.isDestroyed()) return;
  try {
    if (win.isMinimized()) win.restore();
    if (!win.isVisible()) win.show();
  } catch {}
}

ipcMain.handle('agent:takeover', async (_e, { on }) => {
  const a = getAgent();
  if (!a) return { ok: false, code: 'E200', message: '引擎未运行' };
  try {
    const r = await a.takeover(!!on);
    keepWindowUp();
    return { ok: true, ...r, on: !!on };
  } catch (e) {
    return { ok: false, code: e.code || 'E202', message: e.message };
  }
});

ipcMain.handle('agent:resize', async (_e, { width, height, dpr }) => {
  const a = getAgent();
  if (!a) return { ok: false, code: 'E200', message: '引擎未运行' };
  try {
    // 传 CSS 像素 + DPR：adapter 用 Emulation 把视口设成面板大小，
    // 投屏帧比例就跟面板一致（画面 = 整个浏览器等比缩小铺满）
    const scale = Number(dpr) > 0 ? Number(dpr) : 1;
    const r = await a.resize(Number(width) || 900, Number(height) || 700, scale);
    return { ok: true, ...r };
  } catch (e) {
    return { ok: false, code: e.code || 'E202', message: e.message };
  }
});

function parentHandle() {
  const buf = win.getNativeWindowHandle();
  return buf.length >= 8 ? buf.readBigUInt64LE(0).toString() : String(buf.readUInt32LE(0));
}

ipcMain.handle('agent:place', async (_e, rect) => {
  const a = getAgent();
  if (!a) return { ok: false, code: 'E200', message: '引擎未运行' };
  try {
    // rect 是相对客户区的 CSS 像素；换算成屏幕物理像素，避免 window.screenX 的边框误差
    const cb = win.getContentBounds();
    let sf = 1;
    try {
      sf = screen.getDisplayNearestPoint({ x: Math.round(cb.x), y: Math.round(cb.y) }).scaleFactor || 1;
    } catch {}
    const dpr = Number(rect.dpr) || sf;
    const x = Math.round(cb.x * sf + (rect.left || 0) * dpr);
    const y = Math.round(cb.y * sf + (rect.top || 0) * dpr);
    const r = await a.call(
      'browser.place',
      {
        owner: parentHandle(),
        x,
        y,
        width: Math.round((rect.width || 900) * dpr),
        height: Math.round((rect.height || 700) * dpr),
      },
      30000
    );
    // 兜底：某些情况下（便携版启动器、系统最小化）主窗口会被一起收起来，
    // 摆好浏览器窗口后确保主窗口还在
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      if (!win.isVisible()) win.show();
    }
    return { ok: true, ...r };
  } catch (e) {
    return { ok: false, code: e.code || 'E202', message: e.message };
  }
});

ipcMain.handle('agent:embed', async (_e, rect) => {
  const a = getAgent();
  if (!a) return { ok: false, code: 'E200', message: '引擎未运行' };
  try {
    // 和 agent:place 一样换算：CSS 像素 → 屏幕物理像素
    const cb = win.getContentBounds();
    let sf = 1;
    try {
      sf = screen.getDisplayNearestPoint({ x: Math.round(cb.x), y: Math.round(cb.y) }).scaleFactor || 1;
    } catch {}
    const dpr = Number(rect.dpr) || sf;
    const x = Math.round(cb.x * sf + (rect.left || 0) * dpr);
    const y = Math.round(cb.y * sf + (rect.top || 0) * dpr);
    const r = await a.call(
      'browser.embed',
      {
        parent: parentHandle(),
        x,
        y,
        width: Math.round((rect.width || 900) * dpr),
        height: Math.round((rect.height || 700) * dpr),
        dpr,
        cropToolbar: true,
      },
      30000
    );
    a.embedded = true;
    return { ok: true, ...r };
  } catch (e) {
    return { ok: false, code: e.code || 'E202', message: e.message };
  }
});

ipcMain.handle('agent:popout', async (_e, rect) => {
  const a = getAgent();
  if (!a) return { ok: false, code: 'E200', message: '引擎未运行' };
  try {
    // rect 是 CSS 像素；Chrome 窗口按屏幕物理像素摆，2x 屏上要乘缩放比
    let sf = 1;
    try {
      const cb = win.getContentBounds();
      sf = screen.getDisplayNearestPoint({ x: Math.round(cb.x), y: Math.round(cb.y) }).scaleFactor || 1;
    } catch {}
    const q = rect || {};
    const scaled = {};
    for (const k of ['x', 'y', 'width', 'height']) {
      if (q[k] !== undefined && q[k] !== null) scaled[k] = Math.round(Number(q[k]) * sf);
    }
    // 再夹一次，别让窗口比屏幕还大（workArea 是 DIP，这里都换算成物理像素）
    try {
      const cb = win.getContentBounds();
      const wa = screen.getDisplayNearestPoint({ x: Math.round(cb.x), y: Math.round(cb.y) }).workArea;
      const wPx = Math.round(wa.width * sf);
      const hPx = Math.round(wa.height * sf);
      const xPx = Math.round(wa.x * sf);
      const yPx = Math.round(wa.y * sf);
      if (scaled.width) scaled.width = Math.min(scaled.width, wPx - 40);
      if (scaled.height) scaled.height = Math.min(scaled.height, hPx - 40);
      if (scaled.x !== undefined) scaled.x = Math.max(xPx, Math.min(scaled.x, xPx + wPx - (scaled.width || 400)));
      if (scaled.y !== undefined) scaled.y = Math.max(yPx, Math.min(scaled.y, yPx + hPx - (scaled.height || 300)));
    } catch {}
    const r = await a.call('browser.popout', scaled, 20000);
    a.embedded = false;
    keepWindowUp();
    return { ok: true, ...r };
  } catch (e) {
    return { ok: false, code: e.code || 'E202', message: e.message };
  }
});

ipcMain.handle('agent:cancel', async () => {
  const a = getAgent();
  if (!a) return { ok: false, message: '引擎未运行' };
  try {
    await a.cancel();
    return { ok: true };
  } catch (e) {
    return { ok: false, message: e.message };
  }
});

ipcMain.handle('agent:task', async (_e, { text, mode }) => {
  const a = getAgent();
  if (!a) return { ok: false, code: 'E200', message: '引擎未运行' };
  const model = activeModel();
  if (!model) return { ok: false, code: 'E302', message: '还没配好可用模型（Base URL / Key / 模型名）' };
  const prefix =
    mode === 'ask'
      ? '只回答，不要改动页面状态。问题：'
      : mode === 'inject'
        ? '在页面上填入/执行下面这段内容，然后确认结果：'
        : '';
  try {
    const r = await a.task({ text: prefix + text, model, maxSteps: 60 });
    return { ok: true, ...r };
  } catch (e) {
    return { ok: false, code: e.code || 'E303', message: e.message || '任务执行失败', detail: e.detail };
  }
});

/* ---------------- 生命周期 ---------------- */

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });

  app.whenReady().then(() => {
    ensureDirs();
    nativeTheme.themeSource = 'dark';
    createWindow();
    // 内置引擎：不阻塞窗口，后台展开，进度推给渲染层
    prepareBundledAgent().catch(() => {});
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => app.quit());

  app.on('before-quit', () => {
    if (agent) agent.stop().catch(() => {});
  });
}
