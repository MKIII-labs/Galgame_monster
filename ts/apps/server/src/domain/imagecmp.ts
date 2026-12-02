/**
 * 图像对照：把「像不像」变成可断言的客观指标（领域无关，对齐 app/imagecmp.py）。
 *
 * 只做像素 / 形状统计，不理解语义、不判断审美：
 * - 轮廓重合 IoU（主体剪影，按包围盒归一化后比较）
 * - 宽高比差、前景占比差
 * - 结构相似度 SSIM（灰度、主体区域）
 * - 主色分布差（前景像素量化后的分布距离）
 * - 边缘密度差、3×3 局部网格差
 * - 加权总分 0–100
 *
 * 与 Python 版的差异：Pillow + numpy 换成 @napi-rs/canvas 解码 / 缩放，
 * 剩下的指标算法逐函数照搬；无法解码时返回明确错误。
 */
import { createCanvas, loadImage } from "@napi-rs/canvas";

export const MAX_SIDE = 1024;
export const GRID = 3;
export const TOP_COLORS = 8;

export type Region = [number, number, number, number];
export type Rect = [number, number, number, number];
export type Dict = Record<string, unknown>;

export interface LoadedImage {
  /** 长度 w*h*3，0–255 的 RGB 浮点值 */
  rgb: Float32Array;
  /** 长度 w*h，1 = 前景 */
  mask: Uint8Array;
  width: number;
  height: number;
  /** 背景色；带透明通道时为 null（透明即背景） */
  bg: [number, number, number] | null;
}

// ---------------------------------------------------------------- 基础工具

