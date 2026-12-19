# -*- coding: utf-8 -*-
"""
Galgame_monster —— 启动器

拉起 TS 后端（apps/server）与迁移网关（apps/gateway），再用 Electron 窗口打开界面。
Python 不再常驻提供 HTTP 服务，仅在插件生态（data/plugins/*.py）与 Python 调试时按需使用。

用法： python main.py
退出： 关闭应用窗口即可；或在控制台按 Ctrl+C
"""
import faulthandler
import json
import os
import re
import secrets
import shutil
import socket
import subprocess
import sys
import threading
import time
import traceback

ROOT = os.path.dirname(os.path.abspath(__file__))


def _read_version():
    """版本唯一源：仓库根目录 version.json。"""
    try:
        with open(os.path.join(ROOT, "version.json"), "r", encoding="utf-8") as f:
            v = str((json.load(f) or {}).get("version") or "").strip()
        if re.match(r"^\d+\.\d+\.\d+", v):
            return v
    except Exception:
        pass
    return "3.9.8"


def _version4():
    """把版本号补成 exe 资源要求的四段版本（3.9.4 → 3.9.4.0）。"""
    parts = [p for p in _read_version().split(".") if p.isdigit()]
    while len(parts) < 4:
        parts.append("0")
    return ".".join(parts[:4])
TS_DIR = os.path.join(ROOT, "ts")
DATA_DIR = os.environ.get("GM_DATA_DIR") or os.path.join(ROOT, "data")
LOG_FILE = os.path.join(DATA_DIR, "app.log")
STATE_FILE = os.path.join(DATA_DIR, "server.json")
PORT_FILE = os.path.join(DATA_DIR, "app_port.txt")
LOG_MAX_BYTES = 8 * 1024 * 1024        # 启动时超过这个大小就把旧日志挪成 app.log.1
_LOG_FH = None
_OUT_FH = None
_CODE_FILES = ("main.py",
               "ts/apps/server/src/index.ts", "ts/apps/gateway/src/index.ts",
               "ts/apps/server/src/api/chat.ts", "ts/apps/server/src/api/speech.ts",
               "ts/apps/server/src/domain/scheduler.ts",
               "web/markdown.js", "web/chat.js", "web/stream/stream-core.js")
_AUMID_FALLBACK = "GalgameMonster.Desktop"
_APP_AUMID = _AUMID_FALLBACK           # 传给 Electron 壳的 AppUserModelID（任务栏 / 通知身份靠它）
AUMID_FILE = os.path.join(DATA_DIR, "aumid.txt")


def _log(msg):
    """最小启动/退出日志：pythonw 没有控制台，出问题时只能靠它。"""
    global _LOG_FH
    try:
        if _LOG_FH is None:
            os.makedirs(DATA_DIR, exist_ok=True)
            _LOG_FH = open(LOG_FILE, "a", encoding="utf-8")
        _LOG_FH.write(time.strftime("[%Y-%m-%d %H:%M:%S] ") + str(msg) + "\n")
        _LOG_FH.flush()
    except Exception:
        pass


try:
    os.makedirs(DATA_DIR, exist_ok=True)
    faulthandler.enable(open(LOG_FILE, "a", encoding="utf-8"))
except Exception:
    pass


def _pipe_output():
    """把 print / 未捕获异常的栈接到 app.log。

    只在「没有控制台」时接管（pythonw 下 sys.stdout 是 None）：所有诊断
    （[服务] xxx 出错、[压缩] 失败、[收尾] …）以前都静默丢掉，排障时等于瞎跑。
    用 `python main.py` 或在测试里导入本模块时不接管，输出行为不变。
    """
    global _OUT_FH
    if sys.stdout is not None and sys.stderr is not None:
        return
    try:
        os.makedirs(DATA_DIR, exist_ok=True)
        try:
            if os.path.getsize(LOG_FILE) > LOG_MAX_BYTES:
                os.replace(LOG_FILE, LOG_FILE + ".1")   # 只在启动时轮转，运行中不搬
        except OSError:
            pass
        _OUT_FH = open(LOG_FILE, "a", encoding="utf-8", buffering=1)   # 按行 flush
        sys.stdout = _OUT_FH
        sys.stderr = _OUT_FH
        # 崩溃栈也要跟着走：上面若刚轮转过，faulthandler 还握着旧文件的句柄
        try:
            faulthandler.enable(_OUT_FH)
        except Exception:
            pass
    except Exception:
        pass


_pipe_output()


# ============================================================
# 单实例：避免两个服务共用同一个浏览器配置目录，互相顶掉
# ============================================================

def _code_stamp():
    """关键代码的最新修改时间，用来判断旧实例是不是在跑旧代码。"""
    latest = 0.0
    for rel in _CODE_FILES:
        try:
            latest = max(latest, os.path.getmtime(os.path.join(ROOT, rel)))
        except OSError:
            pass
    return latest


