/**
 * Code Mode：让模型写一段 Python 脚本，在一次调用里编排多次只读工具
 *
 * TS 负责编排与协议：脚本文件、gm 桥接模块、最小环境、工具协议解析、
 * 并发 / 预算 / 超时 / 输出截断、审计护栏源码注入。
 * 实际执行用户 Python 代码仍按需 spawn `python -u script.py`（硬约束），
 * 但进程创建可注入 `deps.spawn`，单元测试不会真的执行不受控代码。
 *
 * 协议（与 Python 版逐行一致）：
 *   gm.call("read_file", path="src/main.js") -> str
 *   gm.parallel([...]) / gm.parallel_detail([...])
 *   gm.log("正在统计", n) -> 实时推到前端
 * 父进程收到 call 后执行工具，把结果写回同一行 JSON。
 */
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { createInterface } from "node:readline";
import { DATA_DIR } from "@gm/shared";
import { WRITE_TOOLS } from "./agentDefs.ts";
import { agentToolSchemas } from "./agent/schemas.ts";
import { registerUndo } from "./agent/undoStore.ts";
import type { UndoOp } from "./agent/undoStore.ts";
import { runReadToolAsync } from "./agent/runTool.ts";
import { runWriteTool } from "./agent/writeTools.ts";
import { runCommand } from "./agent/exec.ts";
type Dict = Record<string, unknown>;
/** 脚本里可以调用的工具：全部只读、无副作用。 */
export const ALLOWED_TOOLS = new Set(["list_dir", "read_file", "search_files", "search_code", "repo_map",
  "code_context", "impact", "check_code", "find_symbol", "lsp_diagnostics", "lsp_definition", "lsp_references", "lsp_hover",
  "lsp_symbols", "lsp_implementation", "lsp_calls", "git_status", "git_diff", "git_log", "list_steps", ]);
/** 执行类 / 脚本类工具：与 Python groups.RUN_TOOLS / SHELL_TOOLS 对齐。 */
export const RUN_TOOLS = new Set(["run_command"]);
export const SHELL_TOOLS = new Set(["shell"]);
export const MAX_CALLS = 2000;
export const MAX_PARALLEL = 16;
export const MAX_OUTPUT = 12000;
export const MAX_SUMMARY = 60;
export const DEFAULT_TIMEOUT = 120;
export const MAX_TIMEOUT = 600;
const BRIDGE_SRC = `
import itertools
import json
import os
import sys
import threading

_LOCK = threading.Lock()
_IDS = itertools.count(1)

class ToolError(RuntimeError):
    """脚本里的工具失败：带稳定的 code，便于按类型处理。"""
    def __init__(self, message, code="TOOL_FAILED", tool=""):
        super().__init__(message)
        self.code = code
        self.tool = tool

def _send(obj):
    with _LOCK:
        sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\\n")
        sys.stdout.flush()

def _recv():
    line = sys.stdin.readline()
    if not line:
        raise RuntimeError("gm bridge closed")
    return json.loads(line)

def _catalog():
    try:
        p = os.path.join(os.path.dirname(__file__), "tools.json")
        with open(p, "r", encoding="utf-8") as f:
            return json.load(f).get("tools") or []
    except Exception:
        return []

def tools():
    """当前脚本可调用的工具目录（name / description / parameters）。"""
    return _catalog()

def help(name):
    """取一个工具的 schema；找不到返回空 dict。"""
    for it in _catalog():
        if str(it.get("name") or "") == str(name):
            return it
    return {}

def call(tool, **kwargs):
    """调用一个工具，返回结果文本。失败抛 ToolError（带 code / tool）。"""
    rid = next(_IDS)
    with _LOCK:
        sys.stdout.write(json.dumps(
            {"type": "call", "id": rid, "tool": str(tool), "args": kwargs},
            ensure_ascii=False) + "\\n")
        sys.stdout.flush()
        while True:
            line = sys.stdin.readline()
            if not line:
                raise RuntimeError("gm bridge closed")
            obj = json.loads(line)
            if obj.get("type") == "result" and obj.get("id") == rid:
                break
    if not obj.get("ok"):
        raise ToolError(obj.get("error") or "tool failed",
                        obj.get("code") or "TOOL_FAILED", str(tool))
    return obj.get("result") or ""

def log(*parts):
    """实时日志：推到界面，不计入最终输出。"""
    _send({"type": "log", "text": " ".join(str(p) for p in parts)})

def _parallel(calls, workers=4, detail=False):
    items = []
    for it in calls or []:
        if isinstance(it, (list, tuple)) and it:
            tool = str(it[0])
            args = it[1] if len(it) > 1 and isinstance(it[1], dict) else {}
        elif isinstance(it, dict):
            tool = str(it.get("tool") or "")
            args = it.get("args") or {}
        else:
            continue
        items.append({"tool": tool, "args": args})
    rid = next(_IDS)
    with _LOCK:
        sys.stdout.write(json.dumps(
            {"type": "parallel", "id": rid, "calls": items,
             "workers": int(workers or 4)}, ensure_ascii=False) + "\\n")
        sys.stdout.flush()
        while True:
            line = sys.stdin.readline()
            if not line:
                raise RuntimeError("gm bridge closed")
            obj = json.loads(line)
            if obj.get("type") == "results" and obj.get("id") == rid:
                break
    rows = obj.get("items") or []
    if detail:
        return rows
    return [(it.get("result") or "") if it.get("ok") else None for it in rows]

def parallel(calls, workers=4):
    """并发跑一批调用，返回结果列表（失败的位置为 None）。"""
    return _parallel(calls, workers=workers, detail=False)

def parallel_detail(calls, workers=4):
    """并发跑一批调用，返回 [{tool, ok, result, error, code}, ...]。"""
    return _parallel(calls, workers=workers, detail=True)
`;
/**
 * 安全护栏：装进子进程的 audit hook。
 * 光限制 gm.call 的白名单不够：脚本是真实 Python 进程，open / os.remove /
 * subprocess 都能绕过「默认只能读」。
 */
