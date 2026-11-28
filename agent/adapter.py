#!/usr/bin/env python
"""莲舟 · LianZhou agent adapter.

一个跑在独立 Python 进程里的本地智能体宿主，用换行分隔的 JSON-RPC 和 Electron 主进程通信。

协议（每行一个 JSON）
    请求   {"id": 1, "method": "browser.start", "params": {...}}
    响应   {"id": 1, "result": {...}}  或  {"id": 1, "error": {"code": "E302", "message": "..."}}
    事件   {"event": "frame", "data": {...}}

方法
    ping                     探活，返回版本信息
    browser.start            用指定 chrome.exe 拉起独立用户目录的 Chrome，接管 CDP 链路
    browser.stop             关掉浏览器与 browser-use 守护进程
    browser.screenshot       抓一张当前标签页 JPEG（data URL）
    browser.goto             导航
    browser.show / hide      接管（真实窗口移到屏幕内 / 移回屏幕外）
    browser.resize           设置窗口尺寸
    cast.start / cast.stop   实时画面（Page.startScreencast → frame 事件）
    input.mouse / key / scroll / text   把面板上的操作转发给浏览器
    task.run                 让 browser-use Agent 执行任务
    task.cancel              取消当前任务
    model.ping               用 OpenAI 兼容接口测试模型可用性

设计要点
    * Chrome 由本进程自己拉起（--remote-debugging-port=随机端口），所以我们能控制窗口位置、
      用户数据目录和生命周期；browser-use 只通过 cdp_url 附加，不自己启动浏览器。
    * CDP 直接用 websockets 说话（浏览器级 + 页面级两条连接），不依赖 browser-use/harness 的私有实现。
    * 窗口默认挪到屏幕外（OFFSCREEN），面板看的是 screencast 帧；"接管"时再把真实窗口移回屏幕内。

约定：stdout 只写协议行，日志一律走 stderr。
"""

from __future__ import annotations

import asyncio
import ctypes
import json
import os
import socket
import subprocess
import sys
import threading
import time
import traceback
import urllib.error
import urllib.request

PROTOCOL = 1
ADAPTER_VERSION = '0.1.0'
OFFSCREEN = -32000
CREATE_NO_WINDOW = 0x08000000

_OUT_LOCK = threading.Lock()


def _child_stdin_guard() -> None:
	"""Windows：从本进程拉起的子进程不要继承 adapter 的 stdin。

	adapter 的 stdin 是 Electron/Node 的 JSON-RPC 管道，而本进程有一条 reader 线程堵在
	`for raw in sys.stdin` 上。子进程如果继承这个句柄，python.exe 启动阶段会卡住几十秒甚至
	永远不返回（实测 `python -c "print(1)"` 也卡；换成 DEVNULL 立刻 0.0s 返回）。
	browser-harness 起 daemon 时不传 stdin，因此会在 daemon 启动上耗满 60 秒并以
	"daemon didn't come up" 报错。这里统一补上 DEVNULL。
	"""
	if not sys.platform.startswith('win'):
		return
	orig_init = subprocess.Popen.__init__

	def patched(self, *args, **kwargs):  # noqa: ANN001
		if len(args) < 4 and kwargs.get('stdin') is None:
			kwargs['stdin'] = subprocess.DEVNULL
		orig_init(self, *args, **kwargs)

	subprocess.Popen.__init__ = patched
	subprocess.Popen.__doc__ = getattr(orig_init, '__doc__', None)


_child_stdin_guard()


def emit(obj: dict) -> None:
	line = json.dumps(obj, ensure_ascii=False)
	with _OUT_LOCK:
		sys.stdout.write(line + '\n')
		sys.stdout.flush()


def log(*parts) -> None:
	print('[adapter]', *parts, file=sys.stderr, flush=True)


def fail(code: str, message: str, detail: str = '') -> dict:
	return {'code': code, 'message': message, 'detail': str(detail)[:4000]}


class AdapterError(Exception):
	def __init__(self, code: str, message: str, detail: str = '') -> None:
		super().__init__(message)
		self.payload = fail(code, message, detail)


def http_json(url: str, timeout: float = 5.0, payload: dict | None = None, headers: dict | None = None):
	req = urllib.request.Request(url, method='POST' if payload is not None else 'GET')
	req.add_header('Content-Type', 'application/json')
	for k, v in (headers or {}).items():
		req.add_header(k, v)
	data = json.dumps(payload).encode() if payload is not None else None
	with urllib.request.urlopen(req, data=data, timeout=timeout) as r:
		return json.loads(r.read().decode('utf-8', 'replace'))


def free_port() -> int:
	s = socket.socket()
	s.bind(('127.0.0.1', 0))
	port = s.getsockname()[1]
	s.close()
	return port


# ---------------- Win32：把 Chrome 窗口嵌进 Electron 的客户区 ----------------

_user32 = None
_kernel32 = None
_dpi_done = False


def _dpi_aware() -> None:
	"""让本进程按物理像素工作：Electron 传过来的坐标是屏幕物理像素，
	如果不声明 DPI 感知，Windows 会把 SetWindowPos 的值再按缩放比放大一次
	（2x 屏上 Chrome 就会被撑成两倍大）。"""
	global _dpi_done
	if _dpi_done or not sys.platform.startswith('win'):
		return
	_dpi_done = True
	import ctypes

	try:
		# PER_MONITOR_AWARE_V2 = -4
		ctypes.windll.user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
		return
	except Exception:
		pass
	try:
		ctypes.windll.shcore.SetProcessDpiAwareness(2)  # PROCESS_PER_MONITOR_DPI_AWARE
	except Exception:
		try:
			ctypes.windll.user32.SetProcessDPIAware()
		except Exception:
			pass


def _win32():
	global _user32, _kernel32
	if _user32 is None:
		_dpi_aware()
		import ctypes
		from ctypes import wintypes

		_user32 = ctypes.WinDLL('user32', use_last_error=True)
		_kernel32 = ctypes.WinDLL('kernel32', use_last_error=True)
		_user32.SetParent.argtypes = [wintypes.HWND, wintypes.HWND]
		_user32.SetParent.restype = wintypes.HWND
		_user32.MoveWindow.argtypes = [wintypes.HWND, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, wintypes.BOOL]
		_user32.SetWindowLongW.argtypes = [wintypes.HWND, ctypes.c_int, ctypes.c_long]
		_user32.SetWindowLongW.restype = ctypes.c_long
		_user32.GetWindowLongW.argtypes = [wintypes.HWND, ctypes.c_int]
		_user32.GetWindowLongW.restype = ctypes.c_long
		_user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
		_user32.IsWindowVisible.argtypes = [wintypes.HWND]
		_user32.GetClassNameW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
		_user32.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
		_user32.GetWindowRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
		_user32.ShowWindow.argtypes = [wintypes.HWND, ctypes.c_int]
		_user32.SetForegroundWindow.argtypes = [wintypes.HWND]
	return _user32, _kernel32