def _read_state():
    try:
        with open(STATE_FILE, "r", encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else None
    except Exception:
        return None


# ============================================================
# 固定端口：localStorage 按「协议+主机+端口」隔离，端口每次变会导致
# 题库筛选、段位、错题本等本地数据读不到。记录上次端口并优先复用。
# ============================================================

def _read_preferred_port():
    try:
        with open(PORT_FILE, "r", encoding="utf-8") as f:
            port = int((f.read() or "").strip())
        return port if 1024 <= port <= 65535 else 0
    except Exception:
        return 0


def _port_free(port):
    """能连上说明已有服务在监听；连接被拒/超时则视为可用（避开 TIME_WAIT 误判）。"""
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.settimeout(0.3)
    try:
        s.connect(("127.0.0.1", port))
        return False
    except OSError:
        return True
    finally:
        s.close()


def _save_preferred_port(port):
    try:
        os.makedirs(os.path.dirname(PORT_FILE), exist_ok=True)
        with open(PORT_FILE, "w", encoding="utf-8") as f:
            f.write(str(int(port)))
    except Exception:
        pass


# ============================================================
# TS 运行时：迁移网关占用对外端口，TS 后端承担全部 HTTP 职责
#
# 浏览器 / CLI / 手机网关继续访问同一个对外端口，localStorage 不因迁移重置；
# 静态资源、分享页、图卡与 /api/* 全部由 TS 处理。
# Python 不再常驻，也不再提供任何回退；缺少 Bun / TS 依赖时直接启动失败。
# ============================================================

_TS_CHILDREN = []
_SHUTTING_DOWN = threading.Event()


def _bun_exe():
    """优先用发布包内置的 Bun，其次系统 PATH，最后 ~/.bun。"""
    override = os.environ.get("GM_BUN") or ""
    if override and os.path.isfile(override):
        return override
    for name in ("bun.exe", "bun"):
        p = os.path.join(ROOT, "runtime", "bun", name)
        if os.path.isfile(p):
            return p
    for name in ("bun", "bun.exe"):
        p = shutil.which(name)
        if p:
            return p
    cand = os.path.expanduser(r"~\.bun\bin\bun.exe")
    return cand if os.path.isfile(cand) else ""


def _ts_available():
    if not _bun_exe():
        return False
    if not os.path.isfile(os.path.join(TS_DIR, "apps", "gateway", "src", "index.ts")):
        return False
    return os.path.isdir(os.path.join(TS_DIR, "node_modules"))


def _python_exe():
    """给 TS 子进程用的 Python：优先当前解释器，pythonw 时换成同目录 python。"""
    exe = sys.executable or ""
    if exe.lower().endswith("pythonw.exe"):
        cand = exe[:-len("pythonw.exe")] + "python.exe"
        if os.path.isfile(cand):
            return cand
    return exe


def _stop_child(proc):
    if proc is None:
        return
    try:
        if proc.poll() is None:
            if os.name == "nt":
                subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                               timeout=10, stdout=subprocess.DEVNULL,
                               stderr=subprocess.DEVNULL,
                               creationflags=subprocess.CREATE_NO_WINDOW)
            else:
                proc.terminate()
            try:
                proc.wait(timeout=5)
            except Exception:
                proc.kill()
    except Exception:
        pass


def _start_child(cmd, env, pattern, name, timeout=45):
    """启动子进程并等它打印出端口；输出持续写进 app.log。"""
    kwargs = {"creationflags": subprocess.CREATE_NO_WINDOW} if os.name == "nt" else {}
    try:
        proc = subprocess.Popen(
            cmd, cwd=TS_DIR, env=env, stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT, text=True, encoding="utf-8",
            errors="replace", bufsize=1, **kwargs)
    except Exception as e:
        _log("[%s] 启动失败：%s" % (name, e))
        return None
    state = {"port": 0}
    ready = threading.Event()

    def _reader():
        try:
            for line in proc.stdout:
                line = line.rstrip()
                if line:
                    _log("[%s] %s" % (name, line))
                m = re.search(pattern, line)
                if m and not state["port"]:
                    state["port"] = int(m.group(1))
                    ready.set()
        except Exception as e:
            _log("[%s] 读取输出失败：%s" % (name, e))
        finally:
            ready.set()

    threading.Thread(target=_reader, daemon=True, name=name + "-out").start()
    if not ready.wait(timeout) or not state["port"] or proc.poll() is not None:
        _log("[%s] 未在 %s 秒内就绪（port=%s, code=%s）"
             % (name, timeout, state["port"], proc.poll()))
        _stop_child(proc)
        return None
    return proc, state["port"]


def _stop_ts_children():
    global _TS_CHILDREN
    for proc in reversed(_TS_CHILDREN):
        _stop_child(proc)
    _TS_CHILDREN = []


