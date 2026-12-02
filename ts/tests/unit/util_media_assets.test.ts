/**
 * 媒体 / 素材模块（assets / mesh / archify / toolsMedia）单测。
 *
 * 全部离线：现场用 canvas 画小 PNG、手写小 OBJ / glTF / GLB、WAV 头；
 * 不启动浏览器、不调用视觉模型。
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createCanvas } from "@napi-rs/canvas";
import type { SKRSContext2D } from "@napi-rs/canvas";

import * as assets from "../../apps/server/src/domain/assets.ts";
import * as archify from "../../apps/server/src/domain/archify.ts";
import * as mesh from "../../apps/server/src/domain/mesh.ts";
import * as tm from "../../apps/server/src/domain/agent/toolsMedia.ts";

const work = mkdtempSync(join(tmpdir(), "gm-ts-media-"));
afterAll(() => {
  try {
    rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    /* 临时目录清理失败不影响测试结果 */
  }
});

let seq = 0;

/** 现场画一张 PNG 并落盘。 */
function drawPng(w: number, h: number, paint: (ctx: SKRSContext2D) => void): string {
  const canvas = createCanvas(w, h);
  const ctx = canvas.getContext("2d");
  paint(ctx);
  seq += 1;
  const p = join(work, `img_${seq}.png`);
  writeFileSync(p, canvas.toBuffer("image/png"));
  return p;
}

/** 白底 + 黑块（保证 imagecmp 能识别出前景）。 */
function blockImage(w = 64, h = 64, size = 32): string {
  return drawPng(w, h, (ctx) => {
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = "#000000";
    ctx.fillRect((w - size) / 2, (h - size) / 2, size, size);
  });
}

/** 最小 WAV（PCM 单声道 8000Hz，0.1 秒）。 */
function writeWav(path: string): void {
  const dataLen = 1600;
  const buf = Buffer.alloc(44 + dataLen);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataLen, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // 单声道
  buf.writeUInt32LE(8000, 24);
  buf.writeUInt32LE(16000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataLen, 40);
  writeFileSync(path, buf);
}

function buildGlb(gltf: unknown): Buffer {
  let json = Buffer.from(JSON.stringify(gltf), "utf8");
  const pad = (4 - (json.length % 4)) % 4;
  if (pad) json = Buffer.concat([json, Buffer.alloc(pad, 0x20)]);
  const head = Buffer.alloc(12);
  head.write("glTF", 0, "ascii");
  head.writeUInt32LE(2, 4);
  head.writeUInt32LE(12 + 8 + json.length, 8);
  const chunk = Buffer.alloc(8);
  chunk.writeUInt32LE(json.length, 0);
  chunk.writeUInt32LE(0x4e4f534a, 4);
  return Buffer.concat([head, chunk, json]);
}

// ================================================================ assets

