/**
 * 应用窗口标题栏配色（对齐 app/winframe.py，Windows only）。
 *
 * 正常启动走 Electron 壳时不需要（顶栏网页自绘）；API 保留给兼容场景。
 * 找不到窗口 / 非 Windows / 系统不支持时静默失败。
 * Python 用 ctypes，这里用 Bun 的 FFI 直接调 user32 / kernel32 / dwmapi。
 */
import { dlopen, FFIType, JSCallback, ptr } from "bun:ffi";

const TITLE_KEYWORD = "Galgame_monster";
const BROWSER_EXES = new Set(["msedge.exe", "chrome.exe"]);

const DWMWA_USE_IMMERSIVE_DARK_MODE = 20;
const DWMWA_USE_IMMERSIVE_DARK_MODE_OLD = 19;
const DWMWA_CAPTION_COLOR = 35;
const DWMWA_TEXT_COLOR = 36;

/** #rrggbb → Windows COLORREF（0x00BBGGRR）；非法返回 0。 */
export function colorRef(hex: unknown): number {
  let s = String(hex ?? "").replace(/^#/, "");
  if (s.length === 3) s = s.split("").map((c) => c + c).join("");
  if (s.length !== 6) return 0;
  const r = Number.parseInt(s.slice(0, 2), 16);
  const g = Number.parseInt(s.slice(2, 4), 16);
  const b = Number.parseInt(s.slice(4, 6), 16);
  if (![r, g, b].every((n) => Number.isFinite(n))) return 0;
  return ((b << 16) | (g << 8) | r) >>> 0;
}

interface Native {
  EnumWindows: (cb: unknown, lparam: number) => number;
  IsWindowVisible: (hwnd: number) => number;
  GetWindowTextLengthW: (hwnd: number) => number;
  GetWindowTextW: (hwnd: number, buf: unknown, len: number) => number;
  GetWindowThreadProcessId: (hwnd: number, pid: unknown) => number;
  OpenProcess: (access: number, inherit: number, pid: number) => number;
  QueryFullProcessImageNameW: (h: number, flags: number, buf: unknown, size: unknown) => number;
  CloseHandle: (h: number) => number;
  DwmSetWindowAttribute: (hwnd: number, attr: number, value: unknown, size: number) => number;
}

let native: Native | null = null;

function loadNative(): Native | null {
  if (process.platform !== "win32") return null;
  if (native) return native;
  try {
    const user32 = dlopen("user32.dll", {
      EnumWindows: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      IsWindowVisible: { args: [FFIType.ptr], returns: FFIType.i32 },
      GetWindowTextLengthW: { args: [FFIType.ptr], returns: FFIType.i32 },
      GetWindowTextW: { args: [FFIType.ptr, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
      GetWindowThreadProcessId: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.u32 },
    });
    const kernel32 = dlopen("kernel32.dll", {
      OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.ptr },
      QueryFullProcessImageNameW: {
        args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr],
        returns: FFIType.i32,
      },
      CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
    });
    const dwmapi = dlopen("dwmapi.dll", {
      DwmSetWindowAttribute: {
        args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.u32],
        returns: FFIType.i32,
      },
    });
    native = {
      EnumWindows: user32.symbols.EnumWindows as unknown as Native["EnumWindows"],
      IsWindowVisible: user32.symbols.IsWindowVisible as unknown as Native["IsWindowVisible"],
      GetWindowTextLengthW:
        user32.symbols.GetWindowTextLengthW as unknown as Native["GetWindowTextLengthW"],
      GetWindowTextW: user32.symbols.GetWindowTextW as unknown as Native["GetWindowTextW"],
      GetWindowThreadProcessId:
        user32.symbols.GetWindowThreadProcessId as unknown as Native["GetWindowThreadProcessId"],
      OpenProcess: kernel32.symbols.OpenProcess as unknown as Native["OpenProcess"],
      QueryFullProcessImageNameW:
        kernel32.symbols.QueryFullProcessImageNameW as unknown as Native[
          "QueryFullProcessImageNameW"],
      CloseHandle: kernel32.symbols.CloseHandle as unknown as Native["CloseHandle"],
      DwmSetWindowAttribute:
        dwmapi.symbols.DwmSetWindowAttribute as unknown as Native["DwmSetWindowAttribute"],
    };
    return native;
  } catch {
    native = null;
    return null;
  }
}

function wideText(buf: Uint16Array, chars: number): string {
  const safe = Math.max(0, Math.min(chars, buf.length));
  return Buffer.from(buf.buffer, buf.byteOffset, safe * 2).toString("utf16le");
}

function pidExeName(api: Native, pid: number): string {
  if (!pid) return "";
  const h = api.OpenProcess(0x1000, 0, pid);
  if (!h) return "";
  try {
    const buf = new Uint16Array(32768);
    const size = new Int32Array([buf.length]);
    if (!api.QueryFullProcessImageNameW(h, 0, ptr(buf), ptr(size))) return "";
    const full = wideText(buf, size[0] ?? 0);
    return full.split(/[\\/]/).pop()?.toLowerCase() ?? "";
  } catch {
    return "";
  } finally {
    try {
      api.CloseHandle(h);
    } catch {
      /* ignore */
    }
  }
}

/** 找应用窗口：标题必须完全等于 title，且所属进程是 msedge / chrome。 */
function findHwnd(api: Native, title: string): number {
  let found = 0;
  try {
    const cb = new JSCallback((hwnd: bigint) => {
      try {
        const h = Number(hwnd);
        if (!api.IsWindowVisible(h)) return true;
        const n = api.GetWindowTextLengthW(h);
        if (n <= 0) return true;
        const buf = new Uint16Array(n + 1);
        api.GetWindowTextW(h, ptr(buf), n + 1);
        if (wideText(buf, n).trim() !== title) return true;
        const pid = new Int32Array([0]);
        api.GetWindowThreadProcessId(h, ptr(pid));
        if (!BROWSER_EXES.has(pidExeName(api, pid[0] ?? 0))) return true;
        found = h;
      } catch {
        /* 单个窗口出错不影响枚举 */
      }
      return true;
    }, {
      args: [FFIType.u64, FFIType.u64],
      returns: FFIType.bool,
    });
    try {
      api.EnumWindows(cb.ptr, 0);
    } finally {
      cb.close();
    }
  } catch {
    return 0;
  }
  return found;
}

/** 给应用窗口设置标题栏颜色；成功返回 true。 */
export function applyWindowTheme(
  dark: boolean, bgHex = "", title = TITLE_KEYWORD,
): boolean {
  const api = loadNative();
  if (!api) return false;
  const hwnd = findHwnd(api, title);
  if (!hwnd) return false;
  try {
    const flag = new Int32Array([dark ? 1 : 0]);
    let ok = api.DwmSetWindowAttribute(hwnd, DWMWA_USE_IMMERSIVE_DARK_MODE, ptr(flag), 4);
    if (ok !== 0) {
      ok = api.DwmSetWindowAttribute(
        hwnd, DWMWA_USE_IMMERSIVE_DARK_MODE_OLD, ptr(flag), 4,
      );
    }
    if (bgHex) {
      const col = new Uint32Array([colorRef(bgHex)]);
      api.DwmSetWindowAttribute(hwnd, DWMWA_CAPTION_COLOR, ptr(col), 4);
      const text = new Uint32Array([colorRef(dark ? "#ffffff" : "#1f1f1f")]);
      api.DwmSetWindowAttribute(hwnd, DWMWA_TEXT_COLOR, ptr(text), 4);
    }
    return true;
  } catch {
    return false;
  }
}
