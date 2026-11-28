'use strict';
/* 开发自检：读 Chrome 的 CDP 端口，打印窗口/视口真实尺寸
 * 用法：node scripts/cdp-chrome.js [port]
 */
const fs = require('node:fs');
const path = require('node:path');

const portFile = path.join(__dirname, '..', '.data', 'runtime', 'chrome-profile', 'DevToolsActivePort');
const port = process.argv[2] || fs.readFileSync(portFile, 'utf8').split(/\r?\n/)[0].trim();

async function main() {
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const page = list.find((t) => t.type === 'page');
  if (!page) throw new Error('no page target: ' + JSON.stringify(list));
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = rej;
  });
  let id = 0;
  const call = (method, params = {}) =>
    new Promise((resolve) => {
      const rid = ++id;
      const onmsg = (e) => {
        const m = JSON.parse(e.data);
        if (m.id === rid) {
          ws.removeEventListener('message', onmsg);
          resolve(m.result ?? m.error);
        }
      };
      ws.addEventListener('message', onmsg);
      ws.send(JSON.stringify({ id: rid, method, params }));
    });
  const metrics = await call('Page.getLayoutMetrics');
  const win = await call('Browser.getWindowForTarget', { targetId: page.id });
  const info = {
    url: page.url,
    viewportCss: metrics?.cssLayoutViewport,
    viewportVisual: metrics?.cssVisualViewport,
    devicePixelRatio: (await call('Runtime.evaluate', { expression: 'window.devicePixelRatio', returnByValue: true }))?.result?.value,
    innerWidth: (await call('Runtime.evaluate', { expression: 'innerWidth+"x"+innerHeight', returnByValue: true }))?.result?.value,
    windowBounds: win?.bounds,
  };
  console.log(JSON.stringify(info, null, 2));
  ws.close();
}

main().catch((e) => {
  console.error('ERR', e.message);
  process.exit(1);
});
