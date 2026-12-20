/**
 * 网页渲染自检（render_check）：用无头 Edge 真的打开沙箱里的 HTML，
 * 把「看得见的问题」变成纯文本回灌模型（对齐 app/webprobe.py）。
 *
 * 探针只回答**可判定**的问题：运行时错误、溢出首屏、被遮挡、字号过小、
 * 对比度不足、零尺寸容器、点击区过小。主观美观交给截图 + 视觉模型。
 *
 * 链路：HTML 副本（注入探针）→ msedge --headless=new --dump-dom → 读 <pre id="__probe">
 * screenshot=true 时再用 --screenshot 截一张图，交给视觉模型描述（可选落盘供前端展示）。
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { describeShot } from "./vision.ts";
import { renderHeadless } from "./headlessPage.ts";
import { isDict, isFile } from "@gm/shared/util";

type Dict = Record<string, unknown>;

// 常见安装位置；GAL_EDGE 环境变量可覆盖（自定义路径 / 换 Chrome）
const EDGE_CANDIDATES = [
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
];
const DEFAULT_VIEWPORT: [number, number] = [1280, 800];
const MIN_W = 320;
const MIN_H = 240; // 比手机还窄的视口没有参考价值
const MAX_W = 2560;
const MAX_H = 1600;
const WAIT_MS = 400; // 页面 load 之后再等这么久，让首屏动画 / 异步初始化跑一遍
const MAX_ELEMENTS = 3000; // 只扫前这么多节点，避免大页面把自检拖到几十秒
const MAX_LOGS = 10;
const PROBE_ID = "__probe";

// ---------------------------------------------------------------- 探针脚本
// 注入在 <head> 之后：尽早接管 console/error，才能抓到页面自己的报错。
const PROBE_HEAD = String.raw`
<script>
(function () {
  var P = window.__galProbe = { logs: [] };
  function add(kind, msg) {
    if (P.logs.length < 40) P.logs.push(kind + ": " + String(msg).slice(0, 200));
  }
  window.addEventListener("error", function (e) {
    var where = e.filename ? " @ " + String(e.filename).split("/").pop() + ":" + e.lineno : "";
    add("error", (e.message || "脚本错误") + where);
  });
  window.addEventListener("unhandledrejection", function (e) {
    var r = e.reason;
    add("promise", (r && (r.message || r)) || "未处理的 Promise 拒绝");
  });
  ["error", "warn"].forEach(function (k) {
    var old = console[k];
    console[k] = function () {
      try { add(k, [].slice.call(arguments).map(String).join(" ")); } catch (_) {}
      return old.apply(console, arguments);
    };
  });
})();
</script>
`;

// 注入在 </body> 之前：load 之后统一采集，结果序列化进 DOM（--dump-dom 才读得到）。
const PROBE_TAIL = String.raw`
<script>
(function () {
  var MSG = window.__galProbe || { logs: [] };
  function txt(el) {
    var t = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
    return t.length > 24 ? t.slice(0, 24) + "…" : t;
  }
  function sel(el) {
    if (!el || el.nodeType !== 1) return "?";
    var s = el.tagName.toLowerCase();
    if (el.id) return s + "#" + el.id;
    var cls = (typeof el.className === "string" ? el.className : "").trim();
    if (cls) s += "." + cls.split(/\s+/).slice(0, 2).join(".");
    return s;
  }
  function parseRgb(v) {
    var m = String(v || "").match(/rgba?\(([^)]+)\)/);
    if (!m) return null;
    var p = m[1].split(",").map(function (x) { return parseFloat(x); });
    return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
  }
  function lum(c) {
    function f(x) { x /= 255; return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4); }
    return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
  }
  function ratio(a, b) {
    var la = lum(a), lb = lum(b);
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
  }
  // 向上找第一个不透明的背景色；遇到背景图就放弃（算不准就别误报）
  function bgOf(el) {
    var n = el;
    while (n && n.nodeType === 1) {
      var st = getComputedStyle(n);
      if (st.backgroundImage && st.backgroundImage !== "none") return null;
      var c = parseRgb(st.backgroundColor);
      if (c && c.a > 0.5) return c;
      n = n.parentElement;
    }
    return { r: 255, g: 255, b: 255, a: 1 };
  }
  function push(arr, item, cap) { if (arr.length < (cap || 6)) arr.push(item); }

  function run() {
    var vw = innerWidth, vh = innerHeight;
    var out = { vw: vw, vh: vh, logs: MSG.logs || [], issues: [], counts: {} };
    var all = document.body ? document.body.getElementsByTagName("*") : [];
    out.counts.elements = all.length;
    out.counts.scrollHeight = document.documentElement.scrollHeight;
    out.counts.done = 0;
    var zero = [], over = [], cover = [], small = [], low = [], tiny = [];
    var INTER = /^(button|a|input|select|textarea)$/i;
    var n = Math.min(all.length, ${MAX_ELEMENTS});
    for (var i = 0; i < n; i++) {
      var el = all[i];
      if (el.id === ${JSON.stringify(PROBE_ID)}) continue;
      var st = getComputedStyle(el);
      if (st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity) === 0) continue;
      var r = el.getBoundingClientRect();
      var tag = el.tagName.toUpperCase();
      out.counts.done = i + 1;
      // 画布 / 视频 / iframe 零尺寸：绘图全部落在不可见区域（历史黑屏根因）
      if ((tag === "CANVAS" || tag === "VIDEO" || tag === "IFRAME") && (r.width < 2 || r.height < 2)) {
        push(zero, sel(el) + " " + Math.round(r.width) + "×" + Math.round(r.height));
        continue;
      }
      if (r.width <= 0 || r.height <= 0) continue;
      if (r.right > vw + 2 || r.bottom > vh + 2) {
        if (r.top < vh && r.left < vw) {
          push(over, sel(el) + " 右/下 " + Math.round(r.right) + "/" + Math.round(r.bottom));
        }
      }
      var inter = INTER.test(tag) || el.getAttribute("role") === "button" || st.cursor === "pointer";
      if (inter) {
        if (r.width < 24 || r.height < 24) {
          push(tiny, sel(el) + " " + Math.round(r.width) + "×" + Math.round(r.height));
        }
        if (r.top >= 0 && r.top < vh && r.left >= 0 && r.left < vw) {
          var cx = Math.min(vw - 1, r.left + r.width / 2);
          var cy = Math.min(vh - 1, r.top + r.height / 2);
          var hit = document.elementFromPoint(cx, cy);
          if (hit && hit !== el && !el.contains(hit) && !hit.contains(el)) {
            push(cover, sel(el) + " ← 被 " + sel(hit) + " 挡住");
          }
        }
      }
      var hasText = false;
      for (var k = 0; k < el.childNodes.length; k++) {
        var nd = el.childNodes[k];
        if (nd.nodeType === 3 && nd.nodeValue.trim()) { hasText = true; break; }
      }
      if (!hasText) continue;
      var fs = parseFloat(st.fontSize) || 0;
      if (fs > 0 && fs < 12) push(small, Math.round(fs) + "px「" + txt(el) + "」");
      var fg = parseRgb(st.color), bg = bgOf(el);
      if (fg && bg && fg.a > 0.5) {
        var cr = ratio(fg, bg);
        if (cr < 3.0) push(low, cr.toFixed(1) + "「" + txt(el) + "」");
      }
    }
    out.issues = [
      { k: "零尺寸容器", v: zero },
      { k: "溢出首屏", v: over },
      { k: "被遮挡", v: cover },
      { k: "字号过小", v: small },
      { k: "对比度不足", v: low },
      { k: "点击区过小", v: tiny }
    ];
    var pre = document.createElement("pre");
    pre.id = ${JSON.stringify(PROBE_ID)};
    pre.style.display = "none";
    pre.textContent = JSON.stringify(out);
    document.body.appendChild(pre);
  }
  function go() { setTimeout(run, ${WAIT_MS}); }
  if (document.readyState === "complete") go();
  else window.addEventListener("load", go);
})();
</script>
`;

// ---------------------------------------------------------------- 小工具

function asList(v: unknown): unknown[] {
  if (Array.isArray(v)) return v;
  return v === null || v === undefined ? [] : [v];
}

function toInt(v: unknown): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

// ============================================================
// 1. 环境与参数
// ============================================================

/** 找一个可用的 Chromium 内核浏览器；找不到返回空串。 */
export function edgePath(): string {
  const env = String(process.env.GAL_EDGE ?? "").trim();
  const candidates = env ? [env, ...EDGE_CANDIDATES] : [...EDGE_CANDIDATES];
  for (const p of candidates) {
    if (p && isFile(p)) return p;
  }
  return "";
}

