'use strict';
/**
 * AgentHost —— 主进程里的智能体宿主。
 *
 * 负责：拉起 agent 子进程（python + adapter.py）、按行收发 JSON-RPC、
 * 把 adapter 推上来的事件转发给渲染进程、进程死了自动重启。
 */
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');

class AgentHost extends EventEmitter {
  /**
   * @param {{agentDir:string, chromeExe:string, profileDir:string, logDir:string, width?:number, height?:number}} opts
   */
  constructor(opts) {
    super();
    this.agentDir = opts.agentDir;
    this.chromeExe = opts.chromeExe;
    this.profileDir = opts.profileDir;
    this.logDir = opts.logDir;
    this.width = opts.width || 1280;
    this.height = opts.height || 860;
    this.child = null;
    this.buf = '';
    this.seq = 0;
    this.pending = new Map();
    this.status = 'stopped'; // stopped | starting | ready | broken
    this.info = null;
    this.restarts = 0;
    this.logStream = null;
    this.booted = false; // 浏览器是否已经起来
    this.taskRunning = false;
    this.stderrTail = [];
  }

  /* ---------- 生命周期 ---------- */

  pythonPath() {
    return path.join(this.agentDir, 'python', 'python.exe');
  }

  adapterPath() {
    return path.join(this.agentDir, 'adapter.py');
  }

  available() {
    return fs.existsSync(this.pythonPath()) && fs.existsSync(this.adapterPath());
  }

  async start({ timeout = 30000 } = {}) {
    if (this.status === 'ready') return this.info;
    if (!this.available()) {
      this.status = 'broken';
      throw new Error(`引擎包不完整：${this.agentDir}`);
    }
    this.status = 'starting';
    let logReady;
    const readyPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('引擎启动超时（30s）')), timeout);
      logReady = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    this.once('ready', logReady);

    try {
      fs.mkdirSync(this.logDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      this.logStream = fs.createWriteStream(path.join(this.logDir, `agent-${stamp}.log`), { flags: 'a' });
    } catch {
      this.logStream = null;
    }

    const child = spawn(this.pythonPath(), [this.adapterPath()], {
      cwd: this.agentDir,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
    });
    this.child = child;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => this._onStdout(c));
    child.stderr.on('data', (c) => this._onStderr(c));
    child.on('exit', (code, sig) => this._onExit(code, sig));
    child.on('error', (e) => this._emit({ event: 'log', data: { level: 'error', text: `spawn 失败：${e.message}` } }));

    // 等 ready 事件（监听器在 spawn 之前就挂好了，避免竞态）
    await readyPromise;
    this.off('ready', logReady);

    const info = await this.call('ping', {}, 10000);
    this.info = info;
    this.status = 'ready';
    this._emit({ event: 'status', data: { status: 'ready', info } });
    return info;
  }

  async stop() {
    if (!this.child) return;
    try {
      this.child.stdin.end();
    } catch {}
    const child = this.child;
    this.child = null;
    await new Promise((resolve) => {
      const t = setTimeout(() => {
        try {
          child.kill();
        } catch {}
        resolve();
      }, 2500);
      child.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
    });
    this.status = 'stopped';
    this.booted = false;
    if (this.logStream) this.logStream.end();
  }

  _onExit(code, sig) {
    const wasReady = this.status === 'ready';
    this.status = 'broken';
    this.booted = false;
    this.taskRunning = false;
    for (const [, p] of this.pending) p.reject(new Error(`引擎进程退出（${code ?? sig}）`));
    this.pending.clear();
    this._emit({
      event: 'status',
      data: { status: 'broken', code, stderr: this.stderrTail.slice(-12).join('\n') },
    });
    if (!wasReady || this.restarts >= 2) return;
    this.restarts += 1;
    setTimeout(() => {
      this.start().catch((e) => this._emit({ event: 'log', data: { level: 'error', text: `重启失败：${e.message}` } }));
    }, 800);
  }

  /* ---------- 协议 ---------- */

  _onStdout(chunk) {
    this.buf += chunk;
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        this._emit({ event: 'log', data: { level: 'debug', text: line.slice(0, 500) } });
        continue;
      }
      if (msg.event) {
        if (msg.event === 'ready') this.emit('ready');
        this._emit(msg);
        continue;
      }
      const p = this.pending.get(msg.id);
      if (!p) continue;
      this.pending.delete(msg.id);
      if (msg.error) {
        // 别让 payload 里的 message:undefined 把 Error 自带的文案覆盖成 undefined
        const err = new Error(msg.error.message || '引擎错误');
        for (const [k, v] of Object.entries(msg.error)) if (v !== undefined && v !== null) err[k] = v;
        if (!err.message) err.message = '引擎错误';
        p.reject(err);
      } else p.resolve(msg.result);
    }
  }

  _onStderr(chunk) {
    const text = String(chunk);
    if (this.logStream) this.logStream.write(text);
    for (const line of text.split('\n')) {
      const s = line.trim();
      if (!s) continue;
      this.stderrTail.push(s);
      if (this.stderrTail.length > 60) this.stderrTail.shift();
      this._emit({ event: 'log', data: { level: 'stderr', text: s.slice(0, 600) } });
    }
  }

  call(method, params = {}, timeout = 60000) {
    if (!this.child || this.status === 'broken' || this.status === 'stopped') {
      return Promise.reject(new Error('引擎未运行'));
    }
    const id = ++this.seq;
    const child = this.child;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`${method} 超时`));
      }, timeout);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      try {
        child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e);
      }
    });
  }

  _emit(msg) {
    this.emit('event', msg);
  }

  /* ---------- 业务封装 ---------- */

  async ensureBrowser() {
    if (this.booted) {
      const p = await this.call('ping', {}, 8000);
      if (p && p.chromeAlive) return p;
    }
    const r = await this.call(
      'browser.start',
      {
        executablePath: this.chromeExe,
        userDataDir: this.profileDir,
        width: this.width,
        height: this.height,
        // 必须由 adapter 自己拉起 Chrome：窗口摆放要按 pid 找主窗口，浏览器被别人拉起时拿不到 pid。
        // browser-use 用 cdp_url 附加即可（它的 daemon 那条链路已经在 adapter 里修好了）。
        // LIANZHOU_AGENT_LAUNCHES=1 时才让 browser-use 自己起浏览器（仅用于排查）。
        attachAgent: process.env.LIANZHOU_AGENT_LAUNCHES === '1',
      },
      180000
    );
    this.booted = true;
    return r;
  }

  async goto(url) {
    await this.ensureBrowser();
    return this.call('browser.goto', { url }, 30000);
  }

  async takeover(on) {
    await this.ensureBrowser();
    return this.call(on ? 'browser.show' : 'browser.hide', { width: this.width, height: this.height }, 15000);
  }

  /* 让浏览器视口跟面板一样大，投屏帧就不会出现黑边 */
  async resize(width, height, dpr) {
    await this.ensureBrowser();
    return this.call(
      'browser.resize',
      { width: Math.round(width), height: Math.round(height), dpr: Number(dpr) || 1 },
      20000,
    );
  }

  async task({ text, model, maxSteps }) {
    await this.ensureBrowser();
    this.taskRunning = true;
    try {
      return await this.call('task.run', { task: text, model, maxSteps }, 1800000);
    } finally {
      this.taskRunning = false;
    }
  }

  async cancel() {
    return this.call('task.cancel', {}, 20000);
  }
}

module.exports = { AgentHost };
