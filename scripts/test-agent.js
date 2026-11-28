// 适配器联调：跑通 启动 → 画面 → 截图 → 接管 → 关闭 全链路（不调用大模型）
// 用法：node scripts/test-agent.js [pkgDir]
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const pkg = process.argv[2] ? path.resolve(process.argv[2]) : path.join(root, 'build', 'agent', 'pkg');
const py = path.join(pkg, 'python', 'python.exe');
const adapter = path.join(pkg, 'adapter.py');
const chrome = path.join(root, '.data', 'runtime', 'chrome', '158.0.8127.88', 'chrome.exe');
const profile = path.join(root, '.data', 'tmp', 'agent-profile');

const t0 = Date.now();
const stamp = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;

for (const f of [py, adapter, chrome]) {
  if (!fs.existsSync(f)) {
    console.error('[fail] 缺少', f);
    process.exit(1);
  }
}
fs.mkdirSync(profile, { recursive: true });

const child = spawn(py, [adapter], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
let buf = '';
let frames = 0;
let lastFrame = null;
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
      console.log('[raw]', line.slice(0, 200));
      continue;
    }
    if (msg.event) {
      if (msg.event === 'frame') frames += 1;
      else console.log(`[event ${stamp()}]`, msg.event, JSON.stringify(msg.data).slice(0, 200));
      if (msg.event === 'frame') lastFrame = msg.data.jpeg;
      continue;
    }
    const p = pending.get(msg.id);
    if (p) {
      pending.delete(msg.id);
      msg.error ? p.reject(msg.error) : p.resolve(msg.result);
    }
  }
});

child.stderr.setEncoding('utf8');
child.stderr.on('data', (c) => {
  const s = String(c).trim();
  if (s) console.log(`[stderr ${stamp()}]`, s.slice(0, 400));
});

function call(method, params = {}, timeoutMs = 180000) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        reject({ code: 'ETIMEOUT', message: `${method} 超时` });
      }
    }, timeoutMs);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  try {
    const info = await call('ping');
    console.log('[ok] ping', JSON.stringify(info));

    const started = await call(
      'browser.start',
      { executablePath: chrome, userDataDir: profile, startUrl: 'about:blank', width: 1280, height: 800 },
      120000
    );
    console.log('[ok] browser.start', JSON.stringify(started));

    await call('browser.goto', { url: 'https://example.com' });
    await sleep(2500);
    console.log(`[ok] screencast frames = ${frames}`);

    const shot = await call('browser.screenshot');
    const b64 = shot.dataUrl.split(',')[1];
    const out = path.join(root, 'shot-agent.png');
    fs.writeFileSync(out, Buffer.from(b64, 'base64'));
    console.log(`[ok] screenshot ${Buffer.from(b64, 'base64').length} bytes -> ${path.basename(out)}`);

    await call('browser.show', { left: 80, top: 60, width: 1280, height: 800 });
    console.log('[ok] 已接管（窗口移到屏幕内）');
    await sleep(1200);
    await call('browser.hide');
    console.log('[ok] 已收回（窗口移回屏幕外）');

    const shot2 = await call('browser.screenshot');
    console.log(`[ok] frames after = ${frames}, second shot ${shot2.dataUrl.length} chars`);
  } catch (e) {
    console.error('[fail]', JSON.stringify(e));
    process.exitCode = 1;
  } finally {
    try {
      await call('browser.stop', {}, 60000);
      console.log('[ok] browser.stop');
    } catch (e) {
      console.error('[warn] stop:', JSON.stringify(e));
    }
    child.stdin.end();
    setTimeout(() => {
      child.kill();
      process.exit(process.exitCode || 0);
    }, 1500);
  }
})();