def _start_ts_stack(bind_port, token):
    """启动 TS 服务 + 迁移网关；成功返回 (ts_proc, gw_proc, public_port)，失败 None。"""
    if _SHUTTING_DOWN.is_set():
        return None
    bun = _bun_exe()
    env = dict(os.environ)
    env["GM_ROOT"] = ROOT
    env["GM_DATA_DIR"] = DATA_DIR
    env["GM_PORT"] = "0"
    env["GM_TOKEN"] = token
    py = _python_exe()
    if py:
        env["GM_PYTHON"] = py
        py_dir = os.path.dirname(py)
        env["PATH"] = py_dir + os.pathsep + env.get("PATH", "")
    for k in ("GM_TS_PORT", "GM_TS_TOKEN", "GM_GATEWAY_PORT",
              "GM_PY_PORT", "GM_PY_TOKEN"):
        env.pop(k, None)

    ts = _start_child([bun, "run", "apps/server/src/index.ts"], env,
                      r"serving (\d+)", "ts")
    if not ts:
        return None
    ts_proc, ts_port = ts

    gw_env = dict(env)
    gw_env["GM_GATEWAY_PORT"] = str(bind_port)
    gw_env["GM_TS_PORT"] = str(ts_port)
    gw_env["GM_TS_TOKEN"] = token
    gw = _start_child([bun, "run", "apps/gateway/src/index.ts"], gw_env,
                      r"\[gw\] serving (\d+)", "gw")
    if not gw:
        _stop_child(ts_proc)
        return None
    gw_proc, public_port = gw
    _log("[协作] TS=%s 网关=%s（Python 不再常驻）" % (ts_port, public_port))
    _TS_CHILDREN.extend([ts_proc, gw_proc])
    return ts_proc, gw_proc, public_port


def _watch_ts_stack(stack, bind_port, token, window_proc):
    """窗口存活期间监控 TS / 网关；异常退出时提示并自动重启一轮。

    以前只 wait Electron：Bun 崩溃后窗口还在，但所有 API 502，用户无感知。
    这里每 2 秒检查一次，退出后停掉另一半、按原端口与 token 重启，
    页面里的 TOKEN 仍然有效，不需要重新登录或刷新地址。
    """
    ts_proc, gw_proc = stack[0], stack[1]
    restarted = False
    while not _SHUTTING_DOWN.is_set() and window_proc.poll() is None:
        time.sleep(2.0)
        ts_code = ts_proc.poll()
        gw_code = gw_proc.poll()
        if ts_code is None and gw_code is None:
            continue
        _log("[协作] 子进程退出：ts=%s gw=%s" % (ts_code, gw_code))
        if _SHUTTING_DOWN.is_set():
            return
        if restarted:
            _message_box("后端服务已退出，请重新启动应用。")
            return
        _stop_ts_children()
        time.sleep(1.0)
        if _SHUTTING_DOWN.is_set():
            return
        new_stack = _start_ts_stack(bind_port, token)
        if not new_stack:
            _log("[协作] 自动重启失败")
            _message_box("后端服务自动重启失败，请重新启动应用。")
            return
        if _SHUTTING_DOWN.is_set():
            _stop_ts_children()
            return
        restarted = True
        ts_proc, gw_proc = new_stack[0], new_stack[1]
        _write_state(new_stack[2], token)
        _log("[协作] 已自动重启一轮：网关端口 %s" % new_stack[2])


def _write_state(port, token=""):
    try:
        # token 写进 runtime 文件是给 CLI 客户端用的：它和界面共用同一套 API，
        # 但拿不到页面里注入的 __TOKEN__。文件在用户自己的 data/ 下，权限随目录。
        payload = {"pid": os.getpid(), "port": int(port),
                   "token": str(token or ""),
                   "started": time.time(), "code_stamp": _code_stamp()}
        with open(STATE_FILE, "w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False)
    except Exception as e:
        _log("write state failed: %s" % e)


def _clear_state(force=False):
    """只清理自己的状态文件；force=True 用于清理已死实例的残留。"""
    st = _read_state()
    if not force and st and int(st.get("pid") or 0) != os.getpid():
        return
    try:
        os.remove(STATE_FILE)
    except OSError:
        pass


def _pid_alive(pid):
    try:
        pid = int(pid)
    except (TypeError, ValueError):
        return False
    if pid <= 0:
        return False
    try:
        if os.name == "nt":
            import ctypes
            h = ctypes.windll.kernel32.OpenProcess(0x1000, False, pid)
            if h:
                ctypes.windll.kernel32.CloseHandle(h)
                return True
            return False
        os.kill(pid, 0)
        return True
    except Exception:
        return False


def _pid_is_python(pid):
    """Windows：确认该 PID 的镜像名是 python，避免 PID 被系统复用后误判成旧实例。"""
    if os.name != "nt":
        return True
    import ctypes
    from ctypes import wintypes
    PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
    h = ctypes.windll.kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, int(pid))
    if not h:
        return False
    try:
        buf = ctypes.create_unicode_buffer(32768)
        size = wintypes.DWORD(len(buf))
        if not ctypes.windll.kernel32.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(size)):
            return False
        return os.path.basename(buf.value).lower() in ("python.exe", "pythonw.exe", "python3.exe")
    except Exception:
        return False
    finally:
        ctypes.windll.kernel32.CloseHandle(h)


