/**
 * IDE-CI 六维指标计算初版（P0 护栏，零 npm 依赖）。
 *
 * 公式（方案 §1.2）：
 *   f_i = m_i / m_i^0   （相对 P0 基线；基线为 1.00）
 *   F   = Σ(w_i · f_i)
 *   IDE-CI = 100 × (1 / F)           目标 F ≤ 0.25 ⇒ IDE-CI ≥ 400
 *
 * 输入：
 *   scripts/ide_metrics_baseline.json        六维权重/目标/8 任务 KLM 草表（版本化）
 *   data/eval/ide-ux/parity-report.json      parity 回放（perf / tasks / a11y）
 *   data/eval/ide-ux/baseline.json           UX-A 轻量验收（可选）
 *   data/eval/ide-ux/ide-metrics-baseline.json  P0 原始指标快照（首次运行自动创建，--freeze 重写）
 *   scripts/check_ide_budget.mjs --json      LOC / 复杂度配额
 *   scripts/check_ui_tokens.mjs              对比度令牌检查（退出码）
 *
 * 诚实口径：
 *   - P0 没有主观量表 / 故障注入数据时，C/K/S 维度按 1.00 计入（不虚报改善）；
 *   - 未回放的 8 任务里缺失的任务不参与 E 维度平均（不当作已改善）；
 *   - 基线快照用于把后续阶段报告与 P0 对比，重算只需重跑本脚本。
 *
 * 用法：
 *   node scripts/ide_metrics.mjs            # 读取/懒创建基线快照并计算
 *   node scripts/ide_metrics.mjs --freeze   # 用当前输入重写 P0 基线快照
 *   node scripts/ide_metrics.mjs --json
 *   node scripts/ide_metrics.mjs --parity data/eval/ide-ux/parity-report.json --out data/eval/ide-ux/ide-metrics.json
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const JSON_OUT = args.includes('--json');
const FREEZE = args.includes('--freeze');
const PARITY_PATH = path.resolve(ROOT, arg('parity', 'data/eval/ide-ux/parity-report.json'));
const UX_PATH = path.resolve(ROOT, arg('ux', 'data/eval/ide-ux/baseline.json'));
const OUT_PATH = path.resolve(ROOT, arg('out', 'data/eval/ide-ux/ide-metrics.json'));
const SNAP_PATH = path.resolve(ROOT, arg('snapshot', 'data/eval/ide-ux/ide-metrics-baseline.json'));
const DEF_PATH = path.join(ROOT, 'scripts', 'ide_metrics_baseline.json');

const readJson = (p, fallback = null) => {
  try { return JSON.parse(readFileSync(p, 'utf8')); } catch (e) { return fallback; }
};
const round = (n, d = 4) => (n == null || !Number.isFinite(Number(n)) ? null : Number(Number(n).toFixed(d)));

const def = readJson(DEF_PATH);
if (!def) {
  console.error('缺少指标定义：scripts/ide_metrics_baseline.json');
  process.exit(1);
}
const parity = readJson(PARITY_PATH);
if (!parity) {
  console.error('缺少 parity 报告：' + path.relative(ROOT, PARITY_PATH) + '（先运行 node scripts/ide_parity.mjs）');
  process.exit(1);
}
const ux = readJson(UX_PATH);
const desktopCheck = readJson(path.resolve(ROOT, 'data/eval/ide-ux/desktop-recheck.json'));

function runJsonScript(script, scriptArgs = []) {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', script), ...scriptArgs], {
    cwd: ROOT, encoding: 'utf8', timeout: 30000,
  });
  if (r.status !== 0) return null;
  try { return JSON.parse(r.stdout); } catch (e) { return null; }
}
const budget = runJsonScript('check_ide_budget.mjs', ['--json']);
const taskMetricsOut = runJsonScript('ide_task_metrics.mjs', ['--json']);
const consistencyOut = runJsonScript('check_ide_consistency.mjs', ['--json']);
const faultMatrixOut = runJsonScript('ide_fault_matrix.mjs', ['--json']);
const contrastRun = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'check_ui_tokens.mjs')], {
  cwd: ROOT, encoding: 'utf8', timeout: 30000,
});
const contrastOk = contrastRun.status === 0;

/* ---------- 从输入提取原始指标 ---------- */
const perfMetrics = (parity.perf && parity.perf.metrics) || {};
const a11y = parity.a11y || {};
const a11yDeficits = Number(a11y.missingNameCount || 0) + Number(a11y.smallTargetCount || 0);
const taskRows = Array.isArray(parity.tasks) ? parity.tasks : [];
const measuredTasks = {};
for (const t of taskRows) {
  // 任务 4 用桩模型（约 30ms 不能代表真实补全耗时）不参与 E；任务 6 已回放但 P0 基线缺该任务，
  // 计入 components 后比值为空、不进入平均。
  if (!t || t.status === 'skipped_env') continue;
  if (![1, 2, 3, 5, 6, 7, 8].includes(Number(t.id))) continue;
  if (!Number.isFinite(Number(t.duration_ms))) continue;
  measuredTasks[String(t.id)] = Number(t.duration_ms);
}
const rawCurrent = {
  perf: Object.fromEntries(Object.entries(perfMetrics).map(([k, v]) => [k, { p50: v.p50, p95: v.p95, n: v.n }])),
  tasks_ms: measuredTasks,
  a11y: { checked: a11y.checked || 0, missing_name: a11y.missingNameCount || 0, small_targets: a11y.smallTargetCount || 0, deficits: a11yDeficits },
  loc: budget ? budget.totalLines : null,
  ux_checks: ux && ux.metrics ? { total: ux.metrics.checks_total, passed: ux.metrics.checks_passed } : null,
};

