'use strict';
/* e2e：不需要真 API Key，用本地假模型把 task.run 整条链路跑通。
 *   起假模型 → 起 adapter → 起 Chrome → 导航 → task.run → 检查 ok/text
 * 用法：node build/e2e-task.js
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const pkg = path.join(root, 'build', 'agent', 'pkg');
const py = path.join(pkg, 'python', 'python.exe');
const adapter = path.join(pkg, 'adapter.py');
const chrome = path.join(root, '.data', 'runtime', 'chrome', '158.0.8127.88', 'chrome.exe');
const profile = path.join(root, '.data', 'tmp', 'e2e-profile');
const LLM_PORT = 18777;

const t0 = Date.now();
const stamp = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;
const log = (...a) => console.log(`[${stamp()}]`, ...a);

const fake = spawn(process.execPath, [path.join(__dirname, 'fake-llm.js'), String(LLM_PORT)], {
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
});
fake.stdout.setEncoding('utf8');
fake.stdout.on('data', (d) => process.stdout.write(`[fake] ${d}`));
fake.stderr.setEncoding('utf8');
fake.stderr.on('data', (d) => process.stdout.write(`[fake-err] ${d}`));

const child = spawn(py, [adapter], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
let buf = '';
const pending = new Map();
let seq = 0;

child.stdout.setEncoding('utf8');
child.stdout.on('data', (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(JSON.stringify(msg.error)));
      else resolve(msg.result);
    } else if (msg.event === 'step' || msg.event === 'status' || msg.event === 'warn') {
      log('event', msg.event, JSON.stringify(msg.data).slice(0, 200));
    }
  }
});
child.stderr.setEncoding('utf8');
child.stderr.on('data', (d) => {
  const s = String(d);
  if (!/frame/.test(s)) process.stdout.write(`[stderr] ${s}`);
});

function call(method, params = {}, timeoutMs = 300000) {
  return new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`${method} 超时 ${timeoutMs}ms`));
    }, timeoutMs);
    pending.set(id, {
      resolve: (v) => { clearTimeout(timer); resolve(v); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
    child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
  });
}

const finish = (code) => {
  try { child.kill(); } catch {}
  try { fake.kill(); } catch {}
  process.exit(code);
};

(async () => {
  for (const f of [py, adapter, chrome]) {
    if (!fs.existsSync(f)) {
      console.error('[fail] 缺少', f);
      finish(1);
    }
  }
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(path.join(root, '.data', 'tmp'), { recursive: true });

  await new Promise((r) => setTimeout(r, 600));
  log('ping', JSON.stringify(await call('ping', {}, 60000)));
  const boot = await call('browser.start', { executablePath: chrome, userDataDir: profile, width: 1100, height: 800, attachAgent: false }, 120000);
  log('browser.start', JSON.stringify(boot));
  await call('browser.goto', { url: 'https://example.com' }, 90000);
  log('goto ok');

  const res = await call('task.run', {
    task: '在页面上找到一级标题，只回答标题文字。',
    maxSteps: 2,
    timeout: 180,
    model: { baseUrl: `http://127.0.0.1:${LLM_PORT}/v1`, apiKey: 'sk-fake', model: 'fake-model' },
  }, 240000);
  log('task.run', JSON.stringify(res).slice(0, 800));

  await call('browser.stop', {}, 60000);
  if (res.ok && String(res.text || '').trim()) {
    log('E2E OK — 任务返回：', res.text);
    finish(0);
  }
  log('E2E FAIL');
  finish(1);
})().catch((e) => {
  console.error('[FAIL]', e.message);
  finish(1);
});