def _process_tree(root_pid: int) -> set[int]:
	"""root_pid 及其所有子孙进程（Chrome 的真正窗口不一定挂在我们 Launch 的那个 PID 上）。"""
	import ctypes
	from ctypes import wintypes

	_, kernel32 = _win32()
	TH32CS_SNAPPROCESS = 0x00000002

	class PROCESSENTRY32(ctypes.Structure):
		_fields_ = [
			('dwSize', wintypes.DWORD),
			('cntUsage', wintypes.DWORD),
			('th32ProcessID', wintypes.DWORD),
			('th32DefaultHeapID', ctypes.POINTER(ctypes.c_ulong)),
			('th32ModuleID', wintypes.DWORD),
			('cntThreads', wintypes.DWORD),
			('th32ParentProcessID', wintypes.DWORD),
			('pcPriClassBase', ctypes.c_long),
			('dwFlags', wintypes.DWORD),
			('szExeFile', ctypes.c_wchar * 260),
		]

	snap = kernel32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
	if snap == -1:
		return {root_pid}
	entry = PROCESSENTRY32()
	entry.dwSize = ctypes.sizeof(PROCESSENTRY32)
	pairs: list[tuple[int, int, str]] = []
	ok = kernel32.Process32FirstW(snap, ctypes.byref(entry))
	while ok:
		pairs.append((int(entry.th32ProcessID), int(entry.th32ParentProcessID), entry.szExeFile))
		ok = kernel32.Process32NextW(snap, ctypes.byref(entry))
	kernel32.CloseHandle(snap)

	children: dict[int, list[int]] = {}
	for pid, ppid, _name in pairs:
		children.setdefault(ppid, []).append(pid)
	menu = {root_pid}
	stack = [root_pid]
	while stack:
		cur = stack.pop()
		for child in children.get(cur, []):
			if child not in menu:
				menu.add(child)
				stack.append(child)
	return menu


def _find_chrome_window(pids: set[int]) -> int | None:
	"""在这些进程的顶层窗口里找那个真正带内容的 Chrome 窗口。"""
	import ctypes
	from ctypes import wintypes

	user32, _ = _win32()
	found: list[tuple[int, int, str]] = []  # (area, hwnd, title)
	WNDENUMPROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

	def cb(hwnd, _lparam):
		pid = wintypes.DWORD()
		user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
		if int(pid.value) not in pids or not user32.IsWindowVisible(hwnd):
			return True
		cls = ctypes.create_unicode_buffer(256)
		user32.GetClassNameW(hwnd, cls, 256)
		if cls.value != 'Chrome_WidgetWin_1':
			return True
		title = ctypes.create_unicode_buffer(512)
		user32.GetWindowTextW(hwnd, title, 512)
		rect = wintypes.RECT()
		user32.GetWindowRect(hwnd, ctypes.byref(rect))
		area = max(0, rect.right - rect.left) * max(0, rect.bottom - rect.top)
		found.append((area, int(hwnd), title.value))
		return True

	user32.EnumWindows(WNDENUMPROC(cb), 0)
	if not found:
		return None
	found.sort(key=lambda x: (-x[0], -len(x[2])))
	return found[0][1]


GWL_STYLE = -16
GWLP_HWNDPARENT = -8
WS_CHILD = 0x40000000
WS_VISIBLE = 0x10000000
WS_POPUP = 0x80000000
WS_CAPTION = 0x00C00000
WS_THICKFRAME = 0x00040000
WS_MINIMIZE = 0x20000000
SW_SHOW = 5
SWP_NOSIZE = 0x0001
SWP_NOMOVE = 0x0002
SWP_NOZORDER = 0x0004
SWP_NOACTIVATE = 0x0010
SWP_SHOWWINDOW = 0x0040


def _set_owner(hwnd: int, owner: int) -> None:
	import ctypes

	user32, _ = _win32()
	setter = getattr(user32, 'SetWindowLongPtrW', None)
	if setter is not None:
		setter.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_void_p]
		setter.restype = ctypes.c_void_p
		setter(hwnd, GWLP_HWNDPARENT, owner)
	else:
		user32.SetWindowLongW(hwnd, GWLP_HWNDPARENT, owner)


def _window_rect(hwnd: int) -> tuple[int, int, int, int]:
	from ctypes import wintypes

	user32, _ = _win32()
	r = wintypes.RECT()
	user32.GetWindowRect(hwnd, ctypes.byref(r))
	return (r.left, r.top, r.right - r.left, r.bottom - r.top)


def _set_pos(hwnd: int, x: int, y: int, w: int, h: int, flags: int) -> None:
	from ctypes import wintypes

	user32, _ = _win32()
	user32.SetWindowPos.argtypes = [wintypes.HWND, wintypes.HWND, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_uint]
	user32.SetWindowPos(hwnd, wintypes.HWND(0), x, y, w, h, flags)


class CdpLink:
	"""一条 CDP websocket 连接：请求/响应按 id 配对，同时把事件转成 frame/navigated 通知。"""

	def __init__(self, url: str) -> None:
		self.url = url
		self.ws = None
		self._seq = 0
		self._pending: dict[int, asyncio.Future] = {}
		self._reader: asyncio.Task | None = None
		self.on_event = None  # Callable[[str, dict], None]

	async def connect(self) -> None:
		import websockets

		self.ws = await websockets.connect(self.url, max_size=64 * 1024 * 1024, ping_interval=None)
		self._reader = asyncio.create_task(self._read_loop())

	async def _read_loop(self) -> None:
		try:
			async for raw in self.ws:
				msg = json.loads(raw)
				if 'id' in msg:
					fut = self._pending.pop(msg['id'], None)
					if fut and not fut.done():
						if 'error' in msg:
							fut.set_exception(AdapterError('E202', msg['error'].get('message', 'CDP 错误'), str(msg['error'])))
						else:
							fut.set_result(msg.get('result') or {})
				elif 'method' in msg:
					if self.on_event:
						try:
							self.on_event(msg['method'], msg.get('params') or {})
						except Exception:
							pass
		except asyncio.CancelledError:
			raise
		except Exception as exc:
			log('cdp reader ended:', type(exc).__name__, exc)

	async def send(self, method: str, params: dict | None = None, timeout: float = 30.0) -> dict:
		if self.ws is None:
			raise AdapterError('E202', 'CDP 通道未连接', method)
		self._seq += 1
		rid = self._seq
		fut = asyncio.get_running_loop().create_future()
		self._pending[rid] = fut
		await self.ws.send(json.dumps({'id': rid, 'method': method, 'params': params or {}}))
		try:
			return await asyncio.wait_for(fut, timeout)
		except asyncio.TimeoutError:
			self._pending.pop(rid, None)
			raise AdapterError('E202', f'CDP 超时：{method}', '') from None

	async def close(self) -> None:
		if self._reader:
			self._reader.cancel()
		if self.ws is not None:
			try:
				await self.ws.close()
			except Exception:
				pass
			self.ws = None