let snapshot = readJson(SNAP_PATH);
let snapshotCreated = false;
if (!snapshot || FREEZE) {
  snapshot = {
    schema: 1,
    phase: 'P0',
    created_at: new Date().toISOString(),
    frozen_from: {
      parity_generated_at: parity.generated_at || '',
      parity_url: parity.url || '',
      ux_generated_at: (ux && ux.generated_at) || '',
    },
    ...rawCurrent,
  };
  mkdirSync(path.dirname(SNAP_PATH), { recursive: true });
  writeFileSync(SNAP_PATH, JSON.stringify(snapshot, null, 2));
  snapshotCreated = true;
}

/* ---------- 六维摩擦比 ---------- */
function ratioOrNull(cur, base) {
  const c = Number(cur);
  const b = Number(base);
  if (!Number.isFinite(c) || !Number.isFinite(b) || b <= 0) return null;
  return c / b;
}

const dims = {};
for (const d of def.dimensions) {
  const item = {
    name: d.name,
    weight: d.weight,
    target_friction: d.targetFriction,
    target_met: false,
    friction_ratio: 1.0,
    status: 'pending_calibration',
    metric: d.metric,
    automation: d.automation,
    components: [],
  };
  if (d.id === 'R') {
    const ratios = [];
    for (const key of d.components || []) {
      const cur = perfMetrics[key] && perfMetrics[key].p95;
      const base = snapshot.perf && snapshot.perf[key] && snapshot.perf[key].p95;
      const ratio = ratioOrNull(cur, base);
      item.components.push({
        key,
        baseline_p95_ms: base == null ? null : base,
        current_p95_ms: cur == null ? null : cur,
        friction_ratio: ratio == null ? null : round(ratio),
        absolute_gate_ms: d.absoluteGate ? (d.absoluteGate[key] ?? null) : null,
        absolute_gate_met: d.absoluteGate && d.absoluteGate[key] != null && cur != null ? Number(cur) <= d.absoluteGate[key] : null,
      });
      if (ratio != null) ratios.push(ratio);
    }
    if (ratios.length) {
      item.friction_ratio = ratios.reduce((s, x) => s + x, 0) / ratios.length;
      item.status = 'measured';
    }
    item.target_met = item.friction_ratio <= d.targetFriction;
  } else if (d.id === 'E') {
    const ratios = [];
    for (const t of def.tasks || []) {
      const cur = measuredTasks[String(t.id)];
      const base = snapshot.tasks_ms && snapshot.tasks_ms[String(t.id)];
      const ratio = ratioOrNull(cur, base);
      item.components.push({
        task_id: t.id,
        name: t.name,
        baseline_replay_ms: base == null ? null : base,
        current_replay_ms: cur == null ? null : cur,
        friction_ratio: ratio == null ? null : round(ratio),
        target_friction: t.targetFriction,
      });
      if (ratio != null) ratios.push(ratio);
    }
    if (ratios.length) {
      item.friction_ratio = ratios.reduce((s, x) => s + x, 0) / ratios.length;
      item.status = 'measured_replay_wall_ms';
      item.caveat = '自动回放墙钟（含测试等待/轮询），仅用于相对趋势；KLM/n≥8 人工计时仍待校准';
    }
    item.target_met = item.friction_ratio <= d.targetFriction;
  } else if (d.id === 'A') {
    const baseDef = Number(snapshot.a11y && snapshot.a11y.deficits);
    const curDef = Number(a11yDeficits);
    let ratio = 1.0;
    if (Number.isFinite(baseDef) && baseDef > 0) ratio = curDef / baseDef;
    else if (curDef > 0) ratio = 2.0;
    item.friction_ratio = ratio;
    item.status = 'scanned_baseline';
    item.components = [
      {
        key: 'a11y_deficits',
        baseline: baseDef,
        current: curDef,
        missing_name: a11y.missingNameCount || 0,
        small_targets: a11y.smallTargetCount || 0,
        checked: a11y.checked || 0,
        friction_ratio: round(ratio),
      },
      {
        key: 'contrast_tokens',
        passed: contrastOk,
        note: 'check_ui_tokens.mjs 退出码 0 表示 48 项对比度/令牌通过',
      },
    ];
    item.target_met = item.friction_ratio <= d.targetFriction && contrastOk;
  } else {
    // C / K / S：P0 暂无自动/主观原始指标，保守按 1.00 计入
    item.status = 'pending_calibration';
    item.components = [{ key: 'manual_or_fault_injection', baseline: null, current: null, note: 'P0 未采集，不计改善' }];
    item.target_met = false;
  }
  item.friction_ratio = round(item.friction_ratio);
  dims[d.id] = item;
}