describe("assets：扫描 / 转换 / 图集 / 内联 / 校验", () => {
  test("scan：分类统计 / 重复 / 跳过 node_modules / 清单写入", async () => {
    const root = join(work, "scan_root");
    mkdirSync(root, { recursive: true });
    const a = blockImage();
    writeFileSync(join(root, "a.png"), readFileSync(a));
    writeFileSync(join(root, "b.png"), readFileSync(a)); // 同内容 → 重复
    writeWav(join(root, "s.wav"));
    writeFileSync(join(root, "m.obj"), "v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n");
    writeFileSync(join(root, "note.txt"), "hello");
    mkdirSync(join(root, "node_modules"), { recursive: true });
    writeFileSync(join(root, "node_modules", "skip.png"), readFileSync(a));

    const [text, data] = await assets.scan(root, ".", join(root, "manifest.json"));
    expect(data.images as unknown[]).toHaveLength(2);
    expect(data.duplicates as unknown[]).toHaveLength(1);
    expect(data.audio as unknown[]).toHaveLength(1);
    expect(data.models as unknown[]).toHaveLength(1);
    expect(data.other_count).toBe(1);
    const audio = (data.audio as Array<Record<string, unknown>>)[0]!;
    expect(audio["sample_rate"]).toBe(8000);
    expect(audio["channels"]).toBe(1);
    expect(audio["duration"]).toBe(0.1);
    expect(text).toContain("【素材扫描】");
    expect(text).toContain("图片 2 · 音频 1 · 模型 1 · 其它 1");
    expect(text).toContain("重复图片 1 组");
    expect(text).toContain("__ASSET_METRICS__");
    expect(JSON.parse(readFileSync(join(root, "manifest.json"), "utf8")).images).toHaveLength(2);

    const [bad] = await assets.scan(root, "..");
    expect(bad).toContain("路径越出沙箱");
  });

  test("audioInfo：WAV 头可读，其它格式明确未迁移", () => {
    const wav = join(work, "probe.wav");
    writeWav(wav);
    expect(assets.audioInfo(wav)).toEqual({
      channels: 1, sample_rate: 8000, duration: 0.1, codec: "pcm",
    });
    expect(String(assets.audioInfo(join(work, "x.mp3")).error)).toContain("未迁移：audio");
  });

  test("convert：缩放 + 编码，拒绝不支持的格式", async () => {
    const src = blockImage(8, 6, 4);
    const dst = join(work, "out", "small.jpg");
    const text = await assets.convert(src, dst, "", 4, 3, 80);
    expect(text).toContain("small.jpg");
    expect(text).toContain("4×3");
    expect(readFileSync(dst).length).toBeGreaterThan(0);

    const bad = await assets.convert(src, join(work, "x.gif"), "gif");
    expect(bad).toContain("只支持 png / jpeg / webp");
    const missing = await assets.convert(join(work, "nope.png"), join(work, "y.png"));
    expect(missing).toContain("源文件不存在");
  });

  test("atlas：货架布局 + 帧映射 + 映射文件", async () => {
    const a = drawPng(4, 4, (ctx) => {
      ctx.fillStyle = "#ff0000";
      ctx.fillRect(0, 0, 4, 4);
    });
    const b = drawPng(2, 2, (ctx) => {
      ctx.fillStyle = "#00ff00";
      ctx.fillRect(0, 0, 2, 2);
    });
    const out = join(work, "atlas", "atlas.png");
    const map = join(work, "atlas", "atlas.json");
    const [text, data] = await assets.atlas([a, b], out, map, 64, 1);
    expect(text).toContain("【图集】");
    expect(text).toContain("2 帧");
    expect(data.size).toBe(64);
    expect(data.padding).toBe(1);
    const frames = data.frames as Record<string, Record<string, number>>;
    expect(Object.keys(frames)).toHaveLength(2);
    const keyA = basename(a).replace(/\.[^.]+$/, "");
    const keyB = basename(b).replace(/\.[^.]+$/, "");
    expect(frames[keyA]).toEqual({ x: 1, y: 1, w: 4, h: 4 });
    expect(frames[keyB]).toEqual({ x: 7, y: 1, w: 2, h: 2 });
    expect(statSync(out).size).toBeGreaterThan(0);
    expect(JSON.parse(readFileSync(map, "utf8")).image).toBe("atlas.png");

    const [noImg] = await assets.atlas([], out);
    expect(noImg).toContain("至少给一张图片");
  });

  test("inline：JSON / window.__ASSETS__ / 体积预算", () => {
    const root = join(work, "inline_root");
    mkdirSync(root, { recursive: true });
    const a = blockImage();
    writeFileSync(join(root, "a.png"), readFileSync(a));

    const outJson = join(root, "assets.json");
    const text = assets.inline([join(root, "a.png")], outJson, 0, root);
    expect(text).toContain("【内联】1 个素材");
    const payload = JSON.parse(readFileSync(outJson, "utf8")) as Record<string, string>;
    expect(Object.keys(payload)).toEqual(["a.png"]);
    expect(payload["a.png"]!.startsWith("data:image/png;base64,")).toBe(true);

    const outJs = join(root, "assets.js");
    assets.inline([join(root, "a.png")], outJs, 0, root);
    expect(readFileSync(outJs, "utf8").startsWith("window.__ASSETS__ = ")).toBe(true);

    // 伪随机噪声图体积 > 1KB，用 1KB 预算触发超限
    const noisy = drawPng(64, 64, (ctx) => {
      const img = ctx.createImageData(64, 64);
      for (let i = 0; i < img.data.length; i += 4) {
        img.data[i] = (i * 2654435761) >>> 24;
        img.data[i + 1] = (i * 40503) >>> 16 & 0xff;
        img.data[i + 2] = (i * 2246822519) >>> 8 & 0xff;
        img.data[i + 3] = 255;
      }
      ctx.putImageData(img, 0, 0);
    });
    expect(assets.inline([noisy], join(root, "big.json"), 1, "")).toContain("超过预算");
  });

  test("validate：清单存在性 / 尺寸变化 / 图集越界", async () => {
    const root = join(work, "validate_root");
    mkdirSync(root, { recursive: true });
    const a = blockImage(10, 10, 6);
    writeFileSync(join(root, "a.png"), readFileSync(a));
    writeFileSync(join(root, "b.png"), readFileSync(a));
    const manifest = join(root, "assets.json");
    writeFileSync(manifest, JSON.stringify({
      images: [
        { file: "a.png", w: 10, h: 10 },
        { file: "b.png", w: 10, h: 10 },
      ],
    }));

    const [okText, okMetrics] = await assets.validate(manifest, root);
    expect(okMetrics).toEqual({ images: 2, missing: 0, changed: 0, unreadable: 0 });
    expect(okText).toContain("__ASSET_METRICS__");

    rmSync(join(root, "b.png"));
    const bigger = blockImage(12, 10, 6);
    writeFileSync(join(root, "a.png"), readFileSync(bigger));
    const [badText, badMetrics] = await assets.validate(manifest, root);
    expect(badMetrics.missing).toBe(1);
    expect(badMetrics.changed).toBe(1);
    expect(badText).toContain("缺失：b.png");

    const atlasManifest = join(root, "atlas.json");
    writeFileSync(atlasManifest, JSON.stringify({
      image: "atlas.png", size: 64,
      frames: { a: { x: 60, y: 0, w: 8, h: 8 }, b: { x: 0, y: 0, w: 4, h: 4 } },
    }));
    const [atlasText, atlasMetrics] = await assets.validate(atlasManifest, root);
    expect(String(atlasText)).toContain("图集文件不存在");
    expect(String(atlasText)).toContain("帧越界：a");
    expect(atlasMetrics.missing).toBe(1);

    expect((await assets.validate(join(root, "nope.json")))[0]).toContain("清单不存在");
  });
});

