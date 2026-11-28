'use strict';
/**
 * 脱离 Electron 的装配自测：
 *   node scripts/test-install.js            # 用已有 zip（.data/tmp/chrome-win64-*.zip）
 *   node scripts/test-install.js --download # 先下载再装配
 */
const fs = require('node:fs');
const path = require('node:path');
const { ensureDirs, paths } = require('../src/paths');
const { download } = require('../src/downloader');
const installer = require('../src/installer');
const registry = require('../src/registry.json');

const p = ensureDirs();
console.log('[paths]', p.root);

const log = (o) => {
  if (o.phase === 'download' && o.total) {
    const pct = ((o.received / o.total) * 100).toFixed(1);
    process.stdout.write(`\r[download] ${pct}%  ${(o.received / 1048576).toFixed(1)}MB`);
  } else {
    console.log(`\n[${o.phase}] ${o.message || ''}`);
  }
};

(async () => {
  const dest = path.join(p.tmp, `chrome-win64-${registry.browser.version}.zip`);
  if (!fs.existsSync(dest) || fs.statSync(dest).size < 100 * 1024 * 1024) {
    console.log('[download] start ->', dest);
    const r = await download(registry.browser.urls, dest, log);
    console.log('\n[download] done', (r.bytes / 1048576).toFixed(1), 'MB from', r.url);
  } else {
    console.log('[download] 已有完整包，跳过');
  }

  const t0 = Date.now();
  const { record, smoke } = await installer.installBrowserFromZip(dest, registry.browser, log);
  console.log('\n[ok] version =', record.version);
  console.log('[ok] exe     =', record.exe);
  console.log('[ok] sha256  =', record.sha256);
  console.log('[ok] smoke   =', smoke.bytes, 'bytes png');
  console.log('[ok] elapsed =', ((Date.now() - t0) / 1000).toFixed(1), 's');
})().catch((e) => {
  console.error('\n[fail]', e.code || '', e.message, e.detail || '');
  process.exit(1);
});
