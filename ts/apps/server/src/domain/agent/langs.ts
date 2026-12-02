/**
 * 写后语法自检：对齐 app/langs.py 的 syntax_check。
 *
 * Python 版用进程内 compile()/json.loads；TS 里没有 Python 运行时，这里把
 * 「Python 语义」交给一个短命 python 助手执行（同一份报错文案），
 * JS 走 node --check，Go 走 gofmt -e。任何工具缺失 / 超时都静默跳过。
 */
import { statSync } from "node:fs";
import { extname } from "node:path";

export const MAX_BYTES = 2 * 1024 * 1024;
export const TIMEOUT_MS = 12_000;

const PY_EXTS = new Set([".py", ".pyw"]);
const JS_EXTS = new Set([".js", ".mjs", ".cjs"]);

const PY_CHECK_SCRIPT = `import json, sys
p = sys.argv[1]
name = p.replace("\\\\", "/").rsplit("/", 1)[-1]
ext = ("." + name.rsplit(".", 1)[-1].lower()) if "." in name else ""
msg = ""
try:
    if ext in (".py", ".pyw"):
        with open(p, "r", encoding="utf-8", errors="replace") as f:
            src = f.read()
        try:
            compile(src, name, "exec")
        except SyntaxError as e:
            msg = "\\u7b2c %s \\u884c\\uff1a%s" % (e.lineno or "?", e.msg)
    elif ext == ".json":
        with open(p, "r", encoding="utf-8", errors="replace") as f:
            raw = f.read()
        try:
            json.loads(raw)
        except ValueError as e:
            msg = str(e)
except Exception:
    msg = ""
print("SYNTAX" + json.dumps(msg, ensure_ascii=False))
`;

export interface CaptureResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** 跑一个短命子进程并收集输出；启动失败 / 超时返回 null。 */
async function runCapture(
  cmd: string[],
  opts: { input?: string; cwd?: string; timeoutMs: number },
): Promise<CaptureResult | null> {
  let proc;
  try {
    proc = Bun.spawn({
      cmd,
      cwd: opts.cwd,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch {
    return null;
  }
  if (opts.input !== undefined) proc.stdin.write(opts.input);
  proc.stdin.end();
  let killed = false;
  const timer = setTimeout(() => {
    killed = true;
    try {
      proc.kill();
    } catch {
      /* ignore */
    }
  }, opts.timeoutMs);
  try {
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    const code = await proc.exited;
    return killed ? null : { code, stdout, stderr };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function whichPython(): string {
  try {
    return Bun.which("python") || Bun.which("python3") || "";
  } catch {
    return "";
  }
}

/** Python subprocess(text=True) 的万能换行：CRLF / CR 统一成 LF。 */
function normalizeNewlines(text: string): string {
  return String(text ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

/** 从助手输出里取 SYNTAX 行（找不到按「跳过」处理）。 */
function helperResult(stdout: string): string {
  const lines = String(stdout ?? "").split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i].startsWith("SYNTAX")) {
      try {
        return String(JSON.parse(lines[i].slice(6)) ?? "");
      } catch {
        return "";
      }
    }
  }
  return "";
}

/** 快速语法检查；返回错误文本，没问题或无法检查时返回 ""。 */
export async function syntaxCheck(path: string): Promise<string> {
  try {
    if (!path) return "";
    let size = 0;
    try {
      if (!statSync(path).isFile()) return "";
      size = statSync(path).size;
    } catch {
      return "";
    }
    if (size <= 0 || size > MAX_BYTES) return "";
    const ext = extname(path).toLowerCase();
    if (PY_EXTS.has(ext) || ext === ".json") {
      const py = whichPython();
      if (!py) return "";
      const r = await runCapture([py, "-", path], {
        input: PY_CHECK_SCRIPT,
        timeoutMs: TIMEOUT_MS,
      });
      if (!r || r.code !== 0) return "";
      return helperResult(r.stdout);
    }
    if (JS_EXTS.has(ext)) {
      let node = "node";
      try {
        node = Bun.which("node") || "node";
      } catch {
        /* ignore */
      }
      const r = await runCapture([node, "--check", path], { timeoutMs: TIMEOUT_MS });
      if (!r) return "";
      if (r.code !== 0) {
        const msg = normalizeNewlines((r.stderr || r.stdout || "").trim());
        return msg ? msg.slice(-600) : "node --check 失败";
      }
      return "";
    }
    if (ext === ".go") {
      let gofmt = "";
      try {
        gofmt = Bun.which("gofmt") || "";
      } catch {
        /* ignore */
      }
      if (!gofmt) return "";
      const r = await runCapture([gofmt, "-e", path], { timeoutMs: TIMEOUT_MS });
      if (r && r.code !== 0) {
        const msg = normalizeNewlines(r.stderr.trim());
        return msg ? msg.slice(-600) : "gofmt 解析失败";
      }
      return "";
    }
    return "";
  } catch {
    return "";
  }
}
