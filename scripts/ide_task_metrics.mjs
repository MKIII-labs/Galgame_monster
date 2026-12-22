/**
 * P6 / T2 · IDE 任务实测指标（原型：任务 1/2/5/8）
 *
 * 输入：data/eval/ide-ux/task-metrics.json（由 scripts/ide_parity.mjs 结束时写出）
 *   - old_task_times：改造前的 Node 侧任务墙钟（用于双列对照，不丢弃）
 *   - probe_summary / probe_export：页面内 window.__ideTaskMetrics 的任务耗时与事件计数
 * 输出：每个原型任务的新旧耗时对照、动作事件数、错误数、KLM 草表步骤/目标时间。
 *
 * 用法：
 *   node scripts/ide_task_metrics.mjs
 *   node scripts/ide_task_metrics.mjs --json
 *   node scripts/ide_task_metrics.mjs --self-test
 *   node scripts/ide_task_metrics.mjs --file data/eval/ide-ux/task-metrics.json
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const JSON_OUT = args.includes('--json');
const SELF_TEST = args.includes('--self-test');
const arg = (name, fallback) => {
  const i = args.indexOf('--' + name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const PROTO_IDS = [1, 2, 5, 8];

function readJson(rel, fallback = null) {
  try { return JSON.parse(readFileSync(path.join(ROOT, rel), 'utf8')); } catch (e) { return fallback; }
}
const baselineReplay = readJson('data/eval/ide-ux/ide-metrics-baseline.json', {}) || {};
const baselineDefs = readJson('scripts/ide_metrics_baseline.json', {}) || {};
const defsById = new Map((baselineDefs.tasks || []).map((t) => [Number(t.id), t]));
const p0TasksMs = baselineReplay.tasks_ms || {};

/** C 认知负荷代理信号（草表）：从探针事件计数提取操作/撤销/中断/错误，待 T3 真实研究校准。 */
function cSignals(probe) {
  const ec = (probe && probe.event_counts) || {};
  const sumPrefix = (p) => Object.keys(ec).filter((k) => k.startsWith(p)).reduce((s, k) => s + Number(ec[k] || 0), 0);
  const undo = Object.keys(ec).filter((k) => k.includes('undo')).reduce((s, k) => s + Number(ec[k] || 0), 0);
  return {
    commands: Number(ec['cmd.run'] || 0),
    palette_opens: Number(ec['palette.open'] || 0),
    tab_switches: Number(ec['tab.switch'] || 0),
    searches: sumPrefix('search.'),
    interrupts: sumPrefix('term.interrupt') + Number(ec['ai.cancel'] || 0),
    undo_actions: undo,
    errors: probe ? Number(probe.errors || 0) : 0,
    total_actions: probe ? Number(probe.action_events || 0) : 0,
  };
}

export function computeTaskMetrics(data) {
  const oldById = new Map((data && data.old_task_times || []).map((t) => [Number(t.id), t]));
  const probeTasks = (data && data.probe_summary && data.probe_summary.tasks) || [];
  const probeById = new Map(probeTasks.map((t) => [Number(t.id), t]));
  const ids = Array.from(new Set([...PROTO_IDS, ...Array.from(oldById.keys()).filter((id) => probeById.has(id))])).sort((a, b) => a - b);
  const rows = ids.map((id) => {
    const oldT = oldById.get(id) || null;
    const probe = probeById.get(id) || null;
    const def = defsById.get(id) || null;
    const p0 = Number(p0TasksMs[String(id)]);
    const oldMs = oldT ? Number(oldT.duration_ms) : null;
    const probeMs = probe ? Number(probe.duration_ms) : null;
    return {
      id,
      name: (def && def.name) || (oldT && oldT.name) || (probe && probe.name) || ('任务' + id),
      prototype: PROTO_IDS.includes(id),
      status: oldT ? oldT.status : '',
      old_wall_ms: oldMs,
      probe_duration_ms: probeMs,
      action_events: probe ? Number(probe.action_events) : 0,
      errors: probe ? Number(probe.errors) : 0,
      event_counts: probe ? (probe.event_counts || {}) : {},
      c_signals: cSignals(probe),
      p0_replay_ms: Number.isFinite(p0) ? p0 : null,
      klm_draft_steps: def && def.baseline ? def.baseline.steps : null,
      target_time_s: def && def.target ? def.target.time_s : null,
      target_friction: def && def.targetFriction != null ? def.targetFriction : null,
      probe_vs_old_ratio: (probeMs != null && oldMs) ? Number((probeMs / oldMs).toFixed(3)) : null,
      probe_ok: probe ? probe.ok !== false : null,
    };
  });
  const protoRows = rows.filter((r) => r.prototype);
  const missing = PROTO_IDS.filter((id) => !protoRows.some((r) => r.id === id && r.probe_duration_ms > 0 && r.action_events > 0));
  const errorRows = protoRows.filter((r) => r.errors > 0 || r.probe_ok === false);
  const cTotal = rows.reduce((acc, r) => {
    Object.keys(r.c_signals).forEach((k) => { acc[k] = (acc[k] || 0) + Number(r.c_signals[k] || 0); });
    return acc;
  }, {});
  return {
    schema: 1,
    phase: 'P6-T2-prototype',
    c_signals_total: cTotal,
    c_signals_note: 'C 维代理信号（草表）：操作/撤销/中断/错误次数，仅作基线参考，不等于 C 认知负荷指标。',
    generated_at: (data && data.generated_at) || new Date().toISOString(),
    prototype_ids: PROTO_IDS,
    ok: missing.length === 0 && errorRows.length === 0,
    missing_prototype_tasks: missing,
    error_tasks: errorRows.map((r) => r.id),
    events_total: data && data.probe_summary ? Number(data.probe_summary.events || 0) : 0,
    rows,
    note: '原型阶段：以页面内探针耗时为 T2 新口径候选，旧墙钟并列保留；KL 步骤仍为草表，T3/T6 完成后再冻结 v1.1。',
  };
}

