/**
 * 媒体 / 素材类工具入口（对齐 app/agent/tools_media.py）。
 *
 * 复用已迁移的模块：webprobe（渲染自检）、visualQa（视觉 QA / 多视图 / 场景断言）、
 * imagecmp（对照 / 分析）、assets（扫描 / 转换 / 图集 / 内联 / 校验）、
 * archify（可验证图 HTML）、mesh（3D 模型体检）。
 *
 * 音频：audio_probe / audio_compare 复用 domain/audio.ts（WAV；其它格式由 audio.ts 明确报未迁移）。
 */
import { randomBytes } from "node:crypto";
import {
  mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, extname, join } from "node:path";
import { createCanvas, loadImage } from "@napi-rs/canvas";

import { cleanSandbox } from "../agent.ts";
import * as archifyLib from "../archify.ts";
import * as assets from "../assets.ts";
import * as audio from "../audio.ts";
import { loadConfig } from "../config.ts";
import * as imagecmp from "../imagecmp.ts";
import * as mesh from "../mesh.ts";
import * as visualQa from "../visualQa.ts";
import { recognizeWith } from "../vision.ts";
import * as webprobe from "../webprobe.ts";
import * as shots from "../computer/shots.ts";
import { relPath, resolvePath, walk } from "./sandbox.ts";
import type { UndoOp } from "./undoStore.ts";
import { snap } from "./writeTools.ts";
import { isDict, isFile } from "@gm/shared/util";

type Dict = Record<string, unknown>;

interface MediaResult {
  text: string;
  undo: UndoOp[] | null;
}

// 工具结果里的本机绝对图片路径（visual_check / render_views 返回 data/visual 下的绝对路径）
const ABS_SHOT_RE = /[A-Za-z]:[\\/][^\s()（）"'`]+?\.(?:png|jpe?g|webp|bmp)/gi;

const IMG_EXTS = [".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"];
const IMG_MIME: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".webp": "image/webp", ".gif": "image/gif", ".bmp": "image/bmp",
};
const IMG_MAX_BYTES = 12 * 1024 * 1024;
const SEE_MAX_IMAGES = 4; // see_image 一次最多看几张
const SEE_MAX_TOTAL = 24 * 1024 * 1024; // 多图合计上限
const BLANK_STD_MIN = 2.0;
const BLANK_RANGE_MIN = 8.0;
const BLANK_SCAN_MAX = 3000;
const SHOTS_KEEP = 100;

function intOr(v: unknown, fallback = 0): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function strOf(v: unknown): string {
  return String(v ?? "").trim();
}

function truthy(v: unknown): boolean {
  return ["1", "true", "yes", "on"].includes(strOf(v).toLowerCase());
}