function roundTo(v: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

/** 归一化区域 [x, y, w, h]（0–1）→ 合法元组；非法返回 null。 */
export function clipRegion(region: unknown): Region | null {
  if (!Array.isArray(region) || region.length !== 4) return null;
  const vals: number[] = [];
  for (const v of region) {
    const n = typeof v === "number" ? v : (typeof v === "string" && v.trim() ? Number(v) : NaN);
    if (!Number.isFinite(n)) return null;
    vals.push(n);
  }
  let [x, y, w, h] = vals as Region;
  if (w <= 0 || h <= 0) return null;
  x = Math.min(Math.max(x, 0), 1);
  y = Math.min(Math.max(y, 0), 1);
  w = Math.min(Math.max(w, 0), 1 - x);
  h = Math.min(Math.max(h, 0), 1 - y);
  if (w <= 0 || h <= 0) return null;
  return [x, y, w, h];
}

/** 双线性缩放（对齐 PIL resize(BILINEAR) 的像素中心映射）。 */
function bilinearResize(
  src: Float32Array, sw: number, sh: number, dw: number, dh: number,
): Float32Array {
  const out = new Float32Array(dw * dh);
  if (dw === sw && dh === sh) {
    out.set(src);
    return out;
  }
  const sx = sw / dw;
  const sy = sh / dh;
  for (let y = 0; y < dh; y += 1) {
    const fy = Math.min(Math.max((y + 0.5) * sy - 0.5, 0), sh - 1);
    const y0 = Math.floor(fy);
    const y1 = Math.min(y0 + 1, sh - 1);
    const wy = fy - y0;
    for (let x = 0; x < dw; x += 1) {
      const fx = Math.min(Math.max((x + 0.5) * sx - 0.5, 0), sw - 1);
      const x0 = Math.floor(fx);
      const x1 = Math.min(x0 + 1, sw - 1);
      const wx = fx - x0;
      const a = src[y0 * sw + x0];
      const b = src[y0 * sw + x1];
      const c = src[y1 * sw + x0];
      const d = src[y1 * sw + x1];
      out[y * dw + x] = (a * (1 - wx) + b * wx) * (1 - wy) + (c * (1 - wx) + d * wx) * wy;
    }
  }
  return out;
}

/** 最近邻缩放（对齐 PIL resize(NEAREST)），输入是 0/1 mask。 */
function nearestResizeBool(
  src: Uint8Array, sw: number, sh: number, dw: number, dh: number,
): Uint8Array {
  if (dw === sw && dh === sh) return src.slice();
  const out = new Uint8Array(dw * dh);
  const sx = sw / dw;
  const sy = sh / dh;
  for (let y = 0; y < dh; y += 1) {
    const srcY = Math.min(sh - 1, Math.floor((y + 0.5) * sy));
    for (let x = 0; x < dw; x += 1) {
      const srcX = Math.min(sw - 1, Math.floor((x + 0.5) * sx));
      out[y * dw + x] = src[srcY * sw + srcX];
    }
  }
  return out;
}

function luminance(r: number, g: number, b: number): number {
  return Math.trunc((r * 299 + g * 587 + b * 114) / 1000);
}

// ---------------------------------------------------------------- 读图

/** 读图 → RGB / 前景 mask / 尺寸 / 背景；失败抛 Error（文案与 Python 一致）。 */
export async function loadPixels(
  path: string, region: Region | null = null, maxSide = MAX_SIDE,
): Promise<LoadedImage> {
  let img;
  try {
    img = await loadImage(path);
  } catch (e) {
    throw new Error(`读不了图片 ${path}：${(e as Error).message}`);
  }
  let sx = 0;
  let sy = 0;
  let sw = img.width;
  let sh = img.height;
  if (region) {
    const [x, y, rw, rh] = region;
    const bx0 = Math.round(x * img.width);
    const by0 = Math.round(y * img.height);
    const bx1 = Math.round((x + rw) * img.width);
    const by1 = Math.round((y + rh) * img.height);
    if (bx1 > bx0 && by1 > by0) {
      sx = bx0;
      sy = by0;
      sw = bx1 - bx0;
      sh = by1 - by0;
    }
  }
  let dw = sw;
  let dh = sh;
  if (maxSide && Math.max(sw, sh) > maxSide) {
    const scale = maxSide / Math.max(sw, sh);
    dw = Math.max(1, Math.trunc(sw * scale));
    dh = Math.max(1, Math.trunc(sh * scale));
  }
  if (dw <= 0 || dh <= 0) throw new Error("读不了图片：尺寸为 0");
  const canvas = createCanvas(dw, dh);
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(img, sx, sy, sw, sh, 0, 0, dw, dh);
  const px = ctx.getImageData(0, 0, dw, dh).data;

  const n = dw * dh;
  const rgb = new Float32Array(n * 3);
  const mask = new Uint8Array(n);
  let hasAlpha = false;
  for (let i = 0; i < n; i += 1) {
    const r = px[i * 4];
    const g = px[i * 4 + 1];
    const b = px[i * 4 + 2];
    rgb[i * 3] = r;
    rgb[i * 3 + 1] = g;
    rgb[i * 3 + 2] = b;
    if (px[i * 4 + 3] < 250) hasAlpha = true;
  }

  let bg: [number, number, number] | null = null;
  if (hasAlpha) {
    // 带透明通道：透明即背景
    for (let i = 0; i < n; i += 1) mask[i] = px[i * 4 + 3] > 16 ? 1 : 0;
  } else {
    // 背景取「出现最多的颜色」而不是边框中位数：参考图常有边框线 / 标签，
    // 中位数会被这些少量像素带偏，导致整张图都被当成前景。
    const counts = new Int32Array(32768);
    const keys = new Int32Array(n);
    for (let i = 0; i < n; i += 1) {
      const q0 = Math.trunc(rgb[i * 3] / 8);
      const q1 = Math.trunc(rgb[i * 3 + 1] / 8);
      const q2 = Math.trunc(rgb[i * 3 + 2] / 8);
      const key = q0 * 1024 + q1 * 32 + q2;
      keys[i] = key;
      counts[key] += 1;
    }
    let top = 0;
    for (let k = 1; k < counts.length; k += 1) {
      if (counts[k] > counts[top]) top = k;
    }
    let sr = 0;
    let sg = 0;
    let sb = 0;
    let cnt = 0;
    for (let i = 0; i < n; i += 1) {
      if (keys[i] !== top) continue;
      sr += rgb[i * 3];
      sg += rgb[i * 3 + 1];
      sb += rgb[i * 3 + 2];
      cnt += 1;
    }
    const bgArr: [number, number, number] = [
      cnt ? sr / cnt : 0, cnt ? sg / cnt : 0, cnt ? sb / cnt : 0,
    ];
    for (let i = 0; i < n; i += 1) {
      const d = Math.abs(rgb[i * 3] - bgArr[0])
        + Math.abs(rgb[i * 3 + 1] - bgArr[1])
        + Math.abs(rgb[i * 3 + 2] - bgArr[2]);
      mask[i] = d > 40 ? 1 : 0;
    }
    bg = [Math.round(bgArr[0]), Math.round(bgArr[1]), Math.round(bgArr[2])];
  }
  if (!mask.includes(1)) {
    throw new Error("前景为空：背景可能和主体同色，或 region 裁错了");
  }
  return { rgb, mask, width: dw, height: dh, bg };
}

/** 读图 → 256×256 灰度（visualQa.ssim 用；与 Python 的 _gray256 同口径）。 */
export async function loadGray(path: string, size = 256): Promise<Float32Array> {
  let img;
  try {
    img = await loadImage(path);
  } catch (e) {
    throw new Error(`读不了图片 ${path}：${(e as Error).message}`);
  }
  const canvas = createCanvas(size, size);
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(img, 0, 0, size, size);
  const px = ctx.getImageData(0, 0, size, size).data;
  const out = new Float32Array(size * size);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = luminance(px[i * 4], px[i * 4 + 1], px[i * 4 + 2]);
  }
  return out;
}

// ---------------------------------------------------------------- mask 工具

/** 前景里最大连通块的包围盒（原图坐标；先缩到 work 边长做 4 邻域 BFS）。 */
export function largestBox(
  mask: Uint8Array, width: number, height: number, work = 256,
): Rect | null {
  if (width <= 0 || height <= 0) return null;
  const scale = Math.max(width, height) > work ? work / Math.max(width, height) : 1;
  let smallW = width;
  let smallH = height;
  let small = mask;
  if (scale < 1) {
    smallW = Math.max(1, Math.trunc(width * scale));
    smallH = Math.max(1, Math.trunc(height * scale));
    small = nearestResizeBool(mask, width, height, smallW, smallH);
  }
  const seen = new Uint8Array(smallW * smallH);
  const stack = new Int32Array(smallW * smallH);
  let best: Rect | null = null;
  let bestN = 0;
  for (let y = 0; y < smallH; y += 1) {
    for (let x = 0; x < smallW; x += 1) {
      const start = y * smallW + x;
      if (!small[start] || seen[start]) continue;
      seen[start] = 1;
      let top = 0;
      stack[top++] = start;
      let n = 0;
      let x0 = x;
      let x1 = x;
      let y0 = y;
      let y1 = y;
      while (top > 0) {
        const cur = stack[--top];
        const cy = Math.floor(cur / smallW);
        const cx = cur % smallW;
        n += 1;
        if (cx < x0) x0 = cx;
        if (cx > x1) x1 = cx;
        if (cy < y0) y0 = cy;
        if (cy > y1) y1 = cy;
        const neighbours: Array<[number, number]> = [
          [cy + 1, cx], [cy - 1, cx], [cy, cx + 1], [cy, cx - 1],
        ];
        for (const [ny, nx] of neighbours) {
          if (ny < 0 || ny >= smallH || nx < 0 || nx >= smallW) continue;
          const idx = ny * smallW + nx;
          if (!small[idx] || seen[idx]) continue;
          seen[idx] = 1;
          stack[top++] = idx;
        }
      }
      if (n > bestN) {
        bestN = n;
        best = [x0, y0, x1, y1];
      }
    }
  }
  if (!best) return null;
  let [bx0, by0, bx1, by1] = best;
  if (scale < 1) {
    const inv = 1 / scale;
    bx0 = Math.round(bx0 * inv);
    by0 = Math.round(by0 * inv);
    bx1 = Math.round(bx1 * inv);
    by1 = Math.round(by1 * inv);
  }
  bx0 = Math.max(0, Math.min(bx0, width - 1));
  bx1 = Math.max(0, Math.min(bx1, width - 1));
  by0 = Math.max(0, Math.min(by0, height - 1));
  by1 = Math.max(0, Math.min(by1, height - 1));
  if (bx1 <= bx0 || by1 <= by0) return null;
  return [bx0, by0, bx1, by1];
}

