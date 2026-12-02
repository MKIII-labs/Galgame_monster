/**
 * 素材管线：扫描 / 转换 / 图集 / 内联 / 校验（对齐 app/assets.py）。
 *
 * 目标是把「素材在沙箱外、格式杂、量大」这件事从模型手工写脚本，
 * 变成确定性工具：
 *
 * - scan：索引尺寸、格式、哈希、重复、缺失；
 * - convert：png/webp/jpeg 转换与缩放；
 * - atlas：简单货架打包，生成 JSON 映射，带 padding；
 * - inline：base64/data URI 内联，带体积预算；
 * - validate：按清单检查文件是否存在、尺寸是否变化、图集是否越界。
 *
 * 与 Python 版的差异：Pillow 换成 @napi-rs/canvas 解码 / 缩放 / 编码；
 * 音频元信息 WAV 直接解析头，FLAC / OGG / MP3 / M4A 交给本机 ffprobe
 * （没装 ffprobe 时明确降级为「只读 wav」，不静默返回空值）。
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync, mkdirSync, openSync, readdirSync, readFileSync,
  readSync, statSync, writeFileSync,
} from "node:fs";
import type { Dirent } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { createCanvas, loadImage } from "@napi-rs/canvas";

export type Dict = Record<string, unknown>;

export const IMG_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"]);
export const AUDIO_EXTS = new Set([".mp3", ".ogg", ".wav", ".flac", ".m4a"]);
export const MODEL_EXTS = new Set([".obj", ".gltf", ".glb", ".fbx", ".mtl"]);

export const SKIP_DIRS = new Set([".git", "node_modules", "__pycache__", ".venv", "venv", ".idea"]);

const MIME_MAP: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".webp": "image/webp", ".gif": "image/gif", ".bmp": "image/bmp",
  ".mp3": "audio/mpeg", ".ogg": "audio/ogg", ".wav": "audio/wav",
  ".flac": "audio/flac", ".m4a": "audio/mp4",
};

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** 与 Python 版一致的体积格式化。 */
export function human(n: unknown): string {
  let v = Number(n ?? 0);
  for (const unit of ["B", "KB", "MB", "GB"]) {
    if (v < 1024 || unit === "GB") {
      return unit === "B" ? `${v.toFixed(0)}${unit}` : `${v.toFixed(1)}${unit}`;
    }
    v /= 1024.0;
  }
  return `${v.toFixed(1)}GB`;
}

export function kindOf(ext: unknown): string {
  const e = String(ext ?? "").toLowerCase();
  if (IMG_EXTS.has(e)) return "image";
  if (AUDIO_EXTS.has(e)) return "audio";
  if (MODEL_EXTS.has(e)) return "model";
  return "other";
}

/** 文件指纹：大小 + 头尾 64KB，避免大素材全量读。 */
export function fileHash(path: string): string {
  try {
    const size = statSync(path).size;
    const h = createHash("sha1");
    h.update(String(size), "ascii");
    const fd = openSync(path, "r");
    try {
      const head = Buffer.alloc(65536);
      const n = readSync(fd, head, 0, head.length, 0);
      h.update(head.subarray(0, n));
      if (size > 131072) {
        const tail = Buffer.alloc(65536);
        const m = readSync(fd, tail, 0, tail.length, size - 65536);
        h.update(tail.subarray(0, m));
      }
    } finally {
      closeSync(fd);
    }
    return h.digest("hex").slice(0, 16);
  } catch {
    return "";
  }
}

