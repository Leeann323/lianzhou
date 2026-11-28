# 莲舟 · LianZhou

> 一叶莲舟，渡你过这片海。

Windows 11 桌面浏览器 Agent 工作台。不自带浏览器、不自带引擎——引导你把 Google 官方的 **Chrome for Testing** 和 **browser-use** 装到位，然后在这里看它干活、随时接管。

![引导](docs/shot-step1.png)

## 现在能做什么（v0.2 / M0–M3）

- 三步引导：装内核 → 装引擎 → 配模型
- **引擎内置**：browser-use 1.0.9 + Python 3.12 运行时随 exe 分发，装完即用
- 内核装配全链路：下载（含国内镜像）→ 解压 → 架构/版本/哈希校验 → **无头冒烟测试**
- 国内模型预设：DeepSeek / Kimi / 智谱 / DashScope / SiliconFlow / Ollama / 自定义
- 主界面：左边是**真实的 Chrome for Testing 窗口**（跟着面板摆、随主窗口一起藏），右边是亚克力聊天面板
- `task.run` 全链路打通：browser-use Agent 通过 browser-harness daemon 驱动浏览器
- 诊断包导出、重新配置

## 快速开始（开发态）

```bash
npm install                      # 若 Electron 下载慢：
                                 # set ELECTRON_MIRROR=https://cdn.npmmirror.com/binaries/electron/
npm start
```

首次启动会让你选/装内核。也可以命令行先把内核装配好验证一遍：

```bash
node scripts/test-install.js     # 下载 205MB → 解压 → 校验 → 冒烟
node scripts/test-smoke.js       # 只跑冒烟，产出 shot-smoke.png
```

打包成便携 exe（约 156MB，内置浏览器引擎）：

```bash
python build/fetch_python.py                                    # 取 CPython 3.12 embeddable
python -m pip install --target build\agent\site-packages --only-binary :all: --no-compile "browser-use==1.0.9"
python scripts\build-agent-package.py                           # → dist-agent/browser-use-win64-1.0.9.zip
set "ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/"
npm run dist                                                    # → dist/LianZhou-<ver>-win11-x64.exe
```

## 为什么是 Chrome for Testing

| | 普通 Chrome | Chrome for Testing |
|---|---|---|
| 自动更新 | 后台静默升级 | 不更新，版本钉死 |
| 分发 | 安装器 + 注册表 | zip，解压即用 |
| 历史版本 | 拿不到 | 每个版本都能下 |
| 默认 profile 调试限制 | Chrome 136+ 禁止 | 天然用独立 profile |

莲舟不随包分发浏览器，只提供官方下载地址与应用内直连下载。

当前钉的版本：**158.0.8127.88**（win64，约 205MB）

- 官方：`https://storage.googleapis.com/chrome-for-testing-public/158.0.8127.88/win64/chrome-win64.zip`
- 国内镜像：`https://registry.npmmirror.com/-/binary/chrome-for-testing/158.0.8127.88/win64/chrome-win64.zip`

## 目录结构

```
main.js                 Electron 主进程（IPC / 窗口 / 装配调度）
preload.js              contextBridge 暴露的 API
renderer/               向导 + 工作台（原生 HTML/CSS/JS，无构建步骤）
src/paths.js            运行目录解析（便携 / 开发 / 打包）
src/state.js            setup.json / settings.json
src/downloader.js       下载（多源回退 + 进度）
src/installer.js        解压 / PE 架构 / 版本 / sha256 / 冒烟 / 装配
src/registry.json       钉死的组件版本与模型预设
scripts/                图标生成、装配自测、CDP 调试
.data/                  开发态运行目录（git 忽略）
```

运行目录：

```
.data/
  runtime/chrome/158.0.8127.88/chrome.exe
  runtime/agents/<id>/
  sessions/<sid>/{profile,artifacts,log.jsonl}
  setup.json  settings.json  logs/
```

打包后（便携 exe）数据落在 exe 同级的 `data/`（`PORTABLE_EXECUTABLE_DIR`）。

## 错误码