def _port_alive(port):
    try:
        with socket.create_connection(("127.0.0.1", int(port)), timeout=1):
            return True
    except Exception:
        return False


def _kill_stale_tree(pid):
    """结束「进程还活着、但服务已不在监听」的旧实例（连同子进程）。

    以前这里只弹框让用户去任务管理器杀：venv 的 pythonw 会再拉起一个子 pythonw，
    杀掉父进程后子进程还在，于是「怎么关都关不掉、也起不来新实例」。
    """
    try:
        pid = int(pid)
    except (TypeError, ValueError):
        return
    if pid <= 0 or pid == os.getpid() or not _pid_is_python(pid):
        return
    try:
        kwargs = {"creationflags": subprocess.CREATE_NO_WINDOW} if os.name == "nt" else {}
        subprocess.run(["taskkill", "/PID", str(pid), "/T", "/F"], timeout=10,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, **kwargs)
    except Exception as e:                       # noqa: BLE001
        _log("kill stale %s failed: %s" % (pid, e))
    for _ in range(30):                          # 最多等 3 秒确认它消失
        if not _pid_alive(pid):
            break
        time.sleep(0.1)


def _message_box(text):
    try:
        import ctypes
        ctypes.windll.user32.MessageBoxW(0, text, "Galgame_monster", 0x40)
    except Exception:
        print(text)


_ELECTRON_MISSING = (
    "无法启动应用窗口：Electron 窗口壳不可用。\n\n"
    "请确认 desktop/node_modules 已安装（在 desktop 目录执行 npm install），"
    "或使用包含 desktop/node_modules 的发布包，然后重试。"
)


def _read_lnk_aumid(lnk):
    """读取 .lnk 的 System.AppUserModel.ID；文件不存在或失败返回空串。

    WScript.Shell 读不到这个属性，只能走 COM（IShellLinkW + IPropertyStore）。
    """
    if os.name != "nt" or not lnk or not os.path.isfile(lnk):
        return ""
    try:
        import ctypes
        from ctypes import wintypes

        class GUID(ctypes.Structure):
            _fields_ = [("Data1", wintypes.DWORD), ("Data2", wintypes.WORD),
                        ("Data3", wintypes.WORD), ("Data4", ctypes.c_ubyte * 8)]

        class PROPERTYKEY(ctypes.Structure):
            _fields_ = [("fmtid", GUID), ("pid", wintypes.DWORD)]

        class PROPVARIANT(ctypes.Structure):
            # 只关心 VT_LPWSTR：指针在偏移 8
            _fields_ = [("vt", wintypes.USHORT), ("_r1", wintypes.WORD),
                        ("_r2", wintypes.WORD), ("_r3", wintypes.WORD),
                        ("p", ctypes.c_void_p), ("_pad", ctypes.c_void_p)]

        def guid(text):
            g = GUID()
            ctypes.windll.ole32.CLSIDFromString(ctypes.c_wchar_p(text), ctypes.byref(g))
            return g

        def vtable(obj):
            head = ctypes.cast(obj, ctypes.POINTER(ctypes.POINTER(ctypes.c_void_p))).contents
            return ctypes.cast(head, ctypes.POINTER(ctypes.c_void_p))

        def fn(obj, index, *arg_types):
            proto = ctypes.WINFUNCTYPE(ctypes.HRESULT, ctypes.c_void_p, *arg_types)
            return proto(vtable(obj)[index])

        def query(obj, iid):
            proto = ctypes.WINFUNCTYPE(ctypes.HRESULT, ctypes.c_void_p,
                                       ctypes.POINTER(GUID), ctypes.POINTER(ctypes.c_void_p))
            out = ctypes.c_void_p()
            hr = proto(vtable(obj)[0])(obj, ctypes.byref(iid), ctypes.byref(out))
            if hr != 0:
                raise OSError("QueryInterface 失败：0x%08x" % (hr & 0xFFFFFFFF))
            return out

        ole32 = ctypes.windll.ole32
        ole32.CoInitialize(None)
        link = ctypes.c_void_p()
        hr = ole32.CoCreateInstance(
            ctypes.byref(guid("{00021401-0000-0000-C000-000000000046}")), None, 1,
            ctypes.byref(guid("{0000010B-0000-0000-C000-000000000046}")),   # IID_IPersistFile
            ctypes.byref(link))
        if hr != 0:
            _log("read aumid: CoCreateInstance 0x%08x" % (hr & 0xFFFFFFFF))
            return ""
        try:
            fn(link, 5, ctypes.c_wchar_p, ctypes.c_int)(link, lnk, 0)   # IPersistFile::Load
            # 必须先 QI 到 IShellLinkW 再取属性存储，否则读出来是 VT_EMPTY（实测）
            shell = query(link, guid("{000214F9-0000-0000-C000-000000000046}"))
            try:
                store = query(shell, guid("{886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99}"))
                try:
                    key = PROPERTYKEY()
                    key.fmtid = guid("{9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3}")
                    key.pid = 5
                    pv = PROPVARIANT()
                    # IPropertyStore::GetValue = 5
                    fn(store, 5, ctypes.POINTER(PROPERTYKEY), ctypes.POINTER(PROPVARIANT))(
                        store, ctypes.byref(key), ctypes.byref(pv))
                    if pv.vt == 31 and pv.p:
                        text = ctypes.wstring_at(pv.p) or ""
                        ole32.PropVariantClear(ctypes.byref(pv))
                        return text
                finally:
                    fn(store, 2)(store)                                # Release
            finally:
                fn(shell, 2)(shell)
        finally:
            fn(link, 2)(link)
    except Exception as e:                  # noqa: BLE001  读不到就用兜底 ID
        _log("read aumid failed: %s" % e)
    return ""


