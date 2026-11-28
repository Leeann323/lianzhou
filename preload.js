'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('lz', {
  // 窗口
  min: () => ipcRenderer.invoke('win:min'),
  max: () => ipcRenderer.invoke('win:max'),
  close: () => ipcRenderer.invoke('win:close'),

  // 信息
  info: () => ipcRenderer.invoke('app:info'),
  setup: () => ipcRenderer.invoke('setup:get'),
  reset: () => ipcRenderer.invoke('setup:reset'),

  // 装配
  pickFile: (kind) => ipcRenderer.invoke('setup:pick-file', { kind }),
  pickDir: () => ipcRenderer.invoke('setup:pick-dir'),
  installBrowser: (filePath) => ipcRenderer.invoke('setup:install-browser', { filePath }),
  downloadBrowser: () => ipcRenderer.invoke('setup:download-browser'),
  installAgent: (filePath) => ipcRenderer.invoke('setup:install-agent', { filePath }),

  // 模型
  saveModel: (m) => ipcRenderer.invoke('setup:save-model', m),
  testModel: (m) => ipcRenderer.invoke('model:test', m),
  finish: () => ipcRenderer.invoke('setup:finish'),

  // 内核
  smoke: () => ipcRenderer.invoke('browser:smoke'),

  // 智能体
  agent: {
    status: () => ipcRenderer.invoke('agent:status'),
    bundled: () => ipcRenderer.invoke('agent:bundled'),
    boot: () => ipcRenderer.invoke('agent:boot'),
    goto: (url) => ipcRenderer.invoke('agent:goto', { url }),
    takeover: (on) => ipcRenderer.invoke('agent:takeover', { on }),
    resize: (width, height, dpr) => ipcRenderer.invoke('agent:resize', { width, height, dpr }),
    embed: (rect) => ipcRenderer.invoke('agent:embed', rect),
    place: (rect) => ipcRenderer.invoke('agent:place', rect),
    popout: (rect) => ipcRenderer.invoke('agent:popout', rect),
    task: (text, mode) => ipcRenderer.invoke('agent:task', { text, mode }),
    cancel: () => ipcRenderer.invoke('agent:cancel'),
    onFrame: (cb) => {
      const h = (_e, d) => cb(d);
      ipcRenderer.on('agent:frame', h);
      return () => ipcRenderer.removeListener('agent:frame', h);
    },
    onEvent: (cb) => {
      const h = (_e, d) => cb(d);
      ipcRenderer.on('agent:event', h);
      return () => ipcRenderer.removeListener('agent:event', h);
    },
    onBundled: (cb) => {
      const h = (_e, d) => cb(d);
      ipcRenderer.on('bundled:state', h);
      return () => ipcRenderer.removeListener('bundled:state', h);
    },
    onReplace: (cb) => {
      const h = () => cb();
      ipcRenderer.on('agent:replace', h);
      return () => ipcRenderer.removeListener('agent:replace', h);
    },
  },

  // 其他
  openExternal: (url) => ipcRenderer.invoke('sheet:open-external', { url }),
  reveal: (p) => ipcRenderer.invoke('sheet:reveal', { p }),
  exportDiag: () => ipcRenderer.invoke('diag:export'),

  // 事件
  onProgress: (cb) => {
    const h = (_e, p) => cb(p);
    ipcRenderer.on('install:progress', h);
    return () => ipcRenderer.removeListener('install:progress', h);
  },

  // 拖拽取路径（Electron 32+ 必须用 webUtils）
  pathForFile: (file) => {
    try { return webUtils.getPathForFile(file); } catch { return ''; }
  },
});