/** 按文件头识别格式与色彩模式（近似 Pillow 的 im.format / im.mode）。 */
function sniffFormat(buf: Buffer): { format: string; mode: string } {
  if (buf.length >= 26 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    // PNG IHDR：bit depth @24，color type @25
    const colorType = buf[25];
    const mode = colorType === 6 ? "RGBA" : colorType === 4 ? "LA"
      : colorType === 3 ? "P" : colorType === 0 ? "L" : "RGB";
    return { format: "PNG", mode };
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { format: "JPEG", mode: "RGB" };
  }
  if (buf.length >= 6) {
    const head = buf.toString("ascii", 0, 6);
    if (head === "GIF87a" || head === "GIF89a") return { format: "GIF", mode: "P" };
  }
  if (buf.length >= 12 && buf.toString("ascii", 0, 4) === "RIFF"
    && buf.toString("ascii", 8, 12) === "WEBP") {
    return { format: "WEBP", mode: "RGBA" };
  }
  if (buf.length >= 2 && buf.toString("ascii", 0, 2) === "BM") {
    return { format: "BMP", mode: "RGB" };
  }
  return { format: "", mode: "" };
}

/** 图片尺寸 / 格式；读不了返回 {error}（对齐 _image_info）。 */
export async function imageInfo(path: string): Promise<Dict> {
  try {
    let raw = Buffer.alloc(0);
    const fd = openSync(path, "r");
    try {
      raw = Buffer.alloc(64);
      const n = readSync(fd, raw, 0, raw.length, 0);
      raw = raw.subarray(0, n);
    } finally {
      closeSync(fd);
    }
    const sniff = sniffFormat(raw);
    const img = await loadImage(path);
    return {
      w: Math.trunc(img.width),
      h: Math.trunc(img.height),
      mode: sniff.mode,
      format: sniff.format,
    };
  } catch (e) {
    return { error: String((e as Error).message).slice(0, 120) };
  }
}

/** 读 WAV（RIFF）头：channels / sample_rate / duration / codec。 */
function wavInfo(path: string): Dict {
  const size = statSync(path).size;
  const fd = openSync(path, "r");
  try {
    const head = Buffer.alloc(12);
    if (readSync(fd, head, 0, 12, 0) < 12) throw new Error("不是合法的 WAV");
    if (head.toString("ascii", 0, 4) !== "RIFF" || head.toString("ascii", 8, 12) !== "WAVE") {
      throw new Error("不是合法的 WAV");
    }
    let off = 12;
    let channels = 0;
    let sampleRate = 0;
    let bits = 16;
    let dataSize = 0;
    while (off + 8 <= size) {
      const hdr = Buffer.alloc(8);
      if (readSync(fd, hdr, 0, 8, off) < 8) break;
      const id = hdr.toString("ascii", 0, 4);
      const len = hdr.readUInt32LE(4);
      if (id === "fmt ") {
        const body = Buffer.alloc(Math.min(len, 16));
        readSync(fd, body, 0, body.length, off + 8);
        channels = body.readUInt16LE(2);
        sampleRate = body.readUInt32LE(4);
        if (body.length >= 16) bits = body.readUInt16LE(14);
      } else if (id === "data") {
        dataSize = len;
      }
      off += 8 + len + (len & 1);
      if (channels && dataSize) break;
    }
    if (!sampleRate || !channels) throw new Error("WAV 缺少 fmt / data 块");
    const bytesPerFrame = channels * Math.max(1, Math.trunc(bits / 8));
    const frames = Math.trunc(dataSize / bytesPerFrame);
    return {
      channels: Math.trunc(channels),
      sample_rate: Math.trunc(sampleRate),
      duration: Math.round((frames / sampleRate) * 1000) / 1000,
      codec: "pcm",
    };
  } finally {
    closeSync(fd);
  }
}

let ffprobeCache: string | null | undefined;

function canRunFfprobe(cmd: string): boolean {
  try {
    const r = spawnSync(cmd, ["-version"], {
      windowsHide: true, timeout: 10000, stdio: ["ignore", "ignore", "ignore"],
    });
    return !r.error && r.status === 0;
  } catch {
    return false;
  }
}

