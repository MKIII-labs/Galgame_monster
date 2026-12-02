/**
 * 图像对照 / 视觉 QA 单测：用 canvas 现场画图，断言 SSIM / IoU / 主色 / 网格等确定值。
 * 浏览器截图不真跑：只测参数校验与注入 runner。
 */
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCanvas } from "@napi-rs/canvas";
import type { SKRSContext2D } from "@napi-rs/canvas";

import * as ic from "../../apps/server/src/domain/imagecmp.ts";
import * as vq from "../../apps/server/src/domain/visualQa.ts";

const work = mkdtempSync(join(tmpdir(), "gm-ts-vqa-"));
afterAll(() => {
  try {
    rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    /* 临时目录清理失败不影响测试结果 */
  }
});

let seq = 0;

/** 现场画一张图并落盘成 PNG。 */
function draw(w: number, h: number, paint: (ctx: SKRSContext2D) => void): string {
  const canvas = createCanvas(w, h);
  const ctx = canvas.getContext("2d");
  paint(ctx);
  seq += 1;
  const p = join(work, `img_${seq}.png`);
  writeFileSync(p, canvas.toBuffer("image/png"));
  return p;
}

/** 参考图：白底 + 黑色实心方块（bbox 64..191）。 */
const refImg = draw(256, 256, (ctx) => {
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, 256, 256);
  ctx.fillStyle = "#000000";
  ctx.fillRect(64, 64, 128, 128);
});

/** 产物图：同样的 bbox，但中间掏掉 80×80 的白洞（前景变成环）。 */
const ringImg = draw(256, 256, (ctx) => {
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, 256, 256);
  ctx.fillStyle = "#000000";
  ctx.fillRect(64, 64, 128, 128);
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(88, 88, 80, 80);
});

// ---------------- imagecmp 纯函数 ----------------

test("imagecmp：clipRegion 收敛 / 非法输入", () => {
  expect(ic.clipRegion([0.1, 0.2, 0.3, 0.4])).toEqual([0.1, 0.2, 0.3, 0.4]);
  expect(ic.clipRegion([-0.5, 0.25, 2, 1])).toEqual([0, 0.25, 1, 0.75]);
  expect(ic.clipRegion([0, 0, 0, 1])).toBeNull();
  expect(ic.clipRegion([0, 0, 1])).toBeNull();
  expect(ic.clipRegion(null)).toBeNull();
  expect(ic.clipRegion(["a", 0, 1, 1])).toBeNull();
});

test("imagecmp：ssim 同图 = 1，反相 ≈ -0.989", () => {
  const a = new Float32Array(256 * 256);
  const b = new Float32Array(256 * 256);
  for (let i = 0; i < a.length; i += 1) {
    a[i] = i % 256;
    b[i] = 255 - (i % 256);
  }
  expect(ic.ssim(a, a)).toBeCloseTo(1, 6);
  expect(ic.ssim(a, b)).toBeCloseTo(-0.9893, 3);
  expect(ic.ssim(a, new Float32Array(3))).toBeNull();
});

test("imagecmp：主色分布与分布距离", () => {
  const rgb = new Float32Array([
    255, 0, 0, 255, 0, 0, 0, 0, 255, 0, 0, 0,
  ]);
  const mask = new Uint8Array([1, 1, 1, 1]);
  const pal = ic.palette(rgb, mask);
  expect(pal[448]).toBe(0.5); // 红 → (7,0,0)
  expect(pal[7]).toBe(0.25); // 蓝 → (0,0,7)
  expect(pal[0]).toBe(0.25); // 黑
  expect(ic.paletteDelta(pal, pal)).toBe(0);

  const green = ic.palette(new Float32Array([
    0, 255, 0, 0, 255, 0, 0, 255, 0, 0, 255, 0,
  ]), mask);
  expect(ic.paletteDelta(pal, green)).toBe(1);
  expect(ic.hexOfBin(448)).toBe("#F01010");
  expect(ic.hexOfBin(0)).toBe("#101010");
});

