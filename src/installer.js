'use strict';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { paths } = require('./paths');
const { fail } = require('./downloader');

const TAR = 'C:\\Windows\\System32\\tar.exe';

/** 自检页：既是冒烟测试，也是主界面上的“内核截图” */
const SELFTEST_PAGE =
  'data:text/html,' +
  encodeURIComponent(
    '<!doctype html><meta charset="utf-8">' +
      '<body style="margin:0;height:100vh;display:grid;place-items:center;background:#101117;' +
      "color:#f2afc8;font:600 26px 'Microsoft YaHei','Segoe UI',sans-serif\">" +
      '莲舟 · 内核自检通过</body>',
  );

/* ---------- 基础工具 ---------- */

function extractZip(zipPath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  if (!fs.existsSync(TAR)) {
    // 兜底：PowerShell Expand-Archive（慢，但不依赖额外组件）
    return run('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`,
    ], 600000);
  }
  return run(TAR, ['-xf', zipPath, '-C', destDir], 600000);
}

function run(cmd, args, timeout = 120000) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { windowsHide: true });
    let err = '';
    const t = setTimeout(() => {
      try { p.kill(); } catch {}
      reject(new Error(`${path.basename(cmd)} 超时`));
    }, timeout);
    p.stderr.on('data', (d) => (err += d));
    p.on('error', (e) => { clearTimeout(t); reject(e); });
    p.on('exit', (code) => {
      clearTimeout(t);
      if (code === 0) resolve(true);
      else reject(new Error(`${path.basename(cmd)} 退出码 ${code}: ${err.slice(0, 300)}`));
    });
  });
}

/** 递归查找指定文件名（限制深度） */
function findFile(root, name, depth = 4) {
  const hits = [];
  const walk = (dir, d) => {
    if (d < 0) return;
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const full = path.join(dir, e.name);
      if (e.isFile() && e.name.toLowerCase() === name.toLowerCase()) hits.push(full);
      else if (e.isDirectory()) walk(full, d - 1);
    }
  };
  walk(root, depth);
  return hits;
}

/** PE 头判断架构：'x64' | 'x86' | 'arm64' | null */
function peArch(exePath) {
  try {
    const fd = fs.openSync(exePath, 'r');
    const buf = Buffer.alloc(0x200);
    fs.readSync(fd, buf, 0, 0x200, 0);
    fs.closeSync(fd);
    if (buf.readUInt16LE(0) !== 0x5a4d) return null; // MZ
    const off = buf.readUInt32LE(0x3c);
    if (buf.toString('ascii', off, off + 2) !== 'PE') return null;
    const machine = buf.readUInt16LE(off + 4);
    if (machine === 0x8664) return 'x64';
    if (machine === 0x14c) return 'x86';
    if (machine === 0xaa64) return 'arm64';
    return 'unknown';
  } catch {
    return null;
  }
}

