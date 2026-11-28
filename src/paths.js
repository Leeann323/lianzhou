'use strict';
const path = require('node:path');
const fs = require('node:fs');

/** 便携运行目录：PORTABLE_EXECUTABLE_DIR（electron-builder portable）优先 */
function rootDir() {
  if (process.env.PORTABLE_EXECUTABLE_DIR) {
    // 便携版：数据放在 exe 同级的 data\（不可写时回退用户目录）
    const portableData = path.join(process.env.PORTABLE_EXECUTABLE_DIR, 'data');
    try {
      fs.mkdirSync(portableData, { recursive: true });
      fs.accessSync(portableData, fs.constants.W_OK);
      return portableData;
    } catch {
      return path.join(require('node:os').homedir(), 'LianZhou', 'data');
    }
  }
  if (process.env.LIANZHOU_DATA_DIR) return process.env.LIANZHOU_DATA_DIR;

  let electronApp = null;
  try {
    // 在 Electron 主进程里是可用的对象；在纯 node 下 require('electron') 返回路径字符串
    const e = require('electron');
    if (e && typeof e === 'object' && e.app && typeof e.app.getPath === 'function') electronApp = e.app;
  } catch {
    /* ignore */
  }
  // 打包态：用户数据目录；开发态：项目内 .data（便于调试与清理）
  if (electronApp && electronApp.isPackaged) return electronApp.getPath('userData');
  return path.join(__dirname, '..', '.data');
}

function paths() {
  const root = rootDir();
  return {
    root,
    runtime: path.join(root, 'runtime'),
    chromeRoot: path.join(root, 'runtime', 'chrome'),
    agentRoot: path.join(root, 'runtime', 'agents'),
    sessions: path.join(root, 'sessions'),
    tmp: path.join(root, 'tmp'),
    settings: path.join(root, 'settings.json'),
    setup: path.join(root, 'setup.json'),
    logs: path.join(root, 'logs'),
  };
}

function ensureDirs() {
  const p = paths();
  for (const d of [p.root, p.runtime, p.chromeRoot, p.agentRoot, p.sessions, p.tmp, p.logs]) {
    fs.mkdirSync(d, { recursive: true });
  }
  return p;
}

module.exports = { paths, ensureDirs, rootDir };