def _pinned_aumid():
    """任务栏固定项上的 AUMID；没有固定项时返回空串。"""
    lnk = os.path.join(os.environ.get("APPDATA") or "", "Microsoft", "Internet Explorer",
                       "Quick Launch", "User Pinned", "TaskBar", "Galgame_monster.lnk")
    return _read_lnk_aumid(lnk)


def _start_menu_lnk():
    return os.path.join(os.environ.get("APPDATA") or "", "Microsoft", "Windows",
                        "Start Menu", "Programs", "Galgame_monster.lnk")


def _pythonw_exe():
    """快捷方式优先用 pythonw：从控制台启动时 sys.executable 是 python.exe。"""
    exe = sys.executable or ""
    if exe.lower().endswith("python.exe"):
        cand = exe[:-len("python.exe")] + "pythonw.exe"
        if os.path.isfile(cand):
            return cand
    return exe


def _ensure_app_identity(aumid):
    """把 AUMID 注册到 HKCU，让通知中心 / 设置页显示我们的应用名和图标。"""
    if os.name != "nt" or not aumid:
        return
    try:
        import winreg
        key_path = r"Software\Classes\AppUserModelId\%s" % aumid
        with winreg.CreateKeyEx(winreg.HKEY_CURRENT_USER, key_path, 0,
                                winreg.KEY_SET_VALUE) as key:
            winreg.SetValueEx(key, "DisplayName", 0, winreg.REG_SZ, "Galgame_monster")
            icon = os.path.join(ROOT, "app.ico")
            if os.path.isfile(icon):
                winreg.SetValueEx(key, "IconUri", 0, winreg.REG_SZ, icon)
    except Exception as e:                  # noqa: BLE001  注册失败不影响启动
        _log("aumid registry failed: %s" % e)


def _ensure_start_menu_shortcut(aumid):
    """让开始菜单快捷方式的 AUMID 与运行时一致；通知身份按这个快捷方式解析。"""
    if os.name != "nt" or not aumid:
        return
    lnk = _start_menu_lnk()
    if _read_lnk_aumid(lnk) == aumid:
        return
    script = os.path.join(ROOT, "scripts", "make_shortcut.ps1")
    if not os.path.isfile(script):
        _log("start menu shortcut skipped: make_shortcut.ps1 missing")
        return
    cmd = ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script,
           "-OutDir", os.path.dirname(lnk), "-Aumid", aumid,
           "-Target", _pythonw_exe(), "-Arguments", '"%s"' % os.path.join(ROOT, "main.py"),
           "-Icon", os.path.join(ROOT, "app.ico"), "-WorkDir", ROOT]
    kwargs = {"creationflags": subprocess.CREATE_NO_WINDOW} if os.name == "nt" else {}
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8",
                           errors="replace", timeout=30, **kwargs)
        out = (r.stderr or r.stdout or "").strip()
        if r.returncode != 0:
            _log("start menu shortcut failed: %s" % out)
        else:
            _log("start menu shortcut updated: aumid=%s" % aumid)
    except Exception as e:                  # noqa: BLE001  写不了就继续用兜底身份
        _log("start menu shortcut failed: %s" % e)


def _write_aumid_file(aumid):
    """计划任务（notify.ps1）在应用关闭后读这个文件，沿用同一个通知身份。"""
    try:
        os.makedirs(DATA_DIR, exist_ok=True)
        with open(AUMID_FILE, "w", encoding="utf-8") as f:
            f.write(aumid or "")
    except Exception as e:                  # noqa: BLE001
        _log("aumid file failed: %s" % e)


_EXE_NAME = "Galgame_monster.exe"
_EXE_PATCH_REV = "3"       # 版本信息 + 图标；改资源逻辑时递增，触发重做