function readVersion(exePath) {
  return new Promise((resolve) => {
    const ps = spawn('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      `(Get-Item -LiteralPath '${exePath.replace(/'/g, "''")}').VersionInfo.ProductVersion`,
    ], { windowsHide: true });
    let out = '';
    ps.stdout.on('data', (d) => (out += d));
    ps.on('error', () => resolve(''));
    ps.on('exit', () => resolve(out.trim()));
  });
}

function sha256(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const s = fs.createReadStream(file);
    s.on('data', (d) => h.update(d));
    s.on('end', () => resolve(h.digest('hex')));
    s.on('error', reject);
  });
}

/* ---------- 冒烟测试 ---------- */

async function smokeTest(exePath, { timeoutMs = 25000 } = {}) {
  const dir = fs.mkdtempSync(path.join(paths().tmp, 'smoke-'));
  const shot = path.join(dir, 'smoke.png');
  const profile = path.join(dir, 'profile');
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-background-networking',
    `--user-data-dir=${profile}`,
    `--screenshot=${shot}`,
    '--window-size=900,600',
    SELFTEST_PAGE,
  ];
  try {
    await new Promise((resolve, reject) => {
      const p = spawn(exePath, args, { windowsHide: true, detached: false });
      const t = setTimeout(() => {
        try { spawn('taskkill', ['/PID', String(p.pid), '/T', '/F'], { windowsHide: true }); } catch {}
        reject(fail('E105', '浏览器冒烟测试超时（25s）'));
      }, timeoutMs);
      p.on('error', (e) => { clearTimeout(t); reject(fail('E105', `无法启动浏览器：${e.message}`)); });
      p.on('exit', () => { clearTimeout(t); resolve(); });
    });
    const size = fs.existsSync(shot) ? fs.statSync(shot).size : 0;
    if (size < 2000) throw fail('E105', '冒烟测试没有产出截图', `screenshot=${size}B`);
    const buf = fs.readFileSync(shot);
    return { ok: true, screenshot: `data:image/png;base64,${buf.toString('base64')}`, bytes: size };
  } finally {
    setTimeout(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }, 300);
  }
}

/* ---------- 安装：浏览器 ---------- */

async function installBrowserFromZip(zipPath, registry, onProgress = () => {}) {
  const expectedVersion = registry?.version;
  const work = fs.mkdtempSync(path.join(paths().tmp, 'cft-'));
  try {
    onProgress({ phase: 'verify-zip', message: '检查安装包' });
    const st = fs.statSync(zipPath);
    if (st.size < 20 * 1024 * 1024) throw fail('E101', '这不是完整的 Chrome for Testing 包（体积过小）');

    onProgress({ phase: 'extract', message: '解压中（约 205MB，需要一会儿）' });
    await extractZip(zipPath, work);

    onProgress({ phase: 'locate', message: '查找 chrome.exe' });
    const hits = findFile(work, 'chrome.exe');
    if (hits.length === 0) throw fail('E101', '包里没有找到 chrome.exe');
    if (hits.length > 1) {
      // 取最浅的一层，通常 chrome-win64/chrome.exe
      hits.sort((a, b) => a.split(path.sep).length - b.split(path.sep).length);
    }
    const exe = hits[0];

    onProgress({ phase: 'arch', message: '校验架构' });
    const arch = peArch(exe);
    if (arch === 'x86') throw fail('E102', '这是 32 位版本，莲舟只支持 64 位');
    if (arch !== 'x64') throw fail('E102', `无法识别的可执行文件架构（${arch || '非 PE'}）`);

    onProgress({ phase: 'version', message: '读取版本' });
    const version = await readVersion(exe);
    if (expectedVersion && version && !version.startsWith(expectedVersion.split('.').slice(0, 2).join('.'))) {
      throw fail('E104', `版本不匹配：期望 ${expectedVersion}，实际 ${version}`);
    }

    onProgress({ phase: 'hash', message: '计算校验值' });
    const digest = await sha256(exe);

    onProgress({ phase: 'smoke', message: '冒烟测试（启动无头浏览器）' });
    const smoke = await smokeTest(exe);

    onProgress({ phase: 'place', message: '安装到运行目录' });
    const finalDir = path.join(paths().chromeRoot, version || expectedVersion || 'unknown');
    fs.rmSync(finalDir, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(finalDir), { recursive: true });
    // 把 exe 所在的整个顶层目录搬过去
    const srcRoot = path.dirname(exe);
    fs.cpSync(srcRoot, finalDir, { recursive: true });
    const finalExe = path.join(finalDir, path.relative(srcRoot, exe));

    const rec = {
      id: registry?.id || 'cft',
      name: registry?.name || 'Chrome for Testing',
      version: version || expectedVersion,
      exe: finalExe,
      sha256: digest,
      installedAt: new Date().toISOString(),
    };
    return { record: rec, smoke };
  } finally {
    try { fs.rmSync(work, { recursive: true, force: true }); } catch {}
  }
}

/** 用户直接拖了解压后的文件夹进来 */
async function installBrowserFromDir(dirPath, registry, onProgress = () => {}) {
  const hits = findFile(dirPath, 'chrome.exe');
  if (!hits.length) throw fail('E101', '这个文件夹里没有 chrome.exe');
  hits.sort((a, b) => a.split(path.sep).length - b.split(path.sep).length);
  const exe = hits[0];
  const arch = peArch(exe);
  if (arch === 'x86') throw fail('E102', '这是 32 位版本，莲舟只支持 64 位');
  if (arch !== 'x64') throw fail('E102', `无法识别的可执行文件架构（${arch || '非 PE'}）`);
  onProgress({ phase: 'version', message: '读取版本' });
  const version = await readVersion(exe);
  onProgress({ phase: 'smoke', message: '冒烟测试（启动无头浏览器）' });
  const smoke = await smokeTest(exe);
  const finalDir = path.join(paths().chromeRoot, version || 'unknown');
  fs.rmSync(finalDir, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(finalDir), { recursive: true });
  fs.cpSync(path.dirname(exe), finalDir, { recursive: true });
  const rec = {
    id: registry?.id || 'cft',
    name: registry?.name || 'Chrome for Testing',
    version: version || 'unknown',
    exe: path.join(finalDir, path.basename(exe)),
    installedAt: new Date().toISOString(),
  };
  return { record: rec, smoke };
}

/* ---------- 安装：引擎 ---------- */

async function installAgentFromZip(zipPath, onProgress = () => {}) {
  const work = fs.mkdtempSync(path.join(paths().tmp, 'agent-'));
  try {
    onProgress({ phase: 'extract', message: '解压引擎包' });
    await extractZip(zipPath, work);
    const manifests = findFile(work, 'manifest.json');
    if (!manifests.length) throw fail('E201', '引擎包里缺少 manifest.json');
    manifests.sort((a, b) => a.split(path.sep).length - b.split(path.sep).length);
    let manifest;
    try { manifest = JSON.parse(fs.readFileSync(manifests[0], 'utf8')); }
    catch { throw fail('E201', 'manifest.json 不是合法 JSON'); }
    if (manifest.kind !== 'agent') throw fail('E201', 'manifest.kind 必须是 agent');
    if (!manifest.id) throw fail('E201', 'manifest 缺少 id');

    const srcRoot = path.dirname(manifests[0]);
    const finalDir = path.join(paths().agentRoot, `${manifest.id}-${manifest.version || '0'}`);
    fs.rmSync(finalDir, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(finalDir), { recursive: true });
    // 用异步复制：9000+ 个文件，同步复制会把主进程（和整个窗口）卡死
    await fsp.cp(srcRoot, finalDir, { recursive: true, force: true });

    onProgress({ phase: 'probe', message: '检查运行时' });
    const probe = await probeAgent(manifest, finalDir);
    if (!probe.ok) throw fail('E202', probe.message, probe.detail);

    const rec = {
      id: manifest.id,
      name: manifest.name || manifest.id,
      version: manifest.version || '0',
      dir: finalDir,
      manifest,
      installedAt: new Date().toISOString(),
    };
    return { record: rec, probe };
  } finally {
    try { fs.rmSync(work, { recursive: true, force: true }); } catch {}
  }
}

async function probeAgent(manifest, dir) {
  const probe = manifest.probe;
  if (!probe) return { ok: false, message: '引擎包缺少自检声明（manifest.probe）' };
  const exe = path.join(dir, probe.command);
  if (!fs.existsSync(exe)) return { ok: false, message: `自检失败：找不到 ${probe.command}` };
  try {
    const out = await runCapture(exe, probe.args || [], probe.timeout || 60000, dir);
    let info = null;
    try {
      const line = out.stdout.split(/\r?\n/).filter((l) => l.trim().startsWith('{')).pop();
      if (line) info = JSON.parse(line);
    } catch {}
    if (!info) return { ok: false, message: '自检失败：没有拿到 JSON 结果', detail: out.stdout || out.stderr };
    if (!info.ok) return { ok: false, message: `自检失败：${info.error || '未知原因'}`, detail: info };
    return { ok: true, message: `自检通过（browser-use ${info.browserUse || '?'} / Python ${info.python || '?'}）`, info };
  } catch (e) {
    return { ok: false, message: '自检失败', detail: e.message };
  }
}

function runCapture(cmd, args, timeout, cwd) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { windowsHide: true, cwd });
    let stdout = '';
    let stderr = '';
    const t = setTimeout(() => {
      try { p.kill(); } catch {}
      reject(new Error(`${path.basename(cmd)} 超时`));
    }, timeout);
    p.stdout.on('data', (d) => (stdout += d));
    p.stderr.on('data', (d) => (stderr += d));
    p.on('error', (e) => { clearTimeout(t); reject(e); });
    p.on('exit', (code) => {
      clearTimeout(t);
      resolve({ code, stdout, stderr });
    });
  });
}

module.exports = {
  installBrowserFromZip,
  installBrowserFromDir,
  installAgentFromZip,
  probeAgent,
  smokeTest,
  peArch,
  readVersion,
  sha256,
  findFile,
};