/** 找可用的 ffprobe：GAL_FFPROBE 优先；显式指定但不可用时不再回退 PATH。 */
export function resolveFfprobe(): string | null {
  const env = String(process.env.GAL_FFPROBE ?? "").trim();
  if (env) return canRunFfprobe(env) ? env : null;
  if (ffprobeCache !== undefined) return ffprobeCache;
  ffprobeCache = canRunFfprobe("ffprobe") ? "ffprobe" : null;
  return ffprobeCache;
}

/** ffprobe 参数（纯函数）：只取第一条音频流的采样率 / 声道 / 编码与容器时长。 */
export function ffprobeArgs(path: string): string[] {
  return [
    "-v", "error", "-select_streams", "a:0",
    "-show_entries", "stream=sample_rate,channels,codec_name:format=duration",
    "-of", "json", path,
  ];
}

/** 非 WAV 的音频元信息：有 ffprobe 就读取，没有就明确降级。 */
function probeAudio(path: string, ext: string): Dict {
  const label = ext.replace(/^\./, "").toUpperCase();
  const noTool = `未安装 ffprobe，无法读取 ${label} 元信息（未迁移：audio，已降级为只读 wav）`;
  const ffprobe = resolveFfprobe();
  if (!ffprobe) return { error: noTool };
  const r = spawnSync(ffprobe, ffprobeArgs(path), {
    encoding: "utf8", maxBuffer: 8 * 1024 * 1024, timeout: 20000, windowsHide: true,
  });
  if (r.error) {
    if ((r.error as NodeJS.ErrnoException).code === "ENOENT") return { error: noTool };
    return { error: `未迁移：audio（ffprobe 启动失败：${r.error.message.slice(0, 100)}）` };
  }
  if (r.status !== 0) {
    const msg = String(r.stderr ?? "").trim().split(/\r?\n/).filter(Boolean)[0] ?? "";
    return { error: `未迁移：audio（ffprobe 读取失败：${msg.slice(0, 100) || "未知错误"}）` };
  }
  let doc: Dict;
  try {
    const parsed = JSON.parse(String(r.stdout ?? "")) as unknown;
    doc = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Dict : {};
  } catch {
    return { error: "未迁移：audio（ffprobe 输出不是合法 JSON）" };
  }
  const streams = Array.isArray(doc["streams"]) ? doc["streams"] as Dict[] : [];
  const stream = streams[0] ?? {};
  const channels = Math.trunc(Number(stream["channels"]));
  const sampleRate = Math.trunc(Number(stream["sample_rate"]));
  if (!channels || !sampleRate) {
    return { error: `未迁移：audio（ffprobe 没有读到 ${label} 的音频流元信息）` };
  }
  const fmt = doc["format"] && typeof doc["format"] === "object" && !Array.isArray(doc["format"])
    ? doc["format"] as Dict : {};
  const duration = Number(fmt["duration"]);
  return {
    channels,
    sample_rate: sampleRate,
    duration: Number.isFinite(duration) ? Math.round(duration * 1000) / 1000 : 0,
    codec: String(stream["codec_name"] ?? label.toLowerCase()),
  };
}

/** 音频元信息：WAV 直接解析头，其余用 ffprobe；没有 ffprobe 时明确降级。 */
export function audioInfo(path: string): Dict {
  const ext = extname(path).toLowerCase();
  if (ext !== ".wav") return probeAudio(path, ext);
  try {
    return wavInfo(path);
  } catch (e) {
    return { error: String((e as Error).message).slice(0, 120) };
  }
}

/** 递归列出文件（跳过 SKIP_DIRS，对齐 os.walk 的 dirnames 过滤）。 */
function walkFiles(dir: string): string[] {
  const out: string[] = [];
  let entries: Dirent[] = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    const p = join(dir, ent.name);
    if (ent.isDirectory()) {
      if (SKIP_DIRS.has(ent.name)) continue;
      out.push(...walkFiles(p));
    } else if (ent.isFile()) {
      out.push(p);
    }
  }
  return out;
}

function displayRel(base: string, target: string): string {
  return (relative(base, target) || ".").replace(/\\/g, "/");
}