def _version_info_bytes():
    """构造 VS_VERSIONINFO 资源：让任务管理器显示项目名而不是 Electron。"""
    import struct

    def utf16(s):
        return str(s).encode("utf-16-le")

    def align4(b):
        return b + b"\x00" * ((4 - len(b) % 4) % 4)

    def node(key, value=b"", value_len=0, wtype=0, children=b""):
        head = struct.pack("<HHH", 0, value_len, wtype) + utf16(key) + b"\x00\x00"
        body = align4(head)
        if value:
            body += value
            body = align4(body)
        body += children
        body = align4(body)
        return struct.pack("<H", len(body)) + body[2:]

    def string(key, value):
        return node(key, utf16(value) + b"\x00\x00", len(str(value)) + 1, 1)

    strings = [
        ("CompanyName", "Galgame_monster"),
        ("FileDescription", "Galgame_monster"),
        ("FileVersion", _version4()),
        ("InternalName", "Galgame_monster"),
        ("LegalCopyright", "Copyright (C) Galgame_monster"),
        ("OriginalFilename", _EXE_NAME),
        ("ProductName", "Galgame_monster"),
        ("ProductVersion", _version4()),
    ]
    table = node("040904B0", wtype=1,
                 children=b"".join(string(k, v) for k, v in strings))
    string_info = node("StringFileInfo", wtype=1, children=table)
    translation = node("Translation", struct.pack("<HH", 0x0409, 1200), 4, 0)
    var_info = node("VarFileInfo", wtype=1, children=translation)
    fixed = struct.pack(
        "<13I",
        0xFEEF04BD, 0x00010000, 0x00010000, 0x00000000,
        0x00010000, 0x00000000, 0x0000003F, 0x00000000,
        0x00040004, 0x00000001, 0x00000000, 0x00000000, 0x00000000,
    )
    return node("VS_VERSION_INFO", fixed, len(fixed), 0, string_info + var_info)


def _ico_frames(path):
    """读 .ico 的每一帧：(宽, 高, 调色板数, planes, bpp, 图像字节)。"""
    import struct

    try:
        with open(path, "rb") as f:
            blob = f.read()
        reserved, typ, count = struct.unpack_from("<HHH", blob, 0)
        if reserved != 0 or typ != 1 or count <= 0:
            return []
        frames = []
        for i in range(count):
            off = 6 + i * 16
            if off + 16 > len(blob):
                break
            w, h, cc, _res, planes, bpp, size, offset = struct.unpack_from(
                "<BBBBHHII", blob, off)
            if size <= 0 or offset + size > len(blob):
                continue
            frames.append((w, h, cc, planes, bpp, blob[offset:offset + size]))
        return frames
    except Exception as e:                  # noqa: BLE001  读不到图标就只写版本号
        _log("read ico failed: %s" % e)
        return []


def _patch_exe_metadata(path, ico_path):
    """写入版本信息与图标资源（RT_VERSION / RT_GROUP_ICON / RT_ICON）。"""
    import ctypes
    import struct
    from ctypes import wintypes

    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    begin = k32.BeginUpdateResourceW
    begin.argtypes = [wintypes.LPCWSTR, wintypes.BOOL]
    begin.restype = wintypes.HANDLE
    update = k32.UpdateResourceW
    update.argtypes = [wintypes.HANDLE, ctypes.c_void_p, ctypes.c_void_p,
                       wintypes.WORD, ctypes.c_void_p, wintypes.DWORD]
    update.restype = wintypes.BOOL
    end = k32.EndUpdateResourceW
    end.argtypes = [wintypes.HANDLE, wintypes.BOOL]
    end.restype = wintypes.BOOL

    frames = _ico_frames(ico_path)
    group = b""
    if frames:
        group = struct.pack("<HHH", 0, 1, len(frames))
        for i, (w, h, cc, planes, bpp, image) in enumerate(frames, 1):
            group += struct.pack("<BBBBHHIH", w, h, cc, 0, planes, bpp,
                                 len(image), i)

    data = _version_info_bytes()
    handle = begin(path, False)
    if not handle:
        raise OSError("BeginUpdateResource failed: %s" % ctypes.get_last_error())
    ok = update(handle, ctypes.c_void_p(16), ctypes.c_void_p(1), 0x0409,
                data, len(data))
    if ok and frames:
        try:
            for i, (_w, _h, _cc, _p, _b, image) in enumerate(frames, 1):
                if not update(handle, ctypes.c_void_p(3), ctypes.c_void_p(i),
                              0x0409, image, len(image)):
                    raise OSError("UpdateResource RT_ICON failed: %s"
                                  % ctypes.get_last_error())
            if not update(handle, ctypes.c_void_p(14), ctypes.c_void_p(1),
                          0x0409, group, len(group)):
                raise OSError("UpdateResource RT_GROUP_ICON failed: %s"
                              % ctypes.get_last_error())
        except Exception as e:              # noqa: BLE001  版本信息仍要提交
            _log("exe icon patch failed: %s" % e)
    ended = end(handle, not ok)
    if not ok or not ended:
        raise OSError("UpdateResource failed: %s" % ctypes.get_last_error())