/** 截图落盘到沙箱 .gm/screenshots/，返回相对路径（对齐 computer_shots.save_png）。 */
export function savePng(b64: string, sandbox: unknown, prefix = "shot"): string {
  const root = cleanSandbox(sandbox);
  if (!b64 || !root) return "";
  try {
    const dir = join(root, ".gm", "screenshots");
    mkdirSync(dir, { recursive: true });
    const d = new Date();
    const p2 = (n: number): string => String(n).padStart(2, "0");
    const stamp = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}`
      + `_${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`;
    const name = `${prefix}_${stamp}_${randomBytes(3).toString("hex")}.png`;
    writeFileSync(join(dir, name), Buffer.from(b64, "base64"));
    const files = readdirSync(dir)
      .filter((n) => n.toLowerCase().endsWith(".png"))
      .map((n) => {
        try {
          return { n, m: statSync(join(dir, n)).mtimeMs };
        } catch {
          return { n, m: 0 };
        }
      })
      .sort((a, b) => b.m - a.m);
    for (const old of files.slice(SHOTS_KEEP)) {
      try {
        unlinkSync(join(dir, old.n));
      } catch {
        /* 单个清理失败不影响保存 */
      }
    }
    return ".gm/screenshots/" + name;
  } catch {
    return "";
  }
}

/** 把工具结果里的截图复制到沙箱 .gm/screenshots/ 并改写成相对路径。 */
export function mirrorShots(text: string, root: unknown): string {
  if (!text || !root) return text;
  const rels: string[] = [];
  const seen = new Map<string, string>();
  const out = text.replace(ABS_SHOT_RE, (p) => {
    if (seen.has(p)) return seen.get(p)!;
    let data: Buffer;
    try {
      data = readFileSync(p);
    } catch {
      return p;
    }
    const rel = savePng(data.toString("base64"), root, "qa");
    if (!rel) return p;
    seen.set(p, rel);
    rels.push(rel);
    return rel;
  });
  if (rels.length && !/^截图：/m.test(out)) return out + "\n\n截图：" + rels[0];
  return out;
}

/** 在无头浏览器里真的打开沙箱内的 HTML，回传可判定的渲染问题。 */
export async function tRenderCheck(
  root: unknown, args: unknown, _allowOutside = false,
): Promise<MediaResult> {
  const a = isDict(args) ? args : {};
  let p: string;
  try {
    p = resolvePath(root, a["path"]);
  } catch (e) {
    return { text: "❌ " + (e as Error).message, undo: null };
  }
  // 默认截图：HTML / UI 自检的核心是「真的看到画面」，不再默认关掉。
  const shot = a["screenshot"] === undefined ? true : truthy(a["screenshot"]);
  const text = await webprobe.check(p, a["viewport"] ?? null, shot, 90,
    shot ? (b64) => shots.savePng(b64, root, "render") : undefined);
  return { text, undo: null };
}

/** 视觉 QA：错误 + WebGL 指标 + 帧率 + 截图 + 基线对比。 */
export async function tVisualCheck(
  root: unknown, args: unknown, caps: Dict | null = null,
): Promise<MediaResult> {
  const a = isDict(args) ? args : {};
  let p: string;
  try {
    p = resolvePath(root, a["path"]);
  } catch (e) {
    return { text: "❌ " + (e as Error).message, undo: null };
  }
  const sid = String((caps ?? {})["sid"] ?? "");
  const vps = Array.isArray(a["viewports"]) ? a["viewports"] as unknown[] : null;
  const screenshots = a["screenshot"] === undefined ? true : Boolean(a["screenshot"]);
  let text = await visualQa.check(
    p,
    strOf(a["viewport"]),
    sid,
    screenshots,
    Boolean(a["describe"] ?? false),
    strOf(a["baseline"]),
    Boolean(a["save_baseline"] ?? false),
    90,
    vps,
  );
  if (!screenshots) {
    text += "\n\n⚠️ 本次 screenshot=false：没有截图，视觉问题无法被看到；"
      + "HTML / UI 设计交付必须用 screenshot=true（默认）复测。";
  }
  return { text: mirrorShots(text, root), undo: null };
}

/** 多视图截图：页面按 ?view= 设置相机。 */
export async function tRenderViews(
  root: unknown, args: unknown, caps: Dict | null = null,
): Promise<MediaResult> {
  const a = isDict(args) ? args : {};
  let p: string;
  try {
    p = resolvePath(root, a["path"]);
  } catch (e) {
    return { text: "❌ " + (e as Error).message, undo: null };
  }
  const text = await visualQa.renderViews(
    p,
    a["views"] ?? null,
    strOf(a["viewport"]),
    String((caps ?? {})["sid"] ?? ""),
    intOr(a["timeout"], 90) || 90,
  );
  return { text: mirrorShots(text, root), undo: null };
}

/** 多视图几何对照：参考图与产物图按视角配对。 */
export async function tGeometryCompare(
  root: unknown, args: unknown, allowOutside = false,
): Promise<MediaResult> {
  const a = isDict(args) ? args : {};
  let refs = a["reference"] ?? a["refs"] ?? [];
  let cands = a["candidate"] ?? a["candidates"] ?? [];
  if (!Array.isArray(refs)) refs = [refs];
  if (!Array.isArray(cands)) cands = [cands];
  const refList = refs as unknown[];
  const candList = cands as unknown[];
  if (!refList.length || !candList.length) {
    return { text: "❌ geometry_compare 需要 reference 与 candidate 两个数组。", undo: null };
  }
  if (refList.length !== candList.length) {
    return {
      text: `❌ reference（${refList.length}）与 candidate（${candList.length}）数量不一致：按视角一一配对。`,
      undo: null,
    };
  }
  const names = Array.isArray(a["names"]) ? a["names"] as unknown[] : [];
  const pairs: Array<[string, string, string]> = [];
  try {
    for (let i = 0; i < refList.length; i += 1) {
      const rp = resolvePath(root, strOf(refList[i]), allowOutside, true);
      const cp = resolvePath(root, strOf(candList[i]), allowOutside, true);
      const nm = i < names.length ? String(names[i]) : `view${i + 1}`;
      pairs.push([nm, rp, cp]);
    }
  } catch (e) {
    return { text: "❌ " + (e as Error).message, undo: null };
  }
  try {
    const res = await imagecmp.compareViews(
      pairs,
      a["region"] ?? null,
      intOr(a["max_side"], imagecmp.MAX_SIDE) || imagecmp.MAX_SIDE,
      Number(a["min_score"] ?? 0) || 70,
    );
    return { text: res.text || "❌ 多视图对照失败", undo: null };
  } catch (e) {
    return { text: `❌ 对照参数不合法：${(e as Error).message}`, undo: null };
  }
}

/** 场景断言：读页面暴露的 __VQA_SCENE_INFO__。 */
export async function tSceneAssert(
  root: unknown, args: unknown, caps: Dict | null = null,
): Promise<MediaResult> {
  const a = isDict(args) ? args : {};
  let p: string;
  try {
    p = resolvePath(root, a["path"]);
  } catch (e) {
    return { text: "❌ " + (e as Error).message, undo: null };
  }
  const text = await visualQa.sceneAssert(
    p,
    a["assertions"] ?? [],
    strOf(a["viewport"]),
    String((caps ?? {})["sid"] ?? ""),
    intOr(a["timeout"], 90) || 90,
  );
  return { text, undo: null };
}

/** Archify：schema / doctor / finalize（原版 CLI，vendor 在 vendor/archify）。 */
export async function tArchify(
  root: unknown, args: unknown, caps: Dict | null = null,
): Promise<MediaResult> {
  const a = isDict(args) ? args : {};
  const sid = String((caps ?? {})["sid"] ?? "");
  let sandbox = String(root ?? "");
  if (!cleanSandbox(sandbox)) sandbox = archifyLib.workspaceRoot(sid);
  const act = strOf(a["action"] || "finalize").toLowerCase();
  if (act === "doctor") return { text: await archifyLib.doctor(), undo: null };
  if (act === "schema") {
    let ex = a["example"] === undefined ? true : a["example"];
    if (typeof ex === "string") ex = !["false", "0", "no", "off"].includes(ex.trim().toLowerCase());
    return { text: archifyLib.schemaText(a["type"], Boolean(ex)), undo: null };
  }
  if (act !== "finalize") {
    return { text: "❌ archify 的 action 只能是 finalize / schema / doctor。", undo: null };
  }
  const kind = strOf(a["type"]).toLowerCase();
  if (!(archifyLib.DIAGRAM_TYPES as readonly string[]).includes(kind)) {
    return {
      text: `❌ archify 需要 type（${archifyLib.DIAGRAM_TYPES.join("、")}）`,
      undo: null,
    };
  }
  let cand = "";
  try {
    if (a["candidate_path"]) {
      cand = resolvePath(sandbox, a["candidate_path"], false, true);
    } else if (a["candidate"]) {
      const raw = String(a["candidate"] ?? "");
      if (raw.length > 4 * 1024 * 1024) {
        return {
          text: "❌ 内联候选超过 4 MB；请先 write_file 再传 candidate_path。",
          undo: null,
        };
      }
      cand = archifyLib.prepareInline(kind, raw, sandbox);
    } else {
      return {
        text: "❌ 需要 candidate（内联内容）或 candidate_path（沙箱内候选文件）。"
          + "大候选请先 write_file 再传 candidate_path。",
        undo: null,
      };
    }
  } catch (e) {
    return { text: "❌ " + (e as Error).message, undo: null };
  }
  const out = strOf(a["output"]);
  let output: string;
  let repo = "";
  try {
    output = out ? resolvePath(sandbox, out) : archifyLib.defaultOutput(kind, sandbox);
    const parent = dirname(output);
    if (parent) mkdirSync(parent, { recursive: true });
    if (a["repo_root"]) repo = resolvePath(sandbox, a["repo_root"]);
  } catch (e) {
    return { text: "❌ " + (e as Error).message, undo: null };
  }
  const [text0, rep] = await archifyLib.finalize(
    kind, cand, output, sandbox,
    strOf(a["quality"] || "showcase"),
    repo,
    intOr(a["timeout"], 0),
  );
  let text = text0;
  if (rep["ok"]) {
    // 给前端一个可直接内嵌的地址（对话里渲染成 iframe 图卡）；
    // 行首标记会被聊天层摘掉，不进入模型可见/落库的正文。
    const rel = relPath(sandbox, output);
    const artifact = isDict(rep["artifact"]) ? rep["artifact"] : {};
    text += "\n__ARCHIFY_ARTIFACT__ " + JSON.stringify({
      type: kind,
      path: rel,
      url: archifyLib.viewUrl(sid, rel),
      bytes: intOr(artifact["bytes"], 0),
    });
  }
  return { text, undo: null };
}

/** 素材扫描：索引尺寸 / 格式 / 哈希 / 重复。 */
export async function tAssetScan(
  root: unknown, args: unknown, _allowOutside = false,
): Promise<MediaResult> {
  const a = isDict(args) ? args : {};
  const rel = strOf(a["path"] || ".");
  let out = "";
  try {
    resolvePath(root, rel); // 校验沙箱边界
    if (a["out"]) out = resolvePath(root, a["out"]);
  } catch (e) {
    return { text: "❌ " + (e as Error).message, undo: null };
  }
  const [text] = await assets.scan(String(root ?? ""), rel, out);
  return { text, undo: null };
}

/** 图片转换 / 缩放。 */
export async function tAssetConvert(root: unknown, args: unknown): Promise<MediaResult> {
  const a = isDict(args) ? args : {};
  let src: string;
  let dst: string;
  try {
    src = resolvePath(root, a["from"] ?? a["src"] ?? "");
    dst = resolvePath(root, a["to"] ?? a["dst"] ?? "");
  } catch (e) {
    return { text: "❌ " + (e as Error).message, undo: null };
  }
  const undo = [snap(dst)];
  const text = await assets.convert(
    src, dst, strOf(a["format"]), intOr(a["width"]), intOr(a["height"]), intOr(a["quality"], 85) || 85,
  );
  return { text, undo };
}

/** 图集打包（货架布局 + JSON 映射）。 */
export async function tAssetAtlas(root: unknown, args: unknown): Promise<MediaResult> {
  const a = isDict(args) ? args : {};
  const raw = a["images"] ?? a["paths"] ?? [];
  const list = Array.isArray(raw) ? raw : [raw];
  let paths: string[] = [];
  let out: string;
  let mapOut = "";
  try {
    paths = list.map((x) => strOf(x)).filter(Boolean).map((x) => resolvePath(root, x));
    out = resolvePath(root, a["out"] || "atlas.png");
    if (a["map"]) mapOut = resolvePath(root, a["map"]);
  } catch (e) {
    return { text: "❌ " + (e as Error).message, undo: null };
  }
  const undo = [snap(out)];
  if (mapOut) undo.push(snap(mapOut));
  const [text] = await assets.atlas(
    paths, out, mapOut,
    intOr(a["max_size"], 2048) || 2048,
    intOr(a["padding"], 2) || 2,
  );
  return { text, undo };
}

/** data URI 内联（可写成 window.__ASSETS__）。 */
export function tAssetInline(root: unknown, args: unknown): MediaResult {
  const a = isDict(args) ? args : {};
  const raw = a["images"] ?? a["paths"] ?? [];
  const list = Array.isArray(raw) ? raw : [raw];
  let paths: string[] = [];
  let out: string;
  try {
    paths = list.map((x) => strOf(x)).filter(Boolean).map((x) => resolvePath(root, x));
    out = resolvePath(root, a["out"] || "assets.js");
  } catch (e) {
    return { text: "❌ " + (e as Error).message, undo: null };
  }
  const undo = [snap(out)];
  const text = assets.inline(paths, out, intOr(a["max_kb"]), String(root ?? ""));
  return { text, undo };
}

/** 按清单校验素材是否存在、尺寸是否变化。 */
export async function tAssetValidate(root: unknown, args: unknown): Promise<MediaResult> {
  const a = isDict(args) ? args : {};
  let manifest: string;
  try {
    manifest = resolvePath(root, a["manifest"] || "assets.json");
  } catch (e) {
    return { text: "❌ " + (e as Error).message, undo: null };
  }
  const [text] = await assets.validate(manifest, String(root ?? ""));
  return { text, undo: null };
}

/** 3D 模型体检：只读解析，不渲染、不改文件。 */
export function tMeshInspect(root: unknown, args: unknown): MediaResult {
  const a = isDict(args) ? args : {};
  let p: string;
  try {
    p = resolvePath(root, a["path"] || "");
  } catch (e) {
    return { text: "❌ " + (e as Error).message, undo: null };
  }
  const [text] = mesh.inspect(p, strOf(a["units"]));
  return { text, undo: null };
}

/** 音频体检：只读、不联网；返回确定性测量（见 domain/audio.ts）。 */
export function tAudioProbe(root: unknown, args: unknown, _allowOutside = false): MediaResult {
  const a = args && typeof args === "object" && !Array.isArray(args) ? args as Record<string, unknown> : {};
  let p: string;
  try {
    p = resolvePath(root, a["path"]);
  } catch (e) {
    return { text: "❌ " + (e as Error).message, undo: null };
  }
  return { text: audio.probe(p), undo: null };
}

/** 音频 A/B 对比：先抵消整体响度差，再比结构与包络形状。 */
export function tAudioCompare(root: unknown, args: unknown, _allowOutside = false): MediaResult {
  const a = args && typeof args === "object" && !Array.isArray(args) ? args as Record<string, unknown> : {};
  let pa: string;
  let pb: string;
  try {
    pa = resolvePath(root, a["a"]);
    pb = resolvePath(root, a["b"]);
  } catch (e) {
    return { text: "❌ " + (e as Error).message, undo: null };
  }
  return { text: audio.compare(pa, pb), undo: null };
}

/** 读图并压到最长边 maxSide，转 JPEG 后 base64（附图用，控制 token）。 */
async function b64ForVision(
  path: string, maxSide = 1024,
): Promise<[string, string]> {
  try {
    const img = await loadImage(path);
    let w = img.width;
    let h = img.height;
    if (maxSide && Math.max(w, h) > maxSide) {
      const scale = maxSide / Math.max(w, h);
      w = Math.max(1, Math.trunc(w * scale));
      h = Math.max(1, Math.trunc(h * scale));
    }
    const canvas = createCanvas(w, h);
    const ctx = canvas.getContext("2d");
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(img, 0, 0, w, h);
    return ["image/jpeg", canvas.toBuffer("image/jpeg", 85).toString("base64")];
  } catch {
    const ext = extname(path).toLowerCase();
    return [IMG_MIME[ext] ?? "image/png", readFileSync(path).toString("base64")];
  }
}

export interface VisionImage {
  path: string;
  mime: string;
  b64: string;
}

/** 把 see_image 的参数读成 [{path, mime, b64}]；返回 [imgs, 错误文本]。 */
export async function readVisionImages(
  root: unknown, args: unknown, allowOutside = false, maxSide = 0,
): Promise<[VisionImage[], string]> {
  const a = isDict(args) ? args : {};
  const raw = a["paths"];
  const paths = (Array.isArray(raw) ? raw : [])
    .map((x) => strOf(x)).filter(Boolean);
  const single = strOf(a["path"]);
  if (single) paths.unshift(single);
  const uniq: string[] = [];
  for (const x of paths) if (!uniq.includes(x)) uniq.push(x);
  if (!uniq.length) return [[], "❌ 需要 path 或 paths（沙箱内图片路径）"];
  if (uniq.length > SEE_MAX_IMAGES) {
    return [[], `❌ 一次最多看 ${SEE_MAX_IMAGES} 张图，请分批`];
  }
  const imgs: VisionImage[] = [];
  let total = 0;
  for (const rel of uniq) {
    let p: string;
    try {
      p = resolvePath(root, rel, allowOutside, true);
    } catch (e) {
      return [[], "❌ " + (e as Error).message];
    }
    if (!isFile(p)) return [[], `❌ 文件不存在：${relPath(root, p)}`];
    const ext = extname(p).toLowerCase();
    if (!IMG_EXTS.includes(ext)) {
      return [[], `❌ 只支持图片（${IMG_EXTS.join(" / ")}）：${relPath(root, p)}`];
    }
    const size = statSync(p).size;
    if (size > IMG_MAX_BYTES) {
      return [[], `❌ 图片太大（${relPath(root, p)}，${(size / 1048576.0).toFixed(1)} MB，`
        + `单张上限 ${IMG_MAX_BYTES >> 20} MB），可先压缩再让我看`];
    }
    total += size;
    if (total > SEE_MAX_TOTAL) {
      return [[], `❌ 多图合计超过 ${SEE_MAX_TOTAL >> 20} MB，请减少张数或先压缩`];
    }
    if (maxSide) {
      const [mime, b64] = await b64ForVision(p, maxSide);
      imgs.push({ path: relPath(root, p), mime, b64 });
    } else {
      imgs.push({
        path: relPath(root, p),
        mime: IMG_MIME[ext] ?? "image/png",
        b64: readFileSync(p).toString("base64"),
      });
    }
  }
  return [imgs, ""];
}

/** 原生视觉附图：读图并缩到 1024，供 chat 循环附到本轮上下文。 */
export async function visionAttachments(
  root: unknown, args: unknown, allowOutside = false,
): Promise<[VisionImage[], string]> {
  return readVisionImages(root, args, allowOutside, 1024);
}

/** 让模型真的看一眼沙箱里的图片（走视觉通道，返回文字描述）。 */
export async function tSeeImage(
  root: unknown, args: unknown, allowOutside = false,
): Promise<MediaResult> {
  const [imgs, err] = await readVisionImages(root, args, allowOutside);
  if (err) return { text: err, undo: null };
  const a = isDict(args) ? args : {};
  const q = strOf(a["question"]);
  const first = imgs[0]!;
  const nativeVision = (() => {
    try {
      return loadConfig()["agent_native_vision"] !== false;
    } catch {
      return true;
    }
  })();
  let out = nativeVision
    ? await recognizeWith("chat", first.mime, first.b64, q)
    : await recognizeWith("vision", first.mime, first.b64, q);
  let fallback = false;
  if (nativeVision && (out.startsWith("❌") || out.startsWith("⚠️"))) {
    out = await recognizeWith("vision", first.mime, first.b64, q);
    fallback = true;
  }
  if (fallback && !out.startsWith("❌") && !out.startsWith("⚠️")) {
    out += "\n\n（识图通道：主聊天模型未接受图片，已回落到视觉 API）";
  }
  if (imgs.length > 1) {
    out += `\n\n（TS 版视觉通道一次只发送第一张；其余 ${imgs.length - 1} 张未发送）`;
  }
  return { text: out, undo: null };
}

/** 对比参考图与产物图的客观差异（纯像素 / 形状统计，领域无关）。 */
export async function tImageCompare(
  root: unknown, args: unknown, allowOutside = false,
): Promise<MediaResult> {
  const a = isDict(args) ? args : {};
  const rawRef = strOf(a["reference"] ?? a["ref"]);
  const rawCand = strOf(a["candidate"] ?? a["cand"]);
  if (!rawRef || !rawCand) {
    return { text: "❌ 需要 reference 与 candidate（沙箱内图片路径）", undo: null };
  }
  let ref: string;
  let cand: string;
  try {
    ref = resolvePath(root, rawRef, allowOutside, true);
    cand = resolvePath(root, rawCand, allowOutside, true);
  } catch (e) {
    return { text: "❌ " + (e as Error).message, undo: null };
  }
  for (const p of [ref, cand]) {
    if (!isFile(p)) return { text: `❌ 文件不存在：${relPath(root, p)}`, undo: null };
    if (!IMG_EXTS.includes(extname(p).toLowerCase())) {
      return {
        text: `❌ 只支持图片（${IMG_EXTS.join(" / ")}）：${relPath(root, p)}`,
        undo: null,
      };
    }
  }
  try {
    const res = await imagecmp.compare(
      ref, cand, a["region"] ?? null,
      intOr(a["max_side"], imagecmp.MAX_SIDE) || imagecmp.MAX_SIDE,
    );
    return { text: res.text || "❌ 图像对照失败", undo: null };
  } catch (e) {
    return { text: `❌ 图像对照失败：${(e as Error).message}`, undo: null };
  }
}

/** 测量单张图的背景 / 面板 / 比例（纯图像统计，领域无关）。 */
export async function tImageAnalyze(
  root: unknown, args: unknown, allowOutside = false,
): Promise<MediaResult> {
  const a = isDict(args) ? args : {};
  const raw = strOf(a["path"]);
  if (!raw) return { text: "❌ 需要 path（沙箱内图片路径）", undo: null };
  let p: string;
  try {
    p = resolvePath(root, raw, allowOutside, true);
  } catch (e) {
    return { text: "❌ " + (e as Error).message, undo: null };
  }
  if (!isFile(p)) return { text: `❌ 文件不存在：${relPath(root, p)}`, undo: null };
  if (!IMG_EXTS.includes(extname(p).toLowerCase())) {
    return { text: `❌ 只支持图片（${IMG_EXTS.join(" / ")}）：${relPath(root, p)}`, undo: null };
  }
  try {
    const res = await imagecmp.analyze(
      p, a["region"] ?? null, a["panels"] ?? "auto",
      intOr(a["max_side"], imagecmp.MAX_SIDE) || imagecmp.MAX_SIDE,
    );
    return { text: res.text || "❌ 图像分析失败", undo: null };
  } catch (e) {
    return { text: `❌ 图像分析失败：${(e as Error).message}`, undo: null };
  }
}

/**
 * 命令结束后抽查新生成的图片：几乎全空白 / 纯色就追加一条提醒。
 *
 * 只覆盖「整张图异常」（渲染没加载场景、输出路径写错、脚本失败留下空图），
 * 不判断内容，也不阻塞。最多列 5 张，避免把工具结果撑大。
 */
export async function appendBlankImageWarning(
  root: unknown, t0: number, text: string,
): Promise<string> {
  const rootReal = cleanSandbox(root);
  if (!rootReal) return text;
  const found: Array<[string, number]> = [];
  let seen = 0;
  let dirs = 0;
  try {
    for (const entry of walk(rootReal)) {
      dirs += 1;
      if (dirs > 2000 || seen > BLANK_SCAN_MAX) break;
      for (const fn of entry.files) {
        if (!IMG_EXTS.includes(extname(fn).toLowerCase())) continue;
        seen += 1;
        if (seen > BLANK_SCAN_MAX) break;
        const p = join(entry.dir, fn);
        let size = 0;
        try {
          const st = statSync(p);
          if (st.mtimeMs / 1000 < t0 - 2) continue;
          size = st.size;
        } catch {
          continue;
        }
        if (size <= 0 || size > IMG_MAX_BYTES) continue;
        try {
          const img = await loadImage(p);
          const canvas = createCanvas(64, 64);
          const ctx = canvas.getContext("2d");
          ctx.imageSmoothingEnabled = true;
          ctx.drawImage(img, 0, 0, 64, 64);
          const px = ctx.getImageData(0, 0, 64, 64).data;
          const n = 64 * 64;
          const gray = new Float32Array(n);
          let sum = 0;
          let lo = Infinity;
          let hi = -Infinity;
          for (let i = 0; i < n; i += 1) {
            const g = Math.trunc((px[i * 4]! * 299 + px[i * 4 + 1]! * 587 + px[i * 4 + 2]! * 114) / 1000);
            gray[i] = g;
            sum += g;
            if (g < lo) lo = g;
            if (g > hi) hi = g;
          }
          const mean = sum / n;
          let v = 0;
          for (let i = 0; i < n; i += 1) v += (gray[i]! - mean) ** 2;
          const std = Math.sqrt(v / n);
          if (std < BLANK_STD_MIN || hi - lo < BLANK_RANGE_MIN) {
            found.push([relPath(root, p), std]);
          }
        } catch {
          continue;
        }
      }
    }
  } catch {
    return text;
  }
  if (!found.length) return text;
  const detail = found.slice(0, 5)
    .map(([n, s]) => `${n}（std=${s.toFixed(1)}）`).join("、");
  const more = found.length > 5 ? ` 等 ${found.length} 张` : "";
  return String(text)
    + `\n\n⚠️ 本轮命令生成了 ${found.length} 张几乎全空白 / 纯色的图片${more}：${detail}`
    + "\n（渲染 / 绘图脚本可能没有加载场景或输出失败；先核对再继续，不要直接交付）";
}