/** 按包围盒裁出 mask 并缩放到 size×size（最近邻，保持形状）。 */
export function normMask(
  mask: Uint8Array, width: number, box: Rect, size = 256,
): Uint8Array {
  const [x0, y0, x1, y1] = box;
  const cw = x1 - x0 + 1;
  const ch = y1 - y0 + 1;
  const crop = new Uint8Array(cw * ch);
  for (let y = 0; y < ch; y += 1) {
    for (let x = 0; x < cw; x += 1) {
      crop[y * cw + x] = mask[(y0 + y) * width + x0 + x];
    }
  }
  return nearestResizeBool(crop, cw, ch, size, size);
}

/** 按包围盒裁出 RGB 并转灰度、缩放到 size×size（双线性）。 */
export function gray(
  rgb: Float32Array, width: number, box: Rect, size = 256,
): Float32Array {
  const [x0, y0, x1, y1] = box;
  const cw = x1 - x0 + 1;
  const ch = y1 - y0 + 1;
  const crop = new Float32Array(cw * ch);
  for (let y = 0; y < ch; y += 1) {
    for (let x = 0; x < cw; x += 1) {
      const i = (y0 + y) * width + x0 + x;
      crop[y * cw + x] = luminance(rgb[i * 3], rgb[i * 3 + 1], rgb[i * 3 + 2]);
    }
  }
  return bilinearResize(crop, cw, ch, size, size);
}

/** 全局 SSIM（单窗口），与 visual_qa 同一口径。 */
export function ssim(a: Float32Array, b: Float32Array): number | null {
  if (a.length !== b.length || a.length === 0) return null;
  const n = a.length;
  let sa = 0;
  let sb = 0;
  for (let i = 0; i < n; i += 1) {
    sa += a[i];
    sb += b[i];
  }
  const muA = sa / n;
  const muB = sb / n;
  let va = 0;
  let vb = 0;
  let cov = 0;
  for (let i = 0; i < n; i += 1) {
    const da = a[i] - muA;
    const db = b[i] - muB;
    va += da * da;
    vb += db * db;
    cov += da * db;
  }
  va /= n;
  vb /= n;
  cov /= n;
  const c1 = (0.01 * 255) ** 2;
  const c2 = (0.03 * 255) ** 2;
  const den = (muA ** 2 + muB ** 2 + c1) * (va + vb + c2);
  if (den <= 0) return null;
  const v = ((2 * muA * muB + c1) * (2 * cov + c2)) / den;
  return Math.max(-1, Math.min(1, v));
}

/** 前景主色分布：RGB 各取高 3 位（8³ 桶），返回 {桶: 占比}。 */
export function palette(
  rgb: Float32Array, mask: Uint8Array, top = TOP_COLORS,
): Record<number, number> {
  const counts = new Int32Array(512);
  let total = 0;
  for (let i = 0; i < mask.length; i += 1) {
    if (!mask[i]) continue;
    const q0 = Math.trunc(rgb[i * 3] / 32);
    const q1 = Math.trunc(rgb[i * 3 + 1] / 32);
    const q2 = Math.trunc(rgb[i * 3 + 2] / 32);
    counts[q0 * 64 + q1 * 8 + q2] += 1;
    total += 1;
  }
  if (!total) return {};
  const keys: number[] = [];
  for (let k = 0; k < counts.length; k += 1) {
    if (counts[k]) keys.push(k);
  }
  keys.sort((x, y) => counts[y] - counts[x] || x - y);
  const out: Record<number, number> = {};
  for (const k of keys.slice(0, top)) out[k] = counts[k] / total;
  return out;
}

/** 两组主色分布的 L1/2 距离（0–1）。 */
export function paletteDelta(
  pa: Record<number, number>, pb: Record<number, number>,
): number {
  const keys = new Set<number>();
  for (const k of Object.keys(pa)) keys.add(Number(k));
  for (const k of Object.keys(pb)) keys.add(Number(k));
  let sum = 0;
  for (const k of keys) sum += Math.abs((pa[k] ?? 0) - (pb[k] ?? 0));
  return 0.5 * sum;
}

