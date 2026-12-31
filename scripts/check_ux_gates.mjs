#!/usr/bin/env node
/**
 * UX 交互体验静态门禁（P0 ~ P2，发布前回归脚本）
 * 1) 业务代码（web/，排除 vendor/ 与 core.js 的实现注释）不得出现原生 confirm / prompt / alert；
 * 2) 首屏脚本体积预算：解析 index.html 的 <script defer src="/static/..."> 并汇总源文件大小，
 *    并限制单个首屏脚本体积（基线 2.39 MB → UX-01 / P2 迁移后预算见 MAX_FIRST_SCREEN_KB）；
 * 3) 静态 HTML 模态契约：.modal 必须有 role=dialog + aria-modal=true + 可访问名称；
 *    所有 role="dialog" 必须有可访问名称；禁止正数 tabindex；读屏 live 区域存在（UX-17 / UX-22）；
 * 4) 懒加载失败不得静默吞掉（UX-08）；
 * 5) 统一浮层管理器接入（UX-09）；
 * 6) 术语统一（UX-13）；
 * 7) P2 可访问性 / 性能 / 全库搜索 / 跨端交接资产存在性（UX-17 ~ UX-21）。
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const WEB = resolve(ROOT, "web");
// 首屏 JS 源体积预算（KB）：UX-01 从 2484KB 降到 ~1715KB（笔记/知识库/IDE/审阅/设置核心/文件搜索按需加载）；
// P2 再把大厅外壳（hall.js）、快捷键完整说明（hk-doc.js）、手机访问面板（settings/mobile.js）移入按需分组，
// 实测 ~1747KB；后续继续拆 chat.js / stream 模块时可下调；只减不增。
const MAX_FIRST_SCREEN_KB = 1750;
// 单个首屏脚本预算（KB）：当前最大为 chat.js（约 416KB），超过说明该拆分了。
const MAX_SINGLE_SCRIPT_KB = 430;
let failed = 0;

/* ---------- 1. 原生弹窗门禁 ---------- */
function listJsFiles(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) {
      if (name === "vendor") continue;
      listJsFiles(p, out);
    } else if (name.endsWith(".js")) out.push(p);
  }
  return out;
}
const NATIVE_DIALOG = /(?<![.\w$])(?:confirm|prompt|alert)\s*\(/g;
const nativeHits = [];
for (const file of listJsFiles(WEB)) {
  const rel = file.slice(ROOT.length + 1).replace(/\\/g, "/");
  if (rel === "web/core.js") continue; // gmDialog 内部实现与注释
  const lines = readFileSync(file, "utf8").split(/\r?\n/);
  lines.forEach((raw, idx) => {
    const line = raw.trim();
    if (!line || line.startsWith("//") || line.startsWith("*") || line.startsWith("/*")) return;
    // 去掉行尾注释后再匹配，避免注释里的示例误报
    const code = line.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/, "");
    NATIVE_DIALOG.lastIndex = 0;
    let m;
    while ((m = NATIVE_DIALOG.exec(code))) {
      // 兼容对象方法定义 / 包装函数调用：允许 gmDialog.confirm / appConfirm / mConfirm（前面已由 lookbehind 排除点号）
      const before = code.slice(0, m.index);
      if (/function\s+$/.test(before)) continue;
      nativeHits.push(`${rel}:${idx + 1}: ${line.slice(0, 120)}`);
    }
  });
}
if (nativeHits.length) {
  failed += 1;
  console.error(`原生 confirm/prompt/alert 残留 ${nativeHits.length} 处（统一走 appConfirm / appPrompt / gmDialog / mConfirm）：`);
  nativeHits.slice(0, 30).forEach((h) => console.error("  " + h));
} else {
  console.log("原生弹窗门禁通过：业务代码无原生 confirm/prompt/alert");
}

/* ---------- 2. 首屏脚本体积预算 ---------- */
const html = readFileSync(resolve(WEB, "index.html"), "utf8");
const scriptRe = /<script\s+defer\s+src="\/static\/([^"]+)"/g;
let total = 0;
let count = 0;
let missing = 0;
const big = [];
let mm;
while ((mm = scriptRe.exec(html))) {
  const rel = mm[1];
  const file = resolve(WEB, rel);
  if (!existsSync(file)) { missing += 1; continue; }
  const kb = statSync(file).size / 1024;
  total += kb;
  count += 1;
  big.push([rel, kb]);
}
if (missing) {
  failed += 1;
  console.error(`index.html 引用了 ${missing} 个不存在的首屏脚本`);
}
const totalKb = Math.round(total * 10) / 10;
if (totalKb > MAX_FIRST_SCREEN_KB) {
  failed += 1;
  console.error(`首屏脚本超预算：${totalKb} KB > ${MAX_FIRST_SCREEN_KB} KB（${count} 个脚本）`);
} else {
  console.log(`首屏脚本预算通过：${count} 个脚本 · ${totalKb} KB ≤ ${MAX_FIRST_SCREEN_KB} KB`);
}
big.sort((a, b) => b[1] - a[1]);
console.log("  最大首屏脚本：" + big.slice(0, 6).map((x) => `${x[0]} ${Math.round(x[1])}KB`).join(" · "));
const oversize = big.filter((x) => x[1] > MAX_SINGLE_SCRIPT_KB);
if (oversize.length) {
  failed += 1;
  console.error(`单个首屏脚本超预算（> ${MAX_SINGLE_SCRIPT_KB}KB）：`
    + oversize.map((x) => `${x[0]} ${Math.round(x[1])}KB`).join(" · "));
} else {
  console.log(`单脚本预算通过：最大 ${Math.round(big[0] ? big[0][1] : 0)} KB ≤ ${MAX_SINGLE_SCRIPT_KB} KB`);
}