| 码 | 含义 |
|---|---|
| E010 | 所有下载源都失败 |
| E101 | 不是完整的 CfT 包 / 找不到 chrome.exe |
| E102 | 不是 64 位 |
| E104 | 版本不匹配 |
| E105 | 冒烟测试失败（起不来 / 没截图） |
| E201 | 引擎包缺 manifest.json |
| E202 | 引擎运行时自检失败 |
| E301 | 模型鉴权失败 |
| E302 | 模型请求超时/失败 |
| E303 | base_url 或模型名不对 |

## 路线图

- [x] M0 壳 + 三步向导 + 组件扫描
- [x] M1 内核装配（下载 / 拖入 / 校验 / 冒烟）
- [x] M2 browser-use 离线包 + 引擎宿主（JSON-RPC），并内置进 exe
- [x] M3 真浏览器画面上屏 + 接管 + 窗口跟随 + task.run 打通
- [x] M5 便携 exe 打包（`dist/LianZhou-<ver>-win11-x64.exe`，约 156MB）
- [ ] M4 会话库 / 步骤时间线落库 / API Key 加密（`safeStorage`）
- [ ] 多标签页支持、`task.cancel` 真正中断、自动更新检查

## 第三方组件

| 组件 | 版本 | 许可证 | 是否随包分发 |
|---|---|---|---|
| Electron | 45.x | MIT | 是 |
| Chrome for Testing | 158.0.8127.88 | Google Chrome 条款（专有） | **否**，用户自备 |
| browser-use | 1.0.9 | MIT | 是（离线包内置在 exe 里） |
| CPython | 3.12.10 (embeddable) | PSF License | 是（同上） |

## 许可

MIT

## M2 已接线：真浏览器 + 真画面 + 对话面板

工作台不再是"自检截图占位"，左边是**真的 Chrome for Testing 窗口**，右边可以直接下任务。

### 画面怎么进面板的
1. `agent/adapter.py` 用 `--remote-debugging-port=<随机端口>` 拉起 CfT（独立用户目录 `data/runtime/chrome-profile`）
2. 拿到 Chrome 主窗口句柄（Toolhelp32 枚举进程树 + EnumWindows），把它设成 Electron 主窗口的**从属窗口**（`GWLP_HWNDPARENT`），再用 `SetWindowPos` 摆到面板矩形上
3. 所以它是**真窗口、真渲染、真鼠标键盘**：看得见（Chrome 才会出帧），又跟着主窗口走、被最小化一起藏起来
4. "接管"= 解除从属关系变成独立窗口；"收回"= 再摆回面板

> 踩过的坑：把窗口挪到屏幕外或用 `SetParent` 塞进 Electron 窗口，Chrome 都会停止出帧（截图全黑、`Page.captureScreenshot` 直接不返回）。只有"可见但被我们自己的窗口所有者化"这条路的合成器才正常工作。

### 引擎包（离线、免 pip）
```
python build/fetch_python.py
python -m pip install --target build\agent\site-packages --only-binary :all: --no-compile "browser-use==1.0.9"
python scripts\build-agent-package.py
```
产物：`dist-agent/browser-use-win64-1.0.9.zip`（约 45 MB，9430 个文件）
```
manifest.json   adapter.py   python\ (3.12.10 embed)   site-packages\   bin\agent.cmd
```

### 新加的文件
| 文件 | 作用 |
| --- | --- |
| `agent/adapter.py` | 智能体宿主：stdio JSON-RPC，管 Chrome 生命周期 / CDP 画面 / 窗口摆放 / task.run |
| `src/agenthost.js` | 主进程侧的子进程 + JSON-RPC 客户端，事件转发给渲染层，进程死了自动重启 |
| `scripts/build-agent-package.py` | 把 browser-use 打成离线包 |
| `scripts/test-agent.js` | 不依赖大模型的链路自测（启动 → 画面 → 截图 → 接管 → 关闭） |

### 那个「daemon 60 秒起不来」的 bug 是怎么回事
现象：`Browser(cdp_url=...)` 一定在 60 秒后抛 `daemon didn't come up`，日志里只有一句
`CDP WS handshake failed: [WinError 1225]`；同一个 ws 地址，控制台里的脚本 2 秒就接上了。

