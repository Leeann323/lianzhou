'use strict';
/** 截渲染进程的图（不含系统窗口边框）：node scripts/cdp-shot.js out.png */
const fs = require('node:fs');
const path = require('node:path');

const target = 'http://127.0.0.1:9222';

async function main() {
  const out = process.argv[2] || 'shot-live.png';
  const list = await (await fetch(`${target}/json/list`)).json();
  const page = list.find((t) => t.type === 'page' && t.url.includes('index.html'));
  if (!page) throw new Error('没找到页面 target');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = rej;
  });
  const msg = await new Promise((resolve) => {
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.id === 7) resolve(m);
    };
    ws.send(JSON.stringify({ id: 7, method: 'Page.captureScreenshot', params: { format: 'png' } }));
  });
  ws.close();
  const data = msg.result?.data;
  if (!data) throw new Error('截图失败 ' + JSON.stringify(msg).slice(0, 300));
  fs.writeFileSync(path.resolve(out), Buffer.from(data, 'base64'));
  console.log('saved', out, fs.statSync(out).size, 'bytes');
}

main().catch((e) => {
  console.error('ERR', e.message);
  process.exit(1);
});
