'use strict';
const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const http = require('node:http');
const { URL } = require('node:url');

function fail(code, message, detail) {
  const e = new Error(message);
  e.code = code;
  e.detail = detail;
  return e;
}

/**
 * 依次尝试 urls，下载到 destFile。支持重定向与进度回调。
 * @returns {Promise<{url:string, bytes:number}>}
 */
async function download(urls, destFile, onProgress = () => {}) {
  fs.mkdirSync(path.dirname(destFile), { recursive: true });
  const errors = [];
  for (const url of urls) {
    try {
      onProgress({ phase: 'connect', url, received: 0, total: 0 });
      const bytes = await downloadOne(url, destFile, onProgress);
      return { url, bytes };
    } catch (e) {
      errors.push(`${url} → ${e.message}`);
    }
  }
  throw fail('E010', '所有下载地址都失败了', errors.join('\n'));
}

function downloadOne(url, destFile, onProgress, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 5) return reject(new Error('重定向次数过多'));
    const u = new URL(url);
    const mod = u.protocol === 'http:' ? http : https;
    const req = mod.get(
      u,
      {
        headers: {
          'User-Agent': 'Mozilla/5.0 LianZhou/0.1 (Chrome-for-Testing installer)',
          Accept: '*/*',
        },
        timeout: 30000,
      },
      (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
          res.resume();
          const next = new URL(res.headers.location, u).toString();
          return downloadOne(next, destFile, onProgress, redirects + 1).then(resolve, reject);
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`HTTP ${res.statusCode}`));
        }
        const total = Number(res.headers['content-length'] || 0);
        let received = 0;
        let lastTick = 0;
        const out = fs.createWriteStream(destFile);
        res.on('data', (chunk) => {
          received += chunk.length;
          const now = Date.now();
          if (now - lastTick > 120) {
            lastTick = now;
            onProgress({ phase: 'download', url, received, total });
          }
        });
        res.on('aborted', () => reject(new Error('连接中断')));
        res.pipe(out);
        out.on('finish', () => {
          onProgress({ phase: 'download', url, received, total: total || received });
          resolve(received);
        });
        out.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new Error('连接超时')));
    req.on('error', (e) => reject(e));
  });
}

module.exports = { download, fail };