// ================================================================ mesh

describe("mesh：OBJ / glTF / GLB 解析与统计", () => {
  test("OBJ：计数 / 三角化 / 包围盒 / 非法面 / mtllib", () => {
    const p = join(work, "cube.obj");
    writeFileSync(p, [
      "# test", "mtllib missing.mtl", "o Cube", "g body", "usemtl mat",
      "v 0 0 0", "v 2 0 0", "v 2 3 0", "v 0 3 0",
      "vt 0 0", "vn 0 0 1",
      "f 1/1/1 2/1/1 3/1/1",
      "f 1 2 3 4",
      "f 1 2",
      "f 1 2 99",
    ].join("\n"));
    const [text, metrics] = mesh.inspect(p);
    expect(metrics.format).toBe("obj");
    expect(metrics.vertices).toBe(4);
    expect(metrics.faces).toBe(4);
    expect(metrics.triangles).toBe(3);
    expect(metrics.uvs).toBe(1);
    expect(metrics.normals).toBe(1);
    expect(metrics.objects).toBe(1);
    expect(metrics.groups).toBe(1);
    expect(metrics.materials).toBe(1);
    expect(metrics.missing_files).toBe(1);
    expect(metrics.degenerate).toBe(2);
    expect(metrics.bbox_x).toBe(2);
    expect(metrics.bbox_y).toBe(3);
    expect(metrics.bbox_z).toBe(0);
    expect(text).toContain("__MESH_METRICS__");
    expect(text).toContain("mtllib 找不到");
  });

  test("glTF：节点变换后的包围盒 / 贴图缺失 / 三角面", () => {
    const p = join(work, "scene.gltf");
    const gltf = {
      asset: { version: "2.0" },
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0, translation: [1, 0, 0] }],
      meshes: [{
        primitives: [{
          attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 },
          indices: 3,
        }],
      }],
      accessors: [
        { count: 4, min: [0, 0, 0], max: [2, 3, 4] },
        { count: 4 }, { count: 4 }, { count: 6 },
      ],
      materials: [{}],
      textures: [{}],
      images: [{ uri: "missing.png" }],
      buffers: [{ uri: "missing.bin" }],
    };
    writeFileSync(p, JSON.stringify(gltf));
    const [text, metrics] = mesh.inspect(p);
    expect(metrics.format).toBe("gltf");
    expect(metrics.nodes).toBe(1);
    expect(metrics.meshes).toBe(1);
    expect(metrics.primitives).toBe(1);
    expect(metrics.vertices).toBe(4);
    expect(metrics.triangles).toBe(2);
    expect(metrics.materials).toBe(1);
    expect(metrics.textures).toBe(1);
    expect(metrics.images).toBe(1);
    expect(metrics.bbox_x).toBe(2);
    expect(metrics.bbox_y).toBe(3);
    expect(metrics.bbox_z).toBe(4);
    expect(metrics.missing_files).toBe(2);
    expect(metrics.missing_textures).toBe(2);
    expect(metrics.normals_missing).toBe(0);
    expect(metrics.uv_missing).toBe(0);
    expect(text).toContain("【模型体检】");

    const glb = join(work, "scene.glb");
    writeFileSync(glb, buildGlb(gltf));
    const [glbText, glbMetrics] = mesh.inspect(glb);
    expect(glbMetrics.format).toBe("glb");
    expect(glbMetrics.triangles).toBe(2);
    expect(glbText).toContain("GLB");

    const broken = join(work, "broken.glb");
    writeFileSync(broken, Buffer.from("not a glb at all"));
    expect(mesh.inspect(broken)[0]).toContain("模型文件解析失败");
  });

  test("inspect：路径 / 扩展名 / mtl 的明确报错", () => {
    expect(mesh.inspect("")[0]).toContain("需要 path");
    expect(mesh.inspect(join(work, "nope.obj"))[0]).toContain("文件不存在");
    const mtl = join(work, "a.mtl");
    writeFileSync(mtl, "newmtl x\n");
    expect(mesh.inspect(mtl)[0]).toContain("材质文件");
    const txt = join(work, "a.txt");
    writeFileSync(txt, "x");
    expect(mesh.inspect(txt)[0]).toContain("只支持");
  });
});

