/**
 * 写后自动格式化：对齐 app/formatter.py。
 *
 * 只调用本机已安装的 ruff / prettier（stdin → stdout），失败一律保留原文件；
 * 格式化后由调用方重新做一次语法自检。
 */
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname } from "node:path";
import { withCommandSlot } from "./commandGate.ts";

export const MAX_BYTES = 512 * 1024;
export const TIMEOUT_MS = 20_000;

const PY_EXTS = new Set([".py", ".pyw"]);
const JS_EXTS = new Set([".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".vue"]);

function whichTool(name: string): string {
  try {
    return Bun.which(name) || Bun.which(name + ".cmd") || "";
  } catch {
    return "";
  }
}

/** 本机有没有任何可用的格式化器（设置页展示用）。 */
export function formatterAvailable(): boolean {
  return Boolean(whichTool("ruff") || whichTool("prettier"));
}

interface CaptureResult {
  code: number | null;
  stdout: string;
}

async function runCapture(
  cmd: string[],
  input: string,
  cwd: string,
): Promise<CaptureResult | null> {
  return withCommandSlot(null, () => runCaptureInner(cmd, input, cwd));
}

async function runCaptureInner(
  cmd: string[],
  input: string,
  cwd: string,
): Promise<CaptureResult | null> {
  let proc;
  try {
    proc = Bun.spawn({
      cmd,
      cwd: cwd || undefined,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    });
  } catch {
    return null;
  }
  proc.stdin.write(input);
  proc.stdin.end();
  let killed = false;
  const timer = setTimeout(() => {
    killed = true;
    try {
      proc.kill();
    } catch {
      /* ignore */
    }
  }, TIMEOUT_MS);
  try {
    const stdout = await new Response(proc.stdout).text();
    const code = await proc.exited;
    return killed ? null : { code, stdout };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 格式化一个文件，返回 [是否改动, 说明]；说明只在出错时非空。
 * 正常格式化不产生额外 token。
 */
export async function formatFile(path: string, mode = "auto"): Promise<[boolean, string]> {
  const m = String(mode ?? "off").trim().toLowerCase();
  if (["", "off", "false", "0", "none"].includes(m)) return [false, ""];
  let text: string;
  try {
    if (!path) return [false, ""];
    if (!statSync(path).isFile() || statSync(path).size > MAX_BYTES) return [false, ""];
    text = readFileSync(path, "utf8");
  } catch {
    return [false, ""];
  }
  if (!text.trim()) return [false, ""];

  const name = basename(path);
  const ext = extname(name).toLowerCase();
  const cwd = dirname(path);
  let cmd: string[];
  if (PY_EXTS.has(ext)) {
    const exe = whichTool("ruff");
    if (!exe) return [false, ""];
    cmd = [exe, "format", "-", "--stdin-filename", name];
  } else if (JS_EXTS.has(ext)) {
    const exe = whichTool("prettier");
    if (!exe) return [false, ""];
    cmd = [exe, "--stdin-filepath", name];
  } else {
    return [false, ""];
  }

  const r = await runCapture(cmd, text, cwd);
  if (!r || r.code !== 0) return [false, ""];
  const out = r.stdout;
  if (!out.trim() || out === text) return [false, ""];
  try {
    writeFileSync(path, out, "utf8");
  } catch (e) {
    return [false, "格式化结果写回失败：" + (e as Error).message];
  }
  return [true, ""];
}