def _prepare_electron_exe(exe):
    """复制一份带项目版本信息与图标的 exe；失败时回退原始 electron.exe。"""
    if os.name != "nt":
        return exe
    custom = os.path.join(os.path.dirname(exe), _EXE_NAME)
    marker = custom + ".patched"
    ico = os.path.join(ROOT, "app.ico")
    try:
        if (os.path.isfile(custom) and os.path.isfile(marker)
                and os.path.getmtime(custom) >= os.path.getmtime(exe)):
            with open(marker, "r", encoding="utf-8") as f:
                if f.read().strip() == _EXE_PATCH_REV:
                    return custom
    except OSError:
        pass
    try:
        t0 = time.time()
        shutil.copy2(exe, custom)
        _patch_exe_metadata(custom, ico)
        with open(marker, "w", encoding="utf-8") as f:
            f.write(_EXE_PATCH_REV)
        _log("electron exe ready: %s (%.1fs)" % (custom, time.time() - t0))
        return custom
    except Exception as e:                  # noqa: BLE001  改了名也能用，尽量不阻断启动
        _log("electron exe patch failed: %s" % e)
        try:
            if os.path.isfile(marker):
                os.remove(marker)
        except OSError:
            pass
        return custom if os.path.isfile(custom) else exe


def _electron_shell():
    """Electron 窗口壳是否就绪；未就绪返回 None（不再回退浏览器 --app）。

    发布包可以删掉原始 electron.exe，只保留已改好图标/版本信息的
    Galgame_monster.exe（+ .patched 标记），能少带约 238MB 重复可执行文件。
    """
    if os.name != "nt":
        return None
    dist = os.path.join(ROOT, "desktop", "node_modules", "electron", "dist")
    exe = os.path.join(dist, "electron.exe")
    custom = os.path.join(dist, _EXE_NAME)
    marker = custom + ".patched"
    js = os.path.join(ROOT, "desktop", "main.js")
    if not os.path.isfile(js):
        return None
    if os.path.isfile(custom):
        fresh = False
        try:
            if os.path.isfile(marker):
                with open(marker, "r", encoding="utf-8") as f:
                    fresh = f.read().strip() == _EXE_PATCH_REV
            if fresh and os.path.isfile(exe):
                fresh = os.path.getmtime(custom) >= os.path.getmtime(exe)
        except OSError:
            fresh = False
        if fresh or not os.path.isfile(exe):
            return custom, js
    if os.path.isfile(exe):
        return _prepare_electron_exe(exe), js
    return None


def open_app_window(url):
    """只用 Electron 壳打开窗口；返回 (Popen|None, 是否 Electron)。"""
    shell = _electron_shell()
    if not shell:
        print("[启动] 未找到 Electron 窗口壳：desktop/node_modules/electron/dist/electron.exe")
        return None, False
    exe, js = shell
    try:
        env = dict(os.environ)
        if _APP_AUMID:
            env["GM_AUMID"] = _APP_AUMID     # desktop/main.js 用它设置通知 / 任务栏身份
        return subprocess.Popen([exe, js, url], env=env), True
    except Exception as e:
        print(f"[启动] Electron 壳启动失败：{e}")
        return None, False


def _open_arg(argv):
    """解析右键菜单传入的 `--open <目录>`（也接受 `--open=<目录>`）。"""
    for i, a in enumerate(argv):
        if a == "--open" and i + 1 < len(argv):
            return argv[i + 1]
        if a.startswith("--open="):
            return a.split("=", 1)[1]
    return ""


def _set_open_request(path):
    """登记「用 Galgame Monster 打开这个目录」；TS 的 /api/state 会读取它。"""
    if not path:
        return
    try:
        target = os.path.join(DATA_DIR, "open_request.json")
        os.makedirs(DATA_DIR, exist_ok=True)
        with open(target, "w", encoding="utf-8") as f:
            json.dump({"path": path, "ts": time.time()}, f, ensure_ascii=False)
        _log("pending open: %s (ok=True)" % path)
    except Exception as e:                 # noqa: BLE001  投递失败不该阻断启动
        _log("pending open failed: %s" % e)