test("imagecmp：网格差 / 边缘密度 / 包围盒 / 归一化 mask", () => {
  const ones = new Uint8Array(36).fill(1);
  const zeros = new Uint8Array(36);
  const g = ic.gridDelta(ones, zeros, 6, 6);
  expect(g.cells).toEqual([1, 1, 1, 1, 1, 1, 1, 1, 1]);
  expect(g.max).toBe(1);

  const topHalf = new Uint8Array(36);
  for (let y = 0; y < 3; y += 1) {
    for (let x = 0; x < 6; x += 1) topHalf[y * 6 + x] = 1;
  }
  expect(ic.gridDelta(topHalf, zeros, 6, 6).cells)
    .toEqual([1, 1, 1, 0.5, 0.5, 0.5, 0, 0, 0]);

  expect(ic.edgeDensity(new Float32Array(16), 4, 4)).toBe(0);
  const checker = new Float32Array(16);
  for (let y = 0; y < 4; y += 1) {
    for (let x = 0; x < 4; x += 1) checker[y * 4 + x] = (x + y) % 2 ? 0 : 255;
  }
  expect(ic.edgeDensity(checker, 4, 4)).toBe(1);

  const mask = new Uint8Array(100);
  for (let y = 3; y <= 8; y += 1) {
    for (let x = 2; x <= 6; x += 1) mask[y * 10 + x] = 1;
  }
  const box = ic.largestBox(mask, 10, 10);
  expect(box).toEqual([2, 3, 6, 8]);
  expect(ic.bboxAll(mask, 10, 10)).toEqual([2, 3, 6, 8]);
  expect(Array.from(ic.normMask(mask, 10, box!, 4))).toEqual(new Array(16).fill(1));
  expect(ic.largestBox(new Uint8Array(100), 10, 10)).toBeNull();
  expect(ic.bboxAll(new Uint8Array(100), 10, 10)).toBeNull();
});

// ---------------- imagecmp.compare / analyze ----------------

test("imagecmp：同图对照满分，region 非法明确报错", async () => {
  const res = await ic.compare(refImg, refImg);
  expect(res.ok).toBe(true);
  expect(res.metrics.score).toBe(100);
  expect(res.metrics.iou).toBe(1);
  expect(res.metrics.ssim).toBe(1);
  expect(res.metrics.aspect_delta).toBe(0);
  expect(res.metrics.palette_delta).toBe(0);
  expect(res.metrics.grid_max).toBe(0);
  expect(res.metrics.size_ref).toEqual([256, 256]);
  expect(res.text).toContain("__IMAGE_METRICS__");

  const bad = await ic.compare(refImg, refImg, [0, 0, 0, 1]);
  expect(bad.ok).toBe(false);
  expect(bad.error).toBe("bad_region");

  const missing = await ic.compare(join(work, "nope.png"), refImg);
  expect(missing.ok).toBe(false);
  expect(String(missing.text)).toContain("读不了图片");
});

test("imagecmp：环 vs 实心方块 → IoU / 填充 / 局部格差", async () => {
  const res = await ic.compare(refImg, ringImg);
  expect(res.ok).toBe(true);
  // 环面积 = 256² - 160²，按包围盒归一化后 IoU = 39936/65536
  expect(res.metrics.iou).toBe(0.6094);
  expect(res.metrics.fill_delta).toBe(0.3906);
  expect(res.metrics.aspect_delta).toBe(0);
  expect(res.metrics.palette_delta).toBe(0);
  expect(res.metrics.grid_max).toBe(1); // 中间格整块落进洞里
  expect(res.metrics.ssim).toBe(0); // 参考图是纯黑主体，结构项接近 0
});

test("imagecmp：analyze 统计背景 / 前景占比 / bbox / 剖面", async () => {
  const res = await ic.analyze(refImg);
  expect(res.ok).toBe(true);
  expect(res.info.size).toEqual([256, 256]);
  expect(res.info.bg).toEqual([255, 255, 255]);
  expect(res.info.fg_ratio).toBe(0.25);
  expect(res.info.aspect).toBe(1);
  expect(res.info.fill).toBe(1);
  expect(res.info.bbox_region).toEqual([0.25, 0.25, 0.5, 0.5]);
  expect(res.info.palette).toEqual([{ hex: "#101010", pct: 100 }]);
  expect(res.info.row_profile).toEqual([0, 0, 0, 50, 50, 50, 50, 50, 50, 0, 0, 0]);
  expect(res.info.col_profile).toEqual([0, 0, 0, 50, 50, 50, 50, 50, 50, 0, 0, 0]);
  expect(res.text).toContain("__IMAGE_ANALYZE__");

  const bad = await ic.analyze(refImg, [0, 0, 0, 1]);
  expect(bad.ok).toBe(false);
  expect(bad.error).toBe("bad_region");
});

// ---------------- visualQa 图片指标 ----------------

test("visualQa：imageMetrics 纯白 / 黑白对半", async () => {
  const white = draw(256, 256, (ctx) => {
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, 256, 256);
  });
  const met = await vq.imageMetrics(white);
  expect(met.brightness).toBe(255);
  expect(met.contrast).toBe(0);
  expect(met.sharpness).toBe(0);
  expect(met.edge_density).toBe(0);
  expect(met.unique_colors).toBe(1);
  expect(met.blank_score).toBe(1);

  const half = draw(256, 256, (ctx) => {
    ctx.fillStyle = "#000000";
    ctx.fillRect(0, 0, 256, 256);
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(128, 0, 128, 256);
  });
  const m2 = await vq.imageMetrics(half);
  expect(m2.brightness).toBe(127.5);
  expect(m2.contrast).toBe(127.5);
  expect(m2.unique_colors).toBe(2);
  expect(m2.blank_score).toBe(0);

  const broken = await vq.imageMetrics(join(work, "nope.png"));
  expect(String(broken.error).length).toBeGreaterThan(0);
});