class Adapter:
	def __init__(self) -> None:
		self.chrome: subprocess.Popen | None = None
		self.port: int | None = None
		self.browser_ws: str | None = None
		self.profile: str | None = None
		self.browser_link: CdpLink | None = None
		self.page_link: CdpLink | None = None
		self.page_id: str | None = None
		self.agent_browser = None  # browser_use.Browser
		self.task: asyncio.Task | None = None
		self._watcher: asyncio.Task | None = None
		self._poller: asyncio.Task | None = None
		self.hwnd: int | None = None
		self.embedded = False
		self.placed = False
		self.style_backup = 0
		self.last_frame_ts = 0.0
		self.frames = 0
		self.size = {'width': 1280, 'height': 860}
		self.viewport = None  # 投屏时强制出来的视口尺寸（= 面板尺寸），None 表示不强制
		self.cast_poll = False  # True：窗口在屏幕外，screencast 帧不可靠，改成轮询截图
		self._last_shot = 0
		self._last_change = 0.0  # 最近一次画面真的变了的时间
		self.last_url = ''

	# ---------- 基础 ----------

	def cdp_url(self) -> str | None:
		return f'http://127.0.0.1:{self.port}' if self.port else None

	async def ping(self, params: dict) -> dict:
		import browser_use

		return {
			'ok': True,
			'protocol': PROTOCOL,
			'adapter': ADAPTER_VERSION,
			'agent': 'browser-use',
			'agentVersion': getattr(browser_use, '__version__', 'unknown'),
			'python': sys.version.split()[0],
			'chromeAlive': self.chrome_running(),
			'cdpUrl': self.cdp_url(),
			'frames': self.frames,
		}

	# ---------- 浏览器 ----------

	async def _hard_reset(self) -> None:
		"""上一次的 Chrome / 守护进程没死干净时，把残留清掉。

		典型场景：Chrome 被强杀（任务管理器、崩溃）后，profile 里的 lockfile /
		SingletonLock 还在，下一次拉起会立刻退出或者刚连上就断（CDP 读到 ConnectionClosed）。
		更常见的是：应用被强杀后 Chrome 变成孤儿进程还活着，占着 profile，
		新拉起的 Chrome 会立刻退出——只删 lockfile 不够，得把孤儿进程也结束掉。
		"""
		await self._cleanup_agent()
		if self.chrome is not None and self.chrome.poll() is None:
			try:
				self.chrome.kill()
			except Exception:
				pass
		self.chrome = None
		self.port = None
		self.browser_ws = None
		if self.browser_link is not None:
			await self.browser_link.close()
			self.browser_link = None
		if self.page_link is not None:
			await self.page_link.close()
			self.page_link = None
		self.page_id = None
		self._kill_orphan_chrome()
		if self.profile:
			for name in ('SingletonLock', 'SingletonCookie', 'SingletonSocket', 'lockfile'):
				try:
					os.remove(os.path.join(self.profile, name))
				except OSError:
					pass

	def _kill_orphan_chrome(self) -> None:
		"""结束用我们这个 profile 目录的 chrome.exe（不管是不是本进程拉起的）。"""
		if not self.profile or not sys.platform.startswith('win'):
			return
		script = (
			"Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" | "
			"Where-Object { $_.CommandLine -like '*%s*' } | "
			'ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }'
		) % self.profile.replace("'", "''")
		try:
			subprocess.run(
				['powershell', '-NoProfile', '-NonInteractive', '-Command', script],
				stdin=subprocess.DEVNULL,
				stdout=subprocess.DEVNULL,
				stderr=subprocess.DEVNULL,
				timeout=20,
				check=False,
			)
			log('hard reset: killed chrome processes using', self.profile)
		except Exception as exc:
			log('hard reset: kill orphan chrome failed', type(exc).__name__, exc)
		time.sleep(0.6)

	async def browser_start(self, params: dict) -> dict:
		"""拉起浏览器并接上 CDP。第一次失败（Chrome 立刻退出、链路立刻断）就清残留重试一次。"""
		try:
			return await self._boot(params)
		except Exception as exc:
			_ = params
			log('browser.start failed, reset and retry once:', type(exc).__name__, exc)
			await self._hard_reset()
			return await self._boot(params)

	async def _boot(self, params: dict) -> dict:
		exe = params.get('executablePath') or ''
		profile = params.get('userDataDir') or ''
		if not exe or not os.path.isfile(exe):
			raise AdapterError('E101', '找不到 chrome.exe', exe)
		if not profile:
			raise AdapterError('E101', '缺少用户数据目录', '')
		if self.port is not None and self.chrome_running():
			return await self.ping({})

		os.makedirs(profile, exist_ok=True)
		width = int(params.get('width') or 1280)
		height = int(params.get('height') or 860)
		self.size = {'width': width, 'height': height}
		self.profile = profile
		started = time.time()
		result: dict = {'ok': True}

		# 首选：让 browser-use 自己拉起 Chrome（官方支持路径，守护进程起得快），
		# 我们再从 DevToolsActivePort 拿到端口，自己接一条 CDP 链路做画面/窗口控制。
		if params.get('attachAgent', True):
			try:
				await self._launch_with_agent(exe, profile)
				result['agentAttached'] = True
			except Exception as exc:
				log('agent launch failed:', type(exc).__name__, exc)
				result['agentAttached'] = False
				result['agentError'] = str(exc)
				emit({'event': 'warn', 'data': {'message': f'browser-use 启动浏览器失败，改用直连模式：{exc}'}})
				await self._cleanup_agent()
		if not result.get('agentAttached'):
			await self._launch_direct(exe, profile, params)

		await self._attach_links()
		await self._start_cast()
		self._start_watcher()
		result.update(
			{
				'cdpUrl': self.cdp_url(),
				'pid': self.chrome_pid(),
				'url': self.last_url,
				'elapsedS': round(time.time() - started, 1),
			}
		)
		return result

	def chrome_running(self) -> bool:
		if self.chrome is not None:
			return self.chrome.poll() is None
		return self.port is not None and self._probe_version() is not None

	def _probe_version(self) -> dict | None:
		try:
			return http_json(f'{self.cdp_url()}/json/version', timeout=2)
		except Exception:
			return None

	def chrome_pid(self) -> int | None:
		return self.chrome.pid if self.chrome is not None else None

	async def _launch_with_agent(self, exe: str, profile: str) -> None:
		from browser_use import Browser

		self.agent_browser = Browser(
			'chromium', executable_path=exe, user_data_dir=profile, headless=False, keep_alive=True
		)
		await self.agent_browser.start()
		# 守护进程把端口写在 DevToolsActivePort 第一行，浏览器 ws 路径在第二行
		deadline = time.time() + 20
		port = None
		ws_path = ''
		while time.time() < deadline:
			p = os.path.join(profile, 'DevToolsActivePort')
			if os.path.isfile(p):
				try:
					with open(p, 'r', encoding='utf-8', errors='replace') as f:
						lines = [ln.strip() for ln in f if ln.strip()]
					if len(lines) >= 1 and lines[0].isdigit():
						port = int(lines[0])
						ws_path = lines[1] if len(lines) > 1 else ''
						break
				except OSError:
					pass
			await asyncio.sleep(0.2)
		if port is None:
			raise AdapterError('E201', '读不到 DevToolsActivePort', profile)
		self.port = port
		self.browser_ws = f'ws://127.0.0.1:{port}{ws_path}' if ws_path else None
		log('agent-launched chrome on port', port)

	async def _cleanup_agent(self) -> None:
		if self.agent_browser is not None:
			try:
				await self.agent_browser.stop()
			except Exception:
				pass
			self.agent_browser = None

	async def _launch_direct(self, exe: str, profile: str, params: dict) -> None:
		"""兜底：自己拉起 Chrome（可控窗口位置），browser-use 之后用 cdp_url 附加。"""
		self.port = free_port()
		args = [
			exe,
			f'--remote-debugging-port={self.port}',
			f'--user-data-dir={profile}',
			'--no-first-run',
			'--no-default-browser-check',
			'--disable-sync',
			'--disable-features=Translate,MediaRouter,OptimizationHints,CalculateNativeWinOcclusion',
			'--disable-background-timer-throttling',
			'--disable-renderer-backgrounding',
			'--disable-backgrounding-occluded-windows',
			'--disable-popup-blocking',
			'--hide-crash-restore-bubble',
			'--lang=zh-CN',
			f"--window-size={self.size['width']},{self.size['height']}",
			# 默认开到屏幕外：面板里看的是 screencast 帧，点「接管」才把真实窗口挪回来
			f"--window-position={int(params.get('windowX', OFFSCREEN))},{int(params.get('windowY', OFFSCREEN))}",
			params.get('startUrl') or 'about:blank',
		]
		log('launch chrome directly on port', self.port)
		self.chrome = subprocess.Popen(
			args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL, creationflags=CREATE_NO_WINDOW
		)
		self.browser_ws = None
		deadline = time.time() + float(params.get('timeout') or 45)
		while time.time() < deadline:
			if self.chrome.poll() is not None:
				raise AdapterError('E201', '浏览器启动后立刻退出', f'exit={self.chrome.returncode}')
			if self._probe_version() is not None:
				return
			await asyncio.sleep(0.25)
		raise AdapterError('E201', '浏览器调试端口没有就绪', f'port={self.port}')

	async def _attach_links(self) -> None:
		ws_url = self.browser_ws
		if not ws_url:
			version = await asyncio.to_thread(self._probe_version)
			if not version:
				raise AdapterError('E201', '浏览器调试端口没有就绪', f'port={self.port}')
			ws_url = (version.get('webSocketDebuggerUrl') or '').replace('localhost', '127.0.0.1')
		self.browser_link = CdpLink(ws_url)
		await self.browser_link.connect()
		await self._attach_page()

	def _agent_tab_id(self) -> str | None:
		"""守护进程当前的标签页（browser-use 会把自己打开的标签页告诉 IPC）。"""
		if self.agent_browser is None:
			return None
		try:
			from browser_use.browser.browser import _daemon_request

			return _daemon_request(self.agent_browser.name, {'meta': 'current_tab'}, timeout=5).get('targetId')
		except Exception:
			return None

	async def _attach_page(self) -> dict:
		page = await asyncio.to_thread(self._pick_page)
		if not page:
			raise AdapterError('E202', '没有可用的标签页', '')
		if self.page_link is not None and self.page_id == page['id']:
			return page
		if self.page_link is not None:
			await self.page_link.close()
		self.page_id = page['id']
		link = CdpLink(page['webSocketDebuggerUrl'].replace('localhost', '127.0.0.1'))
		link.on_event = self._on_page_event
		await link.connect()
		self.page_link = link
		self.frames = 0
		await link.send('Page.enable')
		await self._start_cast()
		return page

	def _pick_page(self) -> dict | None:
		try:
			targets = http_json(f'{self.cdp_url()}/json/list', timeout=3)
		except Exception:
			return None
		pages = [t for t in targets if t.get('type') == 'page' and t.get('webSocketDebuggerUrl')]
		if not pages:
			return None
		want = self._agent_tab_id()  # 智能体正在操作的标签页优先，面板要跟着它
		if want:
			for t in pages:
				if t.get('id') == want:
					return t
		for t in pages:
			if not t.get('url', '').startswith(('devtools://', 'chrome://')):
				return t
		return pages[0]

	def _on_page_event(self, method: str, params: dict) -> None:
		if method == 'Page.screencastFrame':
			self.frames += 1
			self.last_frame_ts = time.time()
			meta = params.get('metadata') or {}
			emit(
				{
					'event': 'frame',
					'data': {
						'jpeg': params.get('data'),
						'w': meta.get('deviceWidth'),
						'h': meta.get('deviceHeight'),
						'seq': self.frames,
					},
				}
			)
			link = self.page_link
			if link is not None:
				asyncio.create_task(self._ack_frame(link, params.get('sessionId')))
		elif method == 'Page.frameNavigated':
			frame = params.get('frame') or {}
			if not frame.get('parentId'):
				self.last_url = frame.get('url') or ''
				emit({'event': 'navigated', 'data': {'url': self.last_url}})
		elif method == 'Page.loadEventFired':
			emit({'event': 'loaded', 'data': {'url': self.last_url}})

	@staticmethod
	async def _ack_frame(link: CdpLink, session_id) -> None:
		try:
			await link.send('Page.screencastFrameAck', {'sessionId': session_id}, timeout=5)
		except Exception:
			pass

	async def _start_cast(self) -> None:
		if self.page_link is None:
			return
		# 窗口挪到屏幕外之后 Chrome 不再合成真实像素，Page.startScreencast 推过来的帧是
		# 一片空白；Page.captureScreenshot 却能拿到真画面（已验证）。所以屏幕外一律走轮询截图。
		self.cast_poll = self.viewport is not None
		if self.cast_poll:
			try:
				await self.page_link.send('Page.stopScreencast')
			except Exception:
				pass
			self._start_poller()
			return
		try:
			vp = self.viewport or {'width': self.size['width'], 'height': self.size['height'], 'dpr': 1}
			scale = float(vp.get('dpr') or 1)
			await self.page_link.send(
				'Page.startScreencast',
				{
					'format': 'jpeg',
					'quality': 62,
					'maxWidth': max(320, int(int(vp['width']) * scale)),
					'maxHeight': max(240, int(int(vp['height']) * scale)),
					'everyNthFrame': 1,
				},
			)
		except Exception as exc:
			log('startScreencast failed:', exc)
		self._start_poller()

	async def _capture(self, quality: int = 60) -> None:
		"""主动抓一帧（窗口在屏幕外时合成器不出帧，只能轮询截图）。"""
		if self.page_link is None:
			return
		try:
			res = await self.page_link.send(
				'Page.captureScreenshot', {'format': 'jpeg', 'quality': quality, 'captureBeyondViewport': False}, timeout=10
			)
		except Exception:
			return
		data = res.get('data')
		if not data:
			return
		h = hash(data)
		if h == self._last_shot:
			return
		self._last_shot = h
		self._last_change = time.time()
		self.frames += 1
		emit(
			{'event': 'frame', 'data': {'jpeg': data, 'w': self.size['width'], 'h': self.size['height'], 'seq': self.frames}}
		)

	def _start_poller(self) -> None:
		if self._poller is None or self._poller.done():
			self._poller = asyncio.create_task(self._poll_frames())

	def _stop_poller(self) -> None:
		if self._poller is not None:
			self._poller.cancel()
			self._poller = None

	async def _poll_frames(self) -> None:
		"""screencast 0.65s 没帧就补一枪截图：屏幕外的窗口不会自己出帧。"""
		try:
			ticks = 0
			while True:
				if self.cast_poll:
					# 画面刚变过就快点跟（4~5 fps），一直不动就放慢，别白烧 CPU
					busy = (time.time() - self._last_change) < 2.5
					await asyncio.sleep(0.22 if busy else 0.7)
				else:
					await asyncio.sleep(0.5)
				if self.page_link is None:
					continue
				if self.cast_poll:
					ticks += 1
					if ticks % 5 == 0:
						await self._guard_minimized()
					await self._capture()
					continue
				if time.time() - self.last_frame_ts < 0.65:
					continue
				await self._capture()
		except asyncio.CancelledError:
			raise

	async def browser_stop(self, params: dict) -> dict:
		self._stop_watcher()
		self._stop_poller()
		if self.task is not None and not self.task.done():
			self.task.cancel()
		await self._cleanup_agent()
		for link in (self.page_link, self.browser_link):
			if link is not None:
				await link.close()
		self.page_link = None
		self.browser_link = None
		self.page_id = None
		self.browser_ws = None
		if self.chrome is not None and self.chrome.poll() is None:
			try:
				self.chrome.terminate()
				self.chrome.wait(timeout=10)
			except Exception:
				try:
					self.chrome.kill()
				except Exception:
					pass
		self.chrome = None
		self.port = None
		return {'ok': True}

	async def browser_goto(self, params: dict) -> dict:
		url = params.get('url') or ''
		if not url:
			raise AdapterError('E202', '缺少 url', '')
		if '://' not in url:
			url = 'https://' + url
		if self.page_link is None:
			await self._attach_page()
		res = await self.page_link.send('Page.navigate', {'url': url})
		self.last_url = url
		await self._capture()
		return {'ok': True, 'url': url, 'frameId': res.get('frameId'), 'errorText': res.get('errorText')}

	async def browser_screenshot(self, params: dict) -> dict:
		if self.page_link is None:
			await self._attach_page()
		res = await self.page_link.send(
			'Page.captureScreenshot', {'format': 'jpeg', 'quality': int(params.get('quality') or 72)}
		)
		data = res.get('data')
		if not data:
			raise AdapterError('E202', '截图失败', '')
		return {'ok': True, 'dataUrl': 'data:image/jpeg;base64,' + data}

	# ---------- 窗口：接管 / 收回 ----------

	async def _window_id(self) -> int:
		if self.browser_link is None or self.page_id is None:
			raise AdapterError('E202', '浏览器还没启动', '')
		res = await self.browser_link.send('Browser.getWindowForTarget', {'targetId': self.page_id})
		return int(res.get('windowId') or 1)

	async def browser_show(self, params: dict) -> dict:
		"""把真实 Chrome 窗口弹到屏幕上（人工接管）。"""
		await self._clear_viewport()
		await self._start_cast()
		if self.embedded:
			return await self.browser_popout(params)
		width = int(params.get('width') or self.size['width'])
		height = int(params.get('height') or self.size['height'])
		left = int(params.get('left') or 120)
		top = int(params.get('top') or 80)
		bounds = {'windowState': 'normal', 'left': left, 'top': top, 'width': width, 'height': height}
		await self.browser_link.send('Browser.setWindowBounds', {'windowId': await self._window_id(), 'bounds': bounds})
		if self.page_link is not None:
			await self.page_link.send('Page.bringToFront')
		return {'ok': True, 'bounds': bounds}

	async def browser_hide(self, params: dict) -> dict:
		if self.embedded:
			return {'ok': True, 'embedded': True}
		"""把窗口挪回屏幕外（默认状态）：面板用 screencast 帧，用户看不见真窗口。

		注意：不能只用 Browser.setWindowBounds，Chrome 会把窗口坐标夹回显示器范围，
		必须直接 SetWindowPos 才能真的挪到 -16384 这种屏幕外位置。
		"""
		try:
			hwnd = await asyncio.to_thread(self._chrome_hwnd)
			self._unminimize(hwnd)
			_, _, w, h = _window_rect(hwnd)
			if w < 400 or h < 300:
				# 最小化状态下读到的矩形不可信，用投屏尺寸兜底
				cs = getattr(self, 'cast_size', None) or {}
				w = int(cs.get('width') or 1280) * int(cs.get('dpr') or 1)
				h = int(cs.get('height') or 800) * int(cs.get('dpr') or 1) + 96
			_set_pos(hwnd, OFFSCREEN, OFFSCREEN, w or self.size['width'], h or self.size['height'], SWP_NOZORDER | SWP_NOACTIVATE)
			cs = getattr(self, 'cast_size', None)
			if cs:
				await self._apply_viewport(cs['width'], cs['height'], cs.get('dpr') or 1)
				await self._start_cast()
			await self._capture()
			return {'ok': True, 'offscreen': True}
		except Exception as exc:
			log('hide: set pos failed', type(exc).__name__, exc)
		try:
			bounds = {'left': OFFSCREEN, 'top': OFFSCREEN}
			await self.browser_link.send('Browser.setWindowBounds', {'windowId': await self._window_id(), 'bounds': bounds})
			await self._capture()
			return {'ok': True, 'offscreen': True}
		except Exception as exc:
			log('hide: setWindowBounds failed', type(exc).__name__, exc)
		return {'ok': True}

	async def _apply_viewport(self, width: int, height: int, dpr: float) -> None:
		"""把浏览器视口强制成面板尺寸（CSS 像素）。

		投屏帧抓的就是「视口」。只要视口宽高比 == 面板宽高比，画面看起来就是
		「整个浏览器按等比缩小铺满面板」，既不会变形也不会留黑边。
		"""
		if self.page_link is None:
			return
		width = max(200, int(width))
		height = max(200, int(height))
		dpr = max(0.5, float(dpr or 1))
		self.viewport = {'width': width, 'height': height, 'dpr': dpr}
		try:
			await self.page_link.send(
				'Emulation.setDeviceMetricsOverride',
				{
					'width': width,
					'height': height,
					'deviceScaleFactor': dpr,
					'mobile': False,
					'screenWidth': width,
					'screenHeight': height,
					'positionX': 0,
					'positionY': 0,
				},
			)
		except Exception as exc:
			log('setDeviceMetricsOverride failed:', type(exc).__name__, exc)
			return
		# 真实窗口也得够大，否则 Chrome 会把模拟出来的视口裁掉
		try:
			hwnd = self.hwnd or await asyncio.to_thread(self._chrome_hwnd)
			self.hwnd = hwnd
			_, _, cw, ch = _window_rect(hwnd)
			need_w = int(width * dpr)
			need_h = int(height * dpr) + int(96 * dpr)
			if cw < need_w or ch < need_h:
				_set_pos(
					hwnd, OFFSCREEN, OFFSCREEN, max(cw, need_w), max(ch, need_h), SWP_NOZORDER | SWP_NOACTIVATE
				)
		except Exception as exc:
			log('resize window for viewport failed:', type(exc).__name__, exc)

	def _unminimize(self, hwnd: int) -> None:
		"""屏幕外的窗口被 Windows 顺手最小化后，GetWindowRect 会退化成一两百像素的假
		尺寸（窗口会越缩越小），截图也永远是同一张旧画面。这里把它拉回正常状态。"""
		try:
			user32, _ = _win32()
			if not user32.IsIconic(hwnd):
				return False
			user32.ShowWindow(hwnd, 4)  # SW_SHOWNOACTIVATE：不抢焦点地恢复
			time.sleep(0.12)
			return True
		except Exception:
			return False

	async def _guard_minimized(self) -> None:
		"""投屏轮询里顺带看一眼：被最小化了就恢复并重新挪到屏幕外。"""
		hwnd = self.hwnd
		if not hwnd:
			return
		try:
			user32, _ = _win32()
			if not user32.IsIconic(hwnd):
				return
			user32.ShowWindow(hwnd, 4)
			await asyncio.sleep(0.12)
			cs = getattr(self, 'cast_size', None) or {}
			w = int(cs.get('width') or 1280) * int(cs.get('dpr') or 1)
			h = int(cs.get('height') or 800) * int(cs.get('dpr') or 1) + 96
			_set_pos(hwnd, OFFSCREEN, OFFSCREEN, w, h, SWP_NOZORDER | SWP_NOACTIVATE)
			self._last_shot = 0
			log('window got minimized while offscreen; restored and pushed out again')
		except Exception as exc:
			log('guard_minimized failed:', type(exc).__name__, exc)

	async def _clear_viewport(self) -> None:
		"""接管时把模拟视口撤掉：真实窗口按自己的尺寸显示（不然页面会被缩成一小块）。"""
		if self.page_link is None:
			return
		self.viewport = None
		try:
			await self.page_link.send('Emulation.clearDeviceMetricsOverride')
		except Exception as exc:
			log('clearDeviceMetricsOverride failed:', type(exc).__name__, exc)

	async def browser_resize(self, params: dict) -> dict:
		width = int(params.get('width') or 1280)
		height = int(params.get('height') or 860)
		dpr = float(params.get('dpr') or 1)
		if self.embedded and self.hwnd:
			user32, _ = _win32()
			user32.MoveWindow(
				self.hwnd, int(params.get('x') or 0), int(params.get('y') or 0), width, height, True
			)
			return {'ok': True, 'embedded': True}
		self.cast_size = {'width': width, 'height': height, 'dpr': dpr}
		await self._apply_viewport(width, height, dpr)
		await self._start_cast()
		await self._capture()
		return {'ok': True, 'size': self.size, 'viewport': self.viewport}

	# ---------- 嵌入 / 弹出（Win32 SetParent） ----------

	async def browser_place(self, params: dict) -> dict:
		"""把 Chrome 变成我们窗口的"从属窗口"，摆到面板矩形上：看得见（所以会真出帧），
		又始终跟着主窗口、被主窗口最小化一起藏起来。坐标是屏幕物理像素。"""
		import ctypes

		user32, _ = _win32()
		owner = int(params.get('owner') or 0)
		hwnd = await asyncio.to_thread(self._chrome_hwnd)
		if not self.style_backup:
			self.style_backup = user32.GetWindowLongW(hwnd, GWL_STYLE)
		style = self.style_backup & ~(WS_CAPTION | WS_THICKFRAME | WS_MINIMIZE)
		style = (style | WS_POPUP | WS_VISIBLE) & ~WS_CHILD
		user32.SetWindowLongW(hwnd, GWL_STYLE, style)
		if owner:
			_set_owner(hwnd, owner)
		user32.ShowWindow(hwnd, 9)  # SW_RESTORE：被最小化过也能拉回来
		x = int(params.get('x') or 0)
		y = int(params.get('y') or 0)
		w = int(params.get('width') or self.size['width'])
		h = int(params.get('height') or self.size['height'])
		self.size = {'width': w, 'height': h}
		_set_pos(hwnd, x, y, w, h, SWP_NOZORDER | SWP_NOACTIVATE | SWP_SHOWWINDOW)
		self.placed = True
		self._stop_poller()
		return {'ok': True, 'hwnd': hwnd, 'rect': [x, y, w, h]}

	async def browser_popout(self, params: dict) -> dict:
		"""解除从属关系，变成普通独立窗口（人工接管）。"""
		import ctypes

		await self._clear_viewport()
		user32, _ = _win32()
		hwnd = self.hwnd or await asyncio.to_thread(self._chrome_hwnd)
		_set_owner(hwnd, 0)
		self._unminimize(hwnd)
		if self.style_backup:
			user32.SetWindowLongW(hwnd, GWL_STYLE, self.style_backup)
		cs = getattr(self, 'cast_size', None) or {}
		base_w = int(cs.get('width') or 1280)
		base_h = int(cs.get('height') or 800)
		base_dpr = float(cs.get('dpr') or 1)
		x = int(params.get('x') or 160)
		y = int(params.get('y') or 120)
		w = int(params.get('width') or max(1000, int(base_w * base_dpr)))
		h = int(params.get('height') or max(700, int(base_h * base_dpr)))
		_set_pos(hwnd, x, y, w, h, SWP_SHOWWINDOW)
		user32.SetForegroundWindow(hwnd)
		self.placed = False
		self._start_poller()
		return {'ok': True, 'hwnd': hwnd}

	# ---------- 嵌入 / 弹出（Win32 SetParent） ----------

	def _chrome_hwnd(self) -> int:
		if self.hwnd:
			return self.hwnd
		root = self.chrome.pid if self.chrome is not None else None
		if root is None:
			raise AdapterError('E202', '拿不到 Chrome 进程号（当前不是直连模式）', '')
		pids = _process_tree(root)
		# Chrome 启动早期只有一个很小的占位窗口，等真正的主窗口长出来
		deadline = time.time() + 12
		hwnd = None
		while time.time() < deadline:
			hwnd = _find_chrome_window(pids)
			if hwnd:
				rect = _window_rect(hwnd)
				if rect[2] >= 400 and rect[3] >= 300:
					break
			time.sleep(0.25)
		if not hwnd:
			raise AdapterError('E202', '找不到 Chrome 窗口', f'pids={sorted(pids)}')
		self.hwnd = hwnd
		return hwnd

	async def browser_embed(self, params: dict) -> dict:
		"""把真实的 Chrome 窗口 SetParent 到 Electron 窗口里，铺满指定矩形（物理像素）。

		默认模式不用它（默认走屏幕外窗口 + screencast 帧），留作「嵌入」这种备选形态。
		"""
		import ctypes

		user32, _ = _win32()
		parent = int(params.get('parent') or 0)
		if not parent:
			raise AdapterError('E202', '缺少父窗口句柄', '')
		hwnd = await asyncio.to_thread(self._chrome_hwnd)
		style = user32.GetWindowLongW(hwnd, GWL_STYLE)
		if not self.style_backup:
			self.style_backup = style
		user32.SetWindowLongW(hwnd, GWL_STYLE, (style | WS_CHILD | WS_VISIBLE) & ~(WS_POPUP | WS_CAPTION | WS_THICKFRAME))
		res = user32.SetParent(hwnd, parent)
		if ctypes.get_last_error() != 0 and not res:
			log('SetParent warning err=', ctypes.get_last_error())
		self.embedded = True
		self._stop_poller()
		x = int(params.get('x') or 0)
		y = int(params.get('y') or 0)
		w = int(params.get('width') or self.size['width'])
		h = int(params.get('height') or self.size['height'])
		self.size = {'width': w, 'height': h}
		user32.MoveWindow(hwnd, x, y, w, h, True)
		user32.ShowWindow(hwnd, SW_SHOW)
		return {'ok': True, 'hwnd': hwnd, 'rect': [x, y, w, h]}

	async def browser_popout(self, params: dict) -> dict:
		"""从 Electron 窗口里摘出来，变成屏幕上的独立窗口（人工接管）。"""
		import ctypes

		user32, _ = _win32()
		hwnd = self.hwnd or await asyncio.to_thread(self._chrome_hwnd)
		style = user32.GetWindowLongW(hwnd, GWL_STYLE)
		restore = self.style_backup if self.style_backup else style | WS_POPUP | WS_CAPTION | WS_THICKFRAME
		user32.SetWindowLongW(hwnd, GWL_STYLE, (restore | WS_VISIBLE) & ~WS_CHILD)
		user32.SetParent(hwnd, 0)
		self.embedded = False
		x = int(params.get('x') or 120)
		y = int(params.get('y') or 80)
		w = int(params.get('width') or self.size['width'])
		h = int(params.get('height') or self.size['height'])
		user32.MoveWindow(hwnd, x, y, w, h, True)
		user32.ShowWindow(hwnd, SW_SHOW)
		user32.SetForegroundWindow(hwnd)
		ctypes.windll.user32.BringWindowToTop(hwnd)
		self._start_poller()
		return {'ok': True, 'hwnd': hwnd}

	# ---------- 实时画面 ----------

	async def cast_start(self, params: dict) -> dict:
		if self.page_link is None:
			if self.port is None:
				return {'ok': False, 'reason': 'no-browser'}
			await self._attach_page()
		await self._start_cast()
		self._start_watcher()
		return {'ok': True}

	async def cast_stop(self, params: dict) -> dict:
		self._stop_watcher()
		self._stop_poller()
		if self.page_link is not None:
			try:
				await self.page_link.send('Page.stopScreencast')
			except Exception:
				pass
		return {'ok': True}

	def _start_watcher(self) -> None:
		"""标签页可能被智能体新开/切换，定期把画面跟到正确的标签页。"""
		if self._watcher is None or self._watcher.done():
			self._watcher = asyncio.create_task(self._watch_tabs())

	def _stop_watcher(self) -> None:
		if self._watcher is not None:
			self._watcher.cancel()
			self._watcher = None

	async def _watch_tabs(self) -> None:
		try:
			while True:
				await asyncio.sleep(2.0)
				try:
					page = await asyncio.to_thread(self._pick_page)
				except Exception:
					continue
				if page and page['id'] != self.page_id:
					log('tab changed →', page['id'])
					await self._attach_page()
		except asyncio.CancelledError:
			raise

	# ---------- 输入转发 ----------

	async def input_mouse(self, params: dict) -> dict:
		if self.page_link is None:
			raise AdapterError('E202', '浏览器还没启动', '')
		await self.page_link.send(
			'Input.dispatchMouseEvent',
			{
				'type': params.get('type') or 'mousePressed',
				'x': float(params.get('x') or 0),
				'y': float(params.get('y') or 0),
				'button': params.get('button') or 'left',
				'clickCount': int(params.get('clickCount') or 1),
				'buttons': int(params.get('buttons') or 0),
			},
		)
		return {'ok': True}

	async def input_scroll(self, params: dict) -> dict:
		if self.page_link is None:
			raise AdapterError('E202', '浏览器还没启动', '')
		await self.page_link.send(
			'Input.dispatchMouseEvent',
			{
				'type': 'mouseWheel',
				'x': float(params.get('x') or 0),
				'y': float(params.get('y') or 0),
				'deltaX': float(params.get('deltaX') or 0),
				'deltaY': float(params.get('deltaY') or 0),
			},
		)
		return {'ok': True}

	async def input_key(self, params: dict) -> dict:
		if self.page_link is None:
			raise AdapterError('E202', '浏览器还没启动', '')
		payload = {
			'type': params.get('type') or 'keyDown',
			'key': params.get('key') or '',
			'code': params.get('code') or '',
			'windowsVirtualKeyCode': int(params.get('keyCode') or 0),
			'modifiers': int(params.get('modifiers') or 0),
		}
		text = params.get('text')
		if text:
			payload['text'] = text
		await self.page_link.send('Input.dispatchKeyEvent', payload)
		return {'ok': True}

	async def input_text(self, params: dict) -> dict:
		if self.page_link is None:
			raise AdapterError('E202', '浏览器还没启动', '')
		await self.page_link.send('Input.insertText', {'text': params.get('text') or ''})
		return {'ok': True}

	# ---------- 智能体任务 ----------

	async def task_run(self, params: dict) -> dict:
		if self.task is not None and not self.task.done():
			raise AdapterError('E301', '已有任务在跑', '先停止当前任务')
		if self.port is None:
			await self.browser_start(params.get('browser') or {})
		task = (params.get('task') or '').strip()
		if not task:
			raise AdapterError('E301', '任务描述为空', '')
		model = params.get('model') or {}
		for key in ('baseUrl', 'apiKey', 'model'):
			if not model.get(key):
				raise AdapterError('E302', f'模型配置缺少 {key}', '')
		if self.agent_browser is None:
			from browser_use import Browser

			cdp = self.cdp_url()
			ws_url = ''
			try:
				ver = await asyncio.to_thread(http_json, f'{cdp}/json/version', 5.0)
				ws_url = ver.get('webSocketDebuggerUrl') or ''
				log('task: /json/version ->', ws_url[:90])
			except Exception as exc:
				log('task: /json/version FAILED', type(exc).__name__, exc)
			log('task: Browser(cdp_url=)', cdp, 'chrome alive', self.chrome is not None and self.chrome.poll() is None)
			self.agent_browser = Browser(cdp_url=cdp)
			await self.agent_browser.start()

		self.task = asyncio.create_task(self._run_task(task, model, params))
		try:
			return await self.task
		finally:
			self.task = None

	async def task_cancel(self, params: dict) -> dict:
		if self.task is not None and not self.task.done():
			self.task.cancel()
			try:
				await self.task
			except (asyncio.CancelledError, Exception):
				pass
		return {'ok': True}

	async def _run_task(self, task: str, model: dict, params: dict) -> dict:
		from browser_use import Agent
		from browser_use.llm import ChatOpenAI

		emit({'event': 'step', 'data': {'phase': 'thinking', 'text': f"模型 {model['model']} 正在规划…"}})
		llm = ChatOpenAI(
			model['model'],
			api_key=model['apiKey'],
			base_url=model['baseUrl'],
			temperature=model.get('temperature'),
		)
		agent = Agent(
			task,
			llm=llm,
			browser=self.agent_browser,
			judge=False,
			highlight_actions=bool(params.get('highlightActions', True)),
		)
		started = time.time()
		# 首个 LLM 请求经常在 TLS 读上偶发断掉（ModelTimeoutError / ModelConnectionError），
		# 换个 Agent 实例重试一次基本就能过；真正配置错（401/402/404）不重试。
		transient = ('ModelTimeoutError', 'ModelConnectionError', 'ModelAPIError', 'APIConnectionError', 'ReadTimeout')
		last: Exception | None = None
		result = None
		for attempt in (1, 2):
			try:
				result = await agent.run(
					max_steps=int(params.get('maxSteps') or 60), timeout=float(params.get('timeout') or 1500)
				)
				break
			except asyncio.CancelledError:
				emit({'event': 'step', 'data': {'phase': 'cancelled', 'text': '任务已停止'}})
				raise
			except Exception as exc:
				last = exc
				name = type(exc).__name__
				if attempt == 1 and name in transient:
					log('task: 模型连接失败，重试一次 —', name, exc)
					emit({'event': 'step', 'data': {'phase': 'retry', 'text': f'模型连接超时，重试一次…（{name}）'}})
					await asyncio.sleep(2)
					agent = Agent(
						task,
						llm=llm,
						browser=self.agent_browser,
						judge=False,
						highlight_actions=bool(params.get('highlightActions', True)),
					)
					continue
				text = f'{name}: {exc}'.strip()
				emit({'event': 'step', 'data': {'phase': 'error', 'text': text}})
				hint = '模型服务连接不稳或超时' if name in transient else '任务执行失败'
				raise AdapterError('E303', f'{hint}（{name}）', text) from None
		if result is None:
			name = type(last).__name__ if last else 'UnknownError'
			raise AdapterError('E303', f'任务执行失败（{name}）', f'{name}: {last}' if last else '')

		payload = {
			'ok': result.status == 'completed',
			'status': result.status,
			'success': result.success,
			'text': result.final_result(),
			'steps': result.number_of_steps(),
			'usage': dict(result.usage),
			'costUsd': result.cost_usd,
			'durationS': round(time.time() - started, 1),
			'errors': result.errors(),
			'downloads': [str(p) for p in (result.downloads or [])],
		}
		emit({'event': 'step', 'data': {'phase': 'done', 'text': payload['text'] or result.status}})
		return payload

	# ---------- 模型 ----------

	async def model_ping(self, params: dict) -> dict:
		base = (params.get('baseUrl') or '').rstrip('/')
		key = params.get('apiKey') or ''
		name = params.get('model') or ''
		if not base or not key or not name:
			raise AdapterError('E302', '模型配置不完整', '')
		payload = {'model': name, 'messages': [{'role': 'user', 'content': 'ping'}], 'max_tokens': 1, 'stream': False}
		started = time.time()
		try:
			data = await asyncio.to_thread(
				http_json,
				base + '/chat/completions',
				float(params.get('timeout') or 30),
				payload,
				{'Authorization': f'Bearer {key}'},
			)
		except urllib.error.HTTPError as exc:
			body = ''
			try:
				body = exc.read().decode('utf-8', 'replace')
			except Exception:
				pass
			raise AdapterError('E302', f'模型返回 HTTP {exc.code}', body) from None
		except Exception as exc:
			raise AdapterError('E302', f'连不上模型服务：{type(exc).__name__}', str(exc)) from None
		return {
			'ok': True,
			'latencyMs': int((time.time() - started) * 1000),
			'model': (data or {}).get('model') or name,
			'usage': (data or {}).get('usage'),
		}