// ================================================================ archify

describe("archify：schema / 回执压缩 / locale / 路径", () => {
  test("schemaText：非法图型报错，合法图型带 schema 说明", () => {
    expect(archify.schemaText("nope")).toContain("不支持的图型");
    const text = archify.schemaText("architecture");
    expect(text).toContain("【Archify schema】architecture");
    expect(text).toContain("common.schema.json");
    expect(text).toContain("architecture.schema.json");
    expect(archify.schemaText("explainer")).toContain("候选是 Markdown");
  });

  test("jsonReceipt / reportText：成功与失败两种回执", () => {
    expect(String(archify.jsonReceipt('noise\n{"command":"finalize","ok":true}\n')?.["command"])).toBe("finalize");
    expect(archify.jsonReceipt("nothing")).toBeNull();
    expect(String(archify.jsonReceipt('prefix {"command":"doctor"} suffix')?.["command"])).toBe("doctor");

    const ok = archify.reportText({
      command: "finalize", type: "architecture", ok: true,
      gates: { validate: "pass", deliver: "pass", check: "pass", "browser-check": "pass" },
      artifact: { path: "out.html", bytes: 2048 }, durationMs: 1200,
    }, "fallback.html");
    expect(ok).toContain("【Archify】architecture · 通过");
    expect(ok).toContain("产物：out.html · 2.0 KB");
    expect(ok).toContain("__ARCHIFY_METRICS__");
    expect(JSON.parse(ok.split("__ARCHIFY_METRICS__ ")[1]!)).toEqual({
      ok: 1, gates_passed: 4, artifact_bytes: 2048, duration_ms: 1200,
    });

    const fail = archify.reportText({
      command: "finalize", type: "erd", ok: false, failedStage: "check",
      gates: { validate: "pass", deliver: "pass", check: "fail", "browser-check": "not-run" },
      diagnostics: [{ code: "schema/invalid", message: "bad node", supportedFixes: ["add id"] }],
      nextAction: { constraint: "只改节点 id" },
    }, "out.html", "boom");
    expect(fail).toContain("未通过");
    expect(fail).toContain("失败阶段：check");
    expect(fail).toContain("schema/invalid：bad node");
    expect(fail).toContain("修复：add id");
    expect(fail).toContain("修复约束：只改节点 id");
    expect(fail).toContain("check ✗");
  });

  test("applyLocale：JSON / Markdown 补 zh-CN，已有 locale 不覆盖", () => {
    const jsonPath = join(work, "cand.json");
    writeFileSync(jsonPath, JSON.stringify({ type: "architecture" }));
    expect(archify.applyLocale(jsonPath)).toBe(true);
    expect((JSON.parse(readFileSync(jsonPath, "utf8")) as Record<string, unknown>).meta)
      .toEqual({ locale: "zh-CN" });
    expect(archify.applyLocale(jsonPath)).toBe(false);

    const mdPath = join(work, "cand.archify.md");
    writeFileSync(mdPath, "# 标题\n正文\n");
    expect(archify.applyLocale(mdPath)).toBe(true);
    expect(readFileSync(mdPath, "utf8").split("\n")[1]).toBe("@meta locale=zh-CN");
    expect(archify.applyLocale(mdPath)).toBe(false);

    const inlineMd = join(work, "inline.archify.md");
    writeFileSync(inlineMd, "# T\n@meta title=x\n");
    expect(archify.applyLocale(inlineMd)).toBe(true);
    expect(readFileSync(inlineMd, "utf8")).toContain("@meta title=x locale=zh-CN");
  });

  test("defaultOutput / viewUrl / prepareInline", () => {
    const out = archify.defaultOutput("architecture", join(work, "sbx"));
    expect(out).toContain(".archify");
    expect(out.endsWith(".html")).toBe(true);
    expect(out).toContain("architecture-");

    expect(archify.viewUrl("s/1", "sub/图 1.html")).toBe("/archify/s_1/sub/%E5%9B%BE%201.html");

    const sbx = join(work, "sbx2");
    mkdirSync(sbx, { recursive: true });
    const p = archify.prepareInline("explainer", "# 标题\n", sbx);
    expect(p.endsWith("candidate.archify.md")).toBe(true);
    expect(readFileSync(p, "utf8")).toBe("# 标题\n");
    expect(archify.prepareInline("erd", "{}", sbx).endsWith("candidate.json")).toBe(true);
  });
});

