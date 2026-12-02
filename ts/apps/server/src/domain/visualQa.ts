/**
 * 视觉 QA（对齐 app/visual_qa.py）：无头浏览器打开页面，抓运行时错误、WebGL 指标、
 * 帧率、截图与基线差异。
 *
 * 比 render_check 多出来的部分：
 * - 多视口截图；
 * - WebGL canvas / draw calls / renderer；
 * - rAF 采样帧率与最大掉帧；
 * - 图片指标：亮度、对比度、清晰度、边缘密度、空白倾向；
 * - 与基线截图的全局 SSIM；
 * - 机器可读的 `__VISUAL_METRICS__`，供 acceptance 直接断言。
 *
 * 与 Python 版的差异：Pillow + numpy 换成 @napi-rs/canvas 像素统计；
 * describe=true 时把截图交给 vision.describeShot（聊天 / 视觉通道自动回落）。
 * 浏览器发现 / 视口解析 / file URI 直接复用 webprobe，避免重复实现。
 * 截图存在 DATA_DIR/visual/<session>/，不写进沙箱工程。
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { DATA_DIR } from "@gm/shared";
import { createCanvas, loadImage } from "@napi-rs/canvas";

import { loadGray, ssim as ssimArrays } from "./imagecmp.ts";
import { dirUri, edgePath, parseViewport } from "./webprobe.ts";
import { describeShot } from "./vision.ts";

export type Dict = Record<string, unknown>;

// webprobe 的 WAIT_MS 未导出：load 之后再等这么久，让首屏动画 / 异步初始化跑一遍
const WAIT_MS = 400;

// ---------------------------------------------------------------- 探针脚本

const VQA_HEAD = String.raw`
<script>
(function(){
  var V = window.__VQA__ = window.__VQA__ || {errors:[],warns:[],logs:[],resource:[],draw:0,tri:0,progs:[],texs:[]};
  function push(a, x, n){ if (a.length < n) a.push(String(x).slice(0, 300)); }
  function track(a, x, n){
    if (!x || a.length >= n) return;
    for (var i = 0; i < a.length; i++) if (a[i] === x) return;
    a.push(x);
  }
  // 从 WebGL 调用本身统计三角面：不依赖 three.js / Babylon 的内部对象，
  // 所有渲染器（含自写的 gl 代码）都能算。
  function triOf(mode, count, inst){
    if (!count || count < 0) return 0;
    inst = inst || 1;
    if (mode === 4) return Math.floor(count / 3) * inst;          // TRIANGLES
    if (mode === 5 || mode === 6) return Math.max(0, count - 2) * inst;  // STRIP / FAN
    return 0;
  }
  var ce = console.error, cw = console.warn;
  console.error = function(){ push(V.errors, Array.prototype.join.call(arguments,' '), 20); return ce.apply(console, arguments); };
  console.warn  = function(){ push(V.warns,  Array.prototype.join.call(arguments,' '), 20); return cw.apply(console, arguments); };
  window.addEventListener('error', function(e){
    if (e && e.target && e.target !== window && (e.target.src || e.target.href)) {
      push(V.resource, (e.target.src || e.target.href), 20);
    } else {
      push(V.errors, (e && e.message ? e.message : 'script error'), 20);
    }
  }, true);
  window.addEventListener('unhandledrejection', function(e){
    push(V.errors, 'unhandledrejection: ' + ((e.reason && e.reason.message) || e.reason || ''), 20);
  });
  ['drawElements','drawArrays','drawElementsInstanced','drawArraysInstanced'].forEach(function(n){
    [window.WebGLRenderingContext, window.WebGL2RenderingContext].forEach(function(C){
      if (C && C.prototype && C.prototype[n] && !C.prototype[n].__vqa) {
        var old = C.prototype[n];
        var f = function(){
          V.draw++;
          var a = arguments;
          if (n === 'drawElements') V.tri += triOf(a[0], a[1], 1);
          else if (n === 'drawElementsInstanced') V.tri += triOf(a[0], a[1], a[4]);
          else if (n === 'drawArrays') V.tri += triOf(a[0], a[2], 1);
          else V.tri += triOf(a[0], a[2], a[3]);
          return old.apply(this, a);
        };
        f.__vqa = 1; C.prototype[n] = f;
      }
    });
  });
  [window.WebGLRenderingContext, window.WebGL2RenderingContext].forEach(function(C){
    if (!C || !C.prototype) return;
    var up = C.prototype.useProgram;
    if (up && !up.__vqa) {
      var fp = function(p){ track(V.progs, p, 300); return up.apply(this, arguments); };
      fp.__vqa = 1; C.prototype.useProgram = fp;
    }
    var bt = C.prototype.bindTexture;
    if (bt && !bt.__vqa) {
      var ft = function(t, x){ track(V.texs, x, 500); return bt.apply(this, arguments); };
      ft.__vqa = 1; C.prototype.bindTexture = ft;
    }
  });
  if (window.fetch) {
    var of = window.fetch;
    window.fetch = function(){
      return of.apply(this, arguments).then(function(r){
        if (r && r.status >= 400) push(V.resource, 'fetch ' + r.status, 20);
        return r;
      }).catch(function(e){ push(V.resource, 'fetch ' + e, 20); throw e; });
    };
  }
  var ox = XMLHttpRequest.prototype.open, os = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function(m, u){ this.__vqa_url = u; return ox.apply(this, arguments); };
  XMLHttpRequest.prototype.send = function(){
    var x = this;
    x.addEventListener('error', function(){ push(V.resource, 'xhr ' + x.__vqa_url, 20); });
    x.addEventListener('load', function(){ if (x.status >= 400) push(V.resource, 'xhr ' + x.status + ' ' + x.__vqa_url, 20); });
    return os.apply(this, arguments);
  };
})();
</script>
`;

const VQA_TAIL = String.raw`
<script>
(function(){
  var V = window.__VQA__ || (window.__VQA__ = {errors:[],warns:[],logs:[],resource:[],draw:0,tri:0,progs:[],texs:[]});
  var frames = 0, t0 = performance.now(), last = t0, maxGap = 0;
  function finish(){
    if (V.done) return; V.done = 1;
    var canvases = [].slice.call(document.querySelectorAll('canvas')).map(function(c){
      return {w: c.width, h: c.height, cssW: c.clientWidth, cssH: c.clientHeight};
    });
    var glInfo = null;
    try {
      var c = document.querySelector('canvas');
      var gl = c && (c.getContext('webgl2') || c.getContext('webgl'));
      if (gl) {
        var d = gl.getExtension('WEBGL_debug_renderer_info');
        glInfo = {
          vendor: d ? gl.getParameter(d.UNMASKED_VENDOR_WEBGL) : '',
          renderer: d ? gl.getParameter(d.UNMASKED_RENDERER_WEBGL) : ''
        };
      }
    } catch (e) { glInfo = {error: String(e)}; }
    V.result = {
      fps: frames > 1 ? Math.round(frames / ((performance.now() - t0) / 1000) * 10) / 10 : 0,
      frames: frames,
      max_frame_gap_ms: Math.round(maxGap * 10) / 10,
      console_errors: V.errors.length,
      console_warns: V.warns.length,
      resource_errors: V.resource.length,
      draw_calls: V.draw,
      triangles: Math.round(V.tri || 0),
      programs: (V.progs || []).length,
      textures_bound: (V.texs || []).length,
      canvases: canvases,
      gl: glInfo,
      title: document.title || '',
      scroll: {w: document.documentElement.scrollWidth, h: document.documentElement.scrollHeight},
      samples: {errors: V.errors.slice(0, 6), warns: V.warns.slice(0, 6), resource: V.resource.slice(0, 6)}
    };
    var pre = document.createElement('pre');
    pre.id = 'vqa'; pre.style.display = 'none';
    pre.textContent = JSON.stringify(V.result);
    document.body.appendChild(pre);
  }
  function loop(t){
    frames++;
    var g = t - last; if (g > maxGap) maxGap = g;
    last = t;
    if (t - t0 < 1200) requestAnimationFrame(loop);
    else finish();
  }
  requestAnimationFrame(loop);
  setTimeout(finish, 2600);
})();
</script>
`;

const SCENE_TAIL = String.raw`
<script>
(function(){
  function pick(){
    try {
      var f = window.__VQA_SCENE_INFO__;
      var d = (typeof f === 'function') ? f() : (f || window.__VQA_SCENE__ || null);
      if (!d || typeof d !== 'object') return null;
      var objs = (d.objects || []).slice(0, 300).map(function(o){
        o = o || {};
        var b = o.bbox || null;
        return {name: String(o.name || ''), type: String(o.type || ''),
                visible: o.visible !== false,
                bbox: (b && b.min && b.max) ? {min: b.min, max: b.max} : null};
      });
      return {objects: objs, camera: d.camera || null,
              lights: (d.lights || []).slice(0, 50),
              renderer: d.renderer || null};
    } catch (e) { return {error: String(e)}; }
  }
  var tries = 0;
  function done(data){
    if (window.__VQA_SCENE_DONE__) return;
    window.__VQA_SCENE_DONE__ = 1;
    var pre = document.createElement('pre');
    pre.id = 'vqa-scene'; pre.style.display = 'none';
    pre.textContent = JSON.stringify({found: !!data && !data.error, data: data});
    document.body.appendChild(pre);
  }
  function loop(){
    var d = pick();
    if (d || ++tries > 30) return done(d);
    setTimeout(loop, 100);
  }
  setTimeout(loop, 300);
})();
</script>
`;

// ---------------------------------------------------------------- 小工具

function isDict(v: unknown): v is Dict {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function asList(v: unknown): unknown[] {
  if (Array.isArray(v)) return v;
  return v === null || v === undefined ? [] : [v];
}

function toInt(v: unknown): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

function roundTo(v: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

function fnum(v: unknown, fallback: number | null = null): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : fallback;
  if (typeof v === "string" && v.trim()) {
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  }
  return fallback;
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0",
};

/** 近似 html.unescape：dump-dom 只会转义 & < > 等少数实体。 */
function htmlUnescape(text: string): string {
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

function stampNow(): string {
  const d = new Date();
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`
    + `-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/**
 * 读源码并统一成 UTF-8：dump-dom 的序列化结果按 UTF-8 解码。
 * （webprobe 的同名逻辑未导出，这里保留最小实现。）
 */
function readHtml(path: string): string {
  const raw = readFileSync(path);
  for (const enc of ["utf-8", "gbk"] as const) {
    try {
      return new TextDecoder(enc, { fatal: true }).decode(raw);
    } catch {
      /* 换下一种编码 */
    }
  }
  return new TextDecoder("utf-8").decode(raw);
}

// ---------------------------------------------------------------- HTML 注入

/** 注入 <base>（副本在临时目录，相对资源要指回原目录）与视觉探针。 */
export function inject(text: unknown, baseDir: string): string {
  let out = String(text ?? "");
  let base = `<base href="${dirUri(baseDir)}/">`;
  if (!/<meta[^>]+charset/i.test(out)) base += '<meta charset="utf-8">';
  const m = /<head\b[^>]*>/i.exec(out);
  if (m) {
    const at = m.index + m[0].length;
    out = out.slice(0, at) + base + VQA_HEAD + out.slice(at);
  } else {
    out = "<head>" + base + VQA_HEAD + "</head>" + out;
  }
  const i = out.toLowerCase().lastIndexOf("</body>");
  if (i >= 0) out = out.slice(0, i) + VQA_TAIL + out.slice(i);
  else out += VQA_TAIL;
  return out;
}

/** 只注入 <base>（相对资源能加载）与可选尾脚本，不跑 VQA 的帧率采样。 */
export function injectMin(text: unknown, baseDir: string, tail = ""): string {
  let out = String(text ?? "");
  let base = `<base href="${dirUri(baseDir)}/">`;
  if (!/<meta[^>]+charset/i.test(out)) base += '<meta charset="utf-8">';
  const m = /<head\b[^>]*>/i.exec(out);
  if (m) {
    const at = m.index + m[0].length;
    out = out.slice(0, at) + base + out.slice(at);
  } else {
    out = "<head>" + base + "</head>" + out;
  }
  if (tail) {
    const i = out.toLowerCase().lastIndexOf("</body>");
    out = i >= 0 ? out.slice(0, i) + tail + out.slice(i) : out + tail;
  }
  return out;
}

/** 从 --dump-dom 输出里取最后一个 `#vqa` JSON；没有返回 null。 */
export function extract(dom: unknown): Dict | null {
  const re = /<pre id="vqa"[^>]*>([\s\S]*?)<\/pre>/g;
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

/** 从 --dump-dom 输出里取最后一个 `#vqa-scene` JSON；没有返回 null。 */
export function extractScene(dom: unknown): Dict | null {
  const re = /<pre id="vqa-scene"[^>]*>([\s\S]*?)<\/pre>/g;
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

// ---------------------------------------------------------------- 启动浏览器

interface RunResult {
  stdout: Buffer;
  stderr: Buffer;
  code: number | null;
  timedOut: boolean;
  error: string;
}

/** 跑一次浏览器；Windows 下不弹控制台窗口（webprobe 的同类实现未导出）。 */
function runBrowser(edge: string, args: string[], timeoutSec: number): Promise<RunResult> {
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

/** --dump-dom 取视觉探针 DOM；没抓到结果时换 profile 重试一次。 */
async function dumpVqa(
  edge: string, url: string, profile: string, vw: number, vh: number, timeout: number,
): Promise<string> {
  const args = [
    "--headless=new", "--disable-gpu", "--no-first-run", "--disable-extensions",
    "--hide-scrollbars", "--user-data-dir=" + profile,
    `--window-size=${vw},${vh}`,
    `--virtual-time-budget=${WAIT_MS + 3400}`,
    "--dump-dom", url,
  ];
  let out = "";
  for (let i = 0; i < 2; i += 1) {
    const r = await runBrowser(edge, args, timeout);
    out = r.stdout.toString("utf8");
    if (r.timedOut) return out;
    if (extract(out) !== null) return out;
  }
  return out;
}

/** --screenshot 截图，返回 base64；失败返回空串。 */
async function browserShot(
  edge: string, url: string, profile: string, vw: number, vh: number,
  png: string, timeout: number,
): Promise<string> {
  const args = [
    "--headless=new", "--disable-gpu", "--no-first-run", "--disable-extensions",
    "--user-data-dir=" + profile,
    `--window-size=${vw},${vh}`,
    `--virtual-time-budget=${WAIT_MS + 2100}`,
    "--screenshot=" + png, url,
  ];
  await runBrowser(edge, args, timeout);
  try {
    if (isFile(png) && statSync(png).size > 0) return readFileSync(png).toString("base64");
  } catch {
    /* 截图文件读不出来按失败处理 */
  }
  return "";
}

/** --dump-dom 取场景探针 DOM。 */
async function dumpScene(
  edge: string, url: string, profile: string, vw: number, vh: number, timeout: number,
): Promise<string> {
  const args = [
    "--headless=new", "--disable-gpu", "--no-first-run", "--disable-extensions",
    "--hide-scrollbars", "--user-data-dir=" + profile,
    `--window-size=${vw},${vh}`,
    `--virtual-time-budget=${WAIT_MS + 3400}`,
    "--dump-dom", url,
  ];
  let out = "";
  for (let i = 0; i < 2; i += 1) {
    const r = await runBrowser(edge, args, timeout);
    out = r.stdout.toString("utf8");
    if (r.timedOut) return out;
    if (extractScene(out) !== null) return out;
  }
  return out;
}

/** 可注入的浏览器 runner：单测里用它跳过真实截图。 */
export interface VqaRunner {
  dumpDom(
    edge: string, url: string, profile: string, vw: number, vh: number, timeout: number,
  ): Promise<string>;
  shot(
    edge: string, url: string, profile: string, vw: number, vh: number,
    png: string, timeout: number,
  ): Promise<string>;
}

const defaultRunner: VqaRunner = { dumpDom: dumpVqa, shot: browserShot };

// ---------------------------------------------------------------- 图片指标

/** 截图的确定性指标（亮度 / 对比度 / 清晰度 / 边缘密度 / 空白倾向）。 */
export async function imageMetrics(path: string): Promise<Dict> {
  let img;
  try {
    img = await loadImage(path);
  } catch (e) {
    return { error: String((e as Error).message).slice(0, 120) };
  }
  const size = 256;
  const canvas = createCanvas(size, size);
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(img, 0, 0, size, size);
  const px = ctx.getImageData(0, 0, size, size).data;
  const n = size * size;
  const grayArr = new Float32Array(n);
  const colors = new Set<number>();
  for (let i = 0; i < n; i += 1) {
    const r = px[i * 4];
    const g = px[i * 4 + 1];
    const b = px[i * 4 + 2];
    grayArr[i] = Math.trunc((r * 299 + g * 587 + b * 114) / 1000);
    colors.add((r << 16) | (g << 8) | b);
  }
  // FIND_EDGES 卷积核（1 0 -1 / 0 0 0 / -1 0 -1），边缘外推、结果夹到 0–255
  const edge = new Float32Array(n);
  for (let y = 0; y < size; y += 1) {
    const ym = Math.max(0, y - 1);
    const yp = Math.min(size - 1, y + 1);
    for (let x = 0; x < size; x += 1) {
      const xm = Math.max(0, x - 1);
      const xp = Math.min(size - 1, x + 1);
      const v = grayArr[ym * size + xm] - grayArr[ym * size + xp]
        - grayArr[yp * size + xm] - grayArr[yp * size + xp];
      edge[y * size + x] = Math.max(0, Math.min(255, v));
    }
  }
  let sum = 0;
  for (let i = 0; i < n; i += 1) sum += grayArr[i];
  const mean = sum / n;
  let varGray = 0;
  for (let i = 0; i < n; i += 1) {
    const d = grayArr[i] - mean;
    varGray += d * d;
  }
  varGray /= n;
  let edgeSum = 0;
  for (let i = 0; i < n; i += 1) edgeSum += edge[i];
  const edgeMean = edgeSum / n;
  let varEdge = 0;
  for (let i = 0; i < n; i += 1) {
    const d = edge[i] - edgeMean;
    varEdge += d * d;
  }
  varEdge /= n;
  let edgeCount = 0;
  for (let i = 0; i < n; i += 1) if (edge[i] > 24) edgeCount += 1;
  const contrast = Math.sqrt(varGray);
  return {
    brightness: roundTo(mean, 1),
    contrast: roundTo(contrast, 1),
    sharpness: roundTo(varEdge, 1),
    edge_density: roundTo(edgeCount / n, 4),
    unique_colors: colors.size,
    // 越接近 1 越像空白/纯色；模型可以据此判断黑屏/白屏
    blank_score: roundTo(Math.max(0, 1 - contrast / 12), 3),
  };
}

/** 全局 SSIM（单窗口）；用于基线对比，不做局部结构分析。 */
export async function ssim(pathA: string, pathB: string): Promise<number | null> {
  let a: Float32Array;
  let b: Float32Array;
  try {
    a = await loadGray(pathA);
    b = await loadGray(pathB);
  } catch {
    return null;
  }
  if (a.length !== b.length) return null;
  const v = ssimArrays(a, b);
  return v === null ? null : roundTo(v, 4);
}

// ---------------------------------------------------------------- 输出目录

/** DATA_DIR/visual/<session>/：截图与基线都放这里。 */
export function visualDir(sid: unknown): string {
  const name = String(sid || "unknown").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80);
  const d = join(DATA_DIR, "visual", name);
  mkdirSync(d, { recursive: true });
  return d;
}

/** 基点名清洗：只留安全字符，空名回落 baseline。 */
export function safeName(name: unknown): string {
  return String(name || "baseline").replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 60) || "baseline";
}

// ---------------------------------------------------------------- 视觉自检

export interface CheckOptions {
  /** 注入的浏览器 runner：单测里用它跳过真实截图 */
  runner?: VqaRunner;
}

/**
 * 渲染 + 指标 + 截图 + 基线对比，返回给模型看的文本。
 *
 * 参数顺序对齐 Python 版；`options.runner` 只给测试用（传了就不再探测本机浏览器）。
 */
export async function check(
  absPath: unknown,
  viewport: unknown = "",
  sid: unknown = "",
  screenshots = true,
  describe = false,
  baseline: unknown = "",
  saveBaseline = false,
  timeout = 90,
  viewports: unknown = null,
  options: CheckOptions = {},
): Promise<string> {
  const runner = options.runner ?? defaultRunner;
  const edge = options.runner ? "injected" : edgePath();
  if (!edge) {
    return "⚠️ 没找到 Edge / Chrome，无法做视觉 QA。"
      + "可以设环境变量 GAL_EDGE 指向浏览器可执行文件。";
  }
  const abs = String(absPath ?? "");
  if (!isFile(abs)) return `❌ 文件不存在：${abs}`;
  if (!/\.(html|htm)$/i.test(abs)) {
    return `❌ visual_check 只支持 .html / .htm（当前：${basename(abs)}）`;
  }
  const vps: unknown[] = Array.isArray(viewports) && viewports.length
    ? viewports
    : [viewport || ""];
  const limited = vps.slice(0, 3);
  const work = mkdtempSync(join(tmpdir(), "gal_vqa_"));
  let outDirCache = "";
  const outDir = (): string => {
    if (!outDirCache) outDirCache = visualDir(sid);
    return outDirCache;
  };
  const stamp = stampNow();
  const reports: string[] = [];
  const allMetrics: Dict[] = [];
  try {
    const copy = join(work, "page.html");
    writeFileSync(copy, inject(readHtml(abs), dirname(abs)), "utf8");
    const url = "file:///" + copy.replace(/\\/g, "/").replace(/^\/+/, "");
    for (let idx = 0; idx < limited.length; idx += 1) {
      const vp = limited[idx];
      const [vw, vh] = parseViewport(vp);
      const dom = await runner.dumpDom(edge, url, join(work, `prof${idx}`), vw, vh, timeout);
      const data = extract(dom);
      if (data === null) {
        reports.push(`⚠️ ${vw}×${vh}：浏览器没有回传视觉探针结果`);
        continue;
      }
      const png = join(work, `shot_${idx}.png`);
      const b64 = screenshots
        ? await runner.shot(edge, url, join(work, `shotprof${idx}`), vw, vh, png, timeout)
        : "";
      let shotPath = "";
      if (b64) {
        shotPath = join(outDir(), "shots", `${stamp}_${vw}x${vh}.png`);
        mkdirSync(dirname(shotPath), { recursive: true });
        copyFileSync(png, shotPath);
      }
      const met = b64 ? await imageMetrics(png) : {};
      const item: Dict = {
        viewport: `${vw}x${vh}`,
        fps: data["fps"],
        frames: data["frames"],
        max_frame_gap_ms: data["max_frame_gap_ms"],
        console_errors: data["console_errors"],
        console_warns: data["console_warns"],
        resource_errors: data["resource_errors"],
        draw_calls: data["draw_calls"],
        triangles: data["triangles"],
        programs: data["programs"],
        textures_bound: data["textures_bound"],
        canvases: data["canvases"] ?? [],
        gl: data["gl"],
        samples: data["samples"] ?? {},
        screenshot: shotPath,
        baseline: "",
        ssim: null,
      };
      Object.assign(item, met);
      if (baseline) {
        const bname = safeName(baseline);
        const bdir = join(outDir(), "baselines");
        const bpng = join(bdir, bname + ".png");
        if (saveBaseline && shotPath) {
          mkdirSync(bdir, { recursive: true });
          copyFileSync(shotPath, bpng);
          writeFileSync(join(bdir, bname + ".json"), JSON.stringify(item, null, 2), "utf8");
          item["baseline"] = "saved:" + bname;
        } else if (isFile(bpng) && shotPath) {
          item["baseline"] = bname;
          item["ssim"] = await ssim(shotPath, bpng);
        }
      }
      allMetrics.push(item);
      let report = formatOne(basename(abs), item);
      if (describe && b64) {
        report += "\n【视觉模型描述】\n" + await describeShot(b64);
      }
      reports.push(report);
    }
  } catch (e) {
    return `❌ 视觉 QA 出错：${(e as Error).message}`;
  } finally {
    try {
      rmSync(work, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  if (!reports.length) {
    return "❌ 视觉 QA 没有拿到任何结果（页面可能拒绝加载或浏览器会话异常）。";
  }
  const metrics = allMetrics[0] ?? {};
  const lines = [reports.join("\n\n")];
  if (allMetrics.length > 1) lines.push("__VISUAL_ALL__ " + JSON.stringify(allMetrics));
  lines.push("__VISUAL_METRICS__ " + JSON.stringify(metrics));
  lines.push("提示：指标是确定性测量；配色是否好看、手感如何仍需人看。");
  return lines.join("\n");
}

/** 单个视口的报告文本。纯函数，便于测试。 */
export function formatOne(name: string, item: Dict): string {
  const lines = [`【视觉 QA】${name} · 视口 ${String(item["viewport"] ?? "")}`];
  const errs = toInt(item["console_errors"]);
  const warns = toInt(item["console_warns"]);
  const res = toInt(item["resource_errors"]);
  lines.push(`控制台错误 ${errs} · 警告 ${warns} · 资源失败 ${res}`);
  const samples = isDict(item["samples"]) ? item["samples"] : {};
  const sampleKeys: Array<[string, string]> = [["errors", "错误"], ["resource", "资源"]];
  for (const [key, label] of sampleKeys) {
    const vals = asList(samples[key]).map((x) => String(x).slice(0, 120));
    if (vals.length) lines.push(`${label}样例：` + vals.slice(0, 3).join("；"));
  }
  const cvs = asList(item["canvases"]).filter(isDict);
  const gl = isDict(item["gl"]) ? item["gl"] : {};
  if (cvs.length) {
    lines.push(`Canvas ${cvs.length} 个（${cvs.slice(0, 3)
      .map((c) => `${String(c["w"])}×${String(c["h"])}`).join("、")}）`
      + ` · draw calls ${String(item["draw_calls"])}`
      + ` · renderer ${String(gl["renderer"] || "未知").slice(0, 80)}`);
  } else {
    lines.push("Canvas：无（如果这是 canvas / WebGL 页面，说明渲染层没起来）");
  }
  if (item["triangles"] !== null && item["triangles"] !== undefined) {
    lines.push(`三角面 ${String(item["triangles"])} · 着色器 ${String(item["programs"])}`
      + ` · 绑定纹理 ${String(item["textures_bound"])}`);
  }
  const fps = item["fps"];
  if (fps !== null && fps !== undefined) {
    lines.push(`帧率 ${Number(fps).toFixed(1)} FPS（采样 ${String(item["frames"])} 帧`
      + `，最大间隔 ${String(item["max_frame_gap_ms"])}ms）`);
  }
  if (item["sharpness"] !== null && item["sharpness"] !== undefined) {
    lines.push(`画面：亮度 ${String(item["brightness"])} · 对比度 ${String(item["contrast"])}`
      + ` · 清晰度 ${String(item["sharpness"])} · 边缘密度 ${String(item["edge_density"])}`
      + ` · 空白倾向 ${String(item["blank_score"])}`);
  }
  if (item["ssim"] !== null && item["ssim"] !== undefined) {
    lines.push(`基线 ${String(item["baseline"])}：SSIM ${String(item["ssim"])}`);
  } else if (item["baseline"]) {
    const saved = String(item["baseline"]).startsWith("saved:");
    lines.push(`基线 ${String(item["baseline"])}：${saved ? "已保存" : "无基线图可对比"}`);
  }
  if (item["screenshot"]) lines.push("截图：" + String(item["screenshot"]));
  return lines.join("\n");
}

// ============================================================
// 多视图渲染（renderViews）：固定视角截图，供 geometry_compare 对照
// ============================================================

export const DEFAULT_VIEWS = ["front", "side", "top", "iso"];
export const MAX_VIEWS = 8;

export interface ParsedView {
  name: string;
  query: string;
  file: string;
}

function quote(s: string): string {
  return encodeURIComponent(s).replace(/%2F/gi, "/");
}

/**
 * 把参数收敛成 [{name, query, file}]。
 *
 * 页面需要自己读 `location.search`（例如 `?view=front`）来设置相机；
 * 也支持显式给 query（`{name:"45度", query:"view=iso&angle=45"}`）。
 */
export function parseViews(views: unknown): ParsedView[] {
  const raw: unknown[] = Array.isArray(views) && views.length
    ? views
    : [...DEFAULT_VIEWS];
  const out: ParsedView[] = [];
  const seen = new Set<string>();
  raw.slice(0, MAX_VIEWS).forEach((v, idx) => {
    const i = idx + 1;
    let name = "";
    let query = "";
    if (typeof v === "string") {
      name = v.trim();
    } else if (isDict(v)) {
      name = String(v["name"] ?? v["id"] ?? "").trim();
      query = String(v["query"] ?? "").trim().replace(/^\?+/, "");
    } else {
      return;
    }
    if (!name) name = `view${i}`;
    let key = name.replace(/[^0-9A-Za-z_\-\u4e00-\u9fff]/g, "_").slice(0, 40) || `view${i}`;
    while (seen.has(key)) key += "_";
    seen.add(key);
    if (!query) query = "view=" + quote(name);
    out.push({ name, query, file: key });
  });
  return out;
}

/** 按多个视角截图，返回清单；页面不读 ?view= 时会提示「截图完全相同」。 */
export async function renderViews(
  absPath: unknown, views: unknown = null, viewport: unknown = "1280x720",
  sid: unknown = "", timeout = 90,
): Promise<string> {
  const edge = edgePath();
  if (!edge) {
    return "⚠️ 没找到 Edge / Chrome，无法渲染多视图。"
      + "可以设环境变量 GAL_EDGE 指向浏览器可执行文件。";
  }
  const abs = String(absPath ?? "");
  if (!isFile(abs)) return `❌ 文件不存在：${abs}`;
  if (!/\.(html|htm)$/i.test(abs)) {
    return `❌ render_views 只支持 .html / .htm（当前：${basename(abs)}）`;
  }
  const [vw, vh] = parseViewport(viewport);
  const parsed = parseViews(views);
  if (!parsed.length) {
    return `❌ views 为空：给 1–${MAX_VIEWS} 个视角（如 front / side / top / iso）`;
  }
  const work = mkdtempSync(join(tmpdir(), "gal_views_"));
  const stamp = stampNow();
  const outDir = join(visualDir(sid), "views", stamp);
  const rows: Dict[] = [];
  try {
    const copy = join(work, "page.html");
    writeFileSync(copy, injectMin(readHtml(abs), dirname(abs)), "utf8");
    const urlBase = "file:///" + copy.replace(/\\/g, "/").replace(/^\/+/, "");
    for (let i = 0; i < parsed.length; i += 1) {
      const v = parsed[i];
      const png = join(work, `v${i}.png`);
      const b64 = await browserShot(
        edge, urlBase + "?" + v.query, join(work, `prof${i}`), vw, vh, png, timeout,
      );
      if (!b64) {
        rows.push({ name: v.name, query: v.query, screenshot: "", ok: false });
        continue;
      }
      mkdirSync(outDir, { recursive: true });
      const dst = join(outDir, v.file + ".png");
      copyFileSync(png, dst);
      const sha = createHash("sha1").update(readFileSync(dst)).digest("hex");
      rows.push({ name: v.name, query: v.query, screenshot: dst, sha1: sha, ok: true });
    }
  } catch (e) {
    return `❌ 多视图渲染失败：${(e as Error).message}`;
  } finally {
    try {
      rmSync(work, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }

  const okRows = rows.filter((r) => r["ok"]);
  if (!okRows.length) {
    return "❌ 多视图渲染没有拿到任何截图（页面可能拒绝加载或浏览器会话异常）。";
  }
  const shas = new Set(okRows.map((r) => String(r["sha1"])));
  const identical = okRows.length > 1 && shas.size === 1;
  const manifest = {
    created: stamp, viewport: `${vw}x${vh}`,
    page: basename(abs),
    views: okRows.map((r) => ({
      name: r["name"], query: r["query"], screenshot: r["screenshot"],
    })),
  };
  try {
    writeFileSync(join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
  } catch {
    /* 清单写不进去不影响截图 */
  }
  const lines = [`【多视图渲染】${basename(abs)} · ${okRows.length} 个视角 · ${vw}x${vh}`];
  for (const r of rows) {
    if (r["ok"]) {
      lines.push(`  ${String(r["name"])}（?${String(r["query"])}）→ ${String(r["screenshot"])}`);
    } else {
      lines.push(`  ${String(r["name"])}（?${String(r["query"])}）→ 截图失败`);
    }
  }
  if (identical) {
    lines.push("⚠️ 所有视角的截图完全相同：页面大概率没有读取 `location.search` "
      + "里的 `view` 参数。给页面加一段「按 ?view= 设置相机」的逻辑后再跑；"
      + "否则多视图对照没有意义。");
  }
  lines.push("下一步：把参考图与这些产物图按视角配对，用 geometry_compare 对照。");
  lines.push("__RENDER_VIEWS__ " + JSON.stringify(manifest));
  return lines.join("\n");
}

// ============================================================
// 场景断言（sceneAssert）：读页面暴露的场景事实，不靠截图猜
// ============================================================

/** 纯函数：按断言检查场景事实，返回 [{id, kind, ok, got, want, note}]。 */
export function sceneChecks(data: unknown, assertions: unknown): Dict[] {
  const d = isDict(data) ? data : {};
  const objs = asList(d["objects"]).filter(isDict);
  const names = objs.map((o) => String(o["name"] ?? ""));
  const lights = asList(d["lights"]);
  const cam = isDict(d["camera"]) ? d["camera"] : {};
  const renderer = isDict(d["renderer"]) ? d["renderer"] : {};
  let tris = fnum(renderer["triangles"]);
  if (tris === null) {
    const info = isDict(renderer["info"]) ? renderer["info"] : {};
    const render = isDict(info["render"]) ? info["render"] : {};
    tris = fnum(render["triangles"]);
  }
  const mn = [Infinity, Infinity, Infinity];
  const mx = [-Infinity, -Infinity, -Infinity];
  let hasBox = false;
  for (const o of objs) {
    if (!o["visible"]) continue;
    const b = isDict(o["bbox"]) ? o["bbox"] : {};
    const lo = b["min"];
    const hi = b["max"];
    if (!(Array.isArray(lo) && lo.length >= 3 && Array.isArray(hi) && hi.length >= 3)) {
      continue;
    }
    for (let k = 0; k < 3; k += 1) {
      mn[k] = Math.min(mn[k], Number(lo[k]));
      mx[k] = Math.max(mx[k], Number(hi[k]));
    }
    hasBox = true;
  }
  const size = [0, 1, 2].map((k) => (hasBox ? mx[k] - mn[k] : null));

  const out: Dict[] = [];
  const list = asList(assertions).slice(0, 20);
  list.forEach((a, idx) => {
    if (!isDict(a)) return;
    const i = idx + 1;
    const kind = String(a["kind"] ?? a["type"] ?? "").trim();
    const cid = String(a["id"] ?? `c${i}`);
    const want = a["value"] ?? a["min"] ?? a["max"];
    let got: unknown = null;
    let ok = false;
    let note = "";
    if (kind === "exists") {
      const name = String(a["name"] ?? a["value"] ?? "").trim();
      got = names;
      ok = Boolean(name) && names.some((n) => name === n || n.includes(name));
    } else if (kind === "objects_min" || kind === "objects_max") {
      const n = objs.length;
      const w = fnum(want, 0) as number;
      got = n;
      ok = kind === "objects_min" ? n >= w : n <= w;
    } else if (kind === "hidden_max") {
      const n = objs.filter((o) => !o["visible"]).length;
      got = n;
      ok = n <= (fnum(want, 0) as number);
    } else if (kind === "lights_min") {
      const n = lights.length;
      got = n;
      ok = n >= (fnum(want, 0) as number);
    } else if (kind === "camera_fov_min" || kind === "camera_fov_max") {
      const v = fnum(cam["fov"]);
      const w = fnum(want, 0) as number;
      got = v;
      ok = v !== null && (kind === "camera_fov_min" ? v >= w : v <= w);
    } else if (kind === "triangles_max") {
      got = tris;
      ok = tris !== null && tris <= (fnum(want, 0) as number);
    } else if (kind === "bbox_x_max" || kind === "bbox_y_max" || kind === "bbox_z_max") {
      const axis = { bbox_x_max: 0, bbox_y_max: 1, bbox_z_max: 2 }[kind] as number;
      const v = size[axis];
      got = v;
      ok = v !== null && v <= (fnum(want, 0) as number);
    } else {
      note = `未知检查类型：${kind || "（空）"}`;
    }
    out.push({ id: cid, kind, ok: Boolean(ok), got, want, note });
  });
  return out;
}

/** 按页面暴露的场景事实做声明式断言（对象 / 相机 / 灯光 / 三角面 / 包围盒）。 */
export async function sceneAssert(
  absPath: unknown, assertions: unknown, viewport: unknown = "1280x720",
  sid: unknown = "", timeout = 90,
): Promise<string> {
  void sid;
  const edge = edgePath();
  if (!edge) return "⚠️ 没找到 Edge / Chrome，无法做场景断言。";
  const abs = String(absPath ?? "");
  if (!isFile(abs)) return `❌ 文件不存在：${abs}`;
  if (!/\.(html|htm)$/i.test(abs)) {
    return `❌ scene_assert 只支持 .html / .htm（当前：${basename(abs)}）`;
  }
  if (!Array.isArray(assertions) || !assertions.length) {
    return "❌ scene_assert 需要 assertions 数组（1–20 条）。";
  }
  const [vw, vh] = parseViewport(viewport);
  const work = mkdtempSync(join(tmpdir(), "gal_scene_"));
  let dom = "";
  try {
    const copy = join(work, "page.html");
    writeFileSync(copy, injectMin(readHtml(abs), dirname(abs), SCENE_TAIL), "utf8");
    const url = "file:///" + copy.replace(/\\/g, "/").replace(/^\/+/, "");
    dom = await dumpScene(edge, url, join(work, "prof"), vw, vh, timeout);
  } catch (e) {
    return `❌ 场景断言失败：${(e as Error).message}`;
  } finally {
    try {
      rmSync(work, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  const payload = extractScene(dom);
  if (payload === null) {
    return "❌ 页面没有回传场景探针结果（可能加载失败或脚本报错）。";
  }
  if (!payload["found"]) {
    return "❌ 页面没有暴露场景信息，无法断言。在页面脚本里加一段：\n"
      + "```js\nwindow.__VQA_SCENE_INFO__ = function(){\n"
      + "  return {objects: [{name:'ground', type:'Mesh', visible:true,\n"
      + "           bbox:{min:[x,y,z], max:[x,y,z]}}],\n"
      + "          camera: {fov: 50, position: [x,y,z]},\n"
      + "          lights: [{type:'DirectionalLight', intensity: 1}],\n"
      + "          renderer: {triangles: 1234}};\n};\n```\n"
      + "数据要来自真实场景对象，不要写死常量。";
  }
  const data = isDict(payload["data"]) ? payload["data"] : {};
  const checks = sceneChecks(data, assertions);
  const failed = checks.filter((c) => !c["ok"]);
  const lines = [`【场景断言】${basename(abs)} · 通过 ${checks.length - failed.length} / ${checks.length}`];
  for (const c of checks) {
    const mark = c["ok"] ? "✓" : "✗";
    let detail = `期望 ${String(c["want"])}，实际 ${String(c["got"])}`;
    if (c["kind"] === "exists") {
      detail = "对象列表：" + asList(c["got"]).slice(0, 8).map(String).join("、");
    }
    lines.push(`  ${mark} ${String(c["id"])} ${String(c["kind"])}（${String(c["note"]) || detail}）`);
  }
  if (failed.length) {
    lines.push("先修未通过的断言；确认是断言写错（场景本身没问题）时再改断言。");
  }
  lines.push("（只读页面暴露的场景事实；不渲染、不判断好不好看）");
  lines.push("__SCENE_METRICS__ " + JSON.stringify({
    total: checks.length, passed: checks.length - failed.length,
    failed: failed.length,
    objects: asList(data["objects"]).length,
    lights: asList(data["lights"]).length,
    triangles: fnum((isDict(data["renderer"]) ? data["renderer"] : {})["triangles"]),
  }));
  lines.push("__SCENE_CHECKS__ " + JSON.stringify(checks));
  return lines.join("\n");
}