function synthetic() {
  return {
    generated_at: new Date().toISOString(),
    old_task_times: PROTO_IDS.map((id) => ({ id, duration_ms: 1000 + id * 10, status: 'replayed' })),
    probe_summary: {
      events: 42,
      tasks: PROTO_IDS.map((id) => ({
        id, name: '任务' + id, duration_ms: 500 + id * 10, ok: true, action_events: 3 + id,
        errors: 0, event_counts: { 'tab.switch': 1, 'cmd.run': 1 },
      })),
    },
  };
}

if (SELF_TEST) {
  const good = computeTaskMetrics(synthetic());
  const badData = synthetic();
  badData.probe_summary.tasks = badData.probe_summary.tasks.filter((t) => Number(t.id) !== 5);
  const bad = computeTaskMetrics(badData);
  const pass = good.ok === true && good.missing_prototype_tasks.length === 0
    && bad.ok === false && bad.missing_prototype_tasks.includes(5);
  console.log(JSON.stringify({ self_test: pass ? 'PASS' : 'FAIL', good_ok: good.ok, bad_missing: bad.missing_prototype_tasks }));
  process.exit(pass ? 0 : 1);
}

const file = arg('file', 'data/eval/ide-ux/task-metrics.json');
const full = path.isAbsolute(file) ? file : path.join(ROOT, file);
if (!existsSync(full)) {
  console.error('缺少任务实测产物：' + file + '（先运行 node scripts/ide_parity.mjs）');
  process.exit(1);
}
let payload = null;
try { payload = JSON.parse(readFileSync(full, 'utf8')); } catch (e) {
  console.error('无法解析任务实测产物：' + ((e && e.message) || e));
  process.exit(1);
}
const out = computeTaskMetrics(payload);
if (JSON_OUT) {
  console.log(JSON.stringify(out, null, 2));
} else {
  console.log('IDE 任务实测（T2 原型）· 来源 ' + file);
  console.log('任务 | 旧墙钟 ms | 探针 ms | 动作事件 | 错误 | KLM草表步数 | 目标秒 | 探针/旧墙钟');
  out.rows.forEach((r) => {
    console.log(`  ${r.id} | ${r.old_wall_ms == null ? '-' : r.old_wall_ms} | ${r.probe_duration_ms == null ? '-' : r.probe_duration_ms}`
      + ` | ${r.action_events} | ${r.errors} | ${r.klm_draft_steps == null ? '-' : r.klm_draft_steps}`
      + ` | ${r.target_time_s == null ? '-' : r.target_time_s} | ${r.probe_vs_old_ratio == null ? '-' : r.probe_vs_old_ratio}`);
  });
  console.log(out.ok ? '✓ 任务 1/2/5/8 原型探针完整、无错误事件' : ('✗ 缺失/异常：缺失=' + out.missing_prototype_tasks.join(',') + ' 错误=' + out.error_tasks.join(',')));
  console.log('说明：' + out.note);
}
process.exit(out.ok ? 0 : 1);