const F = Object.values(dims).reduce((s, d) => s + Number(d.weight) * Number(d.friction_ratio), 0);
const ideCi = 100 / F;

const thresholds = (def.dimensions.find((d) => d.id === 'R') || {}).absoluteGate || {};
const g3Rows = Object.entries(thresholds).map(([k, limit]) => {
  const cur = perfMetrics[k] && perfMetrics[k].p95;
  return {
    metric: k,
    current_p95_ms: cur == null ? null : cur,
    limit_ms: limit,
    met: cur != null && Number(cur) <= Number(limit),
  };
});

const report = {
  generated_at: new Date().toISOString(),
  phase: 'P0',
  schema: 1,
  formula: def.formula,
  inputs: {
    definitions: path.relative(ROOT, DEF_PATH).replace(/\\/g, '/'),
    parity: path.relative(ROOT, PARITY_PATH).replace(/\\/g, '/'),
    ux: existsSync(UX_PATH) ? path.relative(ROOT, UX_PATH).replace(/\\/g, '/') : null,
    baseline_snapshot: path.relative(ROOT, SNAP_PATH).replace(/\\/g, '/'),
    baseline_snapshot_created: snapshotCreated,
    parity_generated_at: parity.generated_at || '',
    parity_summary: parity.summary || {},
  },
  summary: {
    F: round(F),
    IDE_CI: round(ideCi, 2),
    baseline_IDE_CI: 100,
    target: def.formula.target,
    target_met: round(F) <= def.formula.target.F,
    dimensions_at_target: Object.entries(dims).filter(([, v]) => v.target_met).map(([k]) => k),
    dimensions_pending_or_baseline: Object.entries(dims).filter(([, v]) => v.status !== 'measured' && v.status !== 'measured_replay_wall_ms' && v.status !== 'scanned_baseline').map(([k]) => k),
  },
  dimensions: dims,
  tasks: (def.tasks || []).map((t) => {
    const pRow = taskRows.find((x) => Number(x && x.id) === Number(t.id));
    const measuredMs = measuredTasks[String(t.id)] ?? null;
    return {
      id: t.id,
      name: t.name,
      baseline_klm: t.baseline,
      target_klm: t.target,
      target_friction: t.targetFriction,
      klm_draft: t.klmDraft,
      klm_source: '方案 §2.4 初始估算（非实测，待 n≥8 校准）',
      lever: t.lever,
      replay_status: pRow ? pRow.status : 'not_replayed',
      replay_duration_ms: measuredMs,
      replay_note: pRow ? (pRow.note || '') : '',
    };
  }),
  perf: {
    method: (parity.perf && parity.perf.method) || '',
    metrics: perfMetrics,
    longtasks: (parity.perf && parity.perf.longtasks) || null,
  },
  r_analysis: {
    formula_unchanged: true,
    frame_quantum_ms: 33.3,
    method: (parity.perf && parity.perf.method) || '',
    caveat: 'R 仍按 P0 冻结公式计算；以下为 T6 口径诊断：key_to_frame_ms 为 Monaco type→2×rAF，60Hz 帧量子约 33.3ms，基线 34ms 已接近下限，相对摩擦 0.25 在该口径下不可达；需治理评审决定 v1.1 双报方案（绝对门槛不变）。',
    components: ((dims.R && dims.R.components) || []).map((c) => Object.assign({}, c, {
      note: c.key === 'key_to_frame_ms'
        ? '帧量子下限约 33.3ms；P0 基线 34ms，当前 p95 即使略高于基线也已贴近测量下限'
        : (c.absolute_gate_met == null ? '相对基线口径，无单独绝对门槛' : '绝对门槛已独立校验'),
    })),
  },
  phase1_calibration: {
    formula_unchanged: true,
    note: 'Phase 1 自动基线归档（C/K/S 代理、任务探针）；未合入 F 公式，C/K/S 仍按 1.00 保守计入，合并进 F 需口径评审 v1.1。',
    C: {
      c_signals_total: taskMetricsOut ? taskMetricsOut.c_signals_total || null : null,
      c_signals_note: taskMetricsOut ? taskMetricsOut.c_signals_note || '' : '',
      tlx: null,
      participants: 0,
      note: 'NASA-TLX/SUS 需 n≥4 预测试与 n≥8 真实研究；当前仅有探针代理计数。',
    },
    K: consistencyOut ? {
      proxy_success_rate: consistencyOut.proxy_success_rate,
      passed: consistencyOut.passed,
      total: consistencyOut.total,
      categories: (consistencyOut.categories || []).map((c) => ({ name: c.name, passed: c.passed, total: c.total, met: c.met })),
    } : null,
    S: faultMatrixOut ? {
      passed: faultMatrixOut.passed,
      scenarios: faultMatrixOut.scenario_count,
      lost_edit_guard: faultMatrixOut.lost_edit_guard,
      failed: faultMatrixOut.failed || [],
    } : null,
    tasks: {
      probe_tasks: taskMetricsOut ? (taskMetricsOut.rows || []).filter((r) => r.probe_duration_ms > 0).map((r) => r.id) : [],
      prototype_ok: taskMetricsOut ? taskMetricsOut.ok === true : false,
    },
  },
  phase2_calibration: {
    formula_unchanged: true,
    note: 'Phase 2 自动化代理归档：未合入 F 公式，C/K/S 仍按 1.00 保守计入；主观量表（n≥4/n≥8）、Electron n≥30 与 v1.1 口径签字仍待人工/治理评审。',
    C: {
      c_signals_total: taskMetricsOut ? taskMetricsOut.c_signals_total || null : null,
      tlx: null, participants: 0,
      note: '探针代理信号；UI 侧新增任务分组/当前上下文/HUD/引导卡与就地下一步，但 NASA-TLX 需真实用户。',
    },
    K: consistencyOut ? {
      proxy_success_rate: consistencyOut.proxy_success_rate,
      passed: consistencyOut.passed, total: consistencyOut.total,
      categories: (consistencyOut.categories || []).map((c) => ({ name: c.name, passed: c.passed, total: c.total, met: c.met })),
      note: '含焦点归还矩阵；恢复率/一致性 proxy 通过，仍需 n≥8 研究确认。',
    } : null,
    S: faultMatrixOut ? {
      passed: faultMatrixOut.passed, scenarios: faultMatrixOut.scenario_count,
      lost_edit_guard: faultMatrixOut.lost_edit_guard,
      restore_ms_fixture: (() => {
        const c = (parity.checks || []).find((x) => x && x.id === 'p5.recovery_unknown_retry_timing');
        const m = c && /恢复耗时=(\d+)ms/.exec(String(c.detail || ''));
        return m ? Number(m[1]) : null;
      })(),
      note: '草稿校验和/截断标记/v2 迁移 + 未知磁盘状态不写盘 + 失败重试计数；真实崩溃/断电仍需人工冒烟。',
    } : null,
    keyboard_eight_tasks: !!(parity.checks || []).find((x) => x && x.id === 'p2.keyboard_eight_tasks' && x.ok),
    skips: parity.summary ? parity.summary.skipped : null,
    css_lines: budget ? ((budget.rows || []).find((r) => r.file === 'web/css/ide.css') || {}).lines || null : null,
  },
  phase3_calibration: (() => {
    const rComps = ((dims.R && dims.R.components) || []);
    const floorKeys = ['key_to_frame_ms', 'palette_filter_ms'];
    const nonFloor = rComps.filter((c) => c && !floorKeys.includes(c.key) && c.friction_ratio != null);
    const nonFloorMean = nonFloor.length
      ? round(nonFloor.reduce((s, c) => s + Number(c.friction_ratio), 0) / nonFloor.length) : null;
    const absPass = rComps.length > 0 && rComps.every((c) => c && c.absolute_gate_met !== false);
    const skippedIds = (parity.skips || []).map((s) => s && s.id).filter(Boolean);
    return {
      formula_unchanged: true,
      note: 'Phase 3 自动化归档与 v1.1 口径提案；未修改冻结 F（C/K/S 仍按 1.00 计入）。SUS/UEQ/NASA-TLX 需要 n≥8 真实受试者，当前 0 人，未执行、未伪造。',
      v1_1_proposal: {
        status: 'pending_signoff',
        formula_changed_in_repo: false,
        R: {
          summary: 'R 保留原始 p95 与绝对门槛双报；建议 v1.1 将帧量子下限约束项（key_to_frame_ms / palette_filter_ms）改为仅绝对门槛判定（palette_filter 补设 ≤80ms 门槛），其余 5 项按相对基线摩擦比平均。',
          raw_friction_ratio: dims.R ? dims.R.friction_ratio : null,
          non_floor_friction_ratio: nonFloorMean,
          floor_bound_components: floorKeys,
          absolute_gates_all_met: absPass,
          rationale: 'key_to_frame_ms 为 Monaco type→2×rAF 测量，60Hz 帧量子约 33.3ms（基线 34ms，已有绝对门槛 50ms）；palette_filter_ms 贴近 1×rAF（基线 17.6ms，当前方案未设绝对门槛，v1.1 建议补设 ≤80ms）。二者已贴近帧量子下限，原始相对比无法反映优化收益，绝对门槛仍强制保留。',
        },
        C: { proxy_only: true, note: '任务探针事件 / 引导 HUD / 命令分组仅作代理趋势，不替代 NASA-TLX；是否作为 v1.1 暂定输入需签字。' },
        K: {
          proxy_success_rate: consistencyOut ? consistencyOut.proxy_success_rate : null,
          note: 'K proxy（含焦点归还矩阵）仅作自动化回归，v1.1 合入需签字。',
        },
        S: {
          passed: faultMatrixOut ? faultMatrixOut.passed : null,
          scenarios: faultMatrixOut ? faultMatrixOut.scenario_count : null,
          note: 'S 故障注入 proxy；真实崩溃/断电与恢复时长仍需人工复核。',
        },
        signoff_required: ['指标 owner', 'UX 研究负责人', '项目负责人'],
      },
      parity: parity.summary || {},
      skips: skippedIds,
      debug_session: !!(parity.checks || []).find((x) => x && x.id === 'd08.debug_session' && x.ok),
      build_chain: !!(parity.checks || []).find((x) => x && x.id === 'd09.build_chain' && x.ok),
      electron_real: {
        parity_skip: skippedIds.includes('d10.browser_preview_electron'),
        desktop_check: desktopCheck ? {
          generated_at: desktopCheck.generated_at || '',
          ok: !!(desktopCheck.summary && desktopCheck.summary.ok),
          perf_p95: Object.fromEntries(Object.entries((desktopCheck.perf && desktopCheck.perf.metrics) || {})
            .map(([k, v]) => [k, v && v.p95])),
          absolute_gates_met: !!(desktopCheck.perf && desktopCheck.perf.absolute_gates
            && Object.values(desktopCheck.perf.absolute_gates).every((g) => g.met)),
          longtasks: desktopCheck.perf ? desktopCheck.perf.longtasks : null,
          webcontentsview_real_rendered: !!(desktopCheck.summary && desktopCheck.summary.webcontentsview_real_rendered),
          real_data_untouched: desktopCheck.real_data_untouched === true,
          console_unknown_errors: desktopCheck.console ? desktopCheck.console.unknown_count : null,
        } : null,
        note: 'headless parity 仍跳过 d10.browser_preview_electron；桌面实机由 scripts/ide_desktop_check.mjs 在临时隔离 Electron 根目录中复核（n=30 采样 + 真实 WebContentsView 静态/本地 HTTP 反代渲染），不触碰真实 data。',
      },
      subjective: {
        participants: 0, sus: null, ueq: null, tlx: null,
        status: 'not_executed_no_participants',
        note: '当前仅有开发者 1 人可用，不满足 n≥8 盲评/平衡顺序，按方案 §7 如实标注未执行。',
      },
    };
  })(),
  e_analysis: (() => {
    const comps = ((dims.E && dims.E.components) || []).slice();
    // 比例 >3 或 <0.33 视为口径/环境敏感项：E 仍按冻结公式计入，仅作诊断标注
    const outliers = comps.filter((c) => c.friction_ratio != null && (c.friction_ratio > 3 || c.friction_ratio < 0.33))
      .map((c) => ({ task_id: c.task_id, ratio: c.friction_ratio, baseline_ms: c.baseline_replay_ms, current_ms: c.current_replay_ms }));
    return {
      formula_unchanged: true,
      method: (parity.perf && parity.perf.method) || '',
      caveat: 'E 仍按 P0 冻结墙钟公式计算；以下为 T6 口径诊断：任务 3（d06.diagnostics）在 P0 基线 264ms 对应 LSP 不可用 fallback，本次 pyright 实测约 2.4s，属于环境/范围变化而非性能回退；后续应以 KLM 事件口径替代墙钟。',
      outlier_tasks: outliers,
      components: comps,
    };
  })(),
  a11y: {
    checked: a11y.checked || 0,
    missing_name_count: a11y.missingNameCount || 0,
    small_target_count: a11y.smallTargetCount || 0,
    deficits: a11yDeficits,
    small_targets: a11y.smallTargets || [],
    contrast_tokens_passed: contrastOk,
  },
  budget: budget ? {
    total_lines: budget.totalLines,
    total_bytes: budget.totalBytes,
    metrics: budget.metrics,
    phase_budgets: budget.phaseBudgets,
    target_m5: budget.targetM5,
    over_phase_budgets: Object.entries(budget.phaseBudgets || {})
      .filter(([k, v]) => k !== 'm0' && k !== 'm1' && budget.totalLines > v)
      .map(([k, v]) => ({ phase: k, max: v, over_by: budget.totalLines - v })),
  } : null,
  ux_a: ux ? ux.metrics : null,
  gates: {
    G1_parity: {
      status: parity.summary && parity.summary.failed === 0 && parity.summary.total > 0 ? 'pass_p0_baseline' : 'fail',
      passed: parity.summary ? parity.summary.passed : 0,
      failed: parity.summary ? parity.summary.failed : null,
      skipped: parity.summary ? parity.summary.skipped : 0,
      note: 'P0 基线通过；跳过项（Electron/Git 环境等）见 parity 报告',
    },
    G2_comfort_index: {
      current_IDE_CI: round(ideCi, 2),
      target_IDE_CI: def.formula.target['IDE-CI'],
      met: round(F) <= def.formula.target.F,
      note: 'P0 基线为 100；C/K/S 尚未接入主观/故障注入数据',
    },
    G3_absolute_latency: {
      status: g3Rows.length && g3Rows.every((x) => x.met) ? 'pass_small_n' : 'not_met',
      rows: g3Rows,
      note: 'headless CDP 小文件/小样本（n<30）基线；像素级阈值在后续阶段用 Electron 采样复核',
    },
    G4_loc_budget: budget ? {
      current_lines: budget.totalLines,
      target_lines: def.gates.target.linesTarget,
      hard_lines: def.gates.target.linesHard,
      met: budget.totalLines <= def.gates.target.linesTarget,
      note: 'P0 仅冻结基线，不要求达 M5 目标；后续阶段按 scripts/check_ide_budget.mjs --phase 门禁',
    } : null,
    G5_edit_safety: { status: 'pending_fault_injection', note: 'P0 覆盖冲突三选一/未保存关闭拦截；崩溃恢复与草稿注入在 P5' },
    G6_accessibility: {
      status: 'pending_visual_closure',
      contrast_tokens_passed: contrastOk,
      missing_name_count: a11y.missingNameCount || 0,
      small_target_count: a11y.smallTargetCount || 0,
      note: 'P0 扫描出 7 个小命中区基线（面包屑/缩放按钮等）；纯键盘 8 任务与 AA 全量在 P5',
    },
    G7_subjective: { status: 'pending_n_ge_8', note: 'SUS/UEQ/NASA-TLX 尚未采集；不伪造数据' },
  },
  notes: [
    'P0 首次运行会把当前原始指标冻结到 ide-metrics-baseline.json；后续阶段只需重跑 parity + 本脚本即可复算 IDE-CI。',
    'C/K/S 维度在 P0 没有采集数据，按 1.00 计入（IDE-CI 基线=100），不会虚报提升。',
    'E 维度当前使用自动回放墙钟，包含测试轮询等待；正式验收需以 8 任务 KLM + n≥8 受试者计时校准。',
    '大沙箱（1 万+ 文件）全量搜索/替换 >30s 属于 P0 观察到的现状，P3 搜索与替换范围/进度/取消改造后复核。',
    'Monaco 内置 worker 在 headless 下报告 Not Found / Canceled 运行时噪声（P0 记录为已知基线噪声，不计入 parity 失败）。',
  ],
};

