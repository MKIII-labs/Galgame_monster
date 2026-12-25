/**
 * IDE 收尾门禁（P6，零依赖）。
 *
 * 进入 CI 的固定门禁：
 *   1) 代码预算 / 复杂度 / innerHTML / addEventListener / api / localStorage 计数棘轮
 *      （scripts/ide_ci_baseline.json，不得高于基线；只允许继续下降）
 *   2) Web JS 语法、UI 令牌 / 对比度 / 触控目标、快捷键单测、IDE UX 静态验收
 *   3) 若存在 parity 报告（或显式 --require-parity）：校验 13 域全部有通过项、
 *      无失败 / 未知运行时错误 / 控制台错误、检查数不低于基线、跳过数不超过基线
 *
 * 用法：
 *   node scripts/check_ide_ci.mjs                  # 静态门禁（CI 默认）
 *   node scripts/check_ide_ci.mjs --require-parity # 发布终验：必须存在 parity 报告且通过
 *   node scripts/check_ide_ci.mjs --json
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const JSON_OUT = args.includes('--json');
const REQUIRE_PARITY = args.includes('--require-parity');
const REQUIRE_PERF = args.includes('--require-perf');
const baselinePath = path.join(ROOT, 'scripts', 'ide_ci_baseline.json');
const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));
const checks = [];
function add(id, ok, detail) {
  checks.push({ id, ok: !!ok, detail: detail == null ? '' : String(detail) });
}
function runNode(script, extra = [], timeout = 120000) {
  return spawnSync(process.execPath, [path.join(ROOT, script), ...extra], {
    cwd: ROOT, encoding: 'utf8', timeout,
  });
}

/* ---------- 1. 预算 / 复杂度 / 计数器棘轮 ---------- */
const budgetRun = runNode('scripts/check_ide_budget.mjs', ['--json']);
let budget = null;
try { budget = JSON.parse(budgetRun.stdout); } catch (e) { budget = null; }
add('budget.parse', budgetRun.status === 0 && !!budget, budget ? 'ok' : '无法解析 check_ide_budget --json 输出');
let currentBudget = {};
if (budget) {
  const m = budget.metrics || {};
  currentBudget = {
    totalLines: budget.totalLines,
    coreTopLevelFunctions: m.coreTopLevelFunctions,
    coreFunctionsOver80: m.coreFunctionsOver80,
    coreLongestFunction: m.coreLongestFunction,
    innerHtmlAssignments: m.innerHtmlAssignments,
    addEventListenerCalls: m.addEventListenerCalls,
    apiCalls: m.apiCalls,
    localStorageUses: m.localStorageUses,
  };
  Object.keys(baseline.budget || {}).forEach((key) => {
    const limit = Number(baseline.budget[key]);
    const cur = Number(currentBudget[key]);
    const ok = Number.isFinite(cur) && Number.isFinite(limit) && cur <= limit;
    add('budget.' + key, ok, `${cur} / 基线上限 ${limit}`);
  });
}

/* ---------- 2. 静态套件 ---------- */
const webSyntax = runNode('scripts/check_web_syntax.mjs');
add('static.web_syntax', webSyntax.status === 0, (webSyntax.stdout || webSyntax.stderr || '').trim().split('\n').pop());
const tokens = runNode('scripts/check_ui_tokens.mjs');
add('static.ui_tokens', tokens.status === 0, (tokens.stdout || tokens.stderr || '').trim().split('\n').pop());
const hotkeys = runNode('scripts/hotkeys_test.js');
add('static.hotkeys', hotkeys.status === 0, (hotkeys.stdout || hotkeys.stderr || '').trim().split('\n').pop());
const taskSelf = runNode('scripts/ide_task_metrics.mjs', ['--self-test']);
add('static.task_probe_selftest', taskSelf.status === 0, (taskSelf.stdout || taskSelf.stderr || '').trim().split('\n').pop());
const studySelf = runNode('scripts/ux_study_score.mjs', ['--self-test']);
add('static.ux_study_selftest', studySelf.status === 0, (studySelf.stdout || studySelf.stderr || '').trim().split('\n').pop());
const consSelf = runNode('scripts/check_ide_consistency.mjs', ['--self-test']);
add('static.consistency_selftest', consSelf.status === 0, (consSelf.stdout || consSelf.stderr || '').trim().split('\n').pop());
const faultSelf = runNode('scripts/ide_fault_matrix.mjs', ['--self-test']);
add('static.fault_matrix_selftest', faultSelf.status === 0, (faultSelf.stdout || faultSelf.stderr || '').trim().split('\n').pop());
const uxRun = runNode('scripts/check_ide_ux.mjs', ['--no-write']);
const uxText = String(uxRun.stdout || '') + String(uxRun.stderr || '');
const uxMatch = /验收\s+(\d+)\/(\d+)/.exec(uxText);
const uxPassed = uxMatch ? Number(uxMatch[1]) : 0;
const uxTotal = uxMatch ? Number(uxMatch[2]) : 0;
const uxBaselineFile = path.join(ROOT, 'data', 'eval', 'ide-ux', 'baseline.json');
let uxFilePassed = null;
let uxFileTotal = null;
if (existsSync(uxBaselineFile)) {
  try {
    const b = JSON.parse(readFileSync(uxBaselineFile, 'utf8'));
    uxFilePassed = Number((b.metrics || {}).checks_passed);
    uxFileTotal = Number((b.metrics || {}).checks_total);
  } catch (e) { /* 忽略损坏的本地基线，下面用运行时输出判断 */ }
}
const uxCount = uxTotal || uxFileTotal || 0;
const uxOk = uxRun.status === 0 && uxPassed === uxTotal && uxTotal > 0
  && uxCount >= Number(baseline.gates.uxChecks)
  && (uxFileTotal == null || (uxFilePassed === uxFileTotal && uxFilePassed >= Number(baseline.gates.uxChecks)));
