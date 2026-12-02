/**
 * 分享长图：用本机 Edge/Chrome 渲染整页 PNG（对齐 app/share/image.py）。
 *
 * TS 版跳过 Pillow 的上下留白裁剪（Bun 侧没有图像库），其余步骤一致；
 * 没找到浏览器时返回 0，调用方降级提示改用 HTML。
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const EDGE_CANDIDATES = [
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
];

const MEASURE = "<script>window.addEventListener('load',function(){"
  + "var d=document.createElement('meta');d.name='sh-h';"
  + "d.content=String(Math.ceil(document.documentElement.scrollHeight));"
  + "document.head.appendChild(d);});</script>";
const H_RE = /name="sh-h"\s+content="(\d+)"|content="(\d+)"\s+name="sh-h"/;

const MAX_H = 16000;
const MIN_H = 600;

export function edgePath(): string {
  const env = String(process.env.GAL_EDGE ?? "").trim();
  for (const p of [env, ...EDGE_CANDIDATES]) {
    if (p && existsSync(p)) return p;
  }
  return "";
}

function run(edge: string, args: string[], timeoutSec: number) {
  return Bun.spawnSync({
    cmd: [edge, ...args],
    stdout: "pipe",
    stderr: "pipe",
    timeout: Math.max(1, timeoutSec) * 1000,
  });
}

function measure(edge: string, htmlPath: string, width: number, work: string): number {
  let src: string;
  try {
    src = readFileSync(htmlPath, "utf8");
  } catch {
    return 0;
  }
  src = src.includes("</body>")
    ? src.replace("</body>", MEASURE + "</body>")
    : src + MEASURE;
  const dst = join(work, "measure.html");
  writeFileSync(dst, src, "utf8");
  const url = "file:///" + dst.replace(/\\/g, "/").replace(/^\/+/, "");
  const p = run(edge, [
    "--headless=new", "--disable-gpu", "--no-first-run", "--hide-scrollbars",
    "--user-data-dir=" + join(work, "mprof"),
    `--window-size=${width},1200`,
    "--virtual-time-budget=5000", "--dump-dom", url,
  ], 90);
  const dom = new TextDecoder().decode(p.stdout ?? new Uint8Array());
  const m = H_RE.exec(dom);
  if (!m) return 0;
  return parseInt(m[1] || m[2] || "0", 10) || 0;
}

/** 渲染整页长图；成功返回字节数，失败返回 0。 */
export function htmlToPng(htmlPath: string, outPath: string, width = 760): number {
  const edge = edgePath();
  if (!edge) return 0;
  const work = mkdtempSync(join(tmpdir(), "gm_share_png_"));
  try {
    let h = measure(edge, htmlPath, width, work) || 2400;
    h = Math.max(MIN_H, Math.min(MAX_H, h + 8));
    const url = "file:///" + resolve(htmlPath).replace(/\\/g, "/").replace(/^\/+/, "");
    run(edge, [
      "--headless=new", "--disable-gpu", "--no-first-run", "--disable-extensions",
      "--user-data-dir=" + join(work, "sprof"),
      `--window-size=${width},${h}`,
      "--virtual-time-budget=2500",
      "--screenshot=" + outPath, url,
    ], 120);
    if (!existsSync(outPath)) return 0;
    const size = statSync(outPath).size;
    return size > 0 ? size : 0;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