export const GUARD_SRC = `
# ===== Code Mode 安全护栏（自动注入，勿删）=====
import os as _gm_os
import sys as _gm_sys

_gm_root = _gm_os.path.realpath(_gm_os.environ.get("GM_GUARD_ROOT") or ".")
_gm_write = _gm_os.environ.get("GM_GUARD_WRITE") == "1"
_gm_cmd = _gm_os.environ.get("GM_GUARD_CMD") == "1"
_gm_outside = _gm_os.environ.get("GM_GUARD_OUTSIDE") == "1"
_gm_allow = []
for _gm_p in (_gm_os.environ.get("GM_GUARD_ALLOW") or "").split(_gm_os.pathsep):
    if _gm_p:
        try:
            _gm_allow.append(_gm_os.path.realpath(_gm_p))
        except OSError:
            pass
# 永远禁止的路径：本项目 data/（含密钥）与沙箱内 .git（remote 可能带令牌）
_gm_protected = []
for _gm_p in (_gm_os.environ.get("GM_GUARD_DENY") or "").split(_gm_os.pathsep):
    if _gm_p:
        try:
            _gm_protected.append(_gm_os.path.realpath(_gm_p))
        except OSError:
            pass
# Python 自己的目录永远可读（import 会打开 stdlib / site-packages 里的文件）
for _gm_p in (_gm_sys.prefix, getattr(_gm_sys, "base_prefix", ""),
              _gm_os.path.dirname(_gm_os.__file__)):
    if _gm_p:
        try:
            _gm_allow.append(_gm_os.path.realpath(_gm_p))
        except OSError:
            pass
try:
    import site as _gm_site
    for _gm_p in list(_gm_site.getsitepackages()) + [_gm_site.getusersitepackages()]:
        if _gm_p:
            _gm_allow.append(_gm_os.path.realpath(_gm_p))
except Exception:
    pass

def _gm_real(p):
    try:
        return _gm_os.path.realpath(_gm_os.fsdecode(p))
    except (TypeError, ValueError, OSError):
        return ""

def _gm_inside(p, root):
    return bool(root) and (p == root or p.startswith(root + _gm_os.sep))

def _gm_deny(what):
    raise PermissionError("Code Mode 安全护栏拒绝：" + what)

def _gm_check_open(path, mode, flags):
    if path is None or isinstance(path, int):
        return
    p = _gm_real(path)
    if not p:
        return
    for _gm_d in _gm_protected:
        if _gm_inside(p, _gm_d):
            _gm_deny("该路径受保护（运行数据 / .git）：" + p)
    for _gm_a in _gm_allow:
        if _gm_inside(p, _gm_a):
            return
    writing = False
    if isinstance(mode, str) and mode:
        writing = any(_gm_c in mode for _gm_c in "wax+")
    elif isinstance(flags, int):
        writing = bool(flags & (_gm_os.O_WRONLY | _gm_os.O_RDWR | _gm_os.O_CREAT
                                | _gm_os.O_APPEND | _gm_os.O_TRUNC))
    if writing:
        if not _gm_write:
            _gm_deny("脚本内写文件需要开启「允许脚本写入」（code_mode_allow_write）")
        if not _gm_inside(p, _gm_root):
            _gm_deny("只能写沙箱内的文件：" + p)
    elif not _gm_outside and not _gm_inside(p, _gm_root):
        _gm_deny("只能读沙箱内的文件：" + p)

def _gm_check_fs(event, args):
    if not _gm_write:
        _gm_deny("%s 需要开启「允许脚本写入」（code_mode_allow_write）" % event)
    for _gm_a in args:
        if isinstance(_gm_a, (str, bytes, _gm_os.PathLike)):
            _gm_p = _gm_real(_gm_a)
            if not _gm_p:
                continue
            for _gm_d in _gm_protected:
                if _gm_inside(_gm_p, _gm_d):
                    _gm_deny("该路径受保护（运行数据 / .git）：" + _gm_p)
            if not _gm_inside(_gm_p, _gm_root):
                _gm_deny("只能修改沙箱内的路径：" + _gm_p)

def _gm_hook(event, args):
    if event == "open":
        _gm_check_open(args[0], args[1], args[2])
    elif event in ("os.remove", "os.rename", "os.mkdir", "os.rmdir",
                   "os.chmod", "os.chown", "os.truncate", "os.link",
                   "os.symlink", "shutil.rmtree", "shutil.move",
                   "shutil.copyfile", "shutil.copytree", "shutil.copymode"):
        _gm_check_fs(event, args)
    elif event in ("subprocess.Popen", "os.system", "os.exec", "os.posix_spawn"):
        if not _gm_cmd:
            _gm_deny("脚本内执行命令需要开启「允许脚本执行命令」（code_mode_allow_cmd）")

_gm_sys.addaudithook(_gm_hook)
# ===== 安全护栏结束 =====
`;
import { isDict, isDir } from "@gm/shared/util";
// ============================================================
// 进程抽象（可注入，测试不启动 python）
// ============================================================
export type CodeProcEvent = | { type: "stdout"; line: string }
  | { type: "stderr"; line: string }
  | { type: "stdout_end" }
  | { type: "stderr_end" }
  | { type: "error"; error: Error };