/** 扫描目录，返回 (给模型看的文本, 机器可读摘要)。 */
export async function scan(
  root: unknown, rel = ".", out = "",
): Promise<[string, Dict]> {
  const base = resolve(String(root ?? ""));
  const target = resolve(base, rel || ".");
  if (!(target === base || target.startsWith(base + (process.platform === "win32" ? "\\" : "/")))) {
    return [`❌ 路径越出沙箱：${rel}`, {}];
  }
  if (!isDir(target)) return [`❌ 不是目录：${rel || "."}`, {}];

  const images: Dict[] = [];
  const audio: Dict[] = [];
  const models: Dict[] = [];
  const others: Dict[] = [];
  let total = 0;
  for (const p of walkFiles(target)) {
    const fn = basename(p);
    let size = 0;
    try {
      size = statSync(p).size;
    } catch {
      continue;
    }
    total += size;
    const ext = extname(fn).toLowerCase();
    const item: Dict = {
      file: displayRel(base, p), bytes: size, ext, hash: fileHash(p),
    };
    const kind = kindOf(ext);
    if (kind === "image") {
      Object.assign(item, await imageInfo(p));
      images.push(item);
    } else if (kind === "audio") {
      Object.assign(item, audioInfo(p));
      audio.push(item);
    } else if (kind === "model") {
      models.push(item);
    } else {
      others.push(item);
    }
  }

  const seen: Record<string, string> = {};
  const dup: string[][] = [];
  for (const it of images) {
    const key = String(it["hash"] ?? "");
    if (!key) continue;
    if (key in seen) dup.push([seen[key]!, String(it["file"])]);
    else seen[key] = String(it["file"]);
  }

  const data: Dict = {
    root: displayRel(base, target),
    total_bytes: total,
    images,
    audio,
    models,
    other_count: others.length,
    duplicates: dup,
  };
  const lines: string[] = [
    `【素材扫描】${data["root"] || "."} · 合计 ${human(total)}`,
    `图片 ${images.length} · 音频 ${audio.length} · 模型 ${models.length} · 其它 ${others.length}`,
  ];
  const bad = images.filter((it) => it["error"]);
  if (bad.length) {
    lines.push(`无法读取的图片 ${bad.length} 个：${bad.slice(0, 8).map((x) => String(x["file"])).join("、")}`);
  }
  if (dup.length) {
    lines.push(`重复图片 ${dup.length} 组：${dup.slice(0, 6).map((pair) => pair.join(" = ")).join("；")}`);
  }
  if (images.length) {
    const sizes: Record<string, number> = {};
    for (const it of images) {
      const key = `${it["w"] ?? "?"}×${it["h"] ?? "?"}`;
      sizes[key] = (sizes[key] ?? 0) + 1;
    }
    const top = Object.entries(sizes).sort((a, b) => b[1] - a[1]).slice(0, 8);
    lines.push("图片尺寸分布：" + top.map(([k, v]) => `${k}×${v}`).join("、"));
  }
  if (audio.length) {
    const label = (it: Dict): string => {
      const bits: string[] = [];
      if (it["duration"]) bits.push(`${Number(it["duration"]).toFixed(2)}s`);
      if (it["sample_rate"]) bits.push(`${it["sample_rate"]}Hz`);
      if (it["channels"]) bits.push(`${it["channels"]}ch`);
      if (it["codec"]) bits.push(String(it["codec"]));
      return String(it["file"]) + (bits.length ? `（${bits.join(" · ")}）` : "");
    };
    lines.push("音频：" + audio.slice(0, 8).map(label).join("、"));
  }
  if (models.length) {
    lines.push("模型：" + models.slice(0, 8).map((x) => String(x["file"])).join("、"));
  }
  if (out) {
    try {
      const abs = resolve(out);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, JSON.stringify(data, null, 2), "utf8");
      lines.push(`清单已写入：${displayRel(base, abs)}`);
    } catch (e) {
      lines.push(`⚠️ 清单写入失败：${(e as Error).message}`);
    }
  }
  lines.push("__ASSET_METRICS__ " + JSON.stringify({
    images: images.length, audio: audio.length, models: models.length,
    duplicates: dup.length, total_bytes: total,
    unreadable: bad.length,
  }));
  return [lines.join("\n"), data];
}

