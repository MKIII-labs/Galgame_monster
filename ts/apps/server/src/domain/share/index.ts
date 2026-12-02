/**
 * 分享：产出物（自包含 HTML / .gmshare 包 / 长图 PNG），对齐 app/share/__init__.py。
 *
 * 导出产物放在「下载/Galgame Monster 分享」，不塞进项目目录。
 * TS 版未接系统「另存为」对话框（ask_save_path 返回 null，调用方走默认目录）。
 */
import { randomBytes } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DATA_DIR } from "@gm/shared";
import legacy from "../../../../../packages/shared/src/generated/legacy-static.json";
import { buildHtml } from "./render.ts";
import { redactHtml } from "./redact.ts";
import * as pkg from "./package.ts";
import { htmlToPng } from "./image.ts";

type Dict = Record<string, unknown>;

export const SHARE_DIR = resolve(DATA_DIR, "shares");
export const IMPORT_DIR = join(SHARE_DIR, "imported");
const LEGACY_EXPORT_DIR = join(SHARE_DIR, "exports");

function downloadsDir(): string {
  const home = homedir();
  for (const name of ["Downloads", "下载"]) {
    const cand = join(home, name);
    try {
      if (statSync(cand).isDirectory()) return cand;
    } catch {
      /* ignore */
    }
  }
  return home;
}

export const DEFAULT_EXPORT_DIR = join(downloadsDir(), "Galgame Monster 分享");
export const EXPORT_DIR = DEFAULT_EXPORT_DIR;

export const MAX_HTML = 8 * 1024 * 1024;
const ID_RE = /^[A-Za-z0-9_\-]{6,40}$/;
export const EXPORT_RE = /^sh_[a-f0-9]{8,16}\.(?:html|png|gmshare)$/;
const TITLE_RE = /<title[^>]*>([\s\S]{0,200}?)<\/title>/i;
const APP_VERSION = String(legacy.app_version ?? "");
const EXT_OF: Record<string, string> = { html: ".html", png: ".png", package: ".gmshare" };

