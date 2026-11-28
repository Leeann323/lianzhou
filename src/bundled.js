'use strict';

/**
 * 内置引擎（browser-use 离线包）
 *
 * 打包时 dist-agent/*.zip 会被复制到 resources/agent/agent.zip —— 单文件 exe，
 * 但 9000+ 个小文件不会拖慢每次启动（portable 每次运行都要解到 %TEMP%）。
 * 首次启动时把 zip 展开到数据目录，装完写 setup.agent，向导第 2 步直接显示“已内置”。
 */

const fs = require('node:fs');
const path = require('node:path');

function isAgentDir(dir) {
  if (!dir) return false;
  return fs.existsSync(path.join(dir, 'adapter.py')) && fs.existsSync(path.join(dir, 'python', 'python.exe'));
}

function readManifest(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  } catch {
    return null;
  }
}

function payloadDirs() {
  const list = [];
  if (process.resourcesPath) list.push(path.join(process.resourcesPath, 'agent'));
  list.push(path.join(__dirname, '..', 'dist-agent'));
  return list;
}

/** 内置引擎包 zip 的路径（找不到返回 null） */
function payloadZip() {
  for (const dir of payloadDirs()) {
    let names = [];
    try {
      names = fs.readdirSync(dir).filter((n) => /\.zip$/i.test(n));
    } catch {
      continue;
    }
    if (!names.length) continue;
    // 多个包时优先 browser-use 的
    names.sort((a, b) => (a.startsWith('browser-use') ? -1 : b.startsWith('browser-use') ? 1 : a.localeCompare(b)));
    return path.join(dir, names[0]);
  }
  return null;
}

/** 在 agentRoot 里找已经展开过的引擎（setup.json 丢了也能救回来） */
function scanInstalledAgent(agentRoot) {
  let names = [];
  try {
    names = fs.readdirSync(agentRoot, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return null;
  }
  const hits = [];
  for (const n of names) {
    const dir = path.join(agentRoot, n);
    if (isAgentDir(dir)) hits.push({ dir, mtime: fs.statSync(path.join(dir, 'adapter.py')).mtimeMs });
  }
  if (!hits.length) return null;
  hits.sort((a, b) => b.mtime - a.mtime);
  const dir = hits[0].dir;
  const manifest = readManifest(dir) || {};
  return {
    id: manifest.id || 'browser-use',
    name: manifest.name || 'browser-use',
    version: manifest.version || '0',
    dir,
    manifest,
    builtin: true,
    installedAt: new Date(fs.statSync(path.join(dir, 'adapter.py')).mtime).toISOString(),
  };
}

module.exports = { isAgentDir, readManifest, payloadZip, scanInstalledAgent };
