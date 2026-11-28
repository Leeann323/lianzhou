'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { paths, ensureDirs } = require('../src/paths');
const { smokeTest } = require('../src/installer');

(async () => {
  const p = ensureDirs();
  const exe = path.join(p.chromeRoot, '158.0.8127.88', 'chrome.exe');
  const smoke = await smokeTest(exe);
  const out = path.join(__dirname, '..', 'shot-smoke.png');
  fs.writeFileSync(out, Buffer.from(smoke.screenshot.split(',')[1], 'base64'));
  console.log('ok', out, smoke.bytes);
})();