add('static.ide_ux', uxOk, `运行时 ${uxPassed}/${uxTotal}${uxFileTotal != null ? ` · 本地基线 ${uxFilePassed}/${uxFileTotal}` : ''} · 基线下限 ${baseline.gates.uxChecks}`);
/* ---------- 2.5 死模块 / 遗留清理（Phase 4） ---------- */
const deadSnap = !existsSync(path.join(ROOT, 'ts', 'apps', 'server', 'src', 'domain', 'agent', 'snapshot.ts'));
add('static.dead_module_cleanup', deadSnap, deadSnap ? 'snapshot.ts 已删除（跨会话历史走 ChangeStore）' : 'ts/apps/server/src/domain/agent/snapshot.ts 仍存在');

/* ---------- 3. parity 报告（可选；发布终验用 --require-parity） ---------- */
const parityPath = path.join(ROOT, 'data', 'eval', 'ide-ux', 'parity-report.json');
let paritySummary = null;
if (existsSync(parityPath) || REQUIRE_PARITY) {
  if (!existsSync(parityPath)) {
    add('parity.report', false, '缺少 data/eval/ide-ux/parity-report.json（先运行 node scripts/ide_parity.mjs）');
  } else {
    let report = null;
    try { report = JSON.parse(readFileSync(parityPath, 'utf8')); } catch (e) { report = null; }
    if (!report) {
      add('parity.report', false, 'parity 报告无法解析');
    } else {
      const s = report.summary || {};
      const total = Number(s.total || 0);
      const failed = Number(s.failed || 0);
      const skipped = Number(s.skipped || 0);
      const runtimeUnknown = Number(s.runtime_unknown || 0);
      const consoleErrors = Number(s.console_errors || 0);
      paritySummary = { total, passed: Number(s.passed || 0), failed, skipped, runtimeUnknown, consoleErrors };
      add('parity.no_failures', total > 0 && failed === 0, `${s.passed || 0}/${total} 通过，失败 ${failed}`);
      add('parity.console_runtime_clean', runtimeUnknown === 0 && consoleErrors === 0,
        `未知运行时错误=${runtimeUnknown} 控制台错误=${consoleErrors}`);
      add('parity.check_count', total >= Number(baseline.gates.parityChecks),
        `检查数 ${total} / 基线下限 ${baseline.gates.parityChecks}`);
      add('parity.skip_limit', skipped <= Number(baseline.gates.maxSkipped),
        `跳过 ${skipped} / 上限 ${baseline.gates.maxSkipped}`);
      const list = Array.isArray(report.checks) ? report.checks : [];
      const domains = [
        '1 工作区与文件树', '2 编辑器与布局', '3 打开 / 保存 / 冲突', '4 搜索与替换',
        '5 编辑器增强', '6 语言服务', '7 终端与底部面板', '8 运行与调试',
        '9 构建、检查、格式化', '10 预览、阅读与导出', '11 AI 协作与审阅',
        '12 Git 源代码管理', '13 命令、批注与外部集成',
      ];
      const missing = domains.filter((d) => !list.some((c) => c && c.ok && String(c.domain || '').includes(d)));
      add('parity.13_domains', missing.length === 0, missing.length ? ('缺少通过项：' + missing.join('、')) : '13 域均有通过项');
      const a11y = report.a11y || {};
      add('parity.a11y_clean', Number(a11y.missingNameCount || 0) === 0 && Number(a11y.smallTargetCount || 0) === 0,
        `缺名称=${Number(a11y.missingNameCount || 0)} 小命中区=${Number(a11y.smallTargetCount || 0)}`);
      const keyChecks = ['p4.absolute_latency_thresholds', 'p5.a11y_thresholds', 'p5.draft_backup_and_restore',
        'd11.review_center_nav_summary_anno', 'd04.search_view_scope_progress_cancel', 'd10.browser_lifecycle', 'd07.terminal_start_io'];
      const lacking = keyChecks.filter((id) => !list.some((c) => c && c.id === id && c.ok));
      add('parity.key_checks', lacking.length === 0, lacking.length ? ('未通过/缺失：' + lacking.join(', ')) : 'P0–P5 关键专项均在');
      const taskMetricsRun = runNode('scripts/ide_task_metrics.mjs', ['--json']);
      let tm = null;
      try { tm = JSON.parse(taskMetricsRun.stdout); } catch (e) { tm = null; }
      add('parity.task_probe', taskMetricsRun.status === 0 && !!tm && tm.ok === true,
        tm ? ('任务 1/2/5/8 探针完整=' + tm.ok + ' · 缺失=' + (tm.missing_prototype_tasks || []).join(',')
          + ' · 事件=' + tm.events_total) : '无法读取 task-metrics.json / ide_task_metrics 输出');
      const consRun = runNode('scripts/check_ide_consistency.mjs', ['--json']);
      let cons = null;
      try { cons = JSON.parse(consRun.stdout); } catch (e) { cons = null; }
      add('parity.k_consistency_matrix', consRun.status === 0 && !!cons && cons.ok === true,
        cons ? ('K 一致性 proxy=' + cons.proxy_success_rate + '（' + cons.passed + '/' + cons.total + '）') : '无法读取一致性矩阵输出');
      const faultRun = runNode('scripts/ide_fault_matrix.mjs', ['--json']);
      let fault = null;
      try { fault = JSON.parse(faultRun.stdout); } catch (e) { fault = null; }
      add('parity.s_fault_matrix', faultRun.status === 0 && !!fault && fault.ok === true && fault.lost_edit_guard === true,
        fault ? ('S 故障注入 ' + fault.passed + '/' + fault.scenario_count + ' · 防丢失守卫=' + fault.lost_edit_guard)
          : '无法读取故障注入矩阵输出');
    }
  }
}