/** 图片转换 / 缩放；返回给模型看的文本。 */
export async function convert(
  src: string, dst: string, fmt = "", width = 0, height = 0, quality = 85,
): Promise<string> {
  if (!isFile(src)) return `❌ 源文件不存在：${src}`;
  let f = (fmt || extname(dst).replace(/^\./, "") || "png").toLowerCase();
  if (f === "jpg") f = "jpeg";
  if (!["png", "jpeg", "webp"].includes(f)) {
    return `❌ 只支持 png / jpeg / webp（当前：${f}）`;
  }
  try {
    const img = await loadImage(src);
    let w = Math.trunc(Number(width) || 0);
    let h = Math.trunc(Number(height) || 0);
    if (w || h) {
      const nw = w || Math.max(1, Math.round(img.width * (h / img.height)));
      const nh = h || Math.max(1, Math.round(img.height * (w / img.width)));
      w = Math.max(1, nw);
      h = Math.max(1, nh);
    } else {
      w = img.width;
      h = img.height;
    }
    const canvas = createCanvas(w, h);
    const ctx = canvas.getContext("2d");
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(img, 0, 0, w, h);
    const q = Math.max(1, Math.min(100, Math.trunc(Number(quality) || 85)));
    let buf: Buffer;
    if (f === "png") buf = canvas.toBuffer("image/png");
    else if (f === "jpeg") buf = canvas.toBuffer("image/jpeg", q);
    else buf = canvas.toBuffer("image/webp", q);
    const abs = resolve(dst);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, buf);
    return `【素材转换】${basename(src)} → ${basename(dst)} · ${w}×${h} · ${human(buf.length)}`;
  } catch (e) {
    return `❌ 转换失败：${(e as Error).message}`;
  }
}

interface AtlasItem {
  path: string;
  name: string;
  img: Awaited<ReturnType<typeof loadImage>>;
  w: number;
  h: number;
  x: number;
  y: number;
}

/** 简单货架打包；返回 (文本, 映射 dict)。 */
export async function atlas(
  paths: string[], out: string, mapOut = "", maxSize = 2048, padding = 2,
): Promise<[string, Dict]> {
  const items: AtlasItem[] = [];
  for (const p of paths ?? []) {
    if (!isFile(p)) return [`❌ 图片不存在：${p}`, {}];
    try {
      const img = await loadImage(p);
      items.push({
        path: p, name: basename(p), img,
        w: img.width, h: img.height, x: 0, y: 0,
      });
    } catch (e) {
      return [`❌ 无法读取图片 ${p}：${(e as Error).message}`, {}];
    }
  }
  if (!items.length) return ["❌ 至少给一张图片", {}];
  items.sort((a, b) => (b.h - a.h) || (b.w - a.w));
  const size = Math.max(64, Math.trunc(Number(maxSize) || 2048));
  const pad = Math.max(0, Math.trunc(Number(padding) || 0));
  let x = 0;
  let y = 0;
  let shelfH = 0;
  for (const it of items) {
    if (it.w + pad * 2 > size) {
      return [`❌ ${it.name} 宽度 ${it.w} 超过图集上限 ${size}`, {}];
    }
    if (x + it.w + pad * 2 > size) {
      x = 0;
      y += shelfH;
      shelfH = 0;
    }
    if (y + it.h + pad * 2 > size) {
      return [`❌ 图集 ${size}×${size} 放不下（最后卡在 ${it.name}）；请增大 max_size 或减少图片`, {}];
    }
    it.x = x + pad;
    it.y = y + pad;
    x += it.w + pad * 2;
    shelfH = Math.max(shelfH, it.h + pad * 2);
  }
  const canvas = createCanvas(size, size);
  const ctx = canvas.getContext("2d");
  for (const it of items) ctx.drawImage(it.img, it.x, it.y);
  try {
    const abs = resolve(out);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, canvas.toBuffer("image/png"));
  } catch (e) {
    return [`❌ 图集写入失败：${(e as Error).message}`, {}];
  }
  const frames: Record<string, Dict> = {};
  for (const it of items) {
    const base = it.name.replace(/\.[^.]+$/, "");
    let key = base;
    let n = 2;
    while (key in frames) {
      key = `${base}_${n}`;
      n += 1;
    }
    frames[key] = { x: it.x, y: it.y, w: it.w, h: it.h };
  }
  const data: Dict = {
    image: basename(out), size, padding: pad, frames,
  };
  if (mapOut) {
    try {
      const abs = resolve(mapOut);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, JSON.stringify(data, null, 2), "utf8");
    } catch (e) {
      return [`⚠️ 图集已生成，但映射写入失败：${(e as Error).message}`, data];
    }
  }
  const used = items.reduce((sum, it) => sum + (it.w + pad * 2) * (it.h + pad * 2), 0);
  const pct = (100.0 * used) / (size * size);
  const text = `【图集】${basename(out)} · ${size}×${size} · ${items.length} 帧 · 占用 ${pct.toFixed(0)}%`
    + (mapOut ? ` · 映射 ${basename(mapOut)}` : "");
  return [text, data];
}

