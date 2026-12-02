/**
 * LaTeX 编译支持：只用用户机器上已装好的引擎（对齐 app/latex.py）。
 *
 * 安全边界：永不传 -shell-escape；cwd 限定在 .tex 所在目录；硬超时。
 * 与 Python 的差异：超时后尽力杀进程树（Windows 用 taskkill /T），
 * 不保证像 psutil 那样完整回收。
 */
import { spawnSync } from "node:child_process";
import { readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { relPath } from "./agent/sandbox.ts";

type Dict = Record<string, unknown>;

export const TIMEOUT = 180;
export const MAX_LOG = 20000;
export const MAX_ERRORS = 40;
export const AUX_EXTS = [
  ".aux", ".log", ".out", ".toc", ".lof", ".lot", ".fls", ".fdb_latexmk",
  ".synctex.gz", ".synctex", ".bbl", ".blg", ".nav", ".snm", ".vrb", ".xdv",
  ".ilg", ".ind", ".idx", ".glo", ".gls", ".glg", ".run.xml", ".bcf",
  ".pdf.bak",
];

function kindOf(path: string): string {
  const low = basename(path || "").toLowerCase();
  if (low.includes("latexmk")) return "latexmk";
  if (low.includes("xelatex")) return "xelatex";
  if (low.includes("lualatex")) return "lualatex";
  if (low.includes("pdflatex")) return "pdflatex";
  return "";
}

function which(name: string): string {
  try {
    return Bun.which(name) ?? "";
  } catch {
    return "";
  }
}

/** 返回 [可执行文件路径, 类型]；找不到返回 ["", ""]。 */
export function findEngine(cfgIn: unknown): [string, string] {
  const cfg = cfgIn && typeof cfgIn === "object" ? (cfgIn as Dict) : {};
  const custom = String(cfg["latex_engine"] ?? "").trim();
  if (custom) {
    try {
      if (statSync(custom).isFile()) return [custom, kindOf(custom)];
    } catch {
      /* 不是绝对路径就继续按命令名找 */
    }
    const found = which(custom);
    if (found) return [found, kindOf(found)];
  }
  for (const name of ["latexmk", "xelatex", "pdflatex"]) {
    const found = which(name);
    if (found) return [found, name];
  }
  return ["", ""];
}

function killTree(pid: number | undefined): void {
  if (!pid) return;
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/T", "/F", "/PID", String(pid)], {
        windowsHide: true, stdio: "ignore",
      });
    } else {
      process.kill(pid, "SIGKILL");
    }
  } catch {
    /* 进程可能已经退出 */
  }
}

/** 从日志里抽错误：-file-line-error 与传统 `! ...` + `l.N` 两种格式。 */
export function parseErrors(logIn: unknown): Dict[] {
  const out: Dict[] = [];
  const seen = new Set<string>();
  const lines = String(logIn ?? "").split(/\r?\n/);
  for (const ln of lines) {
    const m = /^(?:\.\/)?([^\s:]+\.(?:tex|sty|cls)):(\d+):\s*(.+)$/.exec(ln);
    if (!m) continue;
    const key = `${m[1]}\u0000${m[2]}\u0000${m[3].slice(0, 80)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      file: m[1], line: Number(m[2]), message: m[3].trim().slice(0, 300), context: "",
    });
    if (out.length >= MAX_ERRORS) return out;
  }
  for (let i = 0; i < lines.length; i += 1) {
    const ln = lines[i];
    if (!ln.startsWith("!")) continue;
    const msg = ln.slice(1).trim();
    if (!msg) continue;
    let lineNo: number | null = null;
    let ctx = "";
    for (let j = i + 1; j < Math.min(i + 9, lines.length); j += 1) {
      const m = /l\.(\d+)\s?(.*)/.exec(lines[j]);
      if (m) {
        lineNo = Number(m[1]);
        ctx = m[2].trim();
        break;
      }
    }
    const key = `${lineNo ?? ""}\u0000${msg.slice(0, 80)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ line: lineNo, message: msg.slice(0, 300), context: ctx.slice(0, 200) });
    if (out.length >= MAX_ERRORS) break;
  }
  return out;
}

export function parseWarnings(logIn: unknown): string[] {
  const out: string[] = [];
  for (const ln of String(logIn ?? "").split(/\r?\n/)) {
    if (ln.startsWith("LaTeX Warning:") || /^Package \S+ Warning:/.test(ln)) {
      out.push(ln.trim().slice(0, 300));
    }
    if (out.length >= 10) break;
  }
  return out;
}