/* ---------- 3.5 真浏览器 diff 性能回归（发布前强制：--require-perf） ---------- */
const perfPath = path.join(ROOT, 'data', 'eval', 'diff-perf', 'latest.json');
if (existsSync(perfPath) || REQUIRE_PERF) {
  if (!existsSync(perfPath)) {
    add('perf.report', false, '缺少 data/eval/diff-perf/latest.json（先运行 node scripts/diff_perf_probe.mjs --out data/eval/diff-perf/latest.json）');
  } else {
    let perf = null;
    try { perf = JSON.parse(readFileSync(perfPath, 'utf8')); } catch (e) { perf = null; }
    const basePerfPath = path.join(ROOT, 'scripts', 'diff_perf_baseline.json');
    let basePerf = null;
    try { basePerf = JSON.parse(readFileSync(basePerfPath, 'utf8')); } catch (e) { basePerf = null; }
    if (!perf || !basePerf) {
      add('perf.report', false, 'diff 性能报告或基线无法解析');
    } else {
      const ps = perf.summary || {};
      const bs = basePerf.summary || {};
      const need = ['small', 'medium', 'large', 'binary', 'batch'];
      const missing = need.filter((k) => !ps[k] || !bs[k]);
      add('perf.scenarios', missing.length === 0, missing.length ? ('缺少场景：' + missing.join(', ')) : 'small/medium/large/binary/batch 齐全');
      const over = [];
      const cap = (key, field, mult, floor) => {
        const cur = Number(ps[key] && ps[key][field]);
        const base = Number(bs[key] && bs[key][field]);
        if (!Number.isFinite(cur) || !Number.isFinite(base)) return;
        const limit = Math.max(base * mult, base + floor);
        if (cur > limit) over.push(`${key}.${field}=${cur} > ${limit.toFixed(1)}`);
      };
      cap('small', 'total_ms', 3, 400);
      cap('medium', 'total_ms', 3, 300);
      cap('large', 'total_ms', 3, 500);
      cap('large', 'fetch_ms', 3, 300);
      cap('small', 'render_ms', 4, 80);
      cap('medium', 'render_ms', 4, 80);
      cap('large', 'render_ms', 4, 100);
      cap('binary', 'total_ms', 4, 150);
      cap('batch', 'total_ms', 3, 200);
      add('perf.budgets', over.length === 0, over.length ? ('超出性能预算：' + over.join('；')) : '各场景在允许倍数内（对照 scripts/diff_perf_baseline.json）');
    }
  }
}