def main():
    global _APP_AUMID
    _log("start main.py; python=%s" % sys.executable)
    # 优先沿用任务栏固定项的 AUMID，窗口才会并进那条按钮。同一 AUMID 还必须
    # 有开始菜单快捷方式并把 DisplayName / IconUri 注册到 HKCU，Windows 通知
    # 才会显示 app.ico + Galgame_monster，而不是 electron.exe 的默认身份。
    _APP_AUMID = _pinned_aumid() or _AUMID_FALLBACK
    _ensure_app_identity(_APP_AUMID)
    _ensure_start_menu_shortcut(_APP_AUMID)
    _write_aumid_file(_APP_AUMID)
    _log("aumid=%s" % _APP_AUMID)
    open_path = _open_arg(sys.argv[1:])
    # 单实例：已有实例在跑就不再起第二个服务（否则两个服务会争同一份 data/，
    # 表现为输出中途终止 / 状态互相覆盖）
    st = _read_state()
    old_pid = int(st.get("pid") or 0) if st else 0
    # 跳过自身 PID：Windows 会把刚释放的 PID 再分配给新进程，否则上一次运行残留的
    # 记录会指到「自己」，表现为误报「旧实例仍在运行，但端口没有响应」。
    if st and old_pid != os.getpid() and _pid_alive(old_pid) and _pid_is_python(old_pid):
        port = st.get("port")
        url = "http://127.0.0.1:%s/" % port
        if _port_alive(port):
            current, old = _code_stamp(), float(st.get("code_stamp") or 0)
            if old and current > old + 0.5:
                _log("code updated (%.0f > %.0f); ask user to close old instance"
                     % (current, old))
                _message_box("检测到代码已更新，但旧实例仍在运行。\n\n"
                             "请先关闭旧的应用窗口，再重新启动，"
                             "否则新功能不会生效。")
                return
            _log("already running pid=%s port=%s; opening existing window"
                 % (st.get("pid"), port))
            _set_open_request(open_path)
            if open_app_window(url)[0] is None:
                _message_box(_ELECTRON_MISSING)
            return
        # 进程还在、但端口已经没人监听：典型是退出流程被残留线程卡住留下的僵尸。
        # 直接清掉进程树并继续启动，不再让用户去任务管理器里猜该杀哪一个。
        _log("existing pid=%s port=%s not responding; killing stale tree"
             % (st.get("pid"), port))
        _kill_stale_tree(old_pid)
        _clear_state(force=True)
    if st:
        _log("stale state pid=%s; removing" % st.get("pid"))
        _clear_state(force=True)

    preferred = _read_preferred_port()
    preferred_free = bool(preferred) and _port_free(preferred)
    public_hint = preferred if preferred_free else 0
    app_token = secrets.token_urlsafe(18)
    _log("preferred port=%s public_hint=%s" % (preferred, public_hint))
    _set_open_request(open_path)
    if not _ts_available():
        msg = ("无法启动 TS 后端：缺少 runtime/bun 或 ts/node_modules。\n"
               "请先补齐运行依赖（发布包自带；源码开发需在 ts/ 目录执行 bun install）。")
        _log(msg)
        _message_box(msg)
        raise RuntimeError(msg)
    stack = _start_ts_stack(public_hint, app_token)
    if not stack:
        msg = "TS 后端启动失败，详见 data/app.log。"
        _log(msg)
        _message_box(msg)
        raise RuntimeError(msg)
    public_port = stack[2]
    _save_preferred_port(public_port)
    _write_state(public_port, app_token)
    _log("server listening on 127.0.0.1:%d (ts)" % public_port)
    url = f"http://127.0.0.1:{public_port}/"

    print("=" * 56)
    print("  Galgame_monster 已启动")
    print(f"  地址：{url}")
    print("  关闭应用窗口会最小化到托盘，从托盘菜单退出；控制台 Ctrl+C 亦可")
    print("=" * 56)

    proc, used_shell = open_app_window(url)
    _log("app window pid=%s shell=%s" % (getattr(proc, "pid", None), used_shell))

    if proc is None:
        _message_box(_ELECTRON_MISSING)
        raise RuntimeError("缺少 Electron 窗口壳")

    # 窗口存活期间监控 TS / 网关；Bun 崩溃时自动重启一次，避免静默 502
    threading.Thread(target=_watch_ts_stack,
                     args=(stack, public_port, app_token, proc),
                     daemon=True, name="ts-watch").start()

    # 稍等片刻：若 Electron 进程立刻退出，说明窗口没起来，保留服务等 Ctrl+C
    time.sleep(2.5)
    if proc.poll() is not None:
        print("[提示] Electron 窗口已退出，服务保持运行；按 Ctrl+C 退出。")
        try:
            while True:
                time.sleep(1)
        except KeyboardInterrupt:
            pass
    else:
        try:
            proc.wait()
        except KeyboardInterrupt:
            pass

    # 窗口真正退出（托盘「退出」/ 无托盘时关窗）= 立即停止：
    # 不再等生成中的任务，也不再留 5 秒重连窗口。
    # 后台保活曾在关窗后继续跑最多 10 分钟（或无限等），带来一堆「关不掉 /
    # 后台运行中 / 重开连不上」的问题；现在窗口一关就退出进程。
    _log("browser window exited (code=%s); shutting down now"
         % (getattr(proc, "returncode", None) if proc is not None else "n/a"))
    _SHUTTING_DOWN.set()
    _stop_ts_children()
    # 故意不删 state 文件：如果退出时还有残留线程把进程卡住，下一次启动
    # 会看到「pid 活着但端口没响应」，从而把这只僵尸连同子进程一起收掉。
    # 正常退出的情况，pid 已不存在，下次启动按 stale 处理即可。
    _log("server stopped")
    print("已退出。", flush=True)
    # 还有一些残留的非守护线程（线程池 / 第三方库）会让解释器在退出时一直 join，
    # 表现成「日志已经写了 server stopped，但 pythonw 进程还在」的僵尸。
    # 这里强制收尾，保证窗口一关进程就真的结束。
    os._exit(0)


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        _stop_ts_children()
        _clear_state()
        _log("FATAL: %s\n%s" % (e, traceback.format_exc()))
        print(f"启动失败：{e}")
        sys.exit(1)
