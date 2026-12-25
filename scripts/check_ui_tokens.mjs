#!/usr/bin/env node
/**
 * UI 令牌 / 对比度 / 触控目标静态验收（方案 06）：
 * - 浅色 / 深色 / 高对比四套组合下，正文、过程、语义色与背景达到 WCAG AA（≥4.5:1）；
 * - 移动端粗指针（pointer: coarse）关键控件命中区 ≥44px。
 * 只读 CSS，不启动浏览器。
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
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
  { name: "浅色", vars: resolveVars({ ...lightVars, ...procBase }) },
  { name: "深色", vars: resolveVars({ ...darkVars, ...procBase, ...procDark }) },
  { name: "浅色高对比", vars: resolveVars({ ...lightHigh, ...procBase, ...procLightHigh }) },
  { name: "深色高对比", vars: resolveVars({ ...darkHigh, ...procBase, ...procDark, ...procDarkHigh }) },
];

const pairs = [
  ["--text", "--bg", "正文 / 画布"],
  ["--text-dim", "--bg", "次要文字 / 画布"],
  ["--text-mute", "--bg", "弱提示 / 画布"],
  ["--text-dim", "--bg-side", "次要文字 / 侧栏底"],
  ["--text-mute", "--bg-side", "弱提示 / 侧栏底"],
  ["--text-dim", "--bg-hover", "次要文字 / 悬停底"],
  ["--text-mute", "--bg-hover", "弱提示 / 悬停底"],
  ["--on-accent", "--accent", "强调底前景 / 强调底"],
  ["--on-danger", "--danger", "危险底前景 / 危险底"],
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

/* ---------- 新增令牌完整性 & 高对比覆盖 ---------- */
const REQUIRED_TOKENS = [
  "--rail-w", "--topbar-h", "--modal-sm", "--modal-md", "--modal-lg", "--modal-xl",
  "--on-danger", "--ok-strong", "--warn-strong", "--ease-in", "--brand-from", "--brand-to",
  "--card-bg", "--card-border", "--card-shadow", "--ctl-bg", "--ctl-border", "--ctl-focus",
  "--banner-bg", "--banner-line", "--theme-preview-light-bg", "--theme-preview-dark-bg",
  "--home-w", "--ambient-1", "--ambient-2", "--ambient-3", "--spot-color", "--spot-size",
  "--lift-y", "--lift-shadow", "--sheen", "--logo-glow",
];
for (const key of REQUIRED_TOKENS) {
  if (!(key in baseVars)) {
    failed += 1;
    console.error(`令牌缺失：tokens.css :root 需要定义 ${key}`);
  }
}
const hcLight = varsOf(blockOf(tokensCss, 'html[data-theme="light"][data-contrast="high"]'));
const hcDark = varsOf(blockOf(tokensCss, 'html[data-theme="dark"][data-contrast="high"]'));
for (const key of ["--text-dim", "--text-mute", "--border-subtle", "--border", "--border-strong", "--accent", "--accent-hover", "--danger", "--ok", "--warn"]) {
  if (!(key in hcLight)) {
    failed += 1;
    console.error(`高对比覆盖缺失：浅色高对比块缺少 ${key}`);
  }
  if (!(key in hcDark)) {
    failed += 1;
    console.error(`高对比覆盖缺失：深色高对比块缺少 ${key}`);
  }
}
for (const key of ["--on-accent", "--on-danger"]) {
  if (!(key in hcDark)) {
    failed += 1;
    console.error(`高对比覆盖缺失：深色高对比块缺少 ${key}`);
  }
}
/* Soft-tech：高对比下氛围层 / 指针高光必须退化为 transparent，避免装饰压过信息 */
for (const key of ["--ambient-1", "--ambient-2", "--ambient-3", "--spot-color"]) {
  if (hcLight[key] !== "transparent") {
    failed += 1;
    console.error(`高对比退化缺失：浅色高对比块 ${key} 应为 transparent`);
  }
  if (hcDark[key] !== "transparent") {
    failed += 1;
    console.error(`高对比退化缺失：深色高对比块 ${key} 应为 transparent`);
  }
}

