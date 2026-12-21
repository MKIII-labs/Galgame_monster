/**
 * IDE 体验优化方案的专属代码预算与复杂度门禁（M0 护栏）。
 *
 * 统计边界（防「搬家」）：
 *   web/ide-*.js（含新拆出的 ide-kernel.js / ide-palette.js 等）
 *   + web/ide/**\/*.js / *.css（后续懒加载模块）
 *   + web/git.js + web/css/ide.css
 * 不含：vendor、后端、测试脚本；不计功能删除或改名挪走。
 *
 * 用法：
 *   node scripts/check_ide_budget.mjs                 # 只报告
 *   node scripts/check_ide_budget.mjs --phase m1      # 按阶段预算门禁（超限退出码 1）
 *   node scripts/check_ide_budget.mjs --phase m5 --json
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const PHASE = arg('phase', '');
const JSON_OUT = args.includes('--json');

// 与 ide-ux-optimization-plan §6 的阶段闸门一致（行数硬门；M5 目标 4,780）
const PHASE_BUDGETS = {
  m0: 9643,
  m1: 10400,
  m2: 8300,
  m3: 6700,
  m4: 5200,
  m5: 4821,
};

function collectIdeFiles() {
  const out = [];
  const web = path.join(ROOT, 'web');
  for (const ent of readdirSync(web, { withFileTypes: true })) {
    const rel = path.join('web', ent.name);
    if (ent.isFile() && /^ide-.*\.js$/.test(ent.name)) out.push(path.join(ROOT, rel));
    else if (ent.isFile() && ent.name === 'git.js') out.push(path.join(ROOT, rel));
    else if (ent.isDirectory() && ent.name === 'ide') {
      const walk = (dir) => {
        for (const sub of readdirSync(dir, { withFileTypes: true })) {
          const p = path.join(dir, sub.name);
          if (sub.isDirectory()) walk(p);
          else if (/\.(js|css)$/.test(sub.name)) out.push(p);
        }
      };
      walk(path.join(web, 'ide'));
    }
  }
  const cssIde = path.join(web, 'css', 'ide.css');
  if (existsSync(cssIde)) out.push(cssIde);
  return out.sort();
}

const files = collectIdeFiles();
const rows = [];
let totalLines = 0;
let totalBytes = 0;
let scopeText = '';

for (const file of files) {
  const text = readFileSync(file, 'utf8');
  scopeText += '\n' + text;
  const lines = text.split(/\r?\n/).length;
  const bytes = Buffer.byteLength(text, 'utf8');
  rows.push({ file: path.relative(ROOT, file).replace(/\\/g, '/'), lines, bytes });
  totalLines += lines;
  totalBytes += bytes;
}

// 复杂度指标（粗略但可复现，用于趋势观察）
function countTopLevelFunctions(text) {
  const lines = text.split(/\r?\n/);
  const starts = [];
  lines.forEach((l, i) => { if (/^(async )?function [A-Za-z0-9_$]+/.test(l)) starts.push(i); });
  const lens = [];
  for (let i = 0; i < starts.length; i += 1) {
    const end = i + 1 < starts.length ? starts[i + 1] : lines.length;
    lens.push(end - starts[i]);
  }
  return { count: lens.length, over80: lens.filter((n) => n > 80).length, max: lens.length ? Math.max(...lens) : 0 };
}
const corePath = path.join(ROOT, 'web', 'ide-core.js');
const core = existsSync(corePath) ? readFileSync(corePath, 'utf8') : '';
const fnStats = countTopLevelFunctions(core);
const metrics = {
  innerHtmlAssignments: (scopeText.match(/\.innerHTML\s*=/g) || []).length,
  addEventListenerCalls: (scopeText.match(/addEventListener\s*\(/g) || []).length,
  apiCalls: (scopeText.match(/\bapi\s*\(/g) || []).length,
  localStorageUses: (scopeText.match(/\blocalStorage\b/g) || []).length,
  coreTopLevelFunctions: fnStats.count,
  coreFunctionsOver80: fnStats.over80,
  coreLongestFunction: fnStats.max,
};

const report = {
  generated_at: new Date().toISOString(),
  scope: 'IDE 产品代码（web/ide-*.js + web/ide/** + web/git.js + web/css/ide.css；不含 vendor / 后端 / 测试）',
  totalLines,
  totalBytes,
  rows,
  metrics,
  phaseBudgets: PHASE_BUDGETS,
  targetM5: { hardLines: PHASE_BUDGETS.m5, targetLines: 4780, reductionFromM0: ((9643 - 4780) / 9643 * 100).toFixed(1) + '%' },
};

if (JSON_OUT) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log('IDE 代码预算报告 · ' + report.scope);
  for (const r of rows) console.log(`  ${r.file.padEnd(32)} ${String(r.lines).padStart(6)} 行  ${(r.bytes / 1024).toFixed(1)} KB`);
  console.log(`  合计 ${totalLines} 行 / ${(totalBytes / 1024).toFixed(1)} KB`);
  console.log(`复杂度：ide-core 顶层函数 ${metrics.coreTopLevelFunctions}（>80 行 ${metrics.coreFunctionsOver80}，最长 ${metrics.coreLongestFunction} 行）；innerHTML 赋值 ${metrics.innerHtmlAssignments}；addEventListener ${metrics.addEventListenerCalls}；api() ${metrics.apiCalls}；localStorage ${metrics.localStorageUses}`);
  console.log('阶段预算：' + Object.entries(PHASE_BUDGETS).map(([k, v]) => `${k.toUpperCase()} ≤ ${v}`).join(' · '));
  console.log(`M5 目标：≤ 4,780 行（硬门 ${PHASE_BUDGETS.m5}；相对 M0 基线 9,643 行 −${report.targetM5.reductionFromM0}）`);
}

if (PHASE) {
  const key = PHASE.toLowerCase();
  const limit = PHASE_BUDGETS[key];
  if (!limit) {
    console.error(`未知阶段：${PHASE}（可选 ${Object.keys(PHASE_BUDGETS).join(' / ')}）`);
    process.exitCode = 1;
  } else if (totalLines > limit) {
    console.error(`✗ IDE 代码超出 ${key.toUpperCase()} 预算：${totalLines} > ${limit}`);
    process.exitCode = 1;
  } else {
    console.log(`✓ IDE 代码符合 ${key.toUpperCase()} 预算：${totalLines} ≤ ${limit}`);
  }
}
