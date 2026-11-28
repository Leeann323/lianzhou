#!/usr/bin/env python
"""打包 browser-use 离线智能体包（browser-use-win64-<version>.zip）。

前置步骤（只需一次，联网）：
    python -m pip install --target build\\agent\\site-packages --only-binary :all: --no-compile "browser-use==1.0.9"
    python build\\fetch_python.py

然后：
    python scripts\\build-agent-package.py

产物：
    dist-agent\\browser-use-win64-1.0.9.zip
        manifest.json
        adapter.py
        python\\            CPython 3.12 embeddable（改成能读到 ..\\site-packages）
        site-packages\\    browser-use + 依赖
        bin\\agent.cmd      启动器
"""

from __future__ import annotations

import json
import os
import shutil
import sys
import time
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BUILD = os.path.join(ROOT, 'build', 'agent')
PY_ZIP = os.path.join(BUILD, 'dl', 'python-embed.zip')
SITE_SRC = os.path.join(BUILD, 'site-packages')
PKG = os.path.join(BUILD, 'pkg')
OUT_DIR = os.path.join(ROOT, 'dist-agent')

PYTHON_VERSION = '3.12.10'
AGENT_ID = 'browser-use'

SKIP_TOP = {'bin', '__pycache__'}  # pip 生成的 .exe 启动器在这个进程里没用


def log(*a: object) -> None:
    print('[pack]', *a, flush=True)


def agent_version() -> str:
    for name in os.listdir(SITE_SRC):
        if name.startswith('browser_use-') and name.endswith('.dist-info'):
            meta = os.path.join(SITE_SRC, name, 'METADATA')
            if os.path.isfile(meta):
                with open(meta, 'r', encoding='utf-8', errors='replace') as f:
                    for line in f:
                        if line.startswith('Version:'):
                            return line.split(':', 1)[1].strip()
            return name[len('browser_use-') : -len('.dist-info')].split('.dist')[0]
    raise SystemExit('site-packages 里没有 browser_use 的 dist-info，先跑 pip install')


def reset() -> None:
    if os.path.isdir(PKG):
        shutil.rmtree(PKG)
    os.makedirs(PKG)


def unpack_python() -> None:
    target = os.path.join(PKG, 'python')
    log('解压 CPython', PYTHON_VERSION, '嵌入版')
    with zipfile.ZipFile(PY_ZIP) as z:
        z.extractall(target)
    pth = os.path.join(target, 'python312._pth')
    if not os.path.isfile(pth):
        raise SystemExit('找不到 python312._pth，嵌入包结构变了')
    with open(pth, 'r', encoding='utf-8') as f:
        lines = [ln.rstrip('\r\n') for ln in f if ln.strip() and not ln.lstrip().startswith('#')]
    extra = ['..\\site-packages', '..\\', 'import site']
    for ln in extra:
        if ln not in lines:
            lines.append(ln)
    with open(pth, 'w', encoding='utf-8', newline='\n') as f:
        f.write('\n'.join(lines) + '\n')
    log('  _pth →', ' | '.join(lines))


def copy_site_packages() -> int:
    dst = os.path.join(PKG, 'site-packages')
    log('复制依赖 →', dst)
    total = 0
    for name in sorted(os.listdir(SITE_SRC)):
        if name in SKIP_TOP:
            continue
        src = os.path.join(SITE_SRC, name)
        if os.path.isdir(src):
            shutil.copytree(src, os.path.join(dst, name), ignore=shutil.ignore_patterns('__pycache__', '*.pyc'))
        else:
            os.makedirs(dst, exist_ok=True)
            shutil.copy2(src, os.path.join(dst, name))
        total += 1
    log('  ', total, '个顶层条目')
    return total


def write_files(version: str) -> None:
    shutil.copy2(os.path.join(ROOT, 'agent', 'adapter.py'), os.path.join(PKG, 'adapter.py'))
    bindir = os.path.join(PKG, 'bin')
    os.makedirs(bindir, exist_ok=True)
    with open(os.path.join(bindir, 'agent.cmd'), 'w', encoding='ascii', newline='\r\n') as f:
        f.write('@echo off\r\n')
        f.write('"%~dp0..\\python\\python.exe" "%~dp0..\\adapter.py" %*\r\n')
    manifest = {
        'schema': 1,
        'id': AGENT_ID,
        'name': 'browser-use',
        'version': version,
        'kind': 'agent',
        'protocol': 1,
        'adapter': '0.1.0',
        'entry': 'adapter.py',
        'launcher': 'bin/agent.cmd',
        'python': PYTHON_VERSION,
        'license': 'MIT',
        'homepage': 'https://github.com/browser-use/browser-use',
        'builtAt': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
        'notes': '纯 CDP 驱动；莲舟用 --remote-debugging-port 附加到 Chrome for Testing。',
        'probe': {
            'command': 'python/python.exe',
            'args': ['adapter.py', '--probe'],
            'timeout': 60000,
            'expect': 'ok',
        },
    }
    with open(os.path.join(PKG, 'manifest.json'), 'w', encoding='utf-8', newline='\n') as f:
        json.dump(manifest, f, ensure_ascii=False, indent=2)
    log('写入 manifest.json / adapter.py / bin\\agent.cmd')


def zip_package(version: str) -> str:
    os.makedirs(OUT_DIR, exist_ok=True)
    out = os.path.join(OUT_DIR, f'{AGENT_ID}-win64-{version}.zip')
    if os.path.exists(out):
        os.remove(out)
    log('压缩 →', out)
    count = 0
    with zipfile.ZipFile(out, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        for base, dirs, files in os.walk(PKG):
            dirs[:] = [d for d in dirs if d != '__pycache__']
            for fn in files:
                full = os.path.join(base, fn)
                rel = os.path.relpath(full, PKG)
                z.write(full, rel)
                count += 1
    size = os.path.getsize(out)
    log(f'完成：{count} 个文件，{size / 1024 / 1024:.1f} MB')
    return out


def main() -> None:
    args = set(sys.argv[1:])
    if not os.path.isdir(SITE_SRC):
        raise SystemExit('缺少 build/agent/site-packages，先按脚本头部说明 pip install')
    if not os.path.isfile(PY_ZIP):
        raise SystemExit('缺少 build/agent/dl/python-embed.zip，先跑 build/fetch_python.py')
    version = agent_version()
    log('browser-use', version)
    if '--refresh' in args:
        # 只刷新 adapter.py / manifest.json / bin，不动 python 与依赖
        if not os.path.isfile(os.path.join(PKG, 'python', 'python.exe')):
            raise SystemExit('--refresh 需要已有的 build/agent/pkg，先完整跑一次')
        log('刷新模式：跳过解压与依赖复制')
    else:
        reset()
        unpack_python()
        copy_site_packages()
    write_files(version)
    if '--no-zip' in args:
        print(os.path.join(PKG, 'manifest.json'))
        return
    out = zip_package(version)
    print(out)


if __name__ == '__main__':
    sys.exit(main())