/** 把 "1280x800" / "1280,800" / null 收敛成 [w, h]，并夹到安全范围。 */
export function parseViewport(spec: unknown): [number, number] {
  const m = /^\s*(\d{2,5})\s*[xX,，*]\s*(\d{2,5})\s*$/.exec(String(spec ?? ""));
  if (!m) return [DEFAULT_VIEWPORT[0], DEFAULT_VIEWPORT[1]];
  const w = Math.max(MIN_W, Math.min(MAX_W, Number(m[1])));
  const h = Math.max(MIN_H, Math.min(MAX_H, Number(m[2])));
  return [w, h];
}

// ============================================================
// 2. HTML 注入
// ============================================================

function decodeStrict(raw: Uint8Array, enc: "utf-8" | "gbk"): string | null {
  try {
    return new TextDecoder(enc, { fatal: true }).decode(raw);
  } catch {
    return null;
  }
}

/** 读源码并统一成 UTF-8：dump-dom 的序列化结果按 UTF-8 解码。 */
function readHtml(path: string): string {
  const raw = readFileSync(path);
  for (const enc of ["utf-8", "gbk"] as const) {
    const text = decodeStrict(raw, enc);
    if (text !== null) return text;
  }
  return new TextDecoder("utf-8").decode(raw);
}