function readIfExists(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** 编译一个 .tex 主文件。返回结构化结果（不抛异常）。 */
export function buildLatex(root: string, rel: string, cfgIn: unknown): Dict {
  const absTex = resolve(root, rel);
  if (!isFile(absTex)) return { ok: false, error: `文件不存在：${rel}`, errors: [] };
  const src = readIfExists(absTex);
  if (!src.includes("\\documentclass")) {
    return {
      ok: false, errors: [],
      error: "这个文件里没有 \\documentclass，请在主文件上编译（子文件不能单独编译）",
    };
  }
  const [exe, kind] = findEngine(cfgIn);
  if (!exe) {
    return {
      ok: false, errors: [],
      error: "没找到 LaTeX 引擎（latexmk / xelatex / pdflatex）。"
        + "请先安装 TeX Live 或 MiKTeX，或在设置里填 latex_engine",
    };
  }
  const workdir = dirname(absTex);
  const stem = basename(absTex, extname(absTex));
  const pdfAbs = join(workdir, stem + ".pdf");
  // 不能直接删旧 PDF：编译失败时那是用户唯一能看的一版
  const bakAbs = pdfAbs + ".bak";
  let hadOld = false;
  try {
    rmSync(bakAbs, { force: true });
    if (isFile(pdfAbs)) {
      renameSync(pdfAbs, bakAbs);
      hadOld = true;
    }
  } catch {
    hadOld = false;
  }

  const base = [exe];
  if (kind === "latexmk") {
    base.push("-xelatex", "-interaction=nonstopmode", "-file-line-error", "-synctex=1");
  } else {
    base.push("-interaction=nonstopmode", "-file-line-error", "-synctex=1");
  }
  base.push(basename(absTex));
  const rounds = kind === "latexmk" ? [base] : [base, base];

  const t0 = Date.now();
  let rawOut = "";
  let failed = false;
  const fail = (res: Dict): Dict => {
    if (hadOld) {
      try {
        rmSync(pdfAbs, { force: true });
        renameSync(bakAbs, pdfAbs);
        res["restored"] = true;
      } catch {
        /* ignore */
      }
    }
    return res;
  };

  for (const cmd of rounds) {
    const [exe0, ...args] = cmd;
    const r = spawnSync(exe0, args, {
      cwd: workdir, timeout: TIMEOUT * 1000, encoding: "buffer", windowsHide: true,
    });
    if (r.error) {
      const msg = r.error.message ?? String(r.error);
      if (/timed?\s*out/i.test(msg)) {
        killTree(r.pid);
        return fail({
          ok: false, ms: Date.now() - t0,
          error: `编译超时（${TIMEOUT} 秒）`, errors: parseErrors(rawOut),
        });
      }
      return fail({ ok: false, error: `启动 ${kind} 失败：${msg}`, errors: [] });
    }
    rawOut += (r.stdout ? Buffer.from(r.stdout as Uint8Array).toString("utf8") : "")
      + (r.stderr ? Buffer.from(r.stderr as Uint8Array).toString("utf8") : "");
    if (r.status !== 0) {
      failed = true;
      break;
    }
  }

  const ms = Date.now() - t0;
  const logPath = join(workdir, stem + ".log");
  const logText = readIfExists(logPath) || rawOut;
  const errors = parseErrors(logText);
  const ok = isFile(pdfAbs) && !failed;
  const res: Dict = {
    ok, pdf: ok ? relPath(root, pdfAbs) : "", engine: kind, ms,
    errors, warnings: parseWarnings(logText), log: logText.slice(-MAX_LOG),
  };
  if (ok) {
    try {
      rmSync(bakAbs, { force: true });
    } catch {
      /* ignore */
    }
  } else {
    fail(res);
  }
  if (!ok && !res["error"]) {
    res["error"] = errors.length
      ? String(errors[0]["message"])
      : "编译失败（退出码非 0，日志里没有解析到具体错误）";
  }
  return res;
}

/** 删除辅助文件（保留 PDF 与源文件）。返回删掉的文件名列表。 */
export function cleanLatex(root: string, rel: string): string[] {
  const absTex = resolve(root, rel);
  const workdir = dirname(absTex);
  const stem = basename(absTex, extname(absTex));
  const removed: string[] = [];
  for (const ext of AUX_EXTS) {
    const p = join(workdir, stem + ext);
    if (!isFile(p)) continue;
    try {
      rmSync(p, { force: true });
      removed.push(stem + ext);
    } catch {
      /* ignore */
    }
  }
  return removed;
}

const OUTLINE_RE = /\\(chapter|section|subsection|subsubsection|paragraph)\*?\s*(?:\[[^\]]*\])?\s*\{([^}]*)\}/g;
const OUTLINE_DEPTH: Record<string, number> = {
  chapter: 0, section: 0, subsection: 1, subsubsection: 2, paragraph: 3,
};

/** 用正则抽章节结构（不编译、不依赖语言服务）。 */
export function outlineLatex(root: string, rel: string): Dict[] {
  const absTex = resolve(root, rel);
  if (!isFile(absTex)) return [];
  const text = readIfExists(absTex);
  const items: Dict[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    for (const m of lines[i].matchAll(new RegExp(OUTLINE_RE.source, "g"))) {
      const name = String(m[2] ?? "").replace(/\s+/g, " ").trim();
      if (!name) continue;
      items.push({
        name, detail: "\\" + m[1], line: i + 1,
        depth: OUTLINE_DEPTH[m[1]] ?? 0,
      });
      if (items.length >= 200) return items;
    }
  }
  return items;
}