mkdirSync(path.dirname(OUT_PATH), { recursive: true });
writeFileSync(OUT_PATH, JSON.stringify(report, null, 2));

if (JSON_OUT) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log('IDE-CI（P0 基线）');
  console.log(`  F = ${round(F)}  ·  IDE-CI = ${round(ideCi, 2)}  ·  目标 F ≤ ${def.formula.target.F} / IDE-CI ≥ ${def.formula.target['IDE-CI']}`);
  for (const [id, d] of Object.entries(dims)) {
    console.log(`  ${id} ${d.name.padEnd(8)} w=${d.weight} f=${d.friction_ratio} target≤${d.target_friction} [${d.status}]${d.target_met ? ' ✓' : ''}`);
  }
  console.log('  R 口径诊断：' + ((dims.R && dims.R.components) || []).map((c) => `${c.key}=${c.current_p95_ms}/${c.baseline_p95_ms}ms(比${c.friction_ratio})`).join(' · '));
  {
    const ea = report.e_analysis || {};
    const outs = (ea.outlier_tasks || []).map((c) => `任务${c.task_id}=${c.current_ms}/${c.baseline_ms}ms(比${c.ratio})`).join(' · ');
    console.log('  E 口径诊断：' + (outs || '无离群任务') + '（公式未改，KLM 事件口径待 T2/T3）');
  }
  {
    const p1 = report.phase1_calibration || {};
    console.log('  Phase 1 基线（未合入 F）：C 代理=' + JSON.stringify(p1.C && p1.C.c_signals_total)
      + ' · K proxy=' + (p1.K ? p1.K.passed + '/' + p1.K.total : 'n/a')
      + ' · S 故障注入=' + (p1.S ? p1.S.passed + '/' + p1.S.scenarios : 'n/a')
      + ' · 任务探针=' + JSON.stringify(p1.tasks && p1.tasks.probe_tasks));
    const p2 = report.phase2_calibration || {};
    console.log('  Phase 2 自动化（未合入 F）：K proxy=' + (p2.K ? p2.K.passed + '/' + p2.K.total : 'n/a')
      + ' · S 故障注入=' + (p2.S ? p2.S.passed + '/' + p2.S.scenarios : 'n/a')
      + '（恢复耗时夹具=' + (p2.S && p2.S.restore_ms_fixture != null ? p2.S.restore_ms_fixture + 'ms' : 'n/a') + '）'
      + ' · 纯键盘8任务=' + (p2.keyboard_eight_tasks ? '通过' : '未过')
      + ' · CSS=' + (p2.css_lines != null ? p2.css_lines + ' 行' : 'n/a')
      + ' · 跳过=' + (p2.skips == null ? 'n/a' : p2.skips));
    const p3 = report.phase3_calibration || {};
    const vr = (p3.v1_1_proposal && p3.v1_1_proposal.R) || {};
    console.log('  Phase 3 自动化与 v1.1 提案（未改 F，待签字）：parity=' + (p3.parity ? p3.parity.passed + '/' + p3.parity.total : 'n/a')
      + ' · 跳过=' + JSON.stringify(p3.skips || [])
      + ' · d08=' + (p3.debug_session ? '通过' : '未过') + ' · d09=' + (p3.build_chain ? '通过' : '未过')
      + ' · R raw=' + (vr.raw_friction_ratio == null ? 'n/a' : vr.raw_friction_ratio)
      + ' / 非帧量子=' + (vr.non_floor_friction_ratio == null ? 'n/a' : vr.non_floor_friction_ratio)
      + ' · 主观研究=' + ((p3.subjective && p3.subjective.status) || 'n/a')
      + ' · 桌面实机=' + (p3.electron_real && p3.electron_real.desktop_check
        ? (p3.electron_real.desktop_check.ok ? 'PASS' : 'FAIL') : '未运行'));
  }
  console.log(`  LOC = ${budget ? budget.totalLines : '?'}（M5 目标 ${def.gates.target.linesTarget} / 硬门 ${def.gates.target.linesHard}）`);
  console.log(`  Parity: ${report.gates.G1_parity.passed} 通过 / ${report.gates.G1_parity.failed} 失败 / ${report.gates.G1_parity.skipped} 跳过`);
  console.log(`  输出：${path.relative(ROOT, OUT_PATH)}${snapshotCreated ? '（已初始化基线快照 ' + path.relative(ROOT, SNAP_PATH) + '）' : ''}`);
}