/** 边缘密度：相邻像素差的平均值 / 255。 */
export function edgeDensity(
  grayArr: Float32Array, width: number, height: number,
): number {
  let gx = 0;
  if (width > 1) {
    let s = 0;
    for (let y = 0; y < height; y += 1) {
      for (let x = 1; x < width; x += 1) {
        s += Math.abs(grayArr[y * width + x] - grayArr[y * width + x - 1]);
      }
    }
    gx = s / (width - 1) / height;
  }
  let gy = 0;
  if (height > 1) {
    let s = 0;
    for (let y = 1; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        s += Math.abs(grayArr[y * width + x] - grayArr[(y - 1) * width + x]);
      }
    }
    gy = s / (height - 1) / width;
  }
  return (gx + gy) / 2 / 255;
}

/** 把两张归一化 mask 切 grid×grid，返回每格前景占比差与最大差。 */
export function gridDelta(
  ma: Uint8Array, mb: Uint8Array, width: number, height: number, grid = GRID,
): { cells: number[]; max: number } {
  const cells: number[] = [];
  for (let gy = 0; gy < grid; gy += 1) {
    for (let gx = 0; gx < grid; gx += 1) {
      const ys = Math.trunc((height * gy) / grid);
      const ye = Math.trunc((height * (gy + 1)) / grid);
      const xs = Math.trunc((width * gx) / grid);
      const xe = Math.trunc((width * (gx + 1)) / grid);
      let sa = 0;
      let sb = 0;
      let n = 0;
      for (let y = ys; y < ye; y += 1) {
        for (let x = xs; x < xe; x += 1) {
          sa += ma[y * width + x];
          sb += mb[y * width + x];
          n += 1;
        }
      }
      const a = n ? sa / n : 0;
      const b = n ? sb / n : 0;
      cells.push(Math.abs(a - b));
    }
  }
  return { cells, max: cells.length ? Math.max(...cells) : 0 };
}

/** 整张 mask 的包围盒（遍历所有前景像素）。 */
export function bboxAll(
  mask: Uint8Array, width: number, height: number,
): Rect | null {
  let x0 = width;
  let y0 = height;
  let x1 = -1;
  let y1 = -1;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (!mask[y * width + x]) continue;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  if (x1 < 0 || y1 < 0) return null;
  return [x0, y0, x1, y1];
}

/** 把宽度 < minGap 的空隙合并掉，避免把主体内部的小缝切成面板。 */
export function closeGaps(has: Uint8Array, minGap: number): Uint8Array {
  const out = has.slice();
  const n = has.length;
  const gap = Math.max(1, minGap);
  let i = 0;
  while (i < n) {
    if (has[i]) {
      i += 1;
      continue;
    }
    let j = i;
    while (j < n && !has[j]) j += 1;
    if (i > 0 && j < n && j - i < gap) out.fill(1, i, j);
    i = j;
  }
  return out;
}

/** 连续为 1 的区间列表 [start, end]。 */
export function segments(has: Uint8Array): Array<[number, number]> {
  const segs: Array<[number, number]> = [];
  let start: number | null = null;
  for (let i = 0; i < has.length; i += 1) {
    if (has[i] && start === null) start = i;
    else if (!has[i] && start !== null) {
      segs.push([start, i - 1]);
      start = null;
    }
  }
  if (start !== null) segs.push([start, has.length - 1]);
  return segs;
}

/**
 * 按覆盖率判断这一列 / 行有没有内容（axis=0 按列，axis=1 按行）。
 *
 * 不能用「有没有像素」：参考图的外框和分隔线只占 1–2 像素，
 * 却会让每一列都有像素，导致永远切不开面板。1% 覆盖率能滤掉细线。
 */
function axisHas(
  mask: Uint8Array, width: number, rect: Rect, axis: 0 | 1, minCov = 0.01,
): Uint8Array {
  const [x0, y0, x1, y1] = rect;
  const rw = x1 - x0 + 1;
  const rh = y1 - y0 + 1;
  if (axis === 0) {
    const out = new Uint8Array(rw);
    for (let x = 0; x < rw; x += 1) {
      let s = 0;
      for (let y = 0; y < rh; y += 1) s += mask[(y0 + y) * width + x0 + x];
      out[x] = s / rh > minCov ? 1 : 0;
    }
    return out;
  }
  const out = new Uint8Array(rh);
  for (let y = 0; y < rh; y += 1) {
    let s = 0;
    for (let x = 0; x < rw; x += 1) s += mask[(y0 + y) * width + x0 + x];
    out[y] = s / rw > minCov ? 1 : 0;
  }
  return out;
}

/** 按整行 / 整列的低覆盖背景把图切成面板（启发式，仅供对照参考）。 */
export function splitPanels(
  mask: Uint8Array, width: number, height: number,
  minGapRatio = 0.02, minAreaRatio = 0.004, maxPanels = 12,
): Rect[] {
  const box = bboxAll(mask, width, height);
  if (!box) return [];
  const rects: Rect[] = [];
  const split = (rect: Rect, depth: number): void => {
    if (rects.length >= maxPanels) return;
    const [rx0, ry0, rx1, ry1] = rect;
    const rw = rx1 - rx0 + 1;
    const rh = ry1 - ry0 + 1;
    if (rw <= 0 || rh <= 0) return;
    const cols = closeGaps(axisHas(mask, width, rect, 0), Math.trunc(rw * minGapRatio));
    let segs = segments(cols);
    if (segs.length > 1 && depth < 4) {
      for (const [a, b] of segs) split([rx0 + a, ry0, rx0 + b, ry1], depth + 1);
      return;
    }
    const rows = closeGaps(axisHas(mask, width, rect, 1), Math.trunc(rh * minGapRatio));
    segs = segments(rows);
    if (segs.length > 1 && depth < 4) {
      for (const [a, b] of segs) split([rx0, ry0 + a, rx1, ry0 + b], depth + 1);
      return;
    }
    if (rw * rh < minAreaRatio * (width * height)) return;
    rects.push(rect);
  };
  split(box, 0);
  return rects;
}

