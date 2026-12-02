/**
 * Python 插件宿主桥（TS 侧）：插件仍然是 Python 代码，TS 只负责起子进程。
 *
 * 为什么不在 TS 里重写插件 ABI：`data/plugins/**` 的约定是
 * `from app.capabilities import capability` + `register()`，属于既有生态，
 * 重写会让已安装插件全部失效。这里保持 Python 侧不变，只把调用搬进子进程。
 *
 * 宿主协议（一行 JSON）：
 *   spawn <python> -c <BOOTSTRAP>
 *   stdin : {"op":"list"|"run","root":<仓库根>,"plugin":{"id","path"},"tool"?,"args"?}
 *   stdout: list -> {"ok":true,"tools":[{"id","description","schema","permission","chat"}]}
 *           run  -> {"ok":true,"result":"...","write":false}
 *           失败 -> {"ok":false,"error":"..."}
 *
 * 插件自己的 print / 日志会被 Python bootstrap 重定向到 stderr，不会污染协议输出；
 * 超时、非 0 退出、非 JSON 输出都收敛成可读错误。
 */
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { DATA_DIR, ROOT } from "@gm/shared";

type Dict = Record<string, unknown>;

/** 插件目录：与 app/capabilities.py 的 PLUGIN_DIR 保持一致。 */
export const PLUGIN_DIR = join(DATA_DIR, "plugins");

/** 一次 list 的默认超时（秒级换算成毫秒）。 */
const HOST_TIMEOUT_MS = 30_000;
/** 一次工具调用的默认超时。 */
const RUN_TIMEOUT_MS = 60_000;

const PLUGIN_FILE_RE = /^[A-Za-z0-9_-]+\.py$/;

function str(v: unknown): string {
  return v == null ? "" : String(v);
}

function isDict(v: unknown): v is Dict {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

// ------------------------------------------------------------ Python 解释器

/**
 * 选择解释器：GM_PYTHON 优先；其次仓库根的 .venv/Scripts/python.exe；
 * 最后退回 PATH 里的 python / python3。
 */
export function pythonPath(): string {
  const override = str(process.env["GM_PYTHON"]).trim();
  if (override) return override;
  const venv = process.platform === "win32"
    ? join(ROOT, ".venv", "Scripts", "python.exe")
    : join(ROOT, ".venv", "bin", "python");
  if (existsSync(venv)) return venv;
  return process.platform === "win32" ? "python" : "python3";
}

// ------------------------------------------------------------ 插件清单

export interface PluginEntry {
  id: string;
  path: string;
  error: string;
}

/**
 * 列出可加载插件：`<id>.py` 单文件，或 `<id>/plugin.json` + entry。
 * 对齐 app/capabilities.py 的 plugin_entries()（跳过 `_` 前缀、校验 entry 不越界）。
 */
export function pluginEntries(dir = PLUGIN_DIR): PluginEntry[] {
  const out: PluginEntry[] = [];
  if (!isDir(dir)) return out;
  let names: string[];
  try {
    names = readdirSync(dir).sort();
  } catch {
    return out;
  }
  for (const entry of names) {
    if (entry.startsWith("_")) continue;
    const full = join(dir, entry);
    if (isFile(full) && PLUGIN_FILE_RE.test(entry)) {
      out.push({ id: entry.replace(/\.py$/i, ""), path: full, error: "" });
      continue;
    }
    if (!isDir(full)) continue;
    const metaPath = join(full, "plugin.json");
    if (!isFile(metaPath)) continue;
    let meta: Dict;
    try {
      const parsed = JSON.parse(readFileSync(metaPath, "utf8")) as unknown;
      meta = isDict(parsed) ? parsed : {};
    } catch (e) {
      out.push({ id: entry, path: "", error: `plugin.json 解析失败：${(e as Error).message}` });
      continue;
    }
    const rel = str(meta["entry"] ?? "plugin.py").replace(/\\/g, "/").replace(/^\/+/, "");
    const root = resolve(full);
    const target = resolve(full, rel);
    if (!(target === root || target.startsWith(root + sep) || target.startsWith(root + "/"))) {
      out.push({ id: entry, path: "", error: "entry 必须是插件目录内的 .py" });
      continue;
    }
    if (!target.toLowerCase().endsWith(".py")) {
      out.push({ id: entry, path: "", error: "entry 必须是插件目录内的 .py" });
      continue;
    }
    if (!isFile(target)) {
      out.push({ id: entry, path: "", error: `找不到入口文件：${rel}` });
      continue;
    }
    out.push({ id: entry, path: target, error: "" });
  }
  return out;
}

// ------------------------------------------------------------ 子进程协议

export interface HostRunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface HostSpawnOptions {
  argv: string[];
  input: string;
  timeoutMs: number;
  cwd?: string;
  env?: Record<string, string>;
}

/** 可注入的进程执行器：单测用假 python / 假 runner，不真的加载插件。 */
export type HostRunner = (opts: HostSpawnOptions) => Promise<HostRunResult>;

/** 超时后连同子进程一起杀掉（插件可能再起子进程）。 */
function killTree(pid: number | undefined): void {
  if (!pid) return;
  try {
    if (process.platform === "win32") {
      spawn("taskkill", ["/T", "/F", "/PID", String(pid)], {
        stdio: "ignore", windowsHide: true,
      });
    } else {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        process.kill(pid, "SIGKILL");
      }
    }
  } catch {
    /* 进程可能已退出 */
  }
}

