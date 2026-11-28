'use strict';
/* 本地假 OpenAI 兼容服务：只为了让 task.run 走到「模型回答 → 任务完成」这一步，
 * 不需要真实 API Key。用法：node build/fake-llm.js [port]
 */
const http = require('node:http');

const port = Number(process.argv[2] || 18777);
const started = Date.now();

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => {
    body += c;
  });
  req.on('end', () => {
    console.log(`[fake-llm] ${req.method} ${req.url} ${body.length}B`);
    if (!req.url.includes('/chat/completions')) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'not found' } }));
      return;
    }
    const payload = {
      id: 'chatcmpl-fake',
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: 'fake-model',
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: 'Example Domain' },
          finish_reason: 'stop',
        },
      ],
      usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 },
    };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  });
});

server.listen(port, '127.0.0.1', () => {
  console.log(`[fake-llm] listening on 127.0.0.1:${port} (pid ${process.pid}, ${Date.now() - started}ms)`);
});