真因不在 CDP，也不在 Chrome：**是子进程继承了 adapter 的 stdin**。
adapter 的 stdin 是 Electron/Node 的 JSON-RPC 管道，而 adapter 里有一条 reader 线程正堵在
`for raw in sys.stdin` 上；browser-harness 起 daemon 时用 `subprocess.Popen` 且不传 `stdin`，
于是 daemon 继承了同一个管道句柄，`python.exe` 在启动阶段就卡住（实测：从 adapter 里跑
`python -c "print(1)"` 一样卡死，加上 `stdin=DEVNULL` 立刻 0.0 秒返回）。
daemon 迟迟不 ready，60 秒超时后报的却是「连不上浏览器」，极具误导性。

修法（`adapter.py` 的 `_child_stdin_guard()`）：在 Windows 上包一层 `subprocess.Popen.__init__`，
没有显式传 `stdin` 的一律补 `DEVNULL`。修完之后 daemon 5 秒内起来，`task.run` 正常。

### 端到端自测（不需要真的 API Key）
```bash
node scripts/test-e2e.js     # 起一个假的 OpenAI 兼容服务，把 task.run 跑完
```
输出 `E2E OK — 任务返回： Example Domain` 就说明
Chrome → CDP → browser-harness daemon → Browser → Agent → 模型 这条链是通的。


---

## 内置引擎：一个 exe 装完就能用

从 0.2.0 起，browser-use 离线包**跟着 exe 一起发**，用户不需要再找 zip、也不需要装 Python。

- 打包：`package.json` 的 `build.extraResources` 把 `dist-agent/*.zip`（45MB）复制到 `resources/agent/`
- 首次启动：`prepareBundledAgent()` 在后台把 zip 展开到数据目录 `runtime/agents/browser-use-<ver>/`，
  进度通过 `bundled:state` 推给渲染层（第 2 步会写“首次启动，正在展开内置引擎…”）
- 展开后跑一次自检（`manifest.probe` → `python/python.exe adapter.py --probe`），通过才写 `setup.agent`
- 之后每次启动都是秒开：`scanInstalledAgent()` 直接认已有目录（`setup.json` 被清也能救回来）

### 为什么不是把 9000 个文件直接塞进 resources
portable 版每次运行都要把 app 解到 `%TEMP%`，9k 个小文件会让每次启动都变慢；
所以内置的是**一个 zip**，只在第一次展开一次（约 40 秒，带进度提示）。

### 自检为什么不能 import browser_use
`import browser_use` 会顺带把 browser-harness 的 daemon 拉起来，而 daemon 在“没有控制台 + 管道 stdio”
的父子进程里会卡满 60 秒。所以 `--probe` 只用 `importlib.util.find_spec` + `importlib.metadata` 查在不在、
版本是多少（0.25 秒出结果），深层 API 检查留给 `adapter.py --probe --deep` 人工排查。

### 顺手修掉的一个坑：高 DPI 下的双倍尺寸
`python.exe` 默认不是 DPI 感知进程，Windows 会把 `SetWindowPos` 的坐标再按缩放比放大一次 ——
2x 屏上 Chrome 窗口会变成两倍大、盖住聊天面板。现在 adapter 启动时先
`SetProcessDpiAwarenessContext(PER_MONITOR_AWARE_V2)`，全部按物理像素算。
另外 `browser.place` 会清掉 `WS_MINIMIZE` 并 `SW_RESTORE`，主窗口最小化/恢复后会重新摆一次（`agent:replace`）。

### 新增/改动的文件
| 文件 | 作用 |
| --- | --- |
| `src/bundled.js` | 找内置 zip、扫已展开的引擎目录 |
| `scripts/test-bundled.js` | 不启动 Electron，直接跑“展开 + 自检”链路（约 45 秒） |
| `scripts/cdp-chrome.js` | 直连 Chrome 的 CDP 打印视口/窗口尺寸，排查摆放问题用 |