/** 扩展名 → MIME（对齐 _mime）。 */
export function mimeOf(ext: unknown): string {
  return MIME_MAP[String(ext ?? "").toLowerCase()] ?? "application/octet-stream";
}

/** 把素材转成 data URI；out 以 .js 结尾时写成 window.__ASSETS__。 */
export function inline(
  paths: string[], out: string, maxKb = 0, baseDir = "",
): string {
  const payload: Record<string, string> = {};
  let total = 0;
  for (const p of paths ?? []) {
    if (!isFile(p)) return `❌ 文件不存在：${p}`;
    let raw: Buffer;
    try {
      raw = readFileSync(p);
    } catch (e) {
      return `❌ 读取失败 ${p}：${(e as Error).message}`;
    }
    total += raw.length;
    let name: string;
    if (baseDir) {
      const rel = relative(resolve(baseDir), resolve(p));
      name = (isAbsolute(rel) ? basename(p) : rel).replace(/\\/g, "/");
    } else {
      name = basename(p);
    }
    payload[name] = `data:${mimeOf(extname(p))};base64,${raw.toString("base64")}`;
  }
  const limit = Math.trunc(Number(maxKb) || 0) * 1024;
  if (limit && total > limit) {
    return `❌ 内联体积 ${human(total)} 超过预算 ${human(limit)}；请改用复制文件或压缩后再内联`;
  }
  try {
    const abs = resolve(out);
    mkdirSync(dirname(abs), { recursive: true });
    const body = String(out).toLowerCase().endsWith(".js")
      ? "window.__ASSETS__ = " + JSON.stringify(payload) + ";\n"
      : JSON.stringify(payload, null, 2);
    writeFileSync(abs, body, "utf8");
    return `【内联】${Object.keys(payload).length} 个素材 · 原始 ${human(total)} · 输出 ${human(statSync(abs).size)}`;
  } catch (e) {
    return `❌ 写入失败：${(e as Error).message}`;
  }
}

function intOf(v: unknown): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