export interface CodeProcess {
  write(text: string): void;
  kill(): void;
  poll(): number | null;
  onEvent(cb: (ev: CodeProcEvent) => void): void;
  /** 关闭 stdin（可选）。 */
  close?(): void;
}
export interface CodeSpawnOptions {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  script: string;
}
type SpawnCodeProcess = (opts: CodeSpawnOptions) => CodeProcess | Promise<CodeProcess>;
/** 默认执行器：spawn python -u script，并把 stdout/stderr 按行转成事件。 */
export const spawnPythonProcess: SpawnCodeProcess = (opts) => {
  const [exe, ...rest] = opts.argv;
  let child: ChildProcess;
  try {
    child = spawn(String(exe ?? "python"), rest, {
      cwd: opts.cwd, env: opts.env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (e) {
    throw new Error("启动 python 失败：" + (e as Error).message);
  }
  const buffered: CodeProcEvent[] = [];
  let listener: ((ev: CodeProcEvent) => void) | null = null;
  const dispatch = (ev: CodeProcEvent): void => {
    if (listener) listener(ev);
    else buffered.push(ev);
  };
  if (child.stdout) {
    const rl = createInterface({ input: child.stdout });
    rl.on("line", (line) => dispatch({ type: "stdout", line }));
    rl.on("close", () => dispatch({ type: "stdout_end" }));
  } else {
    dispatch({ type: "stdout_end" });
  }
  if (child.stderr) {
    const rl = createInterface({ input: child.stderr });
    rl.on("line", (line) => dispatch({ type: "stderr", line }));
    rl.on("close", () => dispatch({ type: "stderr_end" }));
  } else {
    dispatch({ type: "stderr_end" });
  }
  child.on("error", (e) => dispatch({ type: "error", error: e }));
  return {
    write(text: string): void {
      try {
        child.stdin?.write(text);
      } catch {
        /* 桥接已关闭 */
      }
    }, kill(): void {
      try {
        if (process.platform === "win32") {
          spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
            stdio: "ignore", windowsHide: true,
          });
        } else {
          child.kill("SIGKILL");
        }
      } catch {
        try {
          child.kill();
        } catch {
          /* ignore */
        }
      }
    }, poll(): number | null {
      return child.exitCode ?? null;
    }, onEvent(cb: (ev: CodeProcEvent) => void): void {
      listener = cb;
      for (const ev of buffered.splice(0)) cb(ev);
    }, close(): void {
      try {
        child.stdin?.end();
      } catch {
        /* ignore */
      }
    },
  };
};
// ============================================================
// 工具执行
// ============================================================
type ToolOutcome = string | { text?: unknown; undo?: unknown; isWrite?: boolean };
interface CodeCaps {
  code_max_calls?: unknown;
  code_parallel?: unknown;
  /** 脚本内写入登记撤销快照用的会话 id。 */
  sid?: string;
  /** 读取是否允许沙箱外；run() 与 Python 一样强制为 true。 */
  allowOutside?: boolean;
  /** 脚本内写 / 命令的审批回调（与主循环同一套判定）。 */
  approveTool?: (tool: string, args: Dict) => [boolean, string] | Promise<[boolean, string]>;
}
export interface CodeDeps {
  /** 可注入的 Python 进程创建器（测试用）。 */
  spawn?: SpawnCodeProcess;
  /** 工具执行器；缺省按只读 / 写入 / 命令分派到已迁移工具。 */
  runTool?: (tool: string, args: Dict, caps: CodeCaps) => ToolOutcome | Promise<ToolOutcome>;
  /** Python 解释器（默认 python；可用 GM_PYTHON 覆盖）。 */
  python?: string;
  /** 桥接目录 / 脚本工作目录（测试可指定临时目录）。 */
  bridgeDir?: string;
  workRoot?: string;
  /** 工具目录；缺省从 agentToolSchemas 过滤。 */
  catalog?: Dict[] | null;
}
interface CodeOptions {
  caps?: CodeCaps;
  stop?: { isSet(): boolean } | null;
  emit?: (obj: Dict) => void;
  timeout?: unknown;
  allowWrite?: boolean;
  allowCmd?: boolean;
  allowOutside?: boolean;
  /** 显式指定脚本可调用的工具（覆盖默认只读白名单）。 */
  allowTools?: Iterable<string> | null;
  deps?: CodeDeps;
}
interface CodeStats {
  calls: number;
  seconds: number;
  aborted: boolean;
  exit_code: number;
  ok: boolean;
}
interface CallRow {
  tool: string;
  ok: boolean;
  length: number;
  brief: string;
}
interface ExecItem {
  tool: string;
  ok: boolean;
  text: string;
  result: string;
  code: string;
  error: string;
}
const TIMEOUT = Symbol("timeout");
/** 极简异步队列：对齐 Python queue.Queue.get(timeout)。 */
class AsyncQueue<T> {
  private items: T[] = [];
  private waiters: Array<(v: T | typeof TIMEOUT) => void> = [];
  get size(): number {
    return this.items.length;
  }
  push(value: T): void {
    const waiter = this.waiters.shift();
    if (waiter) waiter(value);
    else this.items.push(value);
  }
  get(timeoutMs: number): Promise<T | typeof TIMEOUT> {
    if (this.items.length) return Promise.resolve(this.items.shift() as T);
    return new Promise((resolve) => {
      let done = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const waiter = (value: T | typeof TIMEOUT): void => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        resolve(value);
      };
      timer = setTimeout(() => {
        if (done) return;
        const idx = this.waiters.indexOf(waiter);
        if (idx >= 0) this.waiters.splice(idx, 1);
        done = true;
        resolve(TIMEOUT);
      }, Math.max(1, Math.trunc(timeoutMs)));
      this.waiters.push(waiter);
    });
  }
}
function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
function toInt(v: unknown, fallback: number): number {
  if (v === null || v === undefined || v === "") return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}