/* ---------- 3. 模态契约 / 焦点顺序 / 读屏区域（UX-17 / UX-22） ---------- */
// 先剥掉 script / style 内容，避免内联脚本字符串里的 HTML 片段误报
const htmlMarkup = html.replace(/<script[\s\S]*?<\/script>/gi, "").replace(/<style[\s\S]*?<\/style>/gi, "");
const tagRe = /<([a-zA-Z][\w-]*)([^>]*)>/g;
const modalIssues = [];
const noName = [];
const positiveTab = [];
let tm;
while ((tm = tagRe.exec(htmlMarkup))) {
  const tag = tm[0];
  const attrs = tm[2] || "";
  const cm = /\bclass="([^"]*)"/.exec(attrs);
  const cls = cm ? cm[1].split(/\s+/).filter(Boolean) : [];
  const hasName = /aria-label="[^"]+"/.test(attrs) || /aria-labelledby="[^"]+"/.test(attrs);
  if (cls.indexOf("modal") >= 0) {
    const idm = /\bid="([^"]*)"/.exec(attrs);
    const label = idm ? "#" + idm[1] : tag.slice(0, 40);
    if (!/role="dialog"/.test(attrs)) modalIssues.push(`${label} 缺少 role="dialog"`);
    if (!/aria-modal="true"/.test(attrs)) modalIssues.push(`${label} 缺少 aria-modal="true"`);
    if (!hasName) modalIssues.push(`${label} 缺少 aria-label / aria-labelledby`);
  }
  if (/role="dialog"/.test(attrs) && !hasName) noName.push(tag.slice(0, 120));
  const tbm = /\btabindex="(-?\d+)"/.exec(attrs);
  if (tbm && Number(tbm[1]) > 0) positiveTab.push(tag.slice(0, 120));
}
if (modalIssues.length) {
  failed += 1;
  console.error(`静态模态契约不完整 ${modalIssues.length} 处：`);
  modalIssues.slice(0, 20).forEach((t) => console.error("  " + t));
} else {
  console.log("模态契约门禁通过：静态 .modal 均有 role=dialog + aria-modal + 可访问名称");
}
if (noName.length) {
  failed += 1;
  console.error(`role="dialog" 缺少可访问名称 ${noName.length} 处：`);
  noName.slice(0, 10).forEach((t) => console.error("  " + t));
} else {
  console.log("对话框语义门禁通过：静态 role=dialog 均有 aria-label / aria-labelledby");
}
if (positiveTab.length) {
  failed += 1;
  console.error(`静态 HTML 出现正数 tabindex（会打乱 Tab 顺序）${positiveTab.length} 处：`);
  positiveTab.slice(0, 10).forEach((t) => console.error("  " + t));
} else {
  console.log("焦点顺序门禁通过：静态 HTML 无正数 tabindex");
}
const liveRegions = ["sr-status", "sr-stream"].filter((id) => !new RegExp(`id="${id}"[^>]*aria-live="polite"`).test(htmlMarkup));
if (liveRegions.length) {
  failed += 1;
  console.error(`缺少读屏 live 区域：${liveRegions.map((id) => "#" + id).join("、")}`);
} else {
  console.log("读屏区域门禁通过：#sr-status / #sr-stream 均存在且 aria-live=polite");
}