/* ---------- 4. 如实输出目标达成情况（不作为 CI 阻断，但与门禁一起打印） ---------- */
let ideCi = null;
const metricsPath = path.join(ROOT, 'data', 'eval', 'ide-ux', 'ide-metrics.json');
if (existsSync(metricsPath)) {
  try {
    const m = JSON.parse(readFileSync(metricsPath, 'utf8'));
    const raw = (m.summary && (m.summary.IDE_CI != null ? m.summary.IDE_CI : m.summary.ide_ci))
      ?? m.ide_ci ?? m.ideCi;
    ideCi = raw != null ? Number(raw) : null;
  } catch (e) { ideCi = null; }
}
const targets = baseline.targets || {};
let susCurrent = null;
let susMet = false;
const studyPath = path.join(ROOT, 'data', 'eval', 'ide-ux', 'ux-study.json');
if (existsSync(studyPath)) {
  const studyRun = runNode('scripts/ux_study_score.mjs', ['--json']);
  try {
    const sr = JSON.parse(studyRun.stdout);
    susCurrent = sr && sr.sus ? sr.sus.mean : null;
    susMet = !!(sr && sr.sus && sr.sus.target_met === true);
  } catch (e) { /* 无真实研究数据时保持未达标 */ }
}
const targetStatus = {
  loc: { current: currentBudget.totalLines != null ? currentBudget.totalLines : null, hard: targets.locHard, target: targets.locTarget, met: currentBudget.totalLines != null && currentBudget.totalLines <= targets.locHard },
  ideCi: { current: ideCi, target: targets.ideCi, met: ideCi != null && ideCi >= targets.ideCi },
  sus: {
    current: susCurrent, target: targets.sus, met: susMet,
    note: susCurrent == null ? '需要 n≥8 真实用户测评（SUS/UEQ/NASA-TLX），自动化无法代替' : '来自 data/eval/ide-ux/ux-study.json（需 n≥8 真实数据）',
  },
};

const failed = checks.filter((c) => !c.ok);
if (JSON_OUT) {
  console.log(JSON.stringify({
    generated_at: new Date().toISOString(),
    phase: 'P6',
    baseline: path.relative(ROOT, baselinePath).replace(/\\/g, '/'),
    checks, passed: checks.length - failed.length, failed: failed.length,
    budget: currentBudget, ux: { passed: uxPassed, total: uxTotal }, parity: paritySummary,
    targetStatus,
  }, null, 2));
} else {
  console.log('IDE 收尾门禁（P6）· 基线 ' + path.relative(ROOT, baselinePath).replace(/\\/g, '/'));
  checks.forEach((c) => console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.id}${c.detail ? ' — ' + c.detail : ''}`));
  console.log(`门禁结果：${checks.length - failed.length}/${checks.length} 通过`);
  console.log('历史 M5 目标达成情况（如实记录，不虚报）：');
  console.log(`  - 代码量 ≤ ${targets.locTarget}（硬门 ${targets.locHard}）：${targetStatus.loc.met ? '达标' : '未达标'}（当前 ${targetStatus.loc.current == null ? 'n/a' : targetStatus.loc.current} 行）`);
  console.log(`  - IDE-CI ≥ ${targets.ideCi}：${targetStatus.ideCi.met ? '达标' : '未达标'}（当前 ${ideCi == null ? 'n/a' : ideCi}）`);
  console.log(`  - SUS ≥ ${targets.sus}：${targetStatus.sus.met ? '达标' : (susCurrent == null ? '未执行' : '未达标')}（${targetStatus.sus.note}）`);
}
process.exit(failed.length ? 1 : 0);