ROUTES = {
	'ping': Adapter.ping,
	'browser.start': Adapter.browser_start,
	'browser.stop': Adapter.browser_stop,
	'browser.screenshot': Adapter.browser_screenshot,
	'browser.goto': Adapter.browser_goto,
	'browser.show': Adapter.browser_show,
	'browser.hide': Adapter.browser_hide,
	'browser.resize': Adapter.browser_resize,
	'browser.embed': Adapter.browser_embed,
	'browser.place': Adapter.browser_place,
	'browser.popout': Adapter.browser_popout,
	'cast.start': Adapter.cast_start,
	'cast.stop': Adapter.cast_stop,
	'input.mouse': Adapter.input_mouse,
	'input.key': Adapter.input_key,
	'input.scroll': Adapter.input_scroll,
	'input.text': Adapter.input_text,
	'task.run': Adapter.task_run,
	'task.cancel': Adapter.task_cancel,
	'model.ping': Adapter.model_ping,
}


async def dispatch(adapter: Adapter, msg: dict) -> None:
	rid = msg.get('id')
	method = msg.get('method') or ''
	handler = ROUTES.get(method)
	if handler is None:
		emit({'id': rid, 'error': fail('E900', f'未知方法 {method}', '')})
		return
	try:
		result = await handler(adapter, msg.get('params') or {})
		emit({'id': rid, 'result': result})
	except AdapterError as exc:
		emit({'id': rid, 'error': exc.payload})
	except asyncio.CancelledError:
		emit({'id': rid, 'error': fail('E901', '已取消', method)})
	except Exception as exc:
		log('unhandled:', traceback.format_exc())
		emit({'id': rid, 'error': fail('E900', f'{type(exc).__name__}: {exc}', traceback.format_exc())})