/** 注入 <base>（副本在临时目录，相对资源要指回原目录）与探针脚本。 */
export function injectProbe(text: unknown, baseDir: string): string {
  let out = String(text ?? "");
  let base = `<base href="${dirUri(baseDir)}/">`;
  if (!/<meta[^>]+charset/i.test(out)) base += '<meta charset="utf-8">';
  const m = /<head\b[^>]*>/i.exec(out);
  if (m) {
    const at = m.index + m[0].length;
    out = out.slice(0, at) + base + PROBE_HEAD + out.slice(at);
  } else {
    out = "<head>" + base + PROBE_HEAD + "</head>" + out;
  }
  const i = out.toLowerCase().lastIndexOf("</body>");
  if (i >= 0) out = out.slice(0, i) + PROBE_TAIL + out.slice(i);
  else out += PROBE_TAIL;
  return out;
}

/** 目录 → file:/// URI（处理盘符、空格与非 ASCII）。 */
export function dirUri(path: unknown): string {
  let p = resolve(String(path ?? "")).replace(/\\/g, "/");
  if (!p.startsWith("/")) p = "/" + p;
  const out: string[] = [];
  for (const ch of p) {
    if (/^[\p{L}\p{N}]$/u.test(ch) || "/:-._~".includes(ch)) {
      out.push(ch);
      continue;
    }
    for (const b of Buffer.from(ch, "utf8")) {
      out.push("%" + b.toString(16).toUpperCase().padStart(2, "0"));
    }
  }
  return "file://" + out.join("");
}

// ============================================================
// 3. 启动浏览器 / 读回结果
// ============================================================

export interface RunResult {
  stdout: Buffer;
  stderr: Buffer;
  code: number | null;
  timedOut: boolean;
  error: string;
}

/** 跑一次浏览器；Windows 下不弹控制台窗口。 */
export function runBrowser(edge: string, args: string[], timeoutSec: number): Promise<RunResult> {
  return new Promise((resolvePromise) => {
    let settled = false;
    let timedOut = false;
    const done = (r: RunResult): void => {
      if (settled) return;
      settled = true;
      resolvePromise(r);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(edge, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      done({
        stdout: Buffer.alloc(0), stderr: Buffer.alloc(0),
        code: null, timedOut: false, error: (e as Error).message,
      });
      return;
    }
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer) => out.push(Buffer.from(chunk)));
    child.stderr?.on("data", (chunk: Buffer) => err.push(Buffer.from(chunk)));
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    }, Math.max(1, timeoutSec) * 1000);
    child.on("error", (e: Error) => {
      clearTimeout(timer);
      done({
        stdout: Buffer.concat(out), stderr: Buffer.concat(err),
        code: null, timedOut, error: e.message,
      });
    });
    child.on("close", (code: number | null) => {
      clearTimeout(timer);
      done({
        stdout: Buffer.concat(out), stderr: Buffer.concat(err),
        code, timedOut, error: "",
      });
    });
  });
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0",
};

/** 近似 html.unescape：dump-dom 只会转义 & < > 等少数实体。 */
export function htmlUnescape(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[A-Za-z][A-Za-z0-9]*);/g, (m, ent: string) => {
    try {
      if (ent.startsWith("#x") || ent.startsWith("#X")) {
        return String.fromCodePoint(parseInt(ent.slice(2), 16));
      }
      if (ent.startsWith("#")) return String.fromCodePoint(parseInt(ent.slice(1), 10));
    } catch {
      return m;
    }
    return NAMED_ENTITIES[ent.toLowerCase()] ?? m;
  });
}

