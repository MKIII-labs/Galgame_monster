/**
 * 把一段「界面里已渲染好的 HTML」组装成自包含的分享页：对齐 app/share/render.py。
 *
 * 1. KaTeX 样式内联，字体只留 woff2 并转 base64；
 * 2. 长回答自动生成目录（h2/h3 ≥ 3 时）；
 * 3. 去掉脚本与 javascript: 链接，避免分享页变成可执行文件。
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ROOT } from "@gm/shared";

export const KATEX_DIR = resolve(ROOT, "web", "vendor", "katex");
const KATEX_CSS_PATH = join(KATEX_DIR, "katex.min.css");
const KATEX_FONTS = join(KATEX_DIR, "fonts");

const FACE_RE = /@font-face\s*\{[^}]*\}/g;
const WOFF2_RE = /url\(\s*(?:\.\.\/)?fonts\/([A-Za-z0-9_-]+\.woff2)\s*\)/;
const FAMILY_RE = /font-family:\s*([^;}]+)/;
const WEIGHT_RE = /font-weight:\s*([^;}]+)/;
const STYLE_RE = /font-style:\s*([^;}]+)/;
const SCRIPT_RE = /<script\b[^>]*>[\s\S]*?<\/script\s*>/gi;
const SCRIPT_OPEN_RE = /<script\b[^>]*\/?>/gi;
const JS_HREF_RE = /(href|src)\s*=\s*(["'])\s*javascript:[^"']*\2/gi;
const ON_ATTR_RE = /\s+on[a-z]+\s*=\s*(["'])[\s\S]*?\1/gi;
const TOC_RE = /<h([23])(\s[^>]*)?>([\s\S]*?)<\/h\1>/gi;

export const BASE_CSS = `
:root{color-scheme:light dark;--fg:#1f2328;--dim:#6a737d;--bg:#fff;--line:#e6e8eb;
--code:#f6f8fa;--accent:#3b82f6}
@media (prefers-color-scheme:dark){:root{--fg:#e6e6e6;--dim:#9aa0a6;--bg:#1b1c1f;
--line:#33363b;--code:#26282c}}
*{box-sizing:border-box}
body{margin:0;padding:32px 16px;background:var(--bg);color:var(--fg);
font:15px/1.75 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
.sh{max-width:760px;margin:0 auto}
.sh-brand{font-size:12px;letter-spacing:.14em;text-transform:uppercase;color:var(--dim);margin-bottom:18px}
.sh-q{position:relative;padding:14px 16px 14px 44px;border-radius:12px;background:var(--code);
white-space:pre-wrap;word-break:break-word;margin-bottom:20px}
.sh-q::before{content:"Q";position:absolute;left:16px;top:13px;font-weight:700;color:var(--accent)}
.sh-a h1,.sh-a h2,.sh-a h3{line-height:1.35;margin:22px 0 10px}
.sh-a h1{font-size:22px}.sh-a h2{font-size:19px}.sh-a h3{font-size:17px}
.sh-a p,.sh-a ul,.sh-a ol,.sh-a blockquote{margin:10px 0}
.sh-a ul,.sh-a ol{padding-left:22px}
.sh-a a{color:var(--accent)}
.sh-a img{max-width:100%;height:auto;border-radius:8px}
.sh-a pre{background:var(--code);border:1px solid var(--line);border-radius:8px;
padding:12px 14px;overflow:auto;font-size:13px;line-height:1.6}
.sh-a code{font-family:Consolas,Menlo,monospace;font-size:13px}
.sh-a :not(pre)>code{background:var(--code);padding:1px 5px;border-radius:4px}
.sh-a blockquote{border-left:3px solid var(--line);padding-left:12px;color:var(--dim)}
.sh-a table{border-collapse:collapse;width:100%;margin:12px 0;font-size:13.5px}
.sh-a th,.sh-a td{border:1px solid var(--line);padding:6px 10px;text-align:left}
.sh-a hr{border:0;border-top:1px solid var(--line);margin:20px 0}
.sh-toc{margin:4px 0 16px;border:1px solid var(--line);border-radius:8px;background:var(--code);
font-size:12.5px}
.sh-toc>summary{padding:6px 10px;color:var(--dim);cursor:pointer;list-style:none}
.sh-toc>summary::-webkit-details-marker{display:none}
.sh-toc[open]>summary{border-bottom:1px solid var(--line);color:var(--fg)}
.sh-toc-list{display:flex;flex-direction:column;gap:3px;padding:6px 10px 8px}
.sh-toc-item{color:var(--dim);text-decoration:none}
.sh-toc-item.lvl3{padding-left:14px;font-size:12px}
.sh-foot{margin-top:32px;padding-top:14px;border-top:1px solid var(--line);
font-size:12px;color:var(--dim)}
/* 联网搜索 trace（静态版）：只保留「搜索到 N 个网页 / 浏览页面 / 检索式」 */
.sh-a .search-trace{margin:10px 0 16px;font-size:13px}
.sh-a .search-trace .think-head{display:flex;align-items:center;gap:7px;color:var(--dim);cursor:default}
.sh-a .search-trace .think-caret{display:none}
.sh-a .search-trace .think-body{padding-top:2px}
.sh-a .search-favicons{display:inline-flex;align-items:center;gap:2px;margin-left:2px}
.sh-a .search-favicon{width:14px;height:14px;display:inline-flex;overflow:hidden;border-radius:50%}
.sh-a .search-favicon-text{display:none}
.sh-a .search-favicon-img{width:100%;height:100%;object-fit:cover}
.sh-a .search-favicon.more{display:none}
.sh-a .search-pages{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 14px;margin-top:3px}
.sh-a .search-pages-label{display:inline-flex;align-items:center;gap:5px;color:var(--dim);font-size:12px}
.sh-a .search-pages-label .ic,.sh-a .search-page-arrow{display:none}
.sh-a .search-page-links{display:flex;flex-wrap:wrap;gap:4px 14px}
.sh-a .search-page-link{color:var(--accent);text-decoration:none;font-size:12.5px}
.sh-a .search-meta{margin-top:4px;font-size:12px;color:var(--dim)}
.sh-a .search-warn{margin-top:4px;font-size:12px;color:#b45309}
.sh-a .cite-ref{display:inline-flex;align-items:center;justify-content:center;min-width:15px;
height:15px;padding:0 3px;margin:0 1px;border-radius:4px;background:rgba(59,130,246,.14);
color:var(--accent);font-size:10.5px;line-height:1;vertical-align:2px}
/* 整段会话分享：用户气泡 / 附件 */
.sh-a .share-msg{margin:16px 0}
.sh-a .share-role{font-size:11px;color:var(--dim);margin-bottom:4px}
.sh-a .bubble{white-space:pre-wrap;word-break:break-word;background:var(--code);
border-radius:8px;padding:8px 12px}
.sh-a .msg-images{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:6px}
.sh-a .msg-image img{max-width:200px;height:auto;border-radius:8px}
.sh-a .msg-docs{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:6px;font-size:12px;color:var(--dim)}
`;

/** 对齐 Python html.escape（quote=True）。 */
export function escapeHtml(text: unknown): string {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#x27;");
}

/** 内联 KaTeX 样式；字体只保留 woff2 并转成 data URL。失败时返回空串。 */
export function katexCss(): string {
  let css: string;
  try {
    css = readFileSync(KATEX_CSS_PATH, "utf8");
  } catch {
    return "";
  }
  return css.replace(FACE_RE, (block) => {
    const fam = FAMILY_RE.exec(block);
    const src = WOFF2_RE.exec(block);
    if (!fam || !src) return "";
    let b64 = "";
    try {
      b64 = readFileSync(join(KATEX_FONTS, src[1])).toString("base64");
    } catch {
      return "";
    }
    const weight = WEIGHT_RE.exec(block);
    const style = STYLE_RE.exec(block);
    return "@font-face{font-family:" + fam[1].trim()
      + ";font-style:" + (style ? style[1].trim() : "normal")
      + ";font-weight:" + (weight ? weight[1].trim() : "normal")
      + ";src:url(data:font/woff2;base64," + b64
      + ") format('woff2');font-display:block}";
  });
}

/** 分享页不允许有任何可执行内容。 */
export function sanitize(html: unknown): string {
  let s = String(html ?? "").replace(SCRIPT_RE, "");
  s = s.replace(SCRIPT_OPEN_RE, "");
  s = s.replace(JS_HREF_RE, (_m, attr: string) => `${attr}="#"`);
  s = s.replace(ON_ATTR_RE, "");
  return s;
}

/** h2/h3 ≥ 3 时在正文最上方插一个折叠目录，返回 [html, 节数]。 */
export function withToc(answerHtml: unknown): [string, number] {
  let count = 0;
  const body = String(answerHtml ?? "").replace(
    TOC_RE,
    (_m, level: string, attrsIn: string | undefined, inner: string) => {
      count += 1;
      let attrs = attrsIn ?? "";
      const am = /id\s*=\s*"([^"]+)"/.exec(attrs);
      if (!am) attrs = attrs + ` id="sh-h${count}"`;
      return `<h${level}${attrs}>${inner}</h${level}>`;
    },
  );
  if (count < 3) return [body, count];
  const items: string[] = [];
  let i = 1;
  for (const m of body.matchAll(TOC_RE)) {
    const level = m[1];
    const attrs = m[2] ?? "";
    const am = /id\s*=\s*"([^"]+)"/.exec(attrs);
    const aid = am ? am[1] : `sh-h${i}`;
    const text = String(m[3] ?? "").replace(/<[^>]+>/g, "").trim();
    const cls = level === "3" ? " lvl3" : "";
    items.push(`<a class="sh-toc-item${cls}" href="#${aid}">${escapeHtml(text.slice(0, 120))}</a>`);
    i += 1;
  }
  const toc = `<details class="sh-toc"><summary>目录 · ${count} 节</summary>`
    + `<div class="sh-toc-list">${items.join("")}</div></details>`;
  return [toc + body, count];
}

/** 返回 [完整自包含 HTML, 目录节数]。 */
export function buildHtml(
  titleIn: unknown,
  question: unknown,
  answerHtml: unknown,
  footer: string | null = null,
  inlineKatex = true,
): [string, number] {
  const title = String(titleIn ?? "") || "分享";
  const [body, sections] = withToc(sanitize(answerHtml));
  const css = BASE_CSS + (inlineKatex ? "\n" + katexCss() : "");
  const q = String(question ?? "").trim()
    ? `<div class="sh-q">${escapeHtml(question)}</div>`
    : "";
  const foot = footer ?? "";
  const html = "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\">"
    + "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">"
    + `<title>${escapeHtml(title)}</title><style>${css}</style></head><body><main class="sh">`
    + `<div class="sh-brand">Galgame Monster</div>${q}`
    + `<div class="sh-a">${body}</div><div class="sh-foot">${foot}</div>`
    + "</main></body></html>";
  return [html, sections];
}
