#!/usr/bin/env node
/**
 * UI 令牌 / 对比度 / 触控目标静态验收（方案 06）：
 * - 浅色 / 深色 / 高对比四套组合下，正文、过程、语义色与背景达到 WCAG AA（≥4.5:1）；
 * - 移动端粗指针（pointer: coarse）关键控件命中区 ≥44px。
 * 只读 CSS，不启动浏览器。
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tokensCss = readFileSync(resolve(ROOT, "web/css/tokens.css"), "utf8");
const chatCss = readFileSync(resolve(ROOT, "web/css/base-chat.css"), "utf8");

function stripComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

function blockOf(css, selector) {
  const clean = stripComments(css);
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = new RegExp("(?:^|\\n)\\s*" + esc + "\\s*\\{").exec(clean);
  if (!m) return "";
  const brace = clean.indexOf("{", m.index);
  let depth = 0;
  for (let i = brace; i < clean.length; i += 1) {
    if (clean[i] === "{") depth += 1;
    else if (clean[i] === "}") {
      depth -= 1;
      if (depth === 0) return clean.slice(brace + 1, i);
    }
  }
  return "";
}

function varsOf(block, into = {}) {
  const re = /(--[\w-]+)\s*:\s*([^;]+);/g;
  let m;
  while ((m = re.exec(block))) into[m[1]] = m[2].trim();
  return into;
}

function resolveVars(map) {
  const out = { ...map };
  for (let pass = 0; pass < 4; pass += 1) {
    for (const k of Object.keys(out)) {
      out[k] = out[k].replace(/var\(\s*(--[\w-]+)\s*(?:,[^)]+)?\)/g, (m, name) => out[name] || m);
    }
  }
  return out;
}

function parseColor(raw) {
  const s = String(raw || "").trim();
  let m = /^#([0-9a-f]{3})$/i.exec(s);
  if (m) {
    const h = m[1];
    return [parseInt(h[0] + h[0], 16), parseInt(h[1] + h[1], 16), parseInt(h[2] + h[2], 16)];
  }
  m = /^#([0-9a-f]{6})$/i.exec(s);
  if (m) {
    const h = m[1];
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
  }
  m = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)\s*(?:[,/]\s*([\d.]+))?\)$/i.exec(s);
  if (m) return [Number(m[1]), Number(m[2]), Number(m[3])];
  return null;
}

function luminance(rgb) {
  const [r, g, b] = rgb.map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a, b) {
  const la = luminance(a);
  const lb = luminance(b);
  const hi = Math.max(la, lb);
  const lo = Math.min(la, lb);
  return (hi + 0.05) / (lo + 0.05);
}

const baseVars = resolveVars(varsOf(blockOf(tokensCss, ":root")));
const lightVars = resolveVars({ ...baseVars, ...varsOf(blockOf(tokensCss, 'html[data-theme="light"]')) });
const darkVars = resolveVars({ ...baseVars, ...varsOf(blockOf(tokensCss, 'html[data-theme="dark"]')) });
const lightHigh = resolveVars({
  ...lightVars,
  ...varsOf(blockOf(tokensCss, 'html[data-theme="light"][data-contrast="high"]')),
});
const darkHigh = resolveVars({
  ...darkVars,
  ...varsOf(blockOf(tokensCss, 'html[data-theme="dark"][data-contrast="high"]')),
});

const procBase = varsOf(blockOf(chatCss, ".process-fold"));
const procDark = varsOf(blockOf(chatCss, "html[data-theme=\"dark\"] .process-fold"));
const procLightHigh = varsOf(blockOf(chatCss, "html[data-theme=\"light\"][data-contrast=\"high\"] .process-fold"));
const procDarkHigh = varsOf(blockOf(chatCss, "html[data-theme=\"dark\"][data-contrast=\"high\"] .process-fold"));

const scenarios = [
  { name: "浅色", vars: { ...lightVars, ...procBase } },
  { name: "深色", vars: { ...darkVars, ...procDark } },
  { name: "浅色高对比", vars: { ...lightHigh, ...procBase, ...procLightHigh } },
  { name: "深色高对比", vars: { ...darkHigh, ...procDark, ...procDarkHigh } },
];

const pairs = [
  ["--text", "--bg", "正文 / 画布"],
  ["--text-dim", "--bg", "次要文字 / 画布"],
  ["--text-mute", "--bg", "弱提示 / 画布"],
  ["--text-dim", "--bg-side", "次要文字 / 侧栏底"],
  ["--text-mute", "--bg-side", "弱提示 / 侧栏底"],
  ["--proc-ink-2", "--proc-surface", "过程正文 / 过程底"],
  ["--proc-ink-3", "--proc-surface", "过程辅助 / 过程底"],
  ["--proc-accent-text", "--proc-surface", "过程强调 / 过程底"],
  ["--ok", "--bg", "成功语义 / 画布"],
  ["--warn", "--bg", "警告语义 / 画布"],
  ["--danger", "--bg", "失败语义 / 画布"],
  ["--accent", "--bg", "强调色 / 画布"],
];

let failed = 0;
const rows = [];
for (const sc of scenarios) {
  for (const [fgKey, bgKey, label] of pairs) {
    const fg = parseColor(sc.vars[fgKey]);
    const bg = parseColor(sc.vars[bgKey]);
    if (!fg || !bg) {
      failed += 1;
      console.error(`[${sc.name}] ${label}：无法解析 ${fgKey}=${sc.vars[fgKey]} / ${bgKey}=${sc.vars[bgKey]}`);
      continue;
    }
    const ratio = contrast(fg, bg);
    const ok = ratio >= 4.5;
    if (!ok) failed += 1;
    rows.push(`${ok ? "✓" : "✗"} [${sc.name}] ${label} ${ratio.toFixed(2)}:1`);
  }
}

// 触控目标：合并所有 pointer: coarse 媒体块检查关键控件 ≥44px
const coarseBlocks = [];
const coarseRe = /@media[^{]*\(pointer:\s*coarse\)[^{]*\{/g;
let cm;
while ((cm = coarseRe.exec(chatCss))) {
  let i = cm.index + cm[0].length;
  let depth = 1;
  while (i < chatCss.length && depth > 0) {
    if (chatCss[i] === "{") depth += 1;
    else if (chatCss[i] === "}") depth -= 1;
    i += 1;
  }
  coarseBlocks.push(chatCss.slice(cm.index, i));
}
const coarseText = coarseBlocks.join("\n");
for (const sel of [".process-fold-head", ".tool-head", ".run-filter-btn", ".run-jump", ".run-sheet-close", ".msg-act"]) {
  const ok = coarseText.includes(sel) && coarseText.includes("44px");
  if (!ok) {
    failed += 1;
    console.error(`触控目标缺失：${sel} 未在 pointer: coarse 下声明 ≥44px`);
  }
}

// 移动抽屉层级保护：#main 的 view-transition-name 会形成层叠上下文，
// 打开抽屉时若不去掉，抽屉会被 body 级遮罩盖住、无法接收触摸。
const sheetStackGuard = /body\.has-run-sheet\s+#main\s*\{[^}]*view-transition-name\s*:\s*none/.test(stripComments(chatCss));
if (!sheetStackGuard) {
  failed += 1;
  console.error("移动抽屉层级保护缺失：body.has-run-sheet #main 需声明 view-transition-name: none");
}

for (const line of rows) console.log(line);
if (failed) {
  console.error(`\nUI 令牌 / 触控检查失败：${failed} 项`);
  process.exit(1);
}
console.log(`UI 令牌 / 对比度（${rows.length} 项）与触控目标检查通过`);