/**
 * 从 dump-dom 结果里取出探针 JSON；没有就返回 null。
 *
 * 取**最后**一个同 id 的元素：探针是追加到 body 末尾的，页面自己若也用了
 * 这个 id，先出现的那个不是我们的结果。
 */
export function extractProbe(dom: unknown): Dict | null {
  const re = new RegExp(`<pre id="${PROBE_ID}"[^>]*>([\\s\\S]*?)</pre>`, "g");
  let last: string | null = null;
  for (const m of String(dom ?? "").matchAll(re)) last = m[1] ?? null;
  if (last === null) return null;
  try {
    const data = JSON.parse(htmlUnescape(last)) as unknown;
    return isDict(data) ? data : null;
  } catch {
    return null;
  }
}

interface DumpResult {
  dom: string;
  err: string;
  timedOut: boolean;
}

/** --dump-dom 取 DOM。NOTE 43.58 记录过它偶发空输出，所以失败重试一次（换 profile）。 */
async function dumpDom(
  edge: string, url: string, profile: string, vw: number, vh: number, timeout: number,
): Promise<DumpResult> {
  const args = [
    "--headless=new", "--disable-gpu", "--no-first-run", "--disable-extensions",
    "--hide-scrollbars", "--user-data-dir=" + profile,
    `--window-size=${vw},${vh}`,
    `--virtual-time-budget=${WAIT_MS + 2100}`,
    "--dump-dom", url,
  ];
  let dom = "";
  let err = "";
  for (let i = 0; i < 2; i += 1) {
    const r = await runBrowser(edge, args, timeout);
    dom = r.stdout.toString("utf8");
    err = r.stderr.toString("utf8");
    if (r.timedOut) return { dom, err, timedOut: true };
    if (extractProbe(dom) !== null) return { dom, err, timedOut: false };
  }
  return { dom, err, timedOut: false };
}

/** --screenshot 截一张图（对齐 Python webprobe._shot）；失败返回空串。 */
async function captureShot(
  edge: string, url: string, profile: string, vw: number, vh: number,
  png: string, timeout: number,
): Promise<string> {
  const args = [
    "--headless=new", "--disable-gpu", "--no-first-run", "--disable-extensions",
    "--hide-scrollbars", "--user-data-dir=" + profile,
    `--window-size=${vw},${vh}`,
    `--virtual-time-budget=${WAIT_MS + 2100}`,
    "--screenshot=" + png, url,
  ];
  await runBrowser(edge, args, timeout);
  try {
    return statSync(png).size > 0 ? readFileSync(png).toString("base64") : "";
  } catch {
    return "";
  }
}

// ============================================================
// 4. 报告
// ============================================================

/** 把探针 JSON 翻成人话。纯函数，便于测试。 */
export function formatReport(
  data: unknown, name: string, viewport: [number, number], extra = "",
): string {
  const d = isDict(data) ? data : {};
  const [vw, vh] = viewport;
  const cnt = isDict(d["counts"]) ? d["counts"] : {};
  const lines = [
    `【渲染自检】${name} · 视口 ${vw}×${vh} · DOM ${toInt(cnt["elements"])} 节点`
    + ` · 文档高 ${toInt(cnt["scrollHeight"])}px`,
  ];
  const allLogs = asList(d["logs"]).map((x) => String(x));
  const logs = allLogs.slice(0, MAX_LOGS);
  if (logs.length) {
    lines.push(`运行时 / 控制台（${allLogs.length} 条，最多列 ${MAX_LOGS}）：`);
    for (const x of logs) lines.push("  - " + x);
  } else {
    lines.push("运行时错误：无");
  }
  let total = 0;
  for (const item of asList(d["issues"])) {
    if (!isDict(item)) continue;
    const vals = asList(item["v"]);
    if (!vals.length) continue;
    total += vals.length;
    lines.push(`${String(item["k"] ?? "") || "问题"}（${vals.length}）：`);
    for (const v of vals) lines.push("  - " + String(v));
  }
  if (total === 0) lines.push("布局：未发现溢出 / 遮挡 / 字号 / 对比度 / 点击区问题");
  if (toInt(cnt["elements"]) > MAX_ELEMENTS) {
    lines.push(`（只检查了前 ${MAX_ELEMENTS} 个元素）`);
  }
  if (extra) lines.push(extra);
  lines.push("提示：这是无头浏览器的确定性检查；配色是否好看、动效手感仍需人看。");
  return lines.join("\n");
}