def probe_once(deep: bool = False) -> dict:
	"""安装自检：只验证运行时齐不齐，不连浏览器、不读 stdin。

	注意：不要在这里 import browser_use —— 它会顺带把 browser-harness 的 daemon
	拉起来，而 daemon 在“没有控制台 + 管道 stdio”的父子进程里会卡满 60 秒。
	深层检查用 python adapter.py --probe --deep（人工排查时才用）。
	"""
	info: dict = {
		'ok': True,
		'adapter': ADAPTER_VERSION,
		'protocol': PROTOCOL,
		'python': sys.version.split()[0],
		'bits': 64 if sys.maxsize > 2**32 else 32,
		'exe': sys.executable,
	}
	if not sys.platform.startswith('win'):
		info.update({'ok': False, 'error': f'仅支持 Windows，当前 {sys.platform}'})
		return info
	try:
		import websockets
		info['websockets'] = getattr(websockets, '__version__', 'unknown')
	except Exception as exc:
		info.update({'ok': False, 'error': f'无法导入 websockets：{type(exc).__name__}: {exc}'})
		return info
	# 只查“在不在”，不执行 browser_use 的 __init__（那会起 daemon）
	try:
		import importlib.util
		spec = importlib.util.find_spec('browser_use')
	except Exception as exc:
		info.update({'ok': False, 'error': f'找不到 browser_use 包：{exc}'})
		return info
	if spec is None:
		info.update({'ok': False, 'error': 'site-packages 里没有 browser_use'})
		return info
	version = 'unknown'
	try:
		import importlib.metadata
		version = importlib.metadata.version('browser-use')
	except Exception:
		pass
	info['browserUse'] = version
	info['sitePackages'] = str(spec.origin or '')
	info['win32'] = bool(_win32())
	if deep:
		try:
			from browser_use import Agent, Browser  # noqa: F401
			from browser_use.llm import ChatOpenAI  # noqa: F401
			info['agentApi'] = 'ok'
		except Exception as exc:
			info.update({'ok': False, 'error': f'browser-use API 不兼容：{type(exc).__name__}: {exc}'})
	return info