/** 行 / 列前景占比（0–100，从上到下 / 从左到右）。 */
export function rowColProfile(
  mask: Uint8Array, width: number, height: number, buckets = 12,
): { rows: number[]; cols: number[] } {
  const rows: number[] = [];
  for (let i = 0; i < buckets; i += 1) {
    const a = Math.trunc((height * i) / buckets);
    const b = Math.min(height, Math.max(Math.trunc((height * (i + 1)) / buckets), a + 1));
    let s = 0;
    for (let y = a; y < b; y += 1) {
      for (let x = 0; x < width; x += 1) s += mask[y * width + x];
    }
    rows.push(Math.round((s / ((b - a) * width)) * 100));
  }
  const cols: number[] = [];
  for (let i = 0; i < buckets; i += 1) {
    const a = Math.trunc((width * i) / buckets);
    const b = Math.min(width, Math.max(Math.trunc((width * (i + 1)) / buckets), a + 1));
    let s = 0;
    for (let y = 0; y < height; y += 1) {
      for (let x = a; x < b; x += 1) s += mask[y * width + x];
    }
    cols.push(Math.round((s / (height * (b - a))) * 100));
  }
  return { rows, cols };
}

/** 把 mask 缩成字符画（#=前景）。 */
export function asciiMask(
  mask: Uint8Array, width: number, height: number, cols = 44, rowCount = 20,
): string {
  const src = new Float32Array(mask.length);
  for (let i = 0; i < mask.length; i += 1) src[i] = mask[i] ? 255 : 0;
  const small = bilinearResize(src, width, height, cols, rowCount);
  const lines: string[] = [];
  for (let y = 0; y < rowCount; y += 1) {
    let line = "";
    for (let x = 0; x < cols; x += 1) line += small[y * cols + x] >= 40 ? "#" : ".";
    lines.push(line);
  }
  return lines.join("\n");
}

/** 量化桶 → 代表色（每通道取桶中心）。 */
export function hexOfBin(key: number): string {
  const r = (Math.floor(key / 64) % 8) * 32 + 16;
  const g = (Math.floor(key / 8) % 8) * 32 + 16;
  const b = (key % 8) * 32 + 16;
  return "#" + [r, g, b].map((v) => v.toString(16).toUpperCase().padStart(2, "0")).join("");
}

// ---------------------------------------------------------------- 对外入口

export interface AnalyzeResult {
  ok: boolean;
  text: string;
  info: Dict;
  error: string;
}

export interface CompareResult {
  ok: boolean;
  text: string;
  metrics: Dict;
  error: string;
}

export interface CompareViewsResult {
  ok: boolean;
  text: string;
  metrics: Dict;
  views: Dict[];
  error: string;
}

/**
 * 测量一张图：背景、前景占比、bbox、宽高比、主色、行/列剖面、面板切分。
 *
 * 只做图像统计，不理解内容；返回的 region 是**原图归一化坐标**，
 * 可以直接交给 compare(region=...) 逐面板对照。
 */
