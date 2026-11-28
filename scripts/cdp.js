'use strict';
/** 用 CDP 在渲染层执行表达式：node scripts/cdp.js "document.title" */
const target = `http://127.0.0.1:${process.env.CDP_PORT || 9222}`;

async function main() {
  const list = await (await fetch(`${target}/json/list`)).json();
  const page = list.find((t) => t.type === 'page' && t.url.includes('index.html'));
  if (!page) {
    console.log(JSON.stringify(list.map((t) => ({ type: t.type, url: t.url })), null, 2));
    throw new Error('没找到页面 target');
  }
  const expr = process.argv.slice(2).join(' ') || '1+1';
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = rej;
  });
  const result = await new Promise((resolve) => {
    ws.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      if (msg.id === 1) resolve(msg);
    };
    ws.send(
      JSON.stringify({
        id: 1,
        method: 'Runtime.evaluate',
        params: { expression: expr, returnByValue: true, awaitPromise: true, includeCommandLineAPI: true },
      }),
    );
  });
  ws.close();
  const r = result.result;
  if (r?.exceptionDetails) console.log('EXCEPTION', JSON.stringify(r.exceptionDetails, null, 2));
  console.log(JSON.stringify(r?.result?.value ?? r?.result, null, 2));
}

main().catch((e) => {
  console.error('ERR', e.message);
  process.exit(1);
});
