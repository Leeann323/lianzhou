'use strict';
/* task.run 联调：不接真实大模型，用「必然失败的 Base URL」验证
 *   启动 Chrome → 连 CDP → 起 browser-use Agent → 走到 LLM 调用
 * 只要能快速报出 LLM 连接错误，就说明 daemon / Browser / Agent 这条链是通的。
 *
 * 用法：node scripts/test-task.js
 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const pkg = path.join(root, 'build', 'agent', 'pkg');
const py = path.join(pkg, 'python', 'python.exe');
const adapter = path.join(pkg, 'adapter.py');
const chrome = path.join(root, '.data', 'runtime', 'chrome', '158.0.8127.88', 'chrome.exe');
const profile = path.join(root, '.data', 'tmp', 'agent-profile-task');

const t0 = Date.now();
const stamp = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;
const log = (...a) => console.log(`[${stamp()}]`, ...a);

for (const f of [py, adapter, chrome]) {
  if (!fs.existsSync(f)) {
    console.error('[fail] 缺少', f);
    process.exit(1);
  }
}
fs.mkdirSync(profile, { recursive: true });

const child = spawn(py, [adapter], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
let buf = '';
const pending = new Map();
let seq = 0;
const events = [];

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
      const { resolve } = pending.get(msg.id);
      pending.delete(msg.id);
      resolve(msg);
    } else if (msg.event) {
      if (msg.event === 'step' || msg.event === 'status') log('event', msg.event, JSON.stringify(msg.data).slice(0, 160));
      else events.push(msg.event);
    }
  }
});

child.stderr.setEncoding('utf8');
child.stderr.on('data', (d) => process.stdout.write(`[stderr] ${d}`));

function call(method, params = {}, timeoutMs = 240000) {
  return new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`${method} 超时 ${timeoutMs}ms`));
    }, timeoutMs);
    pending.set(id, {
      resolve: (m) => {
        clearTimeout(timer);
        resolve(m);
      },
    });
    child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
  });
}

(async () => {
  const ping = await call('ping', {}, 60000);
  log('ping', JSON.stringify(ping.result));

  const boot = await call('browser.start', {
    executablePath: chrome,
    userDataDir: profile,
    width: 1100,
    height: 800,
    attachAgent: false,
  });
  log('browser.start', JSON.stringify({ ok: boot.result.ok, port: boot.result.port, agentAttached: boot.result.agentAttached }));
  try {
    fs.writeFileSync(path.join(root, '.data', 'tmp', 'task-port.json'), JSON.stringify(boot.result, null, 2));
  } catch {}

  await call('browser.goto', { url: 'https://example.com' }, 90000);
  log('browser.goto ok');

  // 先把 Chrome 窗口提到最前：被别的窗口盖住时，Chrome 的 DevTools 会因为
  // captureScreenshot/合成器停摆而卡住新连接（daemon 就是这么挂的）
  const shown = await call('browser.show', { left: 60, top: 60, width: 1100, height: 800 }, 30000);
  log('browser.show', JSON.stringify(shown.result));

  const taskStart = Date.now();
  const res = await call(
    'task.run',
    {
      task: '在页面上找到一级标题，只回答标题文字。',
      maxSteps: 1,
      timeout: 120,
      model: { baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'sk-test-invalid', model: 'gpt-4o-mini' },
    },
    300000,
  );
  log('task.run 返回', ((Date.now() - taskStart) / 1000).toFixed(1) + 's');
  console.log(JSON.stringify(res, null, 2).slice(0, 2000));

  await call('browser.stop', {}, 60000);
  log('browser.stop ok');
  console.log('[events]', [...new Set(events)].join(','));
  child.kill();
  process.exit(0);
})().catch(async (e) => {
  console.error('[FAIL]', e.message);
  try {
    child.kill();
  } catch {}
  process.exit(1);
});