export async function analyze(
  path: string, region: unknown = null, panels: unknown = "auto", maxSide = MAX_SIDE,
): Promise<AnalyzeResult> {
  const reg = clipRegion(region);
  if (region !== null && region !== undefined && reg === null) {
    return {
      ok: false, text: "❌ region 需要 [x, y, w, h]（0–1 的归一化坐标）",
      info: {}, error: "bad_region",
    };
  }
  let loaded: LoadedImage;
  try {
    loaded = await loadPixels(path, reg, maxSide);
  } catch (e) {
    const msg = (e as Error).message;
    return { ok: false, text: "❌ " + msg, info: {}, error: msg };
  }
  const { rgb, mask, width: w, height: h, bg } = loaded;
  const box = bboxAll(mask, w, h);
  if (!box) {
    return {
      ok: false, text: "❌ 没有前景像素（检查背景 / region）",
      info: {}, error: "empty_mask",
    };
  }
  const [x0, y0, x1, y1] = box;
  const bw = x1 - x0 + 1;
  const bh = y1 - y0 + 1;
  let fgCount = 0;
  for (let i = 0; i < mask.length; i += 1) fgCount += mask[i];
  const fgRatio = fgCount / mask.length;
  const aspect = bw / (bh || 1);
  let fillCount = 0;
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) fillCount += mask[y * w + x];
  }
  const fill = fillCount / (bw * bh);

  // 归一化坐标 → 原图坐标（region 先裁剪过就映射回去）
  const toOrig = (nx0: number, ny0: number, nx1: number, ny1: number): number[] => {
    if (!reg) {
      return [roundTo(nx0, 4), roundTo(ny0, 4), roundTo(nx1 - nx0, 4), roundTo(ny1 - ny0, 4)];
    }
    const [rx, ry, rw, rh] = reg;
    return [
      roundTo(rx + nx0 * rw, 4), roundTo(ry + ny0 * rh, 4),
      roundTo((nx1 - nx0) * rw, 4), roundTo((ny1 - ny0) * rh, 4),
    ];
  };

  const bboxRegion = toOrig(x0 / w, y0 / h, (x1 + 1) / w, (y1 + 1) / h);

  const pal = palette(rgb, mask, 6);
  const palRows = Object.keys(pal).map(Number).sort((a, b) => pal[b] - pal[a]);
  const palTxt = palRows
    .map((k) => `${hexOfBin(k)} ${Math.round(pal[k] * 100)}%`)
    .join(" · ") || "（无）";

  const { rows: rowsProf, cols: colsProf } = rowColProfile(mask, w, h);
  const panelRows: Dict[] = [];
  const mode = String(panels ?? "auto").trim().toLowerCase();
  const grid = /^(\d+)\s*x\s*(\d+)$/.exec(mode);
  if (grid) {
    // 显式网格：多视图参考图最稳的切法（2x2 / 1x3 …）
    const gc = Math.max(1, Math.min(Number(grid[1]), 8));
    const gr = Math.max(1, Math.min(Number(grid[2]), 8));
    for (let gj = 0; gj < gr; gj += 1) {
      for (let gi = 0; gi < gc; gi += 1) {
        const nx0 = gi / gc;
        const nx1 = (gi + 1) / gc;
        const ny0 = gj / gr;
        const ny1 = (gj + 1) / gr;
        const px0 = Math.trunc(nx0 * w);
        const px1 = Math.max(Math.trunc(nx1 * w) - 1, px0);
        const py0 = Math.trunc(ny0 * h);
        const py1 = Math.max(Math.trunc(ny1 * h) - 1, py0);
        let s = 0;
        let n = 0;
        for (let y = py0; y <= py1; y += 1) {
          for (let x = px0; x <= px1; x += 1) {
            s += mask[y * w + x];
            n += 1;
          }
        }
        panelRows.push({
          n: panelRows.length + 1,
          region: toOrig(nx0, ny0, nx1, ny1),
          aspect: roundTo(((nx1 - nx0) * w) / Math.max(1, (ny1 - ny0) * h), 3),
          fg: n ? roundTo(s / n, 3) : 0,
          px: [px0, py0, px1, py1],
        });
      }
    }
  } else if (!["none", "off", "0", "false"].includes(mode)) {
    for (const rect of splitPanels(mask, w, h)) {
      const [px0, py0, px1, py1] = rect;
      const pw = px1 - px0 + 1;
      const ph = py1 - py0 + 1;
      // 细长条（分隔线 / 图注行）不算面板，否则会出现 aspect 26 这种噪声
      if (pw < 0.03 * w || ph < 0.03 * h) continue;
      let s = 0;
      for (let y = py0; y <= py1; y += 1) {
        for (let x = px0; x <= px1; x += 1) s += mask[y * w + x];
      }
      panelRows.push({
        n: panelRows.length + 1,
        region: toOrig(px0 / w, py0 / h, (px1 + 1) / w, (py1 + 1) / h),
        aspect: roundTo(pw / (ph || 1), 3),
        fg: roundTo(s / (pw * ph), 3),
        px: [px0, py0, px1, py1],
      });
    }
  }

  const info: Dict = {
    size: [w, h], bg, fg_ratio: roundTo(fgRatio, 4),
    bbox_region: bboxRegion, aspect: roundTo(aspect, 3),
    fill: roundTo(fill, 3),
    palette: palRows.map((k) => ({ hex: hexOfBin(k), pct: roundTo(pal[k] * 100, 1) })),
    row_profile: rowsProf, col_profile: colsProf,
    panels: panelRows.map((p) => ({
      n: p["n"], region: p["region"], aspect: p["aspect"], fg: p["fg"],
    })),
  };
  const bgTxt = bg === null
    ? "透明"
    : "#" + bg.map((v) => v.toString(16).toUpperCase().padStart(2, "0")).join("");
  const lines = [
    `图像分析：${path}`,
    `尺寸 ${w}×${h} · 背景 ${bgTxt} · 前景占比 ${(fgRatio * 100).toFixed(1)}%`,
    `主体 bbox（归一化）${JSON.stringify(bboxRegion)} · 宽高比 ${aspect.toFixed(2)}`
      + ` · 内部填充 ${fill.toFixed(2)}`,
    "主色（前 6）：" + palTxt,
  ];
  if (panelRows.length) {
    const how = grid ? `网格 ${mode}` : "自动切分（启发式）";
    lines.push(`面板 ${panelRows.length} 个（${how}）：`);
    for (const p of panelRows) {
      lines.push(`  ${p["n"]}. region ${JSON.stringify(p["region"])} · 宽高比 `
        + `${Number(p["aspect"]).toFixed(2)} · 前景 ${Number(p["fg"]).toFixed(2)}`);
    }
    if (!grid) {
      lines.push("（自动切分可能把图注 / 分隔线算进来；多视图建议直接给 "
        + 'panels="2x2" / "1x3"，或用 region 手动指定）');
    }
  }
  lines.push("行剖面（上→下，前景%）：" + rowsProf.join(","));
  lines.push("列剖面（左→右，前景%）：" + colsProf.join(","));
  lines.push("ASCII 预览（#=前景）：");
  lines.push(asciiMask(mask, w, h));
  lines.push("__IMAGE_ANALYZE__ " + JSON.stringify(info));
  return { ok: true, text: lines.join("\n"), info, error: "" };
}

