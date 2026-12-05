/**
 * 外部工具链：只调用本机已装好的工具（ruff / gcc / clang-format），
 * 对齐 app/toolchain.py：探测 → 调用 → 解析输出 → 回填问题面板。
 *
 * 外部命令一律异步执行：ruff / gcc 最长 60-120s，spawnSync 会让整个 Bun
 * 进程（含聊天 SSE、终端心跳）一起停摆。
 */
import { existsSync, statSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { runProcess } from "./processRunner.ts";

type Dict = Record<string, unknown>;

export const TIMEOUT_CHECK = 60;
export const TIMEOUT_BUILD = 120;
export const MAX_ITEMS = 80;
export const C_EXTS = [".c", ".h", ".cc", ".cpp", ".cxx", ".hpp", ".hxx"];
export const PY_EXTS = [".py", ".pyi"];

const GCC_DIAG = /^(.+?):(\d+):(\d+):\s*(fatal error|error|warning|note):\s*(.+)$/;

// 工具探测有成本（Bun.which 会扫 PATH）；IDE 的 lint/build/format/status 会反复调用。
// 30 秒 TTL 足够避开连点，也不会让「刚装好工具」等太久。
const TOOL_TTL_MS = 30_000;
const toolCache = new Map<string, { at: number; path: string }>();

export function findTool(name: string): string {
  const now = Date.now();
  const hit = toolCache.get(name);
  if (hit && now - hit.at < TOOL_TTL_MS) return hit.path;
  let path = "";
  try {
    path = Bun.which(name) ?? "";
  } catch {
    path = "";
  }
  toolCache.set(name, { at: now, path });
  return path;
}

/** 设置里重新检测工具时调用；也让测试能清掉跨用例缓存。 */
export function clearToolCache(): void {
  toolCache.clear();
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

async function run(cmd: string[], cwd: string, timeoutSec: number): Promise<[number, string, string]> {
  const [exe, ...args] = cmd;
  const res = await runProcess(exe, args, {
    cwd,
    timeoutMs: timeoutSec * 1000,
    maxBytes: 16 * 1024 * 1024,
  });
  if (res.error === "ENOENT") return [127, "", `找不到命令：${exe}`];
  if (res.timedOut) return [124, "", `执行超时（${timeoutSec} 秒）`];
  if (res.error) return [1, "", res.error];
  return [res.code ?? 1, res.stdout.toString("utf8"), res.stderr.toString("utf8")];
}

function intOf(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

// ---------------------------------------------------------------- Python

/** ruff check → [items, error]。items 口径与 LSP 诊断一致（0 基行列 + Monaco severity）。 */
export async function ruffCheck(path: string, cwd: string): Promise<[Dict[] | null, string]> {
  const exe = findTool("ruff");
  if (!exe) return [null, "未安装 ruff"];
  const [code, out, err] = await run(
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
export async function gccCheck(path: string, cwd: string): Promise<[Dict[] | null, string]> {
  const exe = findTool("gcc") || findTool("clang");
  if (!exe) return [null, "未安装 gcc / clang"];
  const [code, out, err] = await run(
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
export async function buildC(relPath: string, cwd: string): Promise<Dict> {
  const exe = findTool("gcc") || findTool("clang");
  if (!exe) return { ok: false, error: "未安装 gcc / clang", errors: [] };
  const stem = basename(relPath, extname(relPath));
  const outName = stem + (process.platform === "win32" ? ".exe" : "");
  const [code, out, err] = await run(
    [exe, "-g", "-O0", "-Wall", "-Wextra", "-fdiagnostics-color=never",
      "-o", outName, relPath],
    cwd, TIMEOUT_BUILD,
  );
  let items: Dict[] = [];
  if (code !== 0) items = (await gccCheck(relPath, cwd))[0] ?? [];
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
export async function formatWithToolchain(
  path: string,
  cwd: string,
): Promise<[boolean | null, string]> {
  const ext = extname(path).toLowerCase();
  if (PY_EXTS.includes(ext)) {
    const exe = findTool("ruff");
    if (!exe) return [null, "未安装 ruff（Python 格式化需要它）"];
    const [code, out, err] = await run([exe, "format", path], cwd, TIMEOUT_CHECK);
    if (code !== 0) return [false, (err || out || "格式化失败").trim().slice(0, 400)];
    return [true, "已用 ruff 格式化"];
  }
  if (C_EXTS.includes(ext)) {
    const exe = findTool("clang-format");
    if (!exe) return [null, "未安装 clang-format（gcc 不带格式化器）"];
    const [code, out, err] = await run([exe, "-i", path], cwd, TIMEOUT_CHECK);
    if (code !== 0) return [false, (err || out || "格式化失败").trim().slice(0, 400)];
    return [true, "已用 clang-format 格式化"];
  }
  return [null, "这个文件类型不支持格式化"];
}