function safeReal(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  }
}
/** 截断：保留前面 75% 与后面 25%，中间标注省略字数。 */
export function clipText(text: unknown, n: number): string {
  const t = String(text ?? "");
  const limit = Math.max(0, Math.trunc(n));
  if (t.length <= limit) return t;
  return t.slice(0, Math.trunc(limit * 0.75))
    + `\n…（中间省略 ${t.length - limit} 字）…\n`
    + t.slice(-Math.trunc(limit * 0.25));
}
/** 去掉 traceback 里安全护栏自身的栈帧，只留用户代码位置与最终异常。 */
export function trimGuardTrace(text: unknown): string {
  const lines = String(text ?? "").split(/\r?\n/);
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const head = (lines[i] ?? "").trim();
    const next = i + 1 < lines.length ? (lines[i + 1] ?? "") : "";
    if (head.startsWith('File "') && (head.includes(", in _gm_") || next.includes("_gm_"))) {
      i += 1;
      while (i < lines.length) {
        const line = lines[i] ?? "";
        if (!line.trim() || line.startsWith(" ") || line.startsWith("\t")) {
          i += 1;
          continue;
        }
        break;
      }
      continue;
    }
    out.push(lines[i] ?? "");
    i += 1;
  }
  return out.join("\n");
}
/** 把允许的工具整理成 gm.tools() 可读的目录。 */
export function toolCatalog(allowed: Set<string>): Dict[] {
  const out: Dict[] = [];
  let schemas: Dict[] = [];
  try {
    schemas = agentToolSchemas();
  } catch {
    schemas = [];
  }
  for (const schema of schemas) {
    const fn = isDict(schema) && isDict(schema["function"]) ? schema["function"] as Dict : null;
    const name = String(fn?.["name"] ?? "");
    if (!name || !allowed.has(name)) continue;
    out.push({
      name, description: String(fn?.["description"] ?? ""), parameters: fn?.["parameters"] ?? {},
    });
  }
  const have = new Set(out.map((x) => String(x["name"] ?? "")));
  for (const name of [...allowed].filter((n) => !have.has(n)).sort()) {
    out.push({ name, description: "", parameters: {} });
  }
  return out;
}
/** 桥接模块目录：写 gm.py（内容变化时）与 tools.json。 */
function ensureBridgeDir(catalog: Dict[] | null, dir?: string): string {
  const d = dir || join(tmpdir(), "gm_code_bridge");
  try {
    mkdirSync(d, { recursive: true });
    const p = join(d, "gm.py");
    let old = "";
    try {
      old = readFileSync(p, "utf8");
    } catch {
      old = "";
    }
    if (old !== BRIDGE_SRC) writeFileSync(p, BRIDGE_SRC, "utf8");
  } catch {
    /* 写不进去时由子进程报 ImportError，父进程仍可继续 */
  }
  if (catalog !== null) {
    try {
      writeFileSync(join(d, "tools.json"), JSON.stringify({ tools: catalog }), "utf8");
    } catch {
      /* ignore */
    }
  }
  return d;
}
/** 只传最小环境变量：不把 API key / 配置带进模型生成的代码。 */
export function cleanEnv(bridge: string, sandbox = "", allowWrite = false, allowCmd = false, _allowOutside = false,
  extraAllow: string[] = [],): Record<string, string> {
  const keep = ["PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "HOME", "USERPROFILE", "PYTHONIOENCODING", "LANG", "LC_ALL",
  ];
  const keepSet = new Set(keep);
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && keepSet.has(k)) env[k] = v;
  }
  env["PYTHONPATH"] = bridge + (env["PYTHONPATH"] ? delimiter + env["PYTHONPATH"] : "");
  env["PYTHONIOENCODING"] = "utf-8";
  env["PYTHONUNBUFFERED"] = "1";
  // 默认禁止写文件，导入本地模块时不该因为生成 .pyc 而失败
  env["PYTHONDONTWRITEBYTECODE"] = "1";
  env["GM_GUARD_ROOT"] = sandbox ? safeReal(sandbox) : "";
  env["GM_GUARD_WRITE"] = allowWrite ? "1" : "0";
  env["GM_GUARD_CMD"] = allowCmd ? "1" : "0";
  env["GM_GUARD_OUTSIDE"] = "1";      // 读取默认允许沙箱外绝对路径；写与命令仍看上面两个开关
  const allow = [bridge, ...extraAllow].filter(Boolean);
  env["GM_GUARD_ALLOW"] = allow.map(safeReal).join(delimiter);
  // 永远禁止：本项目 data/（密钥等运行数据）与沙箱内 .git（remote 可能带令牌）
  const deny: string[] = [];
  try {
    deny.push(DATA_DIR);
  } catch {
    /* ignore */
  }
  if (sandbox) deny.push(join(sandbox, ".git"));
  env["GM_GUARD_DENY"] = deny.filter(Boolean).map(safeReal).join(delimiter);
  return env;
}
function normalizeOutcome(raw: ToolOutcome, tool: string): { text: string; undo: unknown; isWrite: boolean } {
  if (typeof raw === "string") {
    return { text: raw, undo: null, isWrite: WRITE_TOOLS.has(tool) };
  }
  if (raw && typeof raw === "object") {
    return {
      text: String(raw.text ?? ""), undo: raw.undo ?? null,
      isWrite: raw.isWrite === undefined ? WRITE_TOOLS.has(tool) : Boolean(raw.isWrite),
    };
  }
  return { text: "", undo: null, isWrite: false };
}
/** 默认工具执行：只读 / 写入 / 命令各自复用已迁移的执行器。 */
async function defaultRunTool(sandbox: string, tool: string, args: Dict,): Promise<ToolOutcome> {
  if (RUN_TOOLS.has(tool)) return { text: await runCommand(sandbox, args), isWrite: false };
  if (tool === "check_code") {
    const { runExtraTool } = await import("./agent/extraTools.ts");
    const res = await runExtraTool(sandbox, tool, args);
    return { text: res?.text ?? "❌ check_code 执行失败", isWrite: false };
  }
  if (SHELL_TOOLS.has(tool)) {
    return { text: "❌ run_script 内暂不支持持久 shell（shell）；请用 run_command。", isWrite: false };
  }
  if (WRITE_TOOLS.has(tool)) {
    const res = runWriteTool(sandbox, tool, args);
    if (res) return { text: res.text, undo: res.undo, isWrite: true };
  }
  return { text: await runReadToolAsync(sandbox, tool, args), isWrite: false };
}
// ============================================================
// 主流程
// ============================================================
/** 执行一段 Python 脚本。返回 [结果文本, 统计 dict]。 */
export async function run(sandbox: unknown, codeIn: unknown, options: CodeOptions = {},): Promise<[string, CodeStats]> {
  const deps = options.deps ?? {};
  const emit = options.emit ?? ((): void => {});
  const now = (): number => Date.now() / 1000;
  // 读取默认允许沙箱外绝对路径：脚本里的工具调用也拿同一个开关
  const caps: CodeCaps = { ...(options.caps ?? {}), allowOutside: true };
  let code = String(codeIn ?? "");
  if (!code.trim()) return ["❌ run_script：code 为空", { calls: 0, seconds: 0, aborted: false, exit_code: 0, ok: false }];
  // gm 桥接模块由运行环境提供，模型不必自己 import
  if (!/^\s*(?:import\s+gm\b|from\s+gm\s+import\b)/m.test(code)) code = "import gm  # run_script 自动注入\n" + code;
  const root = String(sandbox ?? "").trim();
  if (!root || !isDir(root)) {
    return ["❌ run_script：需要先设置 Agent 沙箱目录", { calls: 0, seconds: 0, aborted: false, exit_code: 0, ok: false }];
  }
  // 安全护栏必须在用户代码之前执行
  code = GUARD_SRC + "\n" + code;
  let timeout = toInt(options.timeout, 0) || DEFAULT_TIMEOUT;
  timeout = Math.max(1, Math.min(timeout, MAX_TIMEOUT));
  const allowed = new Set<string>(options.allowTools ?? ALLOWED_TOOLS);
  if (options.allowWrite) for (const t of WRITE_TOOLS) allowed.add(t);
  if (options.allowCmd) for (const t of RUN_TOOLS) allowed.add(t);
  let maxCalls = toInt(caps.code_max_calls, 0) || MAX_CALLS;
  if (maxCalls < 0) maxCalls = MAX_CALLS;
  let maxParallel = toInt(caps.code_parallel, 0) || MAX_PARALLEL;
  maxParallel = Math.max(1, Math.min(maxParallel, MAX_PARALLEL));
  const catalog = deps.catalog !== undefined ? deps.catalog : toolCatalog(allowed);
  const bridge = ensureBridgeDir(catalog, deps.bridgeDir);
  let work = "";
  try {
    mkdirSync(deps.workRoot || tmpdir(), { recursive: true });
    work = mkdtempSync(join(deps.workRoot || tmpdir(), "gm_code_run_"));
  } catch (e) {
    return [`❌ run_script：创建临时目录失败：${(e as Error).message}`, { calls: 0, seconds: 0, aborted: false, exit_code: 0, ok: false }];
  }
  const script = join(work, "script.py");
  try {
    writeFileSync(script, code, "utf8");
  } catch (e) {
    rmSync(work, { recursive: true, force: true });
    return [`❌ run_script：写入脚本失败：${(e as Error).message}`, { calls: 0, seconds: 0, aborted: false, exit_code: 0, ok: false }];
  }
  const python = deps.python || process.env["GM_PYTHON"] || "python";
  const env = cleanEnv(bridge, root, Boolean(options.allowWrite), Boolean(options.allowCmd),
    Boolean(options.allowOutside), [work]);
  const spawnFn = deps.spawn ?? spawnPythonProcess;
  let proc: CodeProcess;
  try {
    proc = await spawnFn({ argv: [python, "-u", script], cwd: root, env, script });
  } catch (e) {
    rmSync(work, { recursive: true, force: true });
    return [`❌ run_script：启动失败：${(e as Error).message}`, { calls: 0, seconds: 0, aborted: false, exit_code: 0, ok: false }];
  }
  const queue = new AsyncQueue<CodeProcEvent>();
  const outputs: string[] = [];
  const errors: string[] = [];
  const calls: CallRow[] = [];
  const t0 = now();
  let aborted = false;
  let doneStreams = 0;
  proc.onEvent((ev) => queue.push(ev));
  const reply = (obj: Dict): void => {
    try {
      proc.write(JSON.stringify(obj) + "\n");
    } catch {
      /* 进程已退出 */
    }
  };
  const execTool = async (tool: string, args: Dict): Promise<[boolean, string, string]> => {
    if (!allowed.has(tool)) {
      return [false,
        `❌ 不允许在脚本里调用 ${tool}（本次脚本允许：${[...allowed].sort().join("、")}）`,
        "TOOL_NOT_ALLOWED"];
    }
    try {
      // 脚本内的写 / 命令：先过父进程的审批回调（与主循环同一套判定）
      const gate = caps.approveTool;
      if (gate && (WRITE_TOOLS.has(tool) || RUN_TOOLS.has(tool) || SHELL_TOOLS.has(tool))) {
        const [ok, why] = await gate(tool, args);
        if (!ok) return [false, `❌ 脚本内 ${tool} 未获批准：${why || "用户拒绝"}`, "TOOL_DENIED"];
      }
      const raw = deps.runTool
        ? await deps.runTool(tool, args, caps)
        : await defaultRunTool(root, tool, args);
      const { text, undo, isWrite } = normalizeOutcome(raw, tool);
      // 脚本内写入也要登记撤销：否则 Code Mode 打开写权限后无法回退
      if (isWrite && undo && caps.sid) {
        try {
          registerUndo(caps.sid, Array.isArray(undo) ? (undo as UndoOp[]) : null, tool, root, {
            _actor: "script", _tool: tool,
          });
        } catch {
          /* ignore */
        }
      }
      const ok = !text.replace(/^\s+/, "").startsWith("❌");
      return [ok, text, ok ? "" : "TOOL_FAILED"];
    } catch (e) {
      return [false, `❌ ${tool} 执行失败：${(e as Error).message ?? e}`, "TOOL_ERROR"];
    }
  };
  const runOne = async (tool: string, args: Dict): Promise<ExecItem> => {
    const [ok, text, code] = await execTool(tool, args);
    return { tool, ok, text, result: text, code, error: ok ? "" : text };
  };
  const execParallel = async (items: Array<{ tool: string; args: Dict }>, workers: number): Promise<ExecItem[]> => {
    if (!items.length) return [];
    // 只要有一个不是「只读白名单」里的工具，就串行执行（避免并发写同一棵树）
    if (items.some((it) => !ALLOWED_TOOLS.has(it.tool))) {
      const out: ExecItem[] = [];
      for (const it of items) out.push(await runOne(it.tool, it.args));
      return out;
    }
    const limit = Math.min(Math.max(1, workers), items.length, MAX_PARALLEL);
    const out: ExecItem[] = new Array(items.length);
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < items.length) {
        const idx = next;
        next += 1;
        const it = items[idx] as { tool: string; args: Dict };
        out[idx] = await runOne(it.tool, it.args);
      }
    };
    await Promise.all(Array.from({ length: limit }, () => worker()));
    return out;
  };
  while (doneStreams < 2) {
    if (options.stop?.isSet()) {
      aborted = true;
      break;
    }
    if (now() - t0 > timeout) {
      aborted = true;
      break;
    }
    const ev = await queue.get(200);
    if (ev === TIMEOUT) continue;
    if (ev.type === "stdout_end" || ev.type === "stderr_end") {
      doneStreams += 1;
      continue;
    }
    if (ev.type === "error") {
      errors.push(`⚠ 读取失败：${ev.error.message}`);
      continue;
    }
    if (ev.type === "stderr") {
      if (ev.line.trim()) errors.push(ev.line);
      continue;
    }
    const line = ev.line;
    if (!line.trim()) continue;
    let obj: Dict | null = null;
    if (line.startsWith("{")) {
      try {
        const parsed: unknown = JSON.parse(line);
        obj = isDict(parsed) ? parsed : null;
      } catch {
        obj = null;
      }
    }
    if (obj && obj["type"] === "call") {
      const tool = String(obj["tool"] ?? "");
      const args = isDict(obj["args"]) ? obj["args"] : {};
      if (maxCalls && calls.length >= maxCalls) {
        reply({
          type: "result", id: obj["id"], ok: false, code: "TOOL_BUDGET",
          error: `工具调用超过上限 ${maxCalls} 次，请拆小一点`,
        });
        continue;
      }
      const [ok, text, code] = await execTool(tool, args);
      const flat = text.split(/\s+/).filter(Boolean).join(" ");
      calls.push({ tool, ok, length: text.length, brief: clipText(flat, 80) });
      reply({ type: "result", id: obj["id"], ok, code, result: text });
      continue;
    }
    if (obj && obj["type"] === "parallel") {
      const rawItems = Array.isArray(obj["calls"]) ? obj["calls"] : [];
      const items: Array<{ tool: string; args: Dict }> = [];
      for (const it of rawItems) {
        if (!isDict(it)) continue;
        items.push({
          tool: String(it["tool"] ?? ""), args: isDict(it["args"]) ? it["args"] : {},
        });
      }
      const workers = Math.max(1, Math.min(toInt(obj["workers"], 4), maxParallel));
      // 批量调用同样受 maxCalls 预算约束：超出的部分直接回 TOOL_BUDGET，不执行
      const remaining = maxCalls > 0 ? Math.max(0, maxCalls - calls.length) : items.length;
      const results = await execParallel(items.slice(0, remaining), workers);
      for (const it of results) {
        const flat = it.text.split(/\s+/).filter(Boolean).join(" ");
        calls.push({ tool: it.tool, ok: it.ok, length: it.text.length, brief: clipText(flat, 80) });
      }
      if (items.length > remaining) {
        const over = `工具调用超过上限 ${maxCalls} 次，请拆小一点`;
        for (let k = remaining; k < items.length; k += 1) {
          results.push({
            tool: items[k].tool, ok: false, text: over, result: over, code: "TOOL_BUDGET", error: over,
          });
        }
      }
      reply({ type: "results", id: obj["id"], items: results });
      continue;
    }
    if (obj && obj["type"] === "log") {
      emit({ type: "script_log", text: String(obj["text"] ?? "").slice(0, 500) });
      continue;
    }
    outputs.push(line);
  }
  // 收尾：先给进程一点时间自然退出，再强制
  for (let i = 0; i < 10 && proc.poll() === null; i += 1) await sleep(100);
  if (proc.poll() === null) proc.kill();
  proc.close?.();
  const rc = proc.poll() ?? -1;
  const cost = now() - t0;
  rmSync(work, { recursive: true, force: true });
  const out = clipText(outputs.join("\n").trim(), MAX_OUTPUT);
  const err = clipText(trimGuardTrace(errors.join("\n").trim()), 2000);
  const failed = aborted || rc !== 0;
  const status = aborted ? "已中止" : (failed ? "执行失败" : "执行完成");
  const lines = [`${failed ? "❌ " : ""}【run_script】${status}（${cost.toFixed(1)} 秒，${calls.length} 次工具调用）`];
  if (out) lines.push("---- 输出 ----\n" + out);
  else lines.push("---- 输出 ----\n（没有 print 输出）");
  if (calls.length) {
    const shown = calls.slice(0, MAX_SUMMARY);
    lines.push("---- 工具调用 ----\n" + shown
      .map((c) => `- ${c.tool}${c.ok ? "" : "（失败）"} → ${c.brief}`)
      .join("\n"));
    if (calls.length > shown.length) {
      lines.push(`…（共 ${calls.length} 次，只列前 ${shown.length} 条）`);
    }
  }
  if (err) {
    lines.push("---- 错误输出 ----\n" + err);
    if (err.includes("NameError: name 'gm' is not defined")) lines.push("提示：gm 已自动注入；如果脚本用了 exec / 自定义入口，请保留首行 import gm。");
  }
  if (aborted) {
    lines.push(`（${options.stop?.isSet() ? "用户已停止" : `超过 ${timeout} 秒超时`}）`);
  }
  return [lines.join("\n\n"), {
    calls: calls.length, seconds: cost, aborted, exit_code: rc, ok: !failed,
  }];
}