/** 对照两张图。返回 {ok, text, metrics, error}；失败时 ok=false。 */
export async function compare(
  refPath: string, candPath: string, region: unknown = null, maxSide = MAX_SIDE,
): Promise<CompareResult> {
  const reg = clipRegion(region);
  if (region !== null && region !== undefined && reg === null) {
    return {
      ok: false, text: "❌ region 需要 [x, y, w, h]（0–1 的归一化坐标）",
      metrics: {}, error: "bad_region",
    };
  }
  let a: LoadedImage;
  let b: LoadedImage;
  try {
    a = await loadPixels(refPath, reg, maxSide);
    b = await loadPixels(candPath, reg, maxSide);
  } catch (e) {
    const msg = (e as Error).message;
    return { ok: false, text: "❌ " + msg, metrics: {}, error: msg };
  }
  const boxA = largestBox(a.mask, a.width, a.height);
  const boxB = largestBox(b.mask, b.width, b.height);
  if (!boxA || !boxB) {
    return {
      ok: false, text: "❌ 有一侧没有前景像素（检查背景 / region）",
      metrics: {}, error: "empty_mask",
    };
  }

  const ma = normMask(a.mask, a.width, boxA);
  const mb = normMask(b.mask, b.width, boxB);
  let inter = 0;
  let union = 0;
  let fillA = 0;
  let fillB = 0;
  for (let i = 0; i < ma.length; i += 1) {
    if (ma[i] && mb[i]) inter += 1;
    if (ma[i] || mb[i]) union += 1;
    fillA += ma[i];
    fillB += mb[i];
  }
  const iou = inter / (union || 1);
  fillA /= ma.length;
  fillB /= mb.length;
  const fillDelta = Math.abs(fillA - fillB);

  const aw = boxA[2] - boxA[0] + 1;
  const ah = boxA[3] - boxA[1] + 1;
  const bw = boxB[2] - boxB[0] + 1;
  const bh = boxB[3] - boxB[1] + 1;
  const aspectA = aw / (ah || 1);
  const aspectB = bw / (bh || 1);
  const aspectDelta = Math.abs(aspectA - aspectB) / Math.max(aspectA, aspectB, 1e-6);

  const grayA = gray(a.rgb, a.width, boxA);
  const grayB = gray(b.rgb, b.width, boxB);
  const ssimValue = ssim(grayA, grayB);
  const edgeA = edgeDensity(grayA, 256, 256);
  const edgeB = edgeDensity(grayB, 256, 256);
  const edgeDelta = Math.abs(edgeA - edgeB);

  const paletteDeltaValue = paletteDelta(
    palette(a.rgb, a.mask), palette(b.rgb, b.mask),
  );

  const { max: gridMax } = gridDelta(ma, mb, 256, 256);

  const sIou = Math.max(0, Math.min(1, iou));
  const sSsim = Math.max(0, Math.min(1, ssimValue ?? 0));
  const sPal = Math.max(0, 1 - Math.min(1, paletteDeltaValue));
  const sAsp = Math.max(0, 1 - Math.min(1, aspectDelta / 0.6));
  const sEdge = Math.max(0, 1 - Math.min(1, edgeDelta / 0.08));
  const sGrid = Math.max(0, 1 - Math.min(1, gridMax));
  const score = roundTo(100 * (
    0.30 * sIou + 0.18 * sSsim + 0.14 * sPal
    + 0.10 * sAsp + 0.08 * sEdge + 0.20 * sGrid
  ), 1);

  // 差距清单：只写指标与建议阈值，不含任何领域名词
  const gaps: Array<[number, string]> = [];
  if (iou < 0.75) {
    gaps.push([1 - iou, `轮廓重合：IoU ${iou.toFixed(2)}（建议 ≥0.75）`]);
  }
  if (aspectDelta > 0.15) {
    gaps.push([aspectDelta, `宽高比：差 ${(aspectDelta * 100).toFixed(0)}%（建议 ≤15%）`]);
  }
  if (ssimValue !== null && ssimValue < 0.75) {
    gaps.push([0.75 - ssimValue, `结构相似：SSIM ${ssimValue.toFixed(2)}（建议 ≥0.75）`]);
  }
  if (paletteDeltaValue > 0.20) {
    gaps.push([paletteDeltaValue, `主色分布：差 ${(paletteDeltaValue * 100).toFixed(0)}%（建议 ≤20%）`]);
  }
  if (edgeDelta > 0.02) {
    gaps.push([edgeDelta / 0.08, `边缘密度：差 ${edgeDelta.toFixed(3)}（细节量不一致）`]);
  }
  if (gridMax > 0.25) {
    gaps.push([gridMax, `局部区域：最大格差 ${(gridMax * 100).toFixed(0)}%（某一块明显不同）`]);
  }
  gaps.sort((x, y) => y[0] - x[0]);
  const topGaps = gaps.slice(0, 3).map((g) => g[1]);

  const metrics: Dict = {
    score, iou: roundTo(iou, 4),
    aspect_delta: roundTo(aspectDelta, 4),
    ssim: ssimValue === null ? null : roundTo(ssimValue, 4),
    palette_delta: roundTo(paletteDeltaValue, 4),
    edge_delta: roundTo(edgeDelta, 4),
    fill_delta: roundTo(fillDelta, 4),
    grid_max: roundTo(gridMax, 4),
    aspect_ref: roundTo(aspectA, 3), aspect_cand: roundTo(aspectB, 3),
    size_ref: [a.width, a.height], size_cand: [b.width, b.height],
    top_gaps: topGaps,
  };
  const lines = [
    `图像对照：${refPath} ↔ ${candPath}`,
    `总分 ${score.toFixed(1)}/100 · 轮廓 IoU ${iou.toFixed(2)}`
      + ` · 宽高比差 ${(aspectDelta * 100).toFixed(0)}%`
      + ` · SSIM ${ssimValue === null ? "—" : ssimValue.toFixed(2)}`
      + ` · 主色差 ${(paletteDeltaValue * 100).toFixed(0)}%`
      + ` · 局部最大格差 ${(gridMax * 100).toFixed(0)}%`,
    `主体宽高比：参考 ${aspectA.toFixed(2)} / 产物 ${aspectB.toFixed(2)}`
      + `；前景占比：参考 ${fillA.toFixed(2)} / 产物 ${fillB.toFixed(2)}`,
  ];
  if (topGaps.length) {
    lines.push("差距（按影响排序）：");
    topGaps.forEach((g, i) => lines.push(`${i + 1}. ${g}`));
  } else {
    lines.push("未发现超过建议阈值的差异。");
  }
  lines.push("（这是像素 / 形状统计，不理解语义，也不判断好不好看）");
  lines.push("__IMAGE_METRICS__ " + JSON.stringify(metrics));
  return { ok: true, text: lines.join("\n"), metrics, error: "" };
}