/** 默认执行器：spawn 子进程，stdin 写 JSON，按超时/退出码收敛结果。 */
const defaultHostRunner: HostRunner = (opts) => {
  return new Promise((resolvePromise) => {
    let child: ChildProcess;
    try {
      child = spawn(opts.argv[0] as string, opts.argv.slice(1), {
        cwd: opts.cwd,
        env: { ...process.env, ...(opts.env ?? {}) },
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (e) {
      resolvePromise({
        code: null, stdout: "", stderr: `启动 Python 失败：${(e as Error).message}`, timedOut: false,
      });
      return;
    }
    let stdout = "";
    let stderr = "";
    let done = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (code: number | null, timedOut = false): void => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolvePromise({ code, stdout, stderr, timedOut });
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (e) => {
      stderr += `进程错误：${e.message}`;
      finish(null, false);
    });
    child.on("close", (code) => finish(code));
    timer = setTimeout(() => {
      killTree(child.pid);
      finish(null, true);
    }, Math.max(1, opts.timeoutMs));
    try {
      child.stdin?.write(opts.input);
      child.stdin?.end();
    } catch {
      /* stdin 已关闭，交给 close / timeout */
    }
  });
};

let hostRunner: HostRunner | null = null;

/** 注入执行器（单测用；传 null 恢复默认）。 */
export function setHostRunner(r: HostRunner | null): void {
  hostRunner = r;
}

/**
 * Python bootstrap：把仓库根与插件目录加入 sys.path、import 入口模块、
 * 调 `register()`，再从 `app.capabilities._CAPS` 的增量里枚举工具；
 * 插件也可以直接暴露模块级 `TOOLS` / `CAPABILITIES`。
 */
const BOOTSTRAP = String.raw`
# -*- coding: utf-8 -*-
import importlib.util
import inspect
import json
import os
import sys
import traceback

_orig_stdout = sys.stdout
sys.stdout = sys.stderr


def _emit(obj):
    _orig_stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    _orig_stdout.flush()


def _field(obj, key, default=None):
    if isinstance(obj, dict):
        return obj.get(key, default)
    return getattr(obj, key, default)


def _docline(fn):
    try:
        doc = inspect.getdoc(fn) or ""
        return doc.strip().splitlines()[0][:200] if doc.strip() else ""
    except Exception:
        return ""


def _schema_of(spec):
    for key in ("schema", "parameters", "input_schema"):
        val = spec.get(key) if isinstance(spec, dict) else None
        if isinstance(val, dict):
            return val
    return {}


def _normalize_tools(mod, value):
    out = {}
    if isinstance(value, dict):
        for name, spec in value.items():
            key = str(name)
            if callable(spec):
                out[key] = {"handler": spec, "description": _docline(spec),
                            "schema": {}, "permission": "read", "chat": True}
                continue
            if not isinstance(spec, dict):
                continue
            handler = spec.get("handler") or spec.get("fn") or spec.get("callable")
            if not callable(handler):
                cand = getattr(mod, key, None)
                handler = cand if callable(cand) else None
            out[key] = {
                "handler": handler,
                "description": str(spec.get("description") or _docline(handler) or ""),
                "schema": _schema_of(spec),
                "permission": str(spec.get("permission") or "read"),
                "chat": spec.get("chat", True) is not False,
            }
        return out
    if isinstance(value, (list, tuple)):
        for item in value:
            if isinstance(item, str):
                fn = getattr(mod, item, None)
                out[item] = {"handler": fn if callable(fn) else None,
                             "description": _docline(fn) if callable(fn) else "",
                             "schema": {}, "permission": "read", "chat": True}
                continue
            if not isinstance(item, dict):
                continue
            key = str(item.get("id") or item.get("name") or "")
            if not key:
                continue
            handler = item.get("handler") or item.get("fn")
            if not callable(handler):
                cand = getattr(mod, key, None)
                handler = cand if callable(cand) else None
            out[key] = {
                "handler": handler,
                "description": str(item.get("description") or _docline(handler) or ""),
                "schema": _schema_of(item),
                "permission": str(item.get("permission") or "read"),
                "chat": item.get("chat", True) is not False,
            }
    return out


def _call(handler, args, ctx):
    try:
        sig = inspect.signature(handler)
        params = [p for p in sig.parameters.values()
                  if p.kind in (inspect.Parameter.POSITIONAL_ONLY,
                                inspect.Parameter.POSITIONAL_OR_KEYWORD)]
        varargs = any(p.kind == inspect.Parameter.VAR_POSITIONAL
                      for p in sig.parameters.values())
        if varargs or len(params) >= 2:
            return handler(args, ctx)
        return handler(args)
    except (TypeError, ValueError):
        try:
            return handler(args, ctx)
        except TypeError:
            return handler(args)


def _text(value):
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    try:
        return json.dumps(value, ensure_ascii=False)
    except Exception:
        return str(value)


try:
    req = json.loads(sys.stdin.read() or "{}")
    root = str(req.get("root") or "")
    plugin = req.get("plugin") or {}
    pid = str(plugin.get("id") or "")
    mod_path = str(plugin.get("path") or "")

    for p in (root, os.path.dirname(mod_path)):
        if p and p not in sys.path:
            sys.path.insert(0, p)

    # 优先复用项目里的 app.capabilities 注册表；导入失败时退化成最小实现，
    # 让只依赖 @capability 的插件仍然可用。
    try:
        from app import capabilities as _caps
        _registry = _caps._CAPS
    except Exception:
        import types
        _registry = {}
        _caps = types.ModuleType("app.capabilities")

        def capability(cid, description="", schema=None, permission="read",
                       chat=True, required=None):
            def deco(fn):
                _registry[str(cid)] = {
                    "description": description, "schema": schema or {},
                    "permission": permission, "chat": bool(chat), "handler": fn,
                }
                return fn
            return deco

        _caps.capability = capability
        if "app" not in sys.modules:
            sys.modules["app"] = types.ModuleType("app")
        sys.modules["app.capabilities"] = _caps

    before = set(_registry.keys())
    mod_name = "gm_plugin_" + "".join(
        c if (c.isalnum() or c == "_") else "_" for c in pid)
    spec = importlib.util.spec_from_file_location(mod_name, mod_path)
    if spec is None or spec.loader is None:
        raise RuntimeError("无法创建模块：%s" % mod_path)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[mod_name] = mod
    spec.loader.exec_module(mod)
    reg = getattr(mod, "register", None)
    if callable(reg):
        reg()

    tools = {}
    for cid in sorted(set(_registry.keys()) - before):
        cap = _registry[cid]
        tools[str(cid)] = {
            "handler": _field(cap, "handler"),
            "description": str(_field(cap, "description", "") or ""),
            "schema": _field(cap, "schema", {}) or {},
            "permission": str(_field(cap, "permission", "read") or "read"),
            "chat": bool(_field(cap, "chat", True)),
        }
    for attr in ("TOOLS", "CAPABILITIES"):
        extra = getattr(mod, attr, None)
        if extra:
            for key, meta in _normalize_tools(mod, extra).items():
                if key not in tools:
                    tools[key] = meta

    op = str(req.get("op") or "list")
    if op == "list":
        items = []
        for key in sorted(tools.keys()):
            item = {k: v for k, v in tools[key].items() if k != "handler"}
            item["id"] = key
            items.append(item)
        _emit({"ok": True, "tools": items})
    elif op == "run":
        tool = str(req.get("tool") or "")
        args = req.get("args") if isinstance(req.get("args"), dict) else {}
        meta = tools.get(tool)
        if not meta:
            _emit({"ok": False, "error": "插件没有导出工具：%s" % tool})
        elif not callable(meta.get("handler")):
            _emit({"ok": False, "error": "工具不可调用：%s" % tool})
        else:
            try:
                value = _call(meta["handler"], args, {"plugin": pid, "root": root})
                _emit({"ok": True, "result": _text(value),
                       "write": str(meta.get("permission") or "read") == "write"})
            except Exception as e:
                _emit({"ok": False, "error": "工具执行失败：%s" % e,
                       "trace": traceback.format_exc()[-2000:]})
    else:
        _emit({"ok": False, "error": "未知操作：%s" % op})
except Exception as e:
    _emit({"ok": False, "error": "插件宿主异常：%s" % e,
           "trace": traceback.format_exc()[-2000:]})
finally:
    sys.stdout = _orig_stdout
`;

interface PluginRef {
  id: string;
  path: string;
}

/** 调用一次宿主；返回解析后的 JSON 对象（失败也是对象，带 ok:false）。 */
async function invokeHost(
  req: Dict,
  plugin: PluginRef,
  root: string,
  timeoutMs: number,
): Promise<Dict> {
  const payload = JSON.stringify({ ...req, root, plugin: { id: plugin.id, path: plugin.path } });
  const runner = hostRunner ?? defaultHostRunner;
  let result: HostRunResult;
  try {
    result = await runner({
      argv: [pythonPath(), "-c", BOOTSTRAP],
      input: payload,
      timeoutMs,
      cwd: root,
      env: { PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1", PYTHONUNBUFFERED: "1" },
    });
  } catch (e) {
    return { ok: false, error: `插件宿主启动失败：${(e as Error).message}` };
  }
  if (result.timedOut) {
    return { ok: false, error: `插件宿主超时（${Math.round(timeoutMs / 1000)} 秒）已被终止` };
  }
  if (result.code !== 0) {
    const tail = (result.stderr || result.stdout || "").trim().slice(-800);
    return {
      ok: false,
      error: `插件宿主进程退出（退出码 ${result.code ?? -1}）${tail ? "：" + tail : ""}`,
    };
  }
  const text = (result.stdout || "").trim();
  if (!text) return { ok: false, error: "插件宿主没有输出（stdout 为空）" };
  // 正常情况下只有一行 JSON；插件自己的 print 已在 Python 侧转到 stderr。
  const line = text.split(/\r?\n/).filter(Boolean).pop() ?? "";
  try {
    const parsed: unknown = JSON.parse(line);
    return isDict(parsed) ? parsed : { ok: false, error: `插件宿主返回的不是 JSON 对象：${line.slice(0, 200)}` };
  } catch {
    return { ok: false, error: `插件宿主返回了非 JSON 输出：${text.slice(-500)}` };
  }
}

// ------------------------------------------------------------ 状态 / 工具

export interface PluginRuntimeState {
  ok: boolean;
  error?: string;
  path?: string;
}

export interface PluginToolInfo {
  plugin: string;
  id: string;
  description: string;
  schema: Dict;
  permission: string;
  chat: boolean;
}

let states: Record<string, PluginRuntimeState> = {};
let toolsCache: Record<string, PluginToolInfo[]> = {};

/** 同步读取本次进程的插件加载状态（pluginManager 的列表接口是同步的）。 */
export function cachedPluginStates(): Record<string, PluginRuntimeState> {
  const out: Record<string, PluginRuntimeState> = {};
  for (const [k, v] of Object.entries(states)) out[k] = { ...v };
  return out;
}

/** 清空状态与缓存（测试用）。 */
export function resetHostState(): void {
  states = {};
  toolsCache = {};
  availableCache = null;
}

function parseTools(pid: string, raw: unknown): PluginToolInfo[] {
  const out: PluginToolInfo[] = [];
  if (!Array.isArray(raw)) return out;
  for (const it of raw) {
    if (!isDict(it)) continue;
    const id = str(it["id"]).trim();
    if (!id) continue;
    out.push({
      plugin: pid,
      id,
      description: str(it["description"]),
      schema: isDict(it["schema"]) ? it["schema"] : {},
      permission: str(it["permission"]) || "read",
      chat: it["chat"] !== false,
    });
  }
  return out;
}

export interface LoadPluginsOptions {
  pluginDir?: string;
  root?: string;
  disabled?: Iterable<string>;
  timeoutMs?: number;
}

/**
 * 逐个插件起一次 Python 宿主，枚举它注册的工具，同时记录加载状态。
 * 单个插件失败只影响它自己（对齐 capabilities._ensure_plugins）。
 */
export async function loadPlugins(
  opts: LoadPluginsOptions = {},
): Promise<Record<string, PluginRuntimeState>> {
  const dir = opts.pluginDir ?? PLUGIN_DIR;
  const root = opts.root ?? ROOT;
  const timeoutMs = opts.timeoutMs ?? HOST_TIMEOUT_MS;
  const disabled = new Set(Array.from(opts.disabled ?? [], (x) => str(x)));
  const next: Record<string, PluginRuntimeState> = {};
  const nextTools: Record<string, PluginToolInfo[]> = {};
  for (const entry of pluginEntries(dir)) {
    if (disabled.has(entry.id)) {
      next[entry.id] = { ok: false, error: "已停用", path: entry.path };
      continue;
    }
    if (entry.error || !entry.path) {
      next[entry.id] = { ok: false, error: entry.error || "入口不可用", path: entry.path };
      continue;
    }
    const res = await invokeHost({ op: "list" }, entry, root, timeoutMs);
    if (res["ok"] === true) {
      next[entry.id] = { ok: true, error: "", path: entry.path };
      nextTools[entry.id] = parseTools(entry.id, res["tools"]);
    } else {
      next[entry.id] = { ok: false, error: str(res["error"]) || "加载失败", path: entry.path };
    }
  }
  states = next;
  toolsCache = nextTools;
  return cachedPluginStates();
}

function findEntry(pid: string, dir = PLUGIN_DIR): PluginEntry | null {
  return pluginEntries(dir).find((e) => e.id === pid) ?? null;
}

/**
 * 列出插件工具。不传 pid 时加载全部；传 pid 时优先用缓存，缺了再起一次宿主。
 * 失败返回空数组，错误可在 cachedPluginStates() 里看到。
 */
export async function listPluginTools(
  pid?: string,
  opts: LoadPluginsOptions = {},
): Promise<PluginToolInfo[]> {
  const dir = opts.pluginDir ?? PLUGIN_DIR;
  const root = opts.root ?? ROOT;
  const timeoutMs = opts.timeoutMs ?? HOST_TIMEOUT_MS;
  if (!pid) {
    if (!Object.keys(states).length) await loadPlugins(opts);
    const out: PluginToolInfo[] = [];
    for (const [id, tools] of Object.entries(toolsCache)) out.push(...tools.map((t) => ({ ...t, plugin: id })));
    return out;
  }
  const cached = toolsCache[pid];
  if (cached) return cached.map((t) => ({ ...t }));
  const entry = findEntry(pid, dir);
  if (!entry) return [];
  if (entry.error || !entry.path) {
    states[pid] = { ok: false, error: entry.error || "入口不可用", path: entry.path };
    return [];
  }
  const res = await invokeHost({ op: "list" }, entry, root, timeoutMs);
  if (res["ok"] !== true) {
    states[pid] = { ok: false, error: str(res["error"]) || "加载失败", path: entry.path };
    return [];
  }
  const tools = parseTools(pid, res["tools"]);
  toolsCache[pid] = tools;
  states[pid] = { ok: true, error: "", path: entry.path };
  return tools.map((t) => ({ ...t }));
}

/** 执行插件工具；失败返回以 ❌ 开头的可读文本（与 agent 工具约定一致）。 */
export async function runPluginTool(
  pid: string,
  tool: string,
  args: Dict = {},
  opts: { pluginDir?: string; root?: string; timeoutMs?: number } = {},
): Promise<string> {
  const dir = opts.pluginDir ?? PLUGIN_DIR;
  const root = opts.root ?? ROOT;
  const timeoutMs = opts.timeoutMs ?? RUN_TIMEOUT_MS;
  const entry = findEntry(pid, dir);
  if (!entry) return `❌ 插件不存在：${pid}`;
  if (entry.error || !entry.path) return `❌ 插件 ${pid} 入口不可用：${entry.error || "入口不可用"}`;
  const res = await invokeHost(
    { op: "run", tool: str(tool), args }, entry, root, timeoutMs,
  );
  if (res["ok"] === true) return str(res["result"]);
  return `❌ 插件 ${pid} 执行失败：${str(res["error"]) || "未知错误"}`;
}

// ------------------------------------------------------------ 可用性

let availableCache: boolean | null = null;

/** 探测宿主是否可用：能起解释器并输出 ok 即视为可用（结果缓存）。 */
export async function available(timeoutMs = 5_000): Promise<boolean> {
  if (availableCache !== null) return availableCache;
  const runner = hostRunner ?? defaultHostRunner;
  let result: HostRunResult;
  try {
    result = await runner({
      argv: [pythonPath(), "-c", "print('ok')"],
      input: "",
      timeoutMs,
      cwd: ROOT,
      env: { PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" },
    });
  } catch {
    result = { code: null, stdout: "", stderr: "", timedOut: false };
  }
  availableCache = !result.timedOut && result.code === 0 && result.stdout.includes("ok");
  return availableCache;
}

/** 测试 / 切换解释器后清掉可用性缓存。 */
export function resetAvailable(): void {
  availableCache = null;
}
