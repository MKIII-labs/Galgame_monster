/**
 * 运行时代码行数盘点与预算门禁（阶段 2 结构收敛用）。
 *
 * 口径：手写运行时产品源码 = TS 服务端（ts/apps + ts/packages/shared/src）
 *       + Web JS（web/**\/*.js，排除 vendor 与 mobile m/）
 *       + Web CSS（web/css/**\/*.css）
 *       + Web HTML（web/**\/*.html）
 * 不计：测试与夹具（ts/tests）、脚本（scripts/）、预设技能与资产（resources/）、
 *       vendor、data/docs/dist/runtime。
 *
 * 用法：
 *   node scripts/loc_budget.mjs
 *   node scripts/loc_budget.mjs --enforce --budget scripts/loc_budget.json
 *   node scripts/loc_budget.mjs --out scripts/loc_budget.json
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};
const ENFORCE = process.argv.includes('--enforce');
const OUT = arg('out', '');
const BUDGET = arg('budget', 'scripts/loc_budget.json');

function walk(dir, exts, out = []) {
  if (!existsSync(dir)) return out;
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (['vendor', 'node_modules', '.git', 'm'].includes(ent.name)) continue;
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(p, exts, out);
    else if (exts.some((e) => ent.name.endsWith(e))) out.push(p);
  }
  return out;
}
const countLines = (files) => files.reduce((sum, f) => sum + readFileSync(f, 'utf8').split('\n').length, 0);

const areas = {
  'ts-server': [
    ...walk(path.join(ROOT, 'ts/apps'), ['.ts']),
    ...walk(path.join(ROOT, 'ts/packages/shared/src'), ['.ts']),
  ],
  'web-js': walk(path.join(ROOT, 'web'), ['.js']),
  'web-css': walk(path.join(ROOT, 'web/css'), ['.css']),
  'web-html': walk(path.join(ROOT, 'web'), ['.html']),
};
const rows = {};
let total = 0;
for (const [k, files] of Object.entries(areas)) {
  const lines = countLines(files);
  rows[k] = { files: files.length, lines };
  total += lines;
}
const report = {
  generated_at: new Date().toISOString(),
  scope: 'runtime source only（不含 tests / fixtures / vendor / presets / scripts / docs）',
  total,
  areas: rows,
};
console.log(JSON.stringify(report, null, 2));
if (OUT) {
  writeFileSync(path.resolve(ROOT, OUT), JSON.stringify(report, null, 2) + '\n', 'utf8');
  console.log('已写入 ' + OUT);
}
if (ENFORCE) {
  const budgetPath = path.resolve(ROOT, BUDGET);
  if (!existsSync(budgetPath)) {
    console.error(`缺少预算文件：${BUDGET}`);
    process.exitCode = 1;
  } else {
    const budget = JSON.parse(readFileSync(budgetPath, 'utf8'));
    let failed = false;
    if (budget.total && total > budget.total) {
      console.error(`总运行时代码超出预算：${total} > ${budget.total}`);
      failed = true;
    }
    for (const [k, b] of Object.entries(budget.areas || {})) {
      const cur = rows[k] ? rows[k].lines : 0;
      if (cur > b) {
        console.error(`${k} 超出预算：${cur} > ${b}`);
        failed = true;
      }
    }
    if (!failed) console.log('LOC 预算检查通过');
    else process.exitCode = 1;
  }
}
