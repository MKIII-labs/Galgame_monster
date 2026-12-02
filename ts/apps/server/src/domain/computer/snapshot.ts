/**
 * Computer Use · 页面快照（对齐 app/computer/snapshot.py）。
 *
 * 「结构化优先」的观测通道：把可交互元素编成 [1][2][3]，模型用编号寻址，
 * 比截图猜坐标准，也比整页 HTML 便宜一个数量级（一页约 800–2000 字）。
 *
 * 编号由页面内的 window.__gm 维护：同一次页面生命周期里编号稳定，
 * 导航后重新开始编号（旧编号直接失效）。
 */
import * as browser from "./browser.ts";

type Dict = Record<string, unknown>;

export interface SnapCanvas {
  id?: string;
  w?: number;
  h?: number;
}

export interface SnapItem {
  ref: number;
  tag: string;
  role?: string;
  name: string;
  type: string;
  disabled?: boolean;
  pass?: boolean;
  checked?: boolean | null;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface SnapData {
  url?: string;
  title?: string;
  vw?: number;
  vh?: number;
  scrollY?: number;
  scrollMax?: number;
  count?: number;
  start?: number;
  items?: SnapItem[];
  canvases?: SnapCanvas[];
  text?: string;
}

export interface ElementOption {
  v: string;
  t: string;
}

export interface ElementInfo {
  tag: string;
  type: string;
  name: string;
  pass: boolean;
  disabled: boolean;
  x: number;
  y: number;
  w: number;
  h: number;
  options?: ElementOption[] | null;
}

function isDict(value: unknown): value is Dict {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function toInt(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

// 采集脚本：返回 JSON，由 TS 侧排版。
// 只收「可交互元素 + 画布 + 正文摘要」，不收整棵 DOM —— 那是 token 黑洞。
function collectJs(start: number, limit: number): string {
  return String.raw`
(function (start, limit) {
  var G = window.__gm;
  if (!G) { G = window.__gm = { seq: 0, els: {}, cursor: 0 }; }
  function vis(el) {
    var st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity) === 0) return false;
    var r = el.getBoundingClientRect();
    return r.width > 1 && r.height > 1;
  }
  function tick(el) {
    for (var k in G.els) { if (G.els[k] === el) return k; }
    var n = String(++G.seq);
    G.els[n] = el;
    return n;
  }
  function label(el) {
    var t = el.getAttribute('aria-label') || el.getAttribute('title') || '';
    if (!t) {
      var tag = el.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
        t = el.getAttribute('placeholder') || el.value || '';
      } else {
        t = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
      }
    }
    return t.slice(0, 48);
  }
  var SEL = 'a,button,input,select,textarea,summary,[role="button"],[role="link"],'
          + '[role="tab"],[role="checkbox"],[role="menuitem"],[role="switch"],'
          + '[onclick],[contenteditable="true"]';
  var nodes = [].slice.call(document.querySelectorAll(SEL)).filter(vis);
  var all = nodes.map(function (el) {
    var r = el.getBoundingClientRect();
    var id = el.id ? '#' + el.id : '';
    return {
      ref: +tick(el),
      tag: el.tagName.toLowerCase() + id,
      role: el.getAttribute('role') || '',
      name: label(el),
      type: (el.type || '').toString().toLowerCase(),
      disabled: !!(el.disabled || el.getAttribute('aria-disabled') === 'true'),
      pass: (el.type || '').toLowerCase() === 'password',
      checked: (typeof el.checked === 'boolean') ? el.checked : null,
      x: Math.round(r.left + r.width / 2),
      y: Math.round(r.top + r.height / 2),
      w: Math.round(r.width), h: Math.round(r.height)
    };
  });
  var canvases = [].slice.call(document.querySelectorAll('canvas')).filter(vis).map(function (c) {
    var r = c.getBoundingClientRect();
    return { id: c.id || '', w: Math.round(r.width), h: Math.round(r.height) };
  });
  var body = document.body ? (document.body.innerText || '') : '';
  return {
    url: location.href,
    title: document.title,
    vw: innerWidth, vh: innerHeight,
    scrollY: Math.round(window.scrollY || 0),
    scrollMax: Math.max(0, (document.documentElement.scrollHeight || 0) - innerHeight),
    count: all.length,
    start: start,
    items: all.slice(start, start + limit),
    canvases: canvases.slice(0, 6),
    text: body.replace(/\n{3,}/g, '\n\n').slice(0, 1200)
  };
})(${start}, ${limit})
`;
}

// 本地缓存：给审批层（同步 classify）提供最近一次看到的元素信息。
const elementCache = new Map<number, ElementInfo>();

function cacheItem(item: SnapItem): void {
  if (!item || typeof item.ref !== "number") return;
  elementCache.set(item.ref, {
    tag: item.tag,
    type: item.type,
    name: item.name,
    pass: Boolean(item.pass),
    disabled: Boolean(item.disabled),
    x: item.x,
    y: item.y,
    w: item.w,
    h: item.h,
  });
}

/** 清空元素缓存（页面导航后调用）。 */
export function clearElementCache(): void {
  elementCache.clear();
}

/** 取一页结构化快照（start 用于翻页）。 */
export async function collect(start = 0, limit = 40): Promise<SnapData | null> {
  const safeStart = Math.max(0, toInt(start, 0));
  const safeLimit = Math.max(1, Math.min(80, toInt(limit, 40)));
  const data = await browser.evaluate(collectJs(safeStart, safeLimit), 25);
  if (!isDict(data)) return null;
  const items = Array.isArray(data["items"]) ? (data["items"] as SnapItem[]) : [];
  for (const item of items) cacheItem(item);
  return data as SnapData;
}

function one(it: SnapItem): string {
  const tag = it.tag || "?";
  const name = String(it.name ?? "").replace(/\n/g, " ").trim();
  const bits = [`[${it.ref}]`, tag];
  if (it.role) bits.push(`role=${it.role}`);
  if (name) bits.push(`「${name}」`);
  if (it.type && it.type !== "text") bits.push(it.type);
  if (it.checked === true) bits.push("已勾选");
  if (it.disabled) bits.push("禁用");
  if (it.pass) bits.push("← 密码框，禁止读取/填写");
  bits.push(`(${it.x},${it.y})`);
  return bits.join(" ");
}

/** 把采集结果排版成给模型看的文本。纯函数，便于测试。 */
export function render(data: unknown, maxChars = 4000): string {
  const d = isDict(data) ? (data as SnapData) : {};
  const items = Array.isArray(d.items) ? d.items : [];
  const lines = [
    `# ${d.title || "(无标题)"} · ${d.url || ""}`,
    `视口 ${d.vw}×${d.vh} · 滚动 ${d.scrollY}/${d.scrollMax} · 可交互元素 ${toInt(d.count)} 个`,
  ];
  for (const it of items) lines.push(one(it));
  for (const c of d.canvases ?? []) {
    lines.push(
      `[canvas${c.id ? `#${c.id}` : ""}] ${c.w}×${c.h}  ← 自绘内容，需要时用 computer_shot`,
    );
  }
  const text = String(d.text ?? "").trim();
  if (text) {
    lines.push("");
    lines.push("正文摘要：");
    lines.push(text.slice(0, 600) + (text.length > 600 ? "…" : ""));
  }
  const start = toInt(d.start);
  const count = toInt(d.count);
  const shown = start + items.length;
  if (count > shown) {
    lines.push("");
    lines.push(`（共 ${count} 个可交互元素，已显示 ${start + 1}–${shown}；继续看用 start=${shown}）`);
  }
  let out = lines.join("\n");
  if (out.length > maxChars) {
    out = out.slice(0, maxChars) + "\n…（快照过长已截断；可用 start 翻页或调小 limit）";
  }
  return out;
}

function elementJs(ref: number): string {
  return String.raw`
    (function (ref) {
      var G = window.__gm;
      var el = G && G.els[ref];
      if (!el) return null;
      el.scrollIntoView({ block: 'center', inline: 'center' });
      var r = el.getBoundingClientRect();
      var opts = null;
      if (el.tagName === 'SELECT') {
        opts = [].slice.call(el.options).map(function (o) {
          return { v: o.value, t: (o.text || '').slice(0, 40) };
        }).slice(0, 40);
      }
      return {
        tag: el.tagName.toLowerCase(),
        type: (el.type || '').toLowerCase(),
        name: (el.getAttribute('aria-label') || el.innerText || el.value || '')
               .replace(/\s+/g, ' ').trim().slice(0, 60),
        pass: (el.type || '').toLowerCase() === 'password',
        disabled: !!el.disabled,
        x: Math.round(r.left + r.width / 2),
        y: Math.round(r.top + r.height / 2),
        w: Math.round(r.width), h: Math.round(r.height),
        options: opts
      };
    })(${ref})
    `;
}

/** 按编号取元素信息（给电脑操作层用）。 */
export async function element(ref: unknown): Promise<ElementInfo | null> {
  const n = toInt(ref, -1);
  if (n < 0) return null;
  const info = await browser.evaluate(elementJs(n), 10);
  if (!isDict(info)) return null;
  const parsed: ElementInfo = {
    tag: String(info["tag"] ?? ""),
    type: String(info["type"] ?? ""),
    name: String(info["name"] ?? ""),
    pass: Boolean(info["pass"]),
    disabled: Boolean(info["disabled"]),
    x: toInt(info["x"]),
    y: toInt(info["y"]),
    w: toInt(info["w"]),
    h: toInt(info["h"]),
    options: Array.isArray(info["options"])
      ? (info["options"] as ElementOption[])
      : null,
  };
  elementCache.set(n, parsed);
  return parsed;
}

/** 同步取最近一次缓存的元素信息（审批层不能 await）。 */
export function elementCached(ref: unknown): ElementInfo | null {
  const n = toInt(ref, -1);
  if (n < 0) return null;
  return elementCache.get(n) ?? null;
}
