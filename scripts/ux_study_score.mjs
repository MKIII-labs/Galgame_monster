/**
 * P6 / T3 · 用户研究计分器（SUS + NASA-TLX raw TLX + 任务计时/成功/步骤）
 *
 * 输入 JSON 结构（--template 可打印模板）：
 * {
 *   "study": "IDE UX n>=8",
 *   "participants": [
 *     { "id": "P01", "group": "A", "order": "A-first",
 *       "sus": [5,1,5,1,5,1,5,1,5,1],
 *       "tlx": { "mental": 20, "physical": 5, "temporal": 15, "performance": 25, "effort": 30, "frustration": 20 } }
 *   ],
 *   "tasks": [ { "id": 1, "participant": "P01", "duration_ms": 1234, "steps": 4, "success": true, "errors": 0 } ]
 * }
 *
 * 说明：
 * - SUS：10 题（1-5），奇数题贡献 (x-1)，偶数题贡献 (5-x)，总分 ×2.5（0-100）。
 * - NASA-TLX：6 个子量表（0-100），raw TLX = 六项平均；本脚本不计算加权 TLX（需配对权重）。
 * - UEQ：官方 26 题六量表计分请使用 UEQ 官方工具；本脚本只如实透传可选 "ueq" 字段，不伪造。
 * - 不内置任何虚构受试者数据；未执行研究时数据文件不应存在。
 *
 * 用法：
 *   node scripts/ux_study_score.mjs --template
 *   node scripts/ux_study_score.mjs --file data/eval/ide-ux/ux-study.json [--json]
 *   node scripts/ux_study_score.mjs --self-test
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
const SUS_ITEMS = 10;
const TLX_KEYS = ['mental', 'physical', 'temporal', 'performance', 'effort', 'frustration'];

function round(n, d = 2) {
  return Number.isFinite(n) ? Number(n.toFixed(d)) : null;
}
function mean(arr) {
  if (!arr.length) return null;
  return arr.reduce((s, x) => s + x, 0) / arr.length;
}
function median(arr) {
  if (!arr.length) return null;
  const s = arr.slice().sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
export function susScore(items) {
  if (!Array.isArray(items) || items.length !== SUS_ITEMS) throw new Error('SUS 必须为 10 个 1-5 的整数');
  let sum = 0;
  items.forEach((v, i) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n < 1 || n > 5) throw new Error('SUS 第 ' + (i + 1) + ' 题超出 1-5');
    sum += (i % 2 === 0) ? (n - 1) : (5 - n);
  });
  return sum * 2.5;
}
export function tlxRaw(tlx) {
  const vals = TLX_KEYS.map((k) => Number(tlx && tlx[k]));
  if (vals.some((v) => !Number.isFinite(v) || v < 0 || v > 100)) throw new Error('NASA-TLX 六个子量表必须为 0-100');
  return mean(vals);
}
export function scoreStudy(data) {
  const participants = Array.isArray(data && data.participants) ? data.participants : [];
  const tasks = Array.isArray(data && data.tasks) ? data.tasks : [];
  const sus = [];
  const tlx = [];
  const perParticipant = [];
  for (const p of participants) {
    const row = { id: String(p.id || ('P' + (perParticipant.length + 1))), group: p.group || '', sus: null, tlx_raw: null };
    if (Array.isArray(p.sus)) { row.sus = susScore(p.sus); sus.push(row.sus); }
    if (p.tlx && typeof p.tlx === 'object') { row.tlx_raw = tlxRaw(p.tlx); tlx.push(row.tlx_raw); }
    if (p.ueq != null) row.ueq = p.ueq;
    perParticipant.push(row);
  }
  const taskIds = Array.from(new Set(tasks.map((t) => Number(t.id)).filter(Number.isFinite))).sort((a, b) => a - b);
  const summarizeTasks = (list) => {
    const dur = list.map((t) => Number(t.duration_ms)).filter(Number.isFinite);
    const steps = list.map((t) => Number(t.steps)).filter(Number.isFinite);
    const ok = list.filter((t) => t.success === true).length;
    return {
      n: list.length,
      success_rate: list.length ? round(ok / list.length, 4) : null,
      mean_ms: round(mean(dur), 1), median_ms: round(median(dur), 1),
      mean_steps: round(mean(steps), 2), median_steps: round(median(steps), 2),
    };
  };
  const byTask = {};
  taskIds.forEach((id) => {
    const list = tasks.filter((t) => Number(t.id) === id);
    byTask[String(id)] = summarizeTasks(list);
  });
  const groups = Array.from(new Set(participants.map((p) => String(p.group || 'all'))));
  const byGroup = {};
  groups.forEach((g) => {
    const gp = perParticipant.filter((p) => (p.group || 'all') === g);
    const gsus = gp.map((p) => p.sus).filter((v) => v != null);
    byGroup[g] = { n: gp.length, sus_mean: round(mean(gsus), 2), sus_min: gsus.length ? round(Math.min(...gsus), 2) : null, sus_max: gsus.length ? round(Math.max(...gsus), 2) : null };
  });
  const n = perParticipant.length;
  const susStats = {
    n: sus.length, mean: round(mean(sus), 2), median: round(median(sus), 2),
    min: sus.length ? round(Math.min(...sus), 2) : null, max: sus.length ? round(Math.max(...sus), 2) : null,
    target: 85, target_met: sus.length >= 8 && mean(sus) != null && mean(sus) >= 85,
  };
  return {
    schema: 1, study: (data && data.study) || '', participants: n,
    sus: susStats,
    tlx: { n: tlx.length, raw_mean: round(mean(tlx), 2), raw_min: tlx.length ? round(Math.min(...tlx), 2) : null, raw_max: tlx.length ? round(Math.max(...tlx), 2) : null },
    by_group: byGroup, tasks: { overall: summarizeTasks(tasks), by_task: byTask },
    per_participant: perParticipant,
    note: 'SUS<8 人或未达 85 时未达标；UEQ 请用官方工具；不伪造数据。',
  };
}

function template() {
  return {
    study: 'IDE UX 体验研究（n>=8，盲评/平衡顺序）',
    participants: [
      {
        id: 'P01', group: 'A', order: 'A-first',
        sus: [5, 1, 5, 1, 5, 1, 5, 1, 5, 1],
        tlx: { mental: 20, physical: 5, temporal: 15, performance: 25, effort: 30, frustration: 20 },
      },
    ],
    tasks: [
      { id: 1, participant: 'P01', duration_ms: 4300, steps: 4, success: true, errors: 0 },
    ],
  };
}

function selfTest() {
  const ideal = susScore([5, 1, 5, 1, 5, 1, 5, 1, 5, 1]);
  const worst = susScore([1, 5, 1, 5, 1, 5, 1, 5, 1, 5]);
  const neutral = susScore([3, 3, 3, 3, 3, 3, 3, 3, 3, 3]);
  const tlx = tlxRaw({ mental: 20, physical: 5, temporal: 15, performance: 25, effort: 30, frustration: 20 });
  const data = {
    participants: Array.from({ length: 8 }, (_, i) => ({
      id: 'P' + (i + 1), group: i % 2 ? 'B' : 'A', sus: [5, 1, 5, 1, 5, 1, 5, 1, 5, 1],
      tlx: { mental: 20, physical: 5, temporal: 15, performance: 25, effort: 30, frustration: 20 },
    })),
    tasks: [{ id: 1, participant: 'P1', duration_ms: 1000, steps: 4, success: true, errors: 0 },
      { id: 1, participant: 'P2', duration_ms: 3000, steps: 6, success: false, errors: 1 }],
  };
  const r = scoreStudy(data);
  const pass = ideal === 100 && worst === 0 && neutral === 50 && tlx === 19.166666666666668
    && r.sus.mean === 100 && r.sus.target_met === true
    && r.tasks.overall.success_rate === 0.5 && r.tasks.overall.median_ms === 2000;
  console.log(JSON.stringify({ self_test: pass ? 'PASS' : 'FAIL', ideal, worst, neutral, tlx: round(tlx), sus_target_met: r.sus.target_met }));
  process.exit(pass ? 0 : 1);
}

if (args.includes('--self-test')) selfTest();
else if (args.includes('--template')) console.log(JSON.stringify(template(), null, 2));
else {
  const file = arg('file', 'data/eval/ide-ux/ux-study.json');
  const full = path.isAbsolute(file) ? file : path.join(ROOT, file);
  if (!existsSync(full)) {
    console.error('缺少用户研究数据：' + file + '（需真实 n>=8 受试者采集；可先运行 --template 查看结构）');
    process.exit(1);
  }
  let data = null;
  try { data = JSON.parse(readFileSync(full, 'utf8')); } catch (e) {
    console.error('无法解析用户研究数据：' + ((e && e.message) || e));
    process.exit(1);
  }
  const result = scoreStudy(data);
  if (JSON_OUT) console.log(JSON.stringify(result, null, 2));
  else {
    console.log('IDE 用户研究计分 · 参与者 ' + result.participants + ' 人');
    console.log('  SUS：n=' + result.sus.n + ' mean=' + result.sus.mean + ' median=' + result.sus.median
      + ' min/max=' + result.sus.min + '/' + result.sus.max + ' target≥85=' + (result.sus.target_met ? '达标' : '未达标'));
    console.log('  NASA-TLX raw：n=' + result.tlx.n + ' mean=' + result.tlx.raw_mean + '（六子量表平均，0-100）');
    console.log('  任务总体：成功=' + result.tasks.overall.success_rate + ' 中位耗时=' + result.tasks.overall.median_ms
      + 'ms 中位步骤=' + result.tasks.overall.median_steps);
    Object.entries(result.tasks.by_task).forEach(([id, t]) => {
      console.log(`    任务 ${id}: 成功=${t.success_rate} 中位=${t.median_ms}ms/步骤${t.median_steps}`);
    });
    console.log('  说明：' + result.note);
  }
  process.exit(0);
}
