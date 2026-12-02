/**
 * 外部工具链：只调用本机已装好的工具（ruff / gcc / clang-format），
 * 对齐 app/toolchain.py：探测 → 调用 → 解析输出 → 回填问题面板。
 */
import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { basename, extname, join } from "node:path";

type Dict = Record<string, unknown>;

export const TIMEOUT_CHECK = 60;
export const TIMEOUT_BUILD = 120;
export const MAX_ITEMS = 80;
export const C_EXTS = [".c", ".h", ".cc", ".cpp", ".cxx", ".hpp", ".hxx"];
export const PY_EXTS = [".py", ".pyi"];

const GCC_DIAG = /^(.+?):(\d+):(\d+):\s*(fatal error|error|warning|note):\s*(.+)$/;

export function findTool(name: string): string {
  try {
    return Bun.which(name) ?? "";
  } catch {
    return "";
  }
}

/** 前端用它决定显示哪些按钮 / 给什么提示。 */
export function toolchainStatus(): Dict {
  return {
    python: findTool("python"),
    ruff: findTool("ruff"),
    gcc: findTool("gcc") || findTool("clang"),
    cxx: findTool("g++") || findTool("clang++"),
    gdb: findTool("gdb") || findTool("lldb"),
    clangd: findTool("clangd"),
    clang_format: findTool("clang-format"),
  };
}

function run(cmd: string[], cwd: string, timeoutSec: number): [number, string, string] {
  const [exe, ...args] = cmd;
  const res = spawnSync(exe, args, {
    cwd,
    timeout: timeoutSec * 1000,
    encoding: "buffer",
    windowsHide: true,
  });
  if (res.error) {
    const code = (res.error as NodeJS.ErrnoException).code ?? "";
    if (code === "ENOENT") return [127, "", `找不到命令：${exe}`];
    if (/timed?\s*out/i.test(res.error.message ?? "")) {
      return [124, "", `执行超时（${timeoutSec} 秒）`];
    }
    return [1, "", res.error.message ?? String(res.error)];
  }
  const out = res.stdout ? Buffer.from(res.stdout as Uint8Array).toString("utf8") : "";
  const err = res.stderr ? Buffer.from(res.stderr as Uint8Array).toString("utf8") : "";
  return [res.status ?? 1, out, err];
}

function intOf(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

// ---------------------------------------------------------------- Python

/** ruff check → [items, error]。items 口径与 LSP 诊断一致（0 基行列 + Monaco severity）。 */
export function ruffCheck(path: string, cwd: string): [Dict[] | null, string] {
  const exe = findTool("ruff");
  if (!exe) return [null, "未安装 ruff"];
  const [code, out, err] = run(
    [exe, "check", "--output-format=json", "--no-cache", path], cwd, TIMEOUT_CHECK,
  );
  if (code === 127) return [null, err];
  let data: unknown;
  try {
    data = JSON.parse(out || "[]") as unknown;
  } catch {
    return [null, `ruff 输出无法解析：${(err || out).slice(0, 200)}`];
  }
  const items: Dict[] = [];
  for (const d of Array.isArray(data) ? data : []) {
    if (!d || typeof d !== "object" || Array.isArray(d)) continue;
    const row = d as Dict;
    const loc = (row["location"] as Dict | undefined) ?? {};
    const codeS = String(row["code"] ?? "");
    const sev = ["E", "F"].includes(codeS.slice(0, 1)) ? 8 : 4;
    const line = Math.max(0, intOf(loc["row"], 1) - 1);
    const col = Math.max(0, intOf(loc["column"], 1) - 1);
    items.push({
      line, col, endLine: line, endCol: col + 1,
      severity: sev,
      message: String(row["message"] ?? "").slice(0, 300),
      code: codeS,
    });
    if (items.length >= MAX_ITEMS) break;
  }
  return [items, ""];
}

// ---------------------------------------------------------------- C / C++

/** `gcc -fsyntax-only` 当轻量诊断（没有 clangd 时的兜底）。 */
export function gccCheck(path: string, cwd: string): [Dict[] | null, string] {
  const exe = findTool("gcc") || findTool("clang");
  if (!exe) return [null, "未安装 gcc / clang"];
  const [code, out, err] = run(
    [exe, "-fsyntax-only", "-Wall", "-Wextra", "-fdiagnostics-color=never", path],
    cwd, TIMEOUT_CHECK,
  );
  const text = err + (out ? "\n" + out : "");
  const items: Dict[] = [];
  for (const ln of text.split(/\r?\n/)) {
    const m = GCC_DIAG.exec(ln.trim());
    if (!m) continue;
    const kind = m[4];
    if (kind === "note") continue;
    const line = Math.max(0, intOf(m[2], 1) - 1);
    const col = Math.max(0, intOf(m[3], 1) - 1);
    items.push({
      line, col, endLine: line, endCol: col + 1,
      severity: ["error", "fatal error"].includes(kind) ? 8 : 4,
      message: m[5].trim().slice(0, 300),
      code: kind,
      file: m[1].replace(/\\/g, "/"),
    });
    if (items.length >= MAX_ITEMS) break;
  }
  if (code === 127) return [null, err];
  return [items, ""];
}

/** 编译成可执行文件（放在同目录）。返回 {ok, exe, errors, log}。 */
export function buildC(relPath: string, cwd: string): Dict {
  const exe = findTool("gcc") || findTool("clang");
  if (!exe) return { ok: false, error: "未安装 gcc / clang", errors: [] };
  const stem = basename(relPath, extname(relPath));
  const outName = stem + (process.platform === "win32" ? ".exe" : "");
  const [code, out, err] = run(
    [exe, "-g", "-O0", "-Wall", "-Wextra", "-fdiagnostics-color=never",
      "-o", outName, relPath],
    cwd, TIMEOUT_BUILD,
  );
  let items: Dict[] = [];
  if (code !== 0) items = gccCheck(relPath, cwd)[0] ?? [];
  const exePath = join(cwd, outName);
  let ok = false;
  try {
    ok = code === 0 && existsSync(exePath) && statSync(exePath).isFile();
  } catch {
    ok = false;
  }
  const res: Dict = {
    ok, exe: ok ? outName : "", errors: items,
    log: (out + err).slice(-8000),
  };
  if (!ok) {
    const first = items[0]?.["message"];
    res["error"] = first ? String(first)
      : ((err || out || "编译失败").trim().split(/\r?\n/).pop() ?? "编译失败").slice(0, 300);
  }
  return res;
}

// ---------------------------------------------------------------- 格式化

/** 就地格式化。返回 [是否成功 / null 表示不支持, 说明]。 */
export function formatWithToolchain(path: string, cwd: string): [boolean | null, string] {
  const ext = extname(path).toLowerCase();
  if (PY_EXTS.includes(ext)) {
    const exe = findTool("ruff");
    if (!exe) return [null, "未安装 ruff（Python 格式化需要它）"];
    const [code, out, err] = run([exe, "format", path], cwd, TIMEOUT_CHECK);
    if (code !== 0) return [false, (err || out || "格式化失败").trim().slice(0, 400)];
    return [true, "已用 ruff 格式化"];
  }
  if (C_EXTS.includes(ext)) {
    const exe = findTool("clang-format");
    if (!exe) return [null, "未安装 clang-format（gcc 不带格式化器）"];
    const [code, out, err] = run([exe, "-i", path], cwd, TIMEOUT_CHECK);
    if (code !== 0) return [false, (err || out || "格式化失败").trim().slice(0, 400)];
    return [true, "已用 clang-format 格式化"];
  }
  return [null, "这个文件类型不支持格式化"];
}