// ================================================================ toolsMedia

describe("toolsMedia：工具入口复用与未迁移标注", () => {
  test("音频工具走 audio 模块（非 WAV 明确未迁移）", () => {
    const sbx = join(work, "sbx_audio");
    mkdirSync(sbx, { recursive: true });
    const n = 1600;
    const sr = 16000;
    const buf = Buffer.alloc(44 + n * 2);
    buf.write("RIFF", 0);
    buf.writeUInt32LE(36 + n * 2, 4);
    buf.write("WAVE", 8);
    buf.write("fmt ", 12);
    buf.writeUInt32LE(16, 16);
    buf.writeUInt16LE(1, 20);
    buf.writeUInt16LE(1, 22);
    buf.writeUInt32LE(sr, 24);
    buf.writeUInt32LE(sr * 2, 28);
    buf.writeUInt16LE(2, 32);
    buf.writeUInt16LE(16, 34);
    buf.write("data", 36);
    buf.writeUInt32LE(n * 2, 40);
    for (let i = 0; i < n; i += 1) {
      buf.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / sr)), 44 + i * 2);
    }
    writeFileSync(join(sbx, "tone.wav"), buf);

    const probe = tm.tAudioProbe(sbx, { path: "tone.wav" });
    expect(probe.text).toContain("音频自检");
    expect(probe.undo).toBeNull();
    expect(tm.tAudioProbe(sbx, { path: "missing.wav" }).text).toContain("文件不存在");

    const cmp = tm.tAudioCompare(sbx, { a: "tone.wav", b: "tone.wav" });
    expect(cmp.text.startsWith("❌")).toBe(false);
    expect(cmp.undo).toBeNull();
  });

  test("tMeshInspect / tAssetInline / tAssetValidate 走沙箱路径", async () => {
    const sbx = join(work, "sbx_media");
    mkdirSync(sbx, { recursive: true });
    writeFileSync(join(sbx, "tri.obj"), "v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n");
    const inspected = tm.tMeshInspect(sbx, { path: "tri.obj" });
    expect(inspected.text).toContain("【模型体检】tri.obj");
    expect(inspected.text).toContain("__MESH_METRICS__");

    const img = blockImage(8, 8, 4);
    writeFileSync(join(sbx, "a.png"), readFileSync(img));
    const inlined = tm.tAssetInline(sbx, { paths: ["a.png"], out: "inline.json" });
    expect(inlined.text).toContain("【内联】1 个素材");
    expect(readFileSync(join(sbx, "inline.json"), "utf8")).toContain("data:image/png;base64,");

    writeFileSync(join(sbx, "assets.json"), JSON.stringify({
      images: [{ file: "a.png", w: 8, h: 8 }],
    }));
    const validated = await tm.tAssetValidate(sbx, { manifest: "assets.json" });
    expect(validated.text).toContain("【素材校验】");
    expect(validated.text).toContain("缺失 0");

    const outside = await tm.tAssetValidate(sbx, { manifest: "../escape.json" });
    expect(outside.text).toContain("越出沙箱");
  });

  test("readVisionImages：读图 / 数量上限 / 非图片", async () => {
    const sbx = join(work, "sbx_vision");
    mkdirSync(sbx, { recursive: true });
    writeFileSync(join(sbx, "a.png"), readFileSync(blockImage(8, 8, 4)));
    writeFileSync(join(sbx, "x.txt"), "hi");

    const [imgs, err] = await tm.readVisionImages(sbx, { path: "a.png" });
    expect(err).toBe("");
    expect(imgs).toHaveLength(1);
    expect(imgs[0]!.mime).toBe("image/png");
    expect(imgs[0]!.b64.length).toBeGreaterThan(0);

    const [many, manyErr] = await tm.readVisionImages(sbx, {
      paths: ["a.png", "b.png", "c.png", "d.png", "e.png"],
    });
    expect(many).toHaveLength(0);
    expect(manyErr).toContain("一次最多看 4 张图");

    const [, badErr] = await tm.readVisionImages(sbx, { path: "x.txt" });
    expect(badErr).toContain("只支持图片");
  });

  test("tImageCompare / tImageAnalyze 复用 imagecmp", async () => {
    const sbx = join(work, "sbx_cmp");
    mkdirSync(sbx, { recursive: true });
    writeFileSync(join(sbx, "a.png"), readFileSync(blockImage()));
    const cmp = await tm.tImageCompare(sbx, { reference: "a.png", candidate: "a.png" });
    expect(cmp.text).toContain("图像对照");
    expect(cmp.text).toContain("__IMAGE_METRICS__");
    const ana = await tm.tImageAnalyze(sbx, { path: "a.png" });
    expect(ana.text).toContain("图像分析");
    expect(ana.text).toContain("__IMAGE_ANALYZE__");
  });

  test("appendBlankImageWarning：空白图提醒，正常图不打扰", async () => {
    const blankDir = join(work, "blank");
    mkdirSync(blankDir, { recursive: true });
    const blank = drawPng(32, 32, (ctx) => {
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, 32, 32);
    });
    writeFileSync(join(blankDir, "white.png"), readFileSync(blank));
    const warned = await tm.appendBlankImageWarning(blankDir, Date.now() / 1000 - 5, "done");
    expect(warned).toContain("几乎全空白");
    expect(warned).toContain("white.png");

    const normalDir = join(work, "normal");
    mkdirSync(normalDir, { recursive: true });
    writeFileSync(join(normalDir, "normal.png"), readFileSync(blockImage(32, 32, 20)));
    const quiet = await tm.appendBlankImageWarning(normalDir, Date.now() / 1000 - 5, "done");
    expect(quiet).toBe("done");
  });

  test("mirrorShots：绝对截图路径改写为沙箱相对路径", () => {
    if (process.platform !== "win32") return;
    const sbx = join(work, "sbx_shots");
    mkdirSync(sbx, { recursive: true });
    const shot = blockImage(8, 8, 4);
    const out = tm.mirrorShots(`截图 ${shot}`, sbx);
    expect(out).toContain(".gm/screenshots/");
    expect(out).not.toContain(shot);
  });
});