/** 按清单检查素材；返回 (文本, 指标)。 */
export async function validate(
  manifestPath: string, baseDir = "",
): Promise<[string, Dict]> {
  if (!isFile(manifestPath)) return [`❌ 清单不存在：${manifestPath}`, {}];
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (e) {
    return [`❌ 清单不是合法 JSON：${(e as Error).message}`, {}];
  }
  const doc = data && typeof data === "object" && !Array.isArray(data) ? data as Dict : {};
  const root = baseDir || dirname(resolve(manifestPath));
  const images = doc["images"];
  const framesVal = doc["frames"];
  // 也接受 asset_atlas 直接产出的映射（{image,size,frames}）
  if (!Array.isArray(images) && framesVal && typeof framesVal === "object"
    && !Array.isArray(framesVal) && Object.keys(framesVal).length) {
    const ap = String(doc["image"] ?? "");
    const p = ap ? resolve(join(root, ap)) : "";
    const issues: string[] = [];
    if (!ap || !isFile(p)) issues.push(`图集文件不存在：${ap || "（空）"}`);
    const size = intOf(doc["size"]);
    const frames = framesVal as Record<string, unknown>;
    for (const [name, fr] of Object.entries(frames)) {
      if (!fr || typeof fr !== "object" || Array.isArray(fr)) continue;
      const f = fr as Dict;
      if (intOf(f["x"]) + intOf(f["w"]) > size || intOf(f["y"]) + intOf(f["h"]) > size) {
        issues.push(`帧越界：${name}`);
      }
    }
    const metrics = {
      images: Object.keys(frames).length,
      missing: issues.length ? 1 : 0,
      changed: 0, unreadable: 0,
    };
    const lines = [
      `【素材校验】${basename(manifestPath)} · 图集帧 ${metrics.images}`,
      `图集文件：${ap || "（空）"}`,
    ];
    if (issues.length) lines.push("问题：" + issues.slice(0, 12).join("；"));
    else lines.push("图集与帧映射正常");
    lines.push("__ASSET_METRICS__ " + JSON.stringify({
      images: metrics.images, missing: metrics.missing,
      unreadable: 0, duplicates: 0,
    }));
    return [lines.join("\n"), metrics];
  }
  if (!Array.isArray(images)) return ["❌ 清单缺少 images 数组", {}];

  const missing: string[] = [];
  const changed: string[] = [];
  const bad: string[] = [];
  for (const it of images) {
    if (!it || typeof it !== "object" || Array.isArray(it)) continue;
    const item = it as Dict;
    const rel = String(item["file"] ?? "").replace(/\\/g, "/");
    if (!rel) continue;
    const p = resolve(join(root, rel));
    if (!isFile(p)) {
      missing.push(rel);
      continue;
    }
    try {
      const img = await loadImage(p);
      if (item["w"] && intOf(item["w"]) !== img.width) {
        changed.push(`${rel} 宽 ${item["w"]}→${img.width}`);
      }
      if (item["h"] && intOf(item["h"]) !== img.height) {
        changed.push(`${rel} 高 ${item["h"]}→${img.height}`);
      }
    } catch (e) {
      bad.push(`${rel}：${String((e as Error).message).slice(0, 80)}`);
    }
  }
  const atlasData = doc["atlas"];
  if (atlasData && typeof atlasData === "object" && !Array.isArray(atlasData)) {
    const ap = String((atlasData as Dict)["image"] ?? "");
    if (ap && !isFile(resolve(join(root, ap)))) missing.push(ap);
  }
  const metrics = {
    images: images.length, missing: missing.length,
    changed: changed.length, unreadable: bad.length,
  };
  const lines = [
    `【素材校验】${basename(manifestPath)} · 图片 ${images.length}`,
    `缺失 ${metrics.missing} · 尺寸变化 ${metrics.changed} · 无法读取 ${metrics.unreadable}`,
  ];
  if (missing.length) lines.push("缺失：" + missing.slice(0, 12).join("、"));
  if (changed.length) lines.push("尺寸变化：" + changed.slice(0, 12).join("；"));
  if (bad.length) lines.push("无法读取：" + bad.slice(0, 12).join("；"));
  lines.push("__ASSET_METRICS__ " + JSON.stringify(metrics));
  return [lines.join("\n"), metrics];
}
