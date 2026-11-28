'use strict';
/* 开发自检：把内置引擎 zip 走一遍“安装 + 自检”，验证 unpack → probe 全链路。
 * 用法：node scripts/test-bundled.js
 */

const path = require('node:path');

process.env.LIANZHOU_DATA_DIR = path.join(__dirname, '..', '.data-test');

const { installAgentFromZip } = require('../src/installer');
const bundled = require('../src/bundled');
require('../src/paths').ensureDirs();

(async () => {
  const zip = bundled.payloadZip();
  console.log('[payload]', zip || '(none)');
  if (!zip) process.exit(1);
  const t = Date.now();
  const r = await installAgentFromZip(zip, (p) => console.log('  [progress]', p.phase, '-', p.message));
  console.log('[elapsed]', ((Date.now() - t) / 1000).toFixed(1), 's');
  console.log('[probe]', JSON.stringify(r.probe));
  console.log('[record]', JSON.stringify({ ...r.record, manifest: undefined }, null, 2));
  const scan = bundled.scanInstalledAgent(path.join(process.env.LIANZHOU_DATA_DIR, 'runtime', 'agents'));
  console.log('[rescan]', scan && { id: scan.id, version: scan.version, dir: scan.dir });
})().catch((e) => {
  console.error('[FAIL]', e.code || '', e.message, e.detail || '');
  process.exit(1);
});