// ============================================================
// 5. 对外入口
// ============================================================

/**
 * 对沙箱里的一个 HTML 做渲染自检，返回给模型看的文本。
 *
 * screenshot=true：额外用 --screenshot 截图并交给视觉模型描述；
 * shotSink 传入时把截图落盘（返回相对路径），报告末尾附「截图：<路径>」。
 */
export async function check(
  absPath: unknown, viewport: unknown = null, screenshot = false, timeout = 90,
  shotSink?: (b64: string) => string,
): Promise<string> {
  const edge = edgePath();
  if (!edge) {
    return "❌ 没找到 Edge / Chrome，无法做渲染自检。可以设环境变量 GAL_EDGE 指向浏览器可执行文件。";
  }
  const path = String(absPath ?? "");
  if (!isFile(path)) return `❌ 文件不存在：${path}`;
  if (!/\.(html|htm)$/i.test(path)) {
    return `❌ render_check 只支持 .html / .htm（当前：${basename(path)}）`;
  }
  const [vw, vh] = parseViewport(viewport);
  const name = basename(path);
  const work = mkdtempSync(join(tmpdir(), "gal_probe_"));
  try {
    const copy = join(work, "page.html");
    writeFileSync(copy, injectProbe(readHtml(path), dirname(path)), "utf8");
    const url = "file:///" + copy.replace(/\\/g, "/").replace(/^\/+/, "");
    let data: Dict | null = null;
    let shotB64 = "";
    let cdpErr = "";
    // 优先用 CDP 精确视口：Windows 无头窗口有最小宽度（390 会被放大到 ~500），
    // 桌面 --window-size 也会比请求值小一圈；CDP Emulation 才能拿到真实 1440/390。
    try {
      const r = await renderHeadless({
        url, width: vw, height: vh, mobile: vw < 500,
        selector: `#${PROBE_ID}`, waitMs: WAIT_MS + 80,
        waitTimeoutMs: Math.min(12000, timeout * 1000),
        screenshot, timeoutSec: timeout,
      });
      if (r.dataText.trim()) {
        try {
          const parsed = JSON.parse(r.dataText) as unknown;
          if (isDict(parsed)) data = parsed;
        } catch {
          data = null;
        }
      }
      shotB64 = r.screenshotB64;
    } catch (e) {
      cdpErr = (e as Error).message;
    }
    // 桌面视口 CDP 不可用时回退 CLI；窄视口不能用 CLI 的失真宽度冒充 390。
    if (data === null && vw >= 500) {
      const { dom, err, timedOut } = await dumpDom(
        edge, url, join(work, "prof"), vw, vh, timeout,
      );
      if (timedOut) {
        return `❌ 渲染超时（${timeout} 秒）：页面可能有死循环或一直在等网络资源。`;
      }
      data = extractProbe(dom);
      if (data === null) {
        const tail = err.trim().split(/\r?\n/).filter(Boolean).slice(-3);
        return "❌ 浏览器没有回传探针结果（页面可能拒绝加载或浏览器会话异常）。\n"
          + `浏览器 stderr：${tail.join(" / ") || "（空）"}\n`
          + `可先自己用浏览器打开 ${name} 看是否正常，或稍后重试。`;
      }
      if (screenshot) {
        shotB64 = await captureShot(edge, url, join(work, "shotprof"), vw, vh,
          join(work, "shot.png"), timeout);
      }
    }
    if (data === null) {
      return "❌ 浏览器没有回传探针结果（页面可能拒绝加载或浏览器会话异常）。\n"
        + (cdpErr ? `CDP 错误：${cdpErr}\n` : "")
        + `可先自己用浏览器打开 ${name} 看是否正常，或稍后重试。`;
    }
    let report = formatReport(data, name, [vw, vh]);
    if (screenshot) {
      if (shotB64) {
        report += "\n\n【视觉模型看到的画面】\n" + await describeShot(shotB64);
        if (shotSink) {
          try {
            const rel = shotSink(shotB64) || "";
            if (rel) report += "\n\n截图：" + rel;
          } catch {
            /* 截图落盘失败不影响自检 */
          }
        }
      } else {
        report += "\n\n【截图】⚠️ 浏览器没有产出截图文件（本机无头会话偶发失效，可稍后重试）";
      }
    }
    return report;
  } catch (e) {
    return `❌ 渲染自检出错：${(e as Error).message}`;
  } finally {
    try {
      rmSync(work, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}