/**
 * 多视图对照：pairs = [[name, ref_path, cand_path], ...]。
 *
 * 每个视图复用单图 compare 的指标（轮廓 IoU / SSIM / 主色 / 局部差），
 * 再给整体与最差视图。视角不同、单视图看不出比例问题时用它。
 */
export async function compareViews(
  pairs: unknown, region: unknown = null, maxSide = MAX_SIDE, minScore = 70,
): Promise<CompareViewsResult> {
  const rows: Dict[] = [];
  const skipped: string[] = [];
  const list = Array.isArray(pairs) ? pairs : [];
  for (const item of list) {
    if (!Array.isArray(item) || item.length !== 3) continue;
    const [nameRaw, refRaw, candRaw] = item;
    let name = String(nameRaw ?? "");
    name = name || `view${rows.length + 1}`;
    const res = await compare(String(refRaw ?? ""), String(candRaw ?? ""), region, maxSide);
    if (!res.ok) {
      skipped.push(`${name}（${res.error || "对照失败"}）`);
      continue;
    }
    const met = res.metrics;
    rows.push({
      name, score: met["score"], iou: met["iou"], ssim: met["ssim"],
      aspect_delta: met["aspect_delta"], palette_delta: met["palette_delta"],
    });
  }
  if (!rows.length) {
    return {
      ok: false,
      text: "❌ 没有可对照的视图：" + (skipped.slice(0, 4).join("、") || "缺少配对的图片"),
      metrics: {}, views: [], error: "no_views",
    };
  }

  const scores = rows.filter((r) => r["score"] !== null && r["score"] !== undefined)
    .map((r) => Number(r["score"]));
  const ious = rows.filter((r) => r["iou"] !== null && r["iou"] !== undefined)
    .map((r) => Number(r["iou"]));
  const ssims = rows.filter((r) => r["ssim"] !== null && r["ssim"] !== undefined)
    .map((r) => Number(r["ssim"]));
  const mean = scores.length ? roundTo(scores.reduce((s, v) => s + v, 0) / scores.length, 1) : 0;
  let worst = rows[0];
  let best = rows[0];
  for (const r of rows) {
    if (Number(r["score"] ?? 0) < Number(worst["score"] ?? 0)) worst = r;
    if (Number(r["score"] ?? 0) > Number(best["score"] ?? 0)) best = r;
  }
  const failed = rows.filter((r) => Number(r["score"] ?? 0) < Number(minScore ?? 0));
  const metrics: Dict = {
    views: rows.length,
    views_failed: failed.length,
    view_score: mean,
    view_score_min: roundTo(Number(worst["score"] ?? 0), 1),
    view_score_max: roundTo(Number(best["score"] ?? 0), 1),
    view_iou: ious.length ? roundTo(Math.min(...ious), 4) : null,
    view_ssim: ssims.length ? roundTo(Math.min(...ssims), 4) : null,
  };
  const lines = [
    `多视图对照：${rows.length} 个视图 · 平均 ${mean.toFixed(1)}/100`
      + ` · 最差 ${String(worst["name"])} ${Number(worst["score"] ?? 0).toFixed(1)}`,
    `阈值 ${minScore}：${failed.length} 个视图未达标`,
  ];
  const sorted = [...rows].sort((x, y) => Number(x["score"] ?? 0) - Number(y["score"] ?? 0));
  for (const r of sorted) {
    lines.push(`  ${String(r["name"])}：${Number(r["score"] ?? 0).toFixed(1)} 分`
      + ` · IoU ${Number(r["iou"] ?? 0).toFixed(2)}`
      + ` · SSIM ${r["ssim"] === null || r["ssim"] === undefined ? "—" : Number(r["ssim"]).toFixed(2)}`
      + ` · 比例差 ${(Number(r["aspect_delta"] ?? 0) * 100).toFixed(0)}%`
      + (r === worst ? "  ← 最差" : ""));
  }
  if (failed.length) {
    lines.push(`先改最差视图：${String(worst["name"])}（与参考的差异最大）`);
  } else if (rows.length > 1) {
    lines.push("所有视图都达到阈值；仍建议看一眼最差视图有没有语义问题。");
  }
  if (skipped.length) lines.push("未能对照：" + skipped.slice(0, 4).join("；"));
  lines.push("（逐视图按主体包围盒归一化后比较，适合发现比例 / 朝向 / 穿插；"
    + "不判断好不好看）");
  lines.push("__GEOMETRY_METRICS__ " + JSON.stringify(metrics));
  lines.push("__GEOMETRY_VIEWS__ " + JSON.stringify(rows));
  return { ok: true, text: lines.join("\n"), metrics, views: rows, error: "" };
}