/* ---------- 4. 懒加载失败不得静默吞掉（UX-08） ---------- */
const EMPTY_CATCH = /\.catch\(\s*(?:\(\s*\w*\s*\)|\w+)\s*=>\s*\{\s*\}\s*\)/;
const silentLoads = [];
for (const file of listJsFiles(WEB)) {
  const rel = file.slice(ROOT.length + 1).replace(/\\/g, "/");
  if (!rel.startsWith("web/") || rel.startsWith("web/m/")) continue;
  const lines = readFileSync(file, "utf8").split(/\r?\n/);
  lines.forEach((raw, idx) => {
    if (!raw.includes("gmLoadGroup")) return;
    for (let j = idx; j < Math.min(lines.length, idx + 6); j += 1) {
      if (EMPTY_CATCH.test(lines[j]) && !lines[j].includes("/*")) {
        silentLoads.push(`${rel}:${j + 1}: ${lines[j].trim().slice(0, 120)}`);
        break;
      }
      if (j > idx && /;\s*$/.test(lines[j - 1].trim())) break;
    }
  });
}
if (silentLoads.length) {
  failed += 1;
  console.error(`懒加载失败被空 catch 吞掉 ${silentLoads.length} 处（加提示 / 重试，或写明可忽略原因）：`);
  silentLoads.slice(0, 20).forEach((h) => console.error("  " + h));
} else {
  console.log("懒加载失败处理门禁通过：gmLoadGroup 调用无空 catch");
}

/* ---------- 5. 统一浮层管理器接入（UX-09） ---------- */
const OVERLAY_FILES = ["web/palette.js", "web/auto.js", "web/composer-cap.js", "web/askkit.js",
  "web/selkit.js", "web/ide-palette.js", "web/ide-tree.js", "web/git.js"];
const needOverlay = OVERLAY_FILES.filter((f) => existsSync(resolve(ROOT, f)));
const missingOverlay = needOverlay.filter((f) => !readFileSync(resolve(ROOT, f), "utf8").includes("gmOverlay.open"));
if (missingOverlay.length) {
  failed += 1;
  console.error(`浮层未接入 gmOverlay.open：${missingOverlay.join(", ")}`);
} else {
  console.log("浮层管理门禁通过：命令 / 通知 / 能力 / AskKit / SelKit / IDE 面板已接入 gmOverlay");
}

/* ---------- 6. 术语统一（UX-13） ---------- */
const BANNED_TERMS = [
  ["文件助手", "统一用 Agent（首次出现可写 Agent（文件助手））"],
  ["能力面板", "统一叫「能力浮层」"],
];
const termHits = [];
for (const [term, hint] of BANNED_TERMS) {
  const idx = html.indexOf(term);
  if (idx >= 0) {
    const line = html.slice(0, idx).split(/\r?\n/).length;
    termHits.push(`web/index.html:${line} 出现「${term}」→ ${hint}`);
  }
}
if (termHits.length) {
  failed += 1;
  console.error(`术语漂移 ${termHits.length} 处：`);
  termHits.forEach((h) => console.error("  " + h));
} else {
  console.log("术语门禁通过：界面文案未出现弃用术语");
}

/* ---------- 7. P2 资产存在性（防止可访问性 / 性能 / 搜索 / 交接回退） ---------- */
const P2_ASSETS = [
  ["web/graph-view.js", "gmGraphMountSummary", "图谱文字摘要 / 数据表"],
  ["web/knowledge.js", "gmGraphMountSummary", "知识库图谱摘要 / 降级"],
  ["web/notes.js", "gmGraphMountSummary", "笔记侧栏图谱摘要"],
  ["web/notes-graph.js", "gmGraphMountSummary", "笔记主图谱摘要"],
  ["web/rich-media.js", "chartDataTable", "图表数据表"],
  ["web/hall-stock.js", "STOCK_CHART_MAX_BARS", "行情图降级与文字摘要"],
  ["web/stream/stream-core.js", "gmAnnounceStream", "流式正文节流播报"],
  ["web/core.js", "gmAnnounceStream", "节流播报实现"],
  ["web/palette.js", "/api/session/search", "会话全文搜索"],
  ["web/palette.js", "/api/notes/search", "笔记搜索"],
  ["web/palette.js", "/api/codeindex/search", "代码索引搜索"],
  ["web/handoff.js", "/api/mobile/handoff", "桌面端手机交接"],
  ["web/m/app.js", "/api/mobile/handoff", "手机端交接同步"],
  ["web/auto.js", "NOTIFY_CENTER_PAGE", "通知中心分页"],
  ["web/hotkeys.js", "HK_PRESETS", "快捷键预设方案"],
];
const assetMissing = [];
for (const [rel, needle, label] of P2_ASSETS) {
  const file = resolve(ROOT, rel);
  if (!existsSync(file)) { assetMissing.push(`${rel} 不存在（${label}）`); continue; }
  if (!readFileSync(file, "utf8").includes(needle)) assetMissing.push(`${rel} 缺少 ${needle}（${label}）`);
}
if (assetMissing.length) {
  failed += 1;
  console.error(`P2 资产缺失 ${assetMissing.length} 处：`);
  assetMissing.forEach((h) => console.error("  " + h));
} else {
  console.log(`P2 资产门禁通过：${P2_ASSETS.length} 项可访问性 / 性能 / 搜索 / 交接资产就位`);
}

if (failed) {
  console.error(`\nUX 门禁失败：${failed} 项`);
  process.exit(1);
}
console.log("UX 静态门禁全部通过");
