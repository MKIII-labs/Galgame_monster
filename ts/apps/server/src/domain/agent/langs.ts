/**
 * 写后语法自检：对齐 app/langs.py 的 syntax_check。
 *
 * Python 版用进程内 compile()/json.loads；TS 里没有 Python 运行时，这里把
 * 「Python 语义」交给一个短命 python 助手执行（同一份报错文案），
 * JS 走 node --check，Go 走 gofmt -e。任何工具缺失 / 超时都静默跳过。
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import { withCommandSlot } from "./commandGate.ts";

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

export interface LangProfile {
  languages: string[];
  package_manager: string;
  build: string[];
  test: string[];
  markers: string[];
}

function exists(root: string, name: string): boolean {
  return existsSync(join(root, name));
}

function pkgScripts(root: string): Record<string, unknown> {
  try {
    const data = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    const scripts = data && typeof data === "object" ? (data as Record<string, unknown>)["scripts"] : null;
    return scripts && typeof scripts === "object" ? (scripts as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function nodePm(root: string): string {
  if (exists(root, "pnpm-lock.yaml")) return "pnpm";
  if (exists(root, "yarn.lock")) return "yarn";
  if (exists(root, "bun.lockb") || exists(root, "bun.lock")) return "bun";
  return "npm";
}

/** 扫项目根目录的标记文件，返回语言 / 包管理器 / 构建 / 测试命令。 */
export function detect(rootIn: string): LangProfile {
  const out: LangProfile = {
    languages: [], package_manager: "", build: [], test: [], markers: [],
  };
  const root = String(rootIn || "");
  if (!root || !existsSync(root)) return out;
  const addLang = (x: string): void => { out.languages.push(x); };
  const addBuild = (x: string): void => { out.build.push(x); };
  const addTest = (x: string): void => { out.test.push(x); };

  if (exists(root, "pyproject.toml") || exists(root, "setup.py")
      || exists(root, "requirements.txt")) {
    addLang("Python");
    out.markers.push("python");
    const pm = exists(root, "uv.lock") ? "uv"
      : (exists(root, "poetry.lock") ? "poetry" : "pip");
    out.package_manager = pm;
    addTest("python -m pytest -q");
    addBuild(pm === "uv" ? "uv build" : (pm === "poetry" ? "poetry build" : "python -m build"));
  }
  if (exists(root, "package.json")) {
    addLang("Node");
    out.markers.push("node");
    const pm = nodePm(root);
    out.package_manager = pm;
    const scripts = pkgScripts(root);
    if ("test" in scripts) addTest(`${pm} test`);
    if ("build" in scripts) addBuild(`${pm} run build`);
    if (exists(root, "tsconfig.json")) addLang("TypeScript");
  }
  if (exists(root, "Cargo.toml")) {
    addLang("Rust");
    out.markers.push("rust");
    if (!out.package_manager) out.package_manager = "cargo";
    addTest("cargo test");
    addBuild("cargo build");
  }
  if (exists(root, "go.mod")) {
    addLang("Go");
    out.markers.push("go");
    if (!out.package_manager) out.package_manager = "go";
    addTest("go test ./...");
    addBuild("go build ./...");
  }
  if (exists(root, "pom.xml")) {
    addLang("Java");
    out.markers.push("maven");
    if (!out.package_manager) out.package_manager = "maven";
    addTest("mvn test");
    addBuild("mvn package");
  } else if (exists(root, "build.gradle") || exists(root, "build.gradle.kts")) {
    addLang("Java");
    out.markers.push("gradle");
    if (!out.package_manager) out.package_manager = "gradle";
    addTest("gradle test");
    addBuild("gradle build");
  }
  try {
    for (const fn of readdirSync(root)) {
      const low = fn.toLowerCase();
      if (low.endsWith(".csproj") || low.endsWith(".sln")) {
        addLang("C#");
        out.markers.push("dotnet");
        if (!out.package_manager) out.package_manager = "dotnet";
        addTest("dotnet test");
        addBuild("dotnet build");
        break;
      }
    }
  } catch {
    /* 目录读不了就跳过 */
  }
  if (exists(root, "CMakeLists.txt")) {
    addLang("C/C++");
    out.markers.push("cmake");
    if (!out.package_manager) out.package_manager = "cmake";
    addBuild("cmake --build build");
  }
  if (exists(root, "Makefile") || exists(root, "makefile")) {
    out.markers.push("make");
    addBuild("make");
  }
  return out;
}

/** 给提示词用的一行项目画像；没有识别到就返回空串。 */
export function profileLine(root: string): string {
  const info = detect(root);
  const langs = Array.from(new Set(info.languages));
  if (!langs.length) return "";
  const bits = ["语言：" + langs.slice(0, 3).join(" / ")];
  if (info.package_manager) bits.push("包管理：" + info.package_manager);
  if (info.build.length) bits.push("构建：" + info.build[0]);
  if (info.test.length) bits.push("测试：" + info.test[0]);
  return "【项目画像】" + bits.join(" · ");
}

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
  return withCommandSlot(null, () => runCaptureInner(cmd, opts));
}

async function runCaptureInner(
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