test("visualQa：ssim 复用 imagecmp 的灰度口径", async () => {
  const white = draw(256, 256, (ctx) => {
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, 256, 256);
  });
  const black = draw(256, 256, (ctx) => {
    ctx.fillStyle = "#000000";
    ctx.fillRect(0, 0, 256, 256);
  });
  expect(await vq.ssim(white, white)).toBe(1);
  expect(await vq.ssim(white, black)).toBeCloseTo(0.0001, 4);
  expect(await vq.ssim(white, join(work, "nope.png"))).toBeNull();
});

// ---------------- visualQa 参数与注入 runner ----------------

test("visualQa：parseViews 默认视角 / 显式 query / 重名去重", () => {
  expect(vq.parseViews(null).map((v) => v.name)).toEqual(["front", "side", "top", "iso"]);
  const parsed = vq.parseViews([
    "front",
    { name: "45度", query: "?view=iso&angle=45" },
    "",
    "front",
  ]);
  expect(parsed[0]).toEqual({ name: "front", query: "view=front", file: "front" });
  expect(parsed[1].query).toBe("view=iso&angle=45");
  expect(parsed[2].name).toBe("view3");
  expect(parsed[3].file).toBe("front_");
});

test("visualQa：sceneChecks 纯函数", () => {
  const checks = vq.sceneChecks({
    objects: [
      { name: "ground", type: "Mesh", visible: true, bbox: { min: [0, 0, 0], max: [2, 1, 4] } },
      { name: "hidden", visible: false },
    ],
    lights: [{}],
    camera: { fov: 50 },
    renderer: { triangles: 1000 },
  }, [
    { kind: "exists", name: "ground", id: "c1" },
    { kind: "objects_min", value: 3, id: "c2" },
    { kind: "hidden_max", value: 0, id: "c3" },
    { kind: "camera_fov_max", value: 60, id: "c4" },
    { kind: "triangles_max", value: 800, id: "c5" },
    { kind: "bbox_y_max", value: 1.5, id: "c6" },
    { kind: "weird", id: "c7" },
  ]);
  expect(checks.map((c) => c.ok)).toEqual([true, false, false, true, false, true, false]);
  expect(String(checks[6].note)).toContain("未知检查类型");
  expect(checks[5].got).toBe(1);
});

test("visualQa：check 参数校验与注入 runner（不启动浏览器）", async () => {
  const calls: string[] = [];
  const runner: vq.VqaRunner = {
    async dumpDom(_edge, _url, _profile, vw, vh) {
      calls.push(`dump:${vw}x${vh}`);
      const payload = {
        fps: 60, frames: 72, max_frame_gap_ms: 16.7,
        console_errors: 0, console_warns: 1, resource_errors: 0,
        draw_calls: 3, triangles: 12, programs: 1, textures_bound: 2,
        canvases: [{ w: 300, h: 150 }], gl: { renderer: "FakeGL" },
        samples: { errors: [], resource: [] },
      };
      return `<html><body><pre id="vqa">${JSON.stringify(payload)}</pre></body></html>`;
    },
    async shot(_edge, _url, _profile, vw, vh) {
      calls.push(`shot:${vw}x${vh}`);
      return "";
    },
  };

  const missing = await vq.check(join(work, "missing.html"), "320x240", "unit", false,
    false, "", false, 30, null, { runner });
  expect(missing).toContain("文件不存在");

  const txt = join(work, "note.txt");
  writeFileSync(txt, "not html", "utf8");
  expect(await vq.check(txt, "", "unit", false, false, "", false, 30, null, { runner }))
    .toContain("只支持 .html / .htm");

  const page = join(work, "check-page.html");
  writeFileSync(page, "<html><head></head><body>hi</body></html>", "utf8");
  const out = await vq.check(page, "320x240", "unit", true, false, "", false, 30, null,
    { runner });
  expect(calls).toEqual(["dump:320x240", "shot:320x240"]);
  expect(out).toContain("视口 320x240");
  expect(out).toContain("帧率 60.0 FPS");
  expect(out).toContain("Canvas 1 个（300×150）");
  expect(out).toContain("__VISUAL_METRICS__");
  expect(out).toContain('"fps":60');
});
