/**
 * P6 / T5 · S 故障注入矩阵（≥12 场景，从 parity 报告提取，零依赖）
 *
 * 校验以下故障/异常路径都在 parity 中真实执行并通过：
 * 读取失败重试、保存冲突、未保存关闭拦截、替换 dry-run 取消、搜索取消、
 * AI 补全取消、AI 内联失败重试/Esc 取消、审阅过期、审阅批量失败回滚、
 * 预览/浏览器/Markdown 错误与超时、任务失败重试/取消、草稿恢复与外部修改/缺失校验。
 *
 * 用法：
 *   node scripts/ide_fault_matrix.mjs [--file data/eval/ide-ux/parity-report.json] [--json]
 *   node scripts/ide_fault_matrix.mjs --self-test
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
const SCENARIOS = [
  { id: 'd02.optimistic_open_nonblocking', label: '读取失败占位 + 重试' },
  { id: 'd03.conflict_three_way', label: '保存冲突三选一（取消/覆盖/重载）' },
  { id: 'd03.unsaved_close_guard', label: '未保存关闭拦截' },
  { id: 'd04.replace_dry_run_cancel', label: '替换 dry-run 取消不写盘' },
  { id: 'd04.search_view_scope_progress_cancel', label: '搜索进度/取消' },
  { id: 'd05.ai_cancel_abort', label: 'AI 补全请求取消' },
  { id: 'd11.inline_error_retry_cancel', label: 'AI 内联失败重试 / Esc 中止' },
  { id: 'd11.review_batch_failure_rollback', label: '审阅批量失败整批回滚' },
  { id: 'd11.review_expired_path', label: '审阅快照过期路径' },
  { id: 'd10.browser_error_actions', label: '预览加载失败重试/日志' },
  { id: 'd10.browser_timeout', label: '预览首帧超时恢复' },
  { id: 'd10.md_error_actions', label: 'Markdown 渲染失败重试' },
  { id: 'p4.tasks_status_cancel_retry', label: '后台任务失败原因/重试/取消' },
  { id: 'p5.draft_backup_and_restore', label: '草稿备份与恢复（不自动写盘）' },
  { id: 'p5.draft_integrity_version_migration', label: '草稿校验和 / v1→v2 迁移 / 截断标记' },
  { id: 'p5.recovery_unknown_retry_timing', label: '恢复前读盘异常不写盘 + 失败重试/耗时统计' },
  { id: 'p5.recovery_validation_copy_discard_crash', label: '外部修改/缺失校验 + 副本/丢弃/崩溃回退' },
];

export function buildFaultMatrix(report) {
  const checks = Array.isArray(report && report.checks) ? report.checks : [];
  const byId = new Map(checks.map((c) => [c.id, c]));
  const rows = SCENARIOS.map((s) => {
    const c = byId.get(s.id);
    return { id: s.id, label: s.label, present: !!c, ok: !!(c && c.ok), detail: c ? c.detail : '缺失' };
  });
  const passed = rows.filter((r) => r.ok).length;
  return {
    schema: 1, phase: 'P6-T5', matrix: 'S 故障注入',
    ok: rows.length >= 10 && passed === rows.length,
    scenario_count: rows.length, passed,
    lost_edit_guard: rows.filter((r) => r.id === 'd03.unsaved_close_guard' || r.id === 'p5.draft_backup_and_restore').every((r) => r.ok),
    failed: rows.filter((r) => !r.ok).map((r) => r.id),
    rows,
    note: '>=10 场景自动化故障注入通过；真实崩溃/断电与 Electron 实机仍需人工冒烟。',
  };
}

function synthetic(ok = true) {
  const checks = SCENARIOS.map((s) => ({ id: s.id, ok: true, detail: 'ok' }));
  if (!ok) checks[0].ok = false;
  return { checks };
}
if (args.includes('--self-test')) {
  const good = buildFaultMatrix(synthetic(true));
  const bad = buildFaultMatrix(synthetic(false));
  const pass = good.ok === true && good.scenario_count >= 10 && bad.ok === false;
  console.log(JSON.stringify({ self_test: pass ? 'PASS' : 'FAIL', scenarios: good.scenario_count, good: good.ok, bad: bad.ok }));
  process.exit(pass ? 0 : 1);
}
const file = arg('file', 'data/eval/ide-ux/parity-report.json');
const full = path.isAbsolute(file) ? file : path.join(ROOT, file);
if (!existsSync(full)) { console.error('缺少 parity 报告：' + file); process.exit(1); }
let report = null;
try { report = JSON.parse(readFileSync(full, 'utf8')); } catch (e) { console.error('无法解析 parity 报告'); process.exit(1); }
const out = buildFaultMatrix(report);
if (JSON_OUT) console.log(JSON.stringify(out, null, 2));
else {
  console.log('S 故障注入矩阵（T5）· ' + out.passed + '/' + out.scenario_count + ' 场景通过' + (out.lost_edit_guard ? ' · 防丢失编辑守卫通过' : ''));
  out.rows.forEach((r) => console.log(`  ${r.ok ? 'PASS' : 'FAIL'} ${r.label} [${r.id}]` + (r.ok ? '' : ' — ' + (r.present ? String(r.detail).slice(0, 100) : '缺失'))));
}
process.exit(out.ok ? 0 : 1);