function stampDate(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function stampName(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-`
    + `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

// ---------------- 旧版：本机预览页 ----------------

/** 写入一个本机预览页；内容不像 HTML 时返回 null。 */
export function save(html: unknown, title = ""): Dict | null {
  const s = String(html ?? "");
  if (!s.trim() || s.length > MAX_HTML) return null;
  const low = s.slice(0, 2000).toLowerCase();
  if (!low.includes("<html") || !low.includes("<body")) return null;
  mkdirSync(SHARE_DIR, { recursive: true });
  const sid = "sh_" + randomBytes(6).toString("hex");
  const path = join(SHARE_DIR, sid + ".html");
  writeFileSync(path, s, "utf8");
  return { id: sid, path, title: String(title ?? "").slice(0, 80), created_at: Date.now() / 1000 };
}

/** 按 id（可带 .html）读回分享页字节；非法 id / 不存在返回 null。 */
export function read(name: unknown): Uint8Array | null {
  let base = String(name ?? "");
  if (base.endsWith(".html")) base = base.slice(0, -5);
  if (!ID_RE.test(base)) return null;
  try {
    return new Uint8Array(readFileSync(join(SHARE_DIR, base + ".html")));
  } catch {
    return null;
  }
}

// ---------------- 预览 / 导出 / 管理 ----------------

function titleOf(payload: Dict): string {
  const t = String(payload["title"] ?? "").trim();
  if (t) return t.slice(0, 120);
  const q = String(payload["question"] ?? "").trim();
  if (q) return q.split("\n")[0].slice(0, 80);
  return "分享";
}

/** 返回 {html, report, sections, title}；预览与导出共用同一份。 */
export function buildDocument(
  payload: Dict,
  redact = true,
): { html: string; report: Dict; sections: number; title: string } {
  const title = titleOf(payload);
  let answer = String(payload["answer_html"] ?? "");
  // sanitize 在 buildHtml 内做；脱敏只处理文本片段
  let rep: Dict;
  if (redact) {
    [answer, rep] = redactHtml(answer);
  } else {
    [, rep] = redactHtml(answer, false);
  }
  const footer = "由 Galgame Monster 分享 · " + stampDate();
  const [html, sections] = buildHtml(title, payload["question"] ?? "", answer, footer);
  return { html, report: rep, sections, title };
}

export function preview(payload: Dict): Dict {
  const { html, report, sections, title } = buildDocument(payload);
  return {
    html, report, sections, bytes: Buffer.byteLength(html, "utf8"), title,
  };
}

function migrateLegacyExports(): void {
  if (resolve(EXPORT_DIR) !== resolve(DEFAULT_EXPORT_DIR)) return;
  let names: string[] = [];
  try {
    names = readdirSync(LEGACY_EXPORT_DIR);
  } catch {
    return;
  }
  for (const n of names) {
    if (!EXPORT_RE.test(n)) continue;
    const dst = join(EXPORT_DIR, n);
    if (existsSync(dst)) continue;
    try {
      renameSync(join(LEGACY_EXPORT_DIR, n), dst);
    } catch {
      try {
        copyFileSync(join(LEGACY_EXPORT_DIR, n), dst);
        unlinkSync(join(LEGACY_EXPORT_DIR, n));
      } catch {
        /* 跨盘 / 权限问题：保留原位 */
      }
    }
  }
  try {
    if (!readdirSync(LEGACY_EXPORT_DIR).length) rmdirSync(LEGACY_EXPORT_DIR);
  } catch {
    /* ignore */
  }
}

export function ensureExportDir(): string {
  mkdirSync(EXPORT_DIR, { recursive: true });
  migrateLegacyExports();
  return EXPORT_DIR;
}

/** 按导出名返回绝对路径；非法名 / 文件不存在返回空串。 */
export function exportPath(name: unknown): string {
  const n = String(name ?? "");
  if (!EXPORT_RE.test(n)) return "";
  const path = join(EXPORT_DIR, n);
  try {
    return statSync(path).isFile() ? path : "";
  } catch {
    return "";
  }
}

export function defaultName(fmt = "html"): string {
  return `分享-${stampName()}${EXT_OF[fmt] ?? ".html"}`;
}

/** 系统「另存为」对话框：TS 迁移期不接 GUI，返回 null 让调用方走默认目录。 */
export function askSavePath(_defaultFile: string, _fmt = "html"): string | null {
  return null;
}

function saveTarget(path: string, fmt: string): string {
  let target = resolve(String(path));
  const ext = EXT_OF[fmt] ?? ".html";
  if (!target.toLowerCase().endsWith(ext)) target += ext;
  const parent = dirname(target);
  if (parent) mkdirSync(parent, { recursive: true });
  return target;
}

/** 生成产物文件；返回 {ok, name, path, size, kind, report, saved_to?}。 */
export function exportShare(payload: Dict, fmtIn = "html", savePath = ""): Dict {
  const fmt = String(fmtIn || "html").toLowerCase();
  const { html, report, sections, title } = buildDocument(payload);
  ensureExportDir();
  const sid = "sh_" + randomBytes(5).toString("hex");
  const outReport = {
    secrets: Number(report["secrets"]) + Number(report["kv"]),
    paths: report["paths"], lan: report["lan"], samples: report["samples"],
  };
  let name: string;
  let size: number;
  if (fmt === "package") {
    const data = pkg.build({
      title,
      question: payload["question"] ?? "",
      answer_html: payload["answer_html"] ?? "",
      options: payload["options"] ?? {},
      sections,
    }, html, title, APP_VERSION, outReport, (payload["options"] as Dict) ?? {});
    name = sid + ".gmshare";
    writeFileSync(join(EXPORT_DIR, name), data);
    size = data.length;
  } else if (fmt === "png") {
    const tmpHtml = join(EXPORT_DIR, sid + ".src.html");
    writeFileSync(tmpHtml, html, "utf8");
    name = sid + ".png";
    const out = join(EXPORT_DIR, name);
    size = htmlToPng(tmpHtml, out);
    try {
      unlinkSync(tmpHtml);
    } catch {
      /* ignore */
    }
    if (!size) {
      return { ok: false, error: "没有找到 Edge/Chrome，无法生成长图；可改用 HTML" };
    }
  } else {
    name = sid + ".html";
    size = Buffer.byteLength(html, "utf8");
    writeFileSync(join(EXPORT_DIR, name), html, "utf8");
  }
  const source = join(EXPORT_DIR, name);
  const result: Dict = {
    ok: true, name, path: source, size: Math.trunc(size || 0), kind: fmt, report: outReport,
  };
  if (savePath) {
    try {
      const target = saveTarget(savePath, fmt);
      copyFileSync(source, target);
      result["saved_to"] = target;
    } catch (err) {
      result["saved_to"] = "";
      result["save_error"] = `复制到你选择的位置失败：${(err as Error).message}`;
    }
  }
  return result;
}

function kindOf(name: string): string {
  if (name.endsWith(".png")) return "png";
  if (name.endsWith(".gmshare")) return "package";
  return "html";
}

export function listExports(limit = 100): Dict[] {
  const out: Dict[] = [];
  let names: string[] = [];
  try {
    names = readdirSync(EXPORT_DIR).filter((n) => EXPORT_RE.test(n));
  } catch {
    return out;
  }
  for (const n of names) {
    const p = join(EXPORT_DIR, n);
    let st;
    try {
      st = statSync(p);
    } catch {
      continue;
    }
    let title = "";
    if (n.endsWith(".html")) {
      try {
        const head = readFileSync(p, "utf8").slice(0, 4096);
        const m = TITLE_RE.exec(head);
        title = (m ? m[1].trim() : "").slice(0, 80);
      } catch {
        title = "";
      }
    }
    out.push({ name: n, kind: kindOf(n), size: st.size, mtime: Math.trunc(st.mtimeMs / 1000), title });
  }
  out.sort((a, b) => Number(b["mtime"]) - Number(a["mtime"]));
  return out.slice(0, limit);
}

export function deleteExport(name: unknown): boolean {
  const n = String(name ?? "");
  if (!EXPORT_RE.test(n)) return false;
  try {
    unlinkSync(join(EXPORT_DIR, n));
    return true;
  } catch {
    return false;
  }
}

/** 导入 .gmshare（只读预览）；错误抛 Error。 */
export function importPackage(data: Uint8Array): Dict {
  const item = pkg.read(data);
  mkdirSync(IMPORT_DIR, { recursive: true });
  const sid = "sh_" + randomBytes(5).toString("hex");
  const path = join(IMPORT_DIR, sid + ".html");
  writeFileSync(path, item.preview, "utf8");
  return {
    ok: true,
    html: item.preview,
    manifest: item.manifest ?? {},
    name: sid + ".html",
    path,
  };
}
