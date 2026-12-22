/**
 * P6 / T4 · K 一致与可预期矩阵（从 parity 报告提取，零依赖）
 *
 * 分类：恢复与工作区 / 焦点归还与键盘 / 快捷键与命令一致 / 冲突、撤销与事务 / 草稿与数据安全。
 * 输出每类通过数与总体 proxy 成功率；任一项缺失或未通过 => exit 1。
 *
 * 用法：
 *   node scripts/check_ide_consistency.mjs [--file data/eval/ide-ux/parity-report.json] [--json]
 *   node scripts/check_ide_consistency.mjs --self-test
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf('--' + name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const JSON_OUT = args.includes('--json');
const MATRIX = [
  { key: 'recovery', name: '恢复与工作区', ids: [
    'd13.workspace_restore_tabs', 'd13.workspace_snapshot_migration',
    'p5.draft_backup_and_restore', 'p5.recovery_validation_copy_discard_crash',
  ] },
  { key: 'focus_keyboard', name: '焦点归还与键盘', ids: [
    'd13.palette_focus_restore', 'd01.tree_keyboard_menu_retry', 'p5.keyboard_tab_panel_paths',
    'p5.focus_return_matrix',
  ] },
  { key: 'shortcuts_commands', name: '快捷键与命令一致', ids: [
    'd13.command_center_single_source', 'd13.command_key_hints_and_reasons', 'd13.palette_runtime',
    'd11.review_shortcuts_commands', 'p2.guide_and_hud',
  ] },
  { key: 'conflict_undo', name: '冲突 / 撤销 / 事务', ids: [
    'd03.conflict_three_way', 'd04.replace_dry_run_cancel', 'd04.replace_transaction_undo',
    'd11.review_whole_undo', 'd11.review_batch_confirm_consistency', 'd11.review_batch_failure_rollback',
    'd11.inline_draft_apply_undo',
  ] },
  { key: 'draft_safety', name: '草稿与数据安全', ids: [
    'd03.unsaved_close_guard', 'p5.draft_backup_and_restore', 'p5.draft_integrity_version_migration',
    'p5.recovery_unknown_retry_timing', 'p5.recovery_validation_copy_discard_crash',
  ] },
];

export function buildMatrix(report) {
  const checks = Array.isArray(report && report.checks) ? report.checks : [];
  const byId = new Map(checks.map((c) => [c.id, c]));
  const categories = MATRIX.map((cat) => {
    const rows = cat.ids.map((id) => {
      const c = byId.get(id);
      return { id, present: !!c, ok: !!(c && c.ok), detail: c ? c.detail : '缺失' };
    });
    const passed = rows.filter((r) => r.ok).length;
    return { key: cat.key, name: cat.name, total: rows.length, passed, met: passed === rows.length, rows };
  });
  const total = categories.reduce((s, c) => s + c.total, 0);
  const passed = categories.reduce((s, c) => s + c.passed, 0);
  return {
    schema: 1, phase: 'P6-T4', matrix: 'K 一致与可预期',
    ok: total > 0 && passed === total,
    proxy_success_rate: total ? Number((passed / total).toFixed(4)) : 0,
    passed, total,
    categories,
    note: 'proxy 为自动化场景通过率，可作 K 维度基线；仍需 n≥8 真实用户验证，不替代主观/场景研究。',
  };
}

function synthetic(ok = true) {
  const checks = [];
  const seen = new Set();
  MATRIX.forEach((c) => c.ids.forEach((id) => { if (!seen.has(id)) { seen.add(id); checks.push({ id, ok: true, detail: 'ok' }); } }));
  if (!ok) checks.find((c) => c.id === 'd13.palette_focus_restore').ok = false;
  return { checks };
}

if (args.includes('--self-test')) {
  const good = buildMatrix(synthetic(true));
  const bad = buildMatrix(synthetic(false));
  const pass = good.ok === true && good.proxy_success_rate === 1 && bad.ok === false;
  console.log(JSON.stringify({ self_test: pass ? 'PASS' : 'FAIL', good: good.ok, bad: bad.ok }));
  process.exit(pass ? 0 : 1);
}
const file = arg('file', 'data/eval/ide-ux/parity-report.json');
const full = path.isAbsolute(file) ? file : path.join(ROOT, file);
if (!existsSync(full)) { console.error('缺少 parity 报告：' + file); process.exit(1); }
let report = null;
try { report = JSON.parse(readFileSync(full, 'utf8')); } catch (e) { console.error('无法解析 parity 报告'); process.exit(1); }
const out = buildMatrix(report);
if (JSON_OUT) console.log(JSON.stringify(out, null, 2));
else {
  console.log('K 一致与可预期矩阵（T4）· proxy=' + out.proxy_success_rate + ' (' + out.passed + '/' + out.total + ')');
  out.categories.forEach((c) => {
    console.log(`  ${c.met ? 'PASS' : 'FAIL'} ${c.name}：${c.passed}/${c.total}`);
    c.rows.filter((r) => !r.ok).forEach((r) => console.log('     - ' + r.id + '：' + (r.present ? String(r.detail).slice(0, 100) : '缺失')));
  });
}
process.exit(out.ok ? 0 : 1);