/* ---------- 业务 CSS 字面量棘轮（只允许下降；tokens.css 豁免） ----------
   统计 7 类散落字面量：hex 色值 / rgb() hsl 字面量 / px 圆角 / px 字号 /
   手写阴影 / z-index 字面量 / 手写动效时长。
   基线在 scripts/ui_tokens_baseline.json；任何文件任一指标高于基线即失败，
   新文件带违规按 0 基线处理。清理后用 --update-baseline 收紧基线。 */
const BASELINE_PATH = resolve(ROOT, "scripts/ui_tokens_baseline.json");
const METRIC_KEYS = ["hex", "colorFn", "radiusPx", "fontSizePx", "shadowLiteral", "zIndexLiteral", "durationLiteral"];
function scanCssLiterals() {
  const dir = resolve(ROOT, "web/css");
  const out = {};
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".css") && x !== "tokens.css").sort()) {
    const raw = readFileSync(join(dir, f), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const count = (re) => (raw.match(re) || []).length;
    const metrics = {
      hex: count(/#[0-9a-fA-F]{3,8}\b/g),
      colorFn: count(/\b(?:rgba?|hsla?)\(/g),
      radiusPx: count(/border-radius\s*:[^;}]*\d+px/g),
      fontSizePx: count(/font-size\s*:\s*[\d.]+px/g),
      shadowLiteral: (raw.match(/box-shadow\s*:\s*([^;}]+)/g) || []).filter((decl) => {
        const v = decl.replace(/^box-shadow\s*:\s*/, "").trim();
        return !/^var\(/.test(v) && !/^(none|inherit|unset)$/i.test(v);
      }).length,
      zIndexLiteral: count(/z-index\s*:\s*-?\d+/g),
      durationLiteral: count(/transition(?:-[a-z]+)?\s*:[^;}]*\d+(?:\.\d+)?m?s/g),
    };
    if (METRIC_KEYS.some((k) => metrics[k] > 0)) out[f] = metrics;
  }
  return out;
}
function totalsOf(files) {
  const t = {};
  for (const k of METRIC_KEYS) t[k] = 0;
  for (const m of Object.values(files)) for (const k of METRIC_KEYS) t[k] += m[k] || 0;
  return t;
}
const currentLiterals = scanCssLiterals();
const UPDATE_BASELINE = process.argv.includes("--update-baseline");
if (UPDATE_BASELINE) {
  const payload = {
    note: "业务 CSS 字面量棘轮基线（check_ui_tokens.mjs 仅允许下降；tokens.css 豁免）。清理后用 --update-baseline 收紧。",
    updated: "2026-12-25",
    totals: totalsOf(currentLiterals),
    files: currentLiterals,
  };
  writeFileSync(BASELINE_PATH, JSON.stringify(payload, null, 2) + "\n", "utf8");
  console.log(`已更新字面量棘轮基线：${currentLiterals ? Object.keys(currentLiterals).length : 0} 个文件 → scripts/ui_tokens_baseline.json`);
} else if (!existsSync(BASELINE_PATH)) {
  failed += 1;
  console.error("缺少 scripts/ui_tokens_baseline.json（先运行 node scripts/check_ui_tokens.mjs --update-baseline）");
} else {
  let base = null;
  try { base = JSON.parse(readFileSync(BASELINE_PATH, "utf8")); } catch (e) { base = null; }
  if (!base || typeof base.files !== "object") {
    failed += 1;
    console.error("字面量基线无法解析：scripts/ui_tokens_baseline.json");
  } else {
    const files = new Set([...Object.keys(base.files), ...Object.keys(currentLiterals)]);
    for (const f of [...files].sort()) {
      const cur = currentLiterals[f] || {};
      const lim = base.files[f] || {};
      for (const k of METRIC_KEYS) {
        const c = cur[k] || 0;
        const b = lim[k] || 0;
        if (c > b) {
          failed += 1;
          console.error(`字面量回流：${f} 的 ${k} = ${c} > 基线 ${b}（请改用令牌 / 更新样式；清理后可 --update-baseline）`);
        }
      }
    }
    const t = totalsOf(currentLiterals);
    console.log("字面量棘轮（只减不增）：" + METRIC_KEYS.map((k) => `${k} ${t[k]}`).join(" · "));
  }
}

for (const line of rows) console.log(line);
if (failed) {
  console.error(`\nUI 令牌 / 触控检查失败：${failed} 项`);
  process.exit(1);
}
console.log(`UI 令牌 / 对比度（${rows.length} 项）、触控目标与字面量棘轮检查通过`);