async def main() -> None:
	os.environ.setdefault('PYDANTIC_AI_NO_BANNER', '1')
	os.environ.setdefault('BROWSER_USE_SETUP_LOGGING', 'false')
	adapter = Adapter()
	loop = asyncio.get_running_loop()
	queue: asyncio.Queue[str | None] = asyncio.Queue()

	def reader() -> None:
		for raw in sys.stdin.buffer:
			line = raw.decode('utf-8', 'replace').strip()
			if line:
				loop.call_soon_threadsafe(queue.put_nowait, line)
		loop.call_soon_threadsafe(queue.put_nowait, None)

	threading.Thread(target=reader, daemon=True).start()
	log('ready', ADAPTER_VERSION, 'python', sys.version.split()[0])
	emit({'event': 'ready', 'data': {'protocol': PROTOCOL, 'adapter': ADAPTER_VERSION}})

	tasks: set[asyncio.Task] = set()
	while True:
		line = await queue.get()
		if line is None:
			break
		try:
			msg = json.loads(line)
		except json.JSONDecodeError as exc:
			emit({'id': None, 'error': fail('E900', 'JSON 解析失败', str(exc))})
			continue
		t = asyncio.create_task(dispatch(adapter, msg))
		tasks.add(t)
		t.add_done_callback(tasks.discard)

	for t in list(tasks):
		t.cancel()
	await adapter.browser_stop({})


if __name__ == '__main__':
	try:
		sys.stdout.reconfigure(encoding='utf-8', newline='\n')
		sys.stderr.reconfigure(encoding='utf-8', newline='\n')
	except Exception:
		pass
	if '--probe' in sys.argv[1:]:
		res = probe_once(deep='--deep' in sys.argv[1:])
		sys.stdout.write(json.dumps(res, ensure_ascii=False) + '\n')
		sys.stdout.flush()
		sys.exit(0 if res.get('ok') else 1)
	asyncio.run(main())
