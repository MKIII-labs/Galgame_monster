'use strict';
/* 设置弹窗 · usage.js
   Token 用量统计：范围 / 过滤 / 图表 / 对比 / 占比 / 分页明细 / 导出 / 预警。
   数据来自 /api/usage、/api/usage/calls、/api/usage/export。 */
let usageChart = null;
let usageBars = null;
let usageCompare = null;
let usageShare = null;
const USAGE_RANGES = [
  { key: 'day', label: '今日' },
  { key: 'week', label: '本周' },
  { key: 'month', label: '本月' },
  { key: 'last7', label: '近 7 天' },
  { key: 'last30', label: '近 30 天' },
  { key: 'last12m', label: '近 12 个月' },
];
const USAGE_LEGACY_RANGES = { day7: 'last7', day30: 'last30', month12: 'last12m' };
// 接入通道：流水里的 api 字段（chat / light / vision）
const USAGE_API_LABEL = { chat: '对话主模型', light: '轻量任务', vision: '图像识别' };
const USAGE_SRC_LABEL = {
  chat: '对话', chat_tldr: '标题摘要', summary: '历史摘要', compose: '输入增强', compose_deep: '深度增强',
  compose_judge: '增强判断', compose_eval_judge: '增强评测', reader: '阅读器', vision: '图像识别',
  automation: '自动化', session_title: '会话标题', session_memory: '会话记忆', notes: '笔记', work: '任务',
  'ide-complete': 'IDE 补全', 'ide-review': '代码审阅', stock: '模拟股市', autonomy: '自主决策',
  approval_explain: '审批说明', gal_act: '角色互动', gal_recap: '角色回顾', gal_script: '角色剧本',
  interview_guide: '访谈引导', interview_plan: '访谈计划', interview_turn: '访谈对话', interview_report: '访谈报告',
  interview_import: '访谈导入', interview_polish: '访谈润色', interview_jd: '职位解析', interview_resume: '简历解析',
  math_proof: '数学证明', bootstrap: '初始化', boss: 'Boss 对话',
};
const USAGE_COLUMNS = [
  { key: 'ts', label: '时间', sortable: 'ts' },
  { key: 'source', label: '任务 / 来源', sortable: 'source' },
  { key: 'session', label: '会话' },
  { key: 'model', label: '模型', sortable: 'model' },
  { key: 'api', label: '通道', sortable: 'api' },
  { key: 'endpoint', label: '端点', sortable: 'endpoint' },
  { key: 'prompt', label: '输入', numeric: true, sortable: 'prompt' },
  { key: 'completion', label: '输出', numeric: true, sortable: 'completion' },
  { key: 'total', label: '合计', numeric: true, sortable: 'total' },
  { key: 'cached', label: '缓存命中', numeric: true, sortable: 'cached' },
  { key: 'flags', label: '标注' },
];
const USAGE_COLUMNS_KEY = 'gm.usage.columns.v1';
const USAGE_STATE = {
  range: 'last7', from: '', to: '', model: '', source: '', session: '', api: '',
  sort: 'ts', order: 'desc', page: 1, pageSize: 50, hidden: {}, data: null, calls: null,
  summarySeq: 0, callsSeq: 0, bound: false,
};
const fmtNum = (n) => (n || 0).toLocaleString('en-US');
const fmtCompact = (n) => {
  const v = Number(n) || 0;
  if (Math.abs(v) >= 1e8) return (v / 1e8).toFixed(2) + ' 亿';
  if (Math.abs(v) >= 1e4) return (v / 1e4).toFixed(v >= 1e5 ? 0 : 1) + ' 万';
  return fmtNum(v);
};
const fmtTime = (ts) => {
  const d = new Date((Number(ts) || 0) * 1000);
  return isNaN(d.getTime()) ? '' : d.toLocaleString('zh-CN', { hour12: false });
};
const usageRangeText = (key) => {
  if (key === 'custom') return '自定义区间';
  const hit = USAGE_RANGES.find((r) => r.key === key);
  return hit ? hit.label : key;
};
const usageSessionLabel = (id) => {
  const sid = String(id || '');
  if (!sid) return '未记录会话';
  const list = (typeof state !== 'undefined' && state.sessions && state.sessions.sessions) || [];
  const s = list.find((x) => x && x.id === sid);
  return s && s.title ? `${s.title}（${sid}）` : sid;
};
function usageSourceLabel(source) {
  const s = String(source || 'chat');
  return USAGE_SRC_LABEL[s] || s;
}
function usageLoadColumns() {
  const hidden = {};
  try {
    const arr = JSON.parse(localStorage.getItem(USAGE_COLUMNS_KEY) || '[]');
    if (Array.isArray(arr)) arr.forEach((k) => { hidden[String(k)] = true; });
  } catch (e) { /* 忽略损坏的本地配置 */ }
  USAGE_STATE.hidden = hidden;
}
function usageSaveColumns() {
  try {
    const arr = Object.keys(USAGE_STATE.hidden).filter((k) => USAGE_STATE.hidden[k]);
    localStorage.setItem(USAGE_COLUMNS_KEY, JSON.stringify(arr));
  } catch (e) { /* 存储不可用时忽略 */ }
}
function usageActiveColumns() {
  return USAGE_COLUMNS.filter((c) => c.key === 'ts' || !USAGE_STATE.hidden[c.key]);
}
function usageQueryParams(withPage) {
  const p = new URLSearchParams();
  if (USAGE_STATE.range === 'custom') {
    if (USAGE_STATE.from) p.set('from', USAGE_STATE.from);
    if (USAGE_STATE.to) p.set('to', USAGE_STATE.to);
    if (USAGE_STATE.from || USAGE_STATE.to) p.set('range', 'custom');
  } else {
    p.set('range', USAGE_STATE.range);
  }
  if (USAGE_STATE.model) p.set('model', USAGE_STATE.model);
  if (USAGE_STATE.source) p.set('source', USAGE_STATE.source);
  if (USAGE_STATE.session) p.set('session_id', USAGE_STATE.session);
  if (USAGE_STATE.api) p.set('api', USAGE_STATE.api);
  if (withPage) {
    p.set('page', String(USAGE_STATE.page));
    p.set('page_size', String(USAGE_STATE.pageSize));
    p.set('sort', USAGE_STATE.sort);
    p.set('order', USAGE_STATE.order);
  }
  return p;
}
async function usageGetJson(url) {
  const res = await fetch(url, { headers: authHeaders() });
  let body = null;
  try { body = await res.json(); } catch (e) { body = null; }
  if (!res.ok || !body || body.ok === false) {
    throw new Error((body && (body.error || body.message)) || ('HTTP ' + res.status));
  }
  return body;
}
function disposeUsageCharts() {
  [usageChart, usageBars, usageCompare, usageShare].forEach((c) => { try { if (c) c.dispose(); } catch (e) { /* ignore */ } });
  usageChart = null; usageBars = null; usageCompare = null; usageShare = null;
}
async function openUsage(rangeKey) {
  const mapped = USAGE_LEGACY_RANGES[rangeKey] || rangeKey;
  if (mapped && USAGE_RANGES.some((r) => r.key === mapped)) {
    USAGE_STATE.range = mapped;
    USAGE_STATE.page = 1;
  } else if (rangeKey === 'custom') {
    USAGE_STATE.range = 'custom';
    USAGE_STATE.page = 1;
  }
  if (!window.echarts && typeof window.loadLazyLib === 'function') window.loadLazyLib('echarts');
  showWithAnim($('#usage-modal'));
  bindUsageControls();
  usageLoadColumns();
  syncUsageRangeUI();
  const rb = $('#usage-balance-refresh');
  if (rb) rb.onclick = () => loadUsageBalance();
  loadUsageBalance();
  $('#usage-cards').innerHTML = '';
  $('#usage-tables').innerHTML = gmSkeletonHtml(4);
  $('#usage-calls-table').innerHTML = gmSkeletonHtml(2);
  $('#usage-calls-pager').innerHTML = '';
  ['#usage-chart', '#usage-bars', '#usage-compare', '#usage-share'].forEach((sel) => {
    const el = $(sel); if (el) el.innerHTML = gmLoadingHtml('正在统计用量…', 'center');
  });
  disposeUsageCharts();
  await refreshUsage();
}
function usageRedrawCharts() {
  if (!USAGE_STATE.data) { if (isOpen($('#usage-modal'))) openUsage(); return; }
  drawUsageChart(USAGE_STATE.data);
  drawUsageCompare(USAGE_STATE.data);
  drawUsageShare(USAGE_STATE.data);
  drawUsageBars(USAGE_STATE.data);
}
function syncUsageRangeUI() {
  $$('#usage-modal .tab[data-usage-range]').forEach((t) => {
    t.classList.toggle('active', t.dataset.usageRange === USAGE_STATE.range);
    t.setAttribute('aria-selected', t.dataset.usageRange === USAGE_STATE.range ? 'true' : 'false');
  });
  const apply = $('#usage-apply-custom');
  if (apply) apply.classList.toggle('active', USAGE_STATE.range === 'custom');
  const fromEl = $('#usage-from'); const toEl = $('#usage-to');
  if (fromEl && USAGE_STATE.from) fromEl.value = USAGE_STATE.from;
  if (toEl && USAGE_STATE.to) toEl.value = USAGE_STATE.to;
}
async function loadUsageBalance() {
  const el = $('#usage-balance-text');
  if (!el) return;
  el.classList.remove('warn');
  el.textContent = '查询中…';
  try {
    const r = await api('/api/balance', { provider: 'chat' });
    if (r.ok) { el.textContent = formatBalance(r); return; }
    el.textContent = r.error || '未配置余额查询（可在「设置 → 模型接入」里填写）';
    el.classList.add('warn');
  } catch (e) {
    el.textContent = '查询失败：接口地址不可达或密钥无效 —— 可在「设置 → 模型接入 → 账户余额」里检查';
    el.classList.add('warn');
  }
}
function closeUsage() {
  hideWithAnim($('#usage-modal'), () => { disposeUsageCharts(); });
}
function fillUsageSelect(sel, opts, current, emptyLabel, labelFn) {
  if (!sel) return;
  const out = ['<option value="">' + escapeHtml(emptyLabel) + '</option>'];
  const seen = new Set();
  (opts || []).forEach((it) => {
    const raw = typeof it === 'string' ? it : it && it.value;
    const value = typeof it === 'string' ? it : (it && it.value);
    if (value === undefined || value === null) return;
    const key = String(value);
    if (seen.has(key)) return;
    seen.add(key);
    const label = labelFn ? labelFn(it) : raw;
    out.push('<option value="' + escapeHtml(key) + '"' + (key === current ? ' selected' : '') + '>' + escapeHtml(label) + '</option>');
  });
  sel.innerHTML = out.join('');
  if (current && !seen.has(current)) sel.value = '';
}
function populateUsageFilters(data) {
  const o = data.options || {};
  fillUsageSelect($('#usage-filter-model'), o.models || [], USAGE_STATE.model, '全部模型');
  fillUsageSelect($('#usage-filter-source'), (o.sources || []).map((s) => ({ value: s, label: usageSourceLabel(s) + (usageSourceLabel(s) !== s ? ' · ' + s : '') })),
    USAGE_STATE.source, '全部任务');
  fillUsageSelect($('#usage-filter-api'), (o.apis || []).map((a) => ({ value: a, label: USAGE_API_LABEL[a] || a })),
    USAGE_STATE.api, '全部通道');
  const sessions = (o.sessions || []).map((s) => ({
    value: s.id === '' ? '__empty__' : s.id,
    label: (s.id === '' ? '未记录会话' : usageSessionLabel(s.id)) + ' · ' + fmtCompact(s.total),
  }));
  fillUsageSelect($('#usage-filter-session'), sessions, USAGE_STATE.session, '全部会话');
}
function usageLoadingCards() {
  const box = $('#usage-cards');
  if (box) box.innerHTML = '<div class="usage-empty">正在统计用量…</div>';
}
async function refreshUsage() {
  const seq = ++USAGE_STATE.summarySeq;
  usageLoadingCards();
  const qs = usageQueryParams(false).toString();
  const cqs = usageQueryParams(true).toString();
  try {
    const [data, calls] = await Promise.all([
      usageGetJson('/api/usage?' + qs),
      usageGetJson('/api/usage/calls?' + cqs),
    ]);
    if (seq !== USAGE_STATE.summarySeq) return;
    USAGE_STATE.data = data;
    USAGE_STATE.calls = calls;
    populateUsageFilters(data);
    if (data.range && data.range.key === 'custom' && data.range.from) {
      USAGE_STATE.from = data.range.from;
      USAGE_STATE.to = data.range.to;
      const fromEl = $('#usage-from'); const toEl = $('#usage-to');
      if (fromEl) fromEl.value = data.range.from;
      if (toEl) toEl.value = data.range.to;
    }
    renderUsage(data);
    renderUsageCalls(calls);
  } catch (e) {
    if (seq !== USAGE_STATE.summarySeq) return;
    const msg = '加载失败：' + ((e && e.message) || e);
    if ($('#usage-cards')) $('#usage-cards').innerHTML = '<p class="usage-empty">' + escapeHtml(msg) + '</p>';
    if ($('#usage-tables')) $('#usage-tables').innerHTML = '<p class="usage-empty">' + escapeHtml(msg) + '</p>';
    if ($('#usage-calls-table')) $('#usage-calls-table').innerHTML = '<p class="usage-calls-empty">' + escapeHtml(msg) + '</p>';
  }
}
async function loadUsageCalls() {
  if (!USAGE_STATE.data) return;
  const seq = ++USAGE_STATE.callsSeq;
  const box = $('#usage-calls-table');
  if (box) box.innerHTML = gmLoadingHtml('正在加载明细…', 'center');
  try {
    const calls = await usageGetJson('/api/usage/calls?' + usageQueryParams(true).toString());
    if (seq !== USAGE_STATE.callsSeq) return;
    USAGE_STATE.calls = calls;
    renderUsageCalls(calls);
  } catch (e) {
    if (seq !== USAGE_STATE.callsSeq) return;
    if (box) box.innerHTML = '<p class="usage-calls-empty">加载失败：' + escapeHtml(String((e && e.message) || e)) + '</p>';
  }
}
function renderUsage(data) {
  const s = data.summary || {};
  const d = data.derived || {};
  const cs = data.call_stats || {};
  const os = data.obs_stats || {};
  const mp = os.miss_parts || {};
  const missTotal = Number(mp.total) || 0;
  const missNew = Number(mp.new) || 0;
  const missCold = Number(mp.cold) || 0;
  const missRebuild = Number(mp.rebuild) || 0;
  const missDrift = Number(mp.drift) || 0;
  const hasCall = Number(cs.count) > 0;
  const pct1 = (v) => (v == null ? '—' : Math.round(Number(v) * 1000) / 10 + '%');
  const pctText = (v) => (v == null ? '—' : v + '%');
  const pctOf = (a, b) => (Number(b) ? Math.round(Number(a) * 1000 / Number(b)) / 10 : null);
  const shareOf = (v, total) => {
    const t = Number(total) || 0;
    const pct = t > 0 ? Math.min(100, (Number(v) || 0) * 100 / t) : 0;
    return '<span class="usage-share"><span class="us-track"><i class="us-fill" style="width:' + pct.toFixed(2) + '%"></i></span>' + (t > 0 ? Math.round(pct * 10) / 10 + '%' : '—') + '</span>';
  };
  const peak = d.peak || null;
  const fc = d.forecast || {};
  const gran = data.granularity || data.mode || 'day';
  const unit = gran === 'month' ? '月' : (gran === 'hour' ? '小时' : '日');
  const saTok = Number(os.subagent_tokens) || 0;
  const saJobs = Number(os.subagent_jobs) || 0;
  const rt = data.retry_stats || {};
  const retries = Number(rt.retries) || 0;
  const retryRounds = Number(rt.rounds) || 0;
  // 预测与对比卡片
  const forecastSub = fc.projected != null
    ? ('本月已用 ' + fmtCompact(fc.mtd_total || 0) + ' · 第 ' + (fc.days_elapsed || 0) + '/' + (fc.days_in_month || 0) + ' 天'
      + (fc.delta_pct != null ? ' · 较上月同期 ' + (fc.delta_pct > 0 ? '+' : '') + fc.delta_pct + '%' : ''))
    : '暂无月度数据';
  const compare = data.compare || {};
  const compareSub = compare.delta_pct == null
    ? '上一周期无数据'
    : ('上一周期 ' + fmtCompact(compare.total || 0) + ' · ' + (compare.delta_pct > 0 ? '+' : '') + compare.delta_pct + '%');
  const cards = [
    ['总 tokens', fmtNum(s.total), '日均 ' + fmtNum(d.avg_active) + '（仅计有消耗的' + unit + '）'],
    ['输入', fmtNum(s.prompt), '占合计 ' + pctText(pctOf(s.prompt, s.total))],
    ['输出', fmtNum(s.completion), '占合计 ' + pctText(pctOf(s.completion, s.total))],
    ['缓存命中', fmtNum(s.cached), '命中率 ' + pctText(d.hit_rate) + '（占输入）'],
    ['调用次数', fmtNum(s.calls), '平均每次 ' + fmtNum(d.avg_call) + ' tokens'],
    ['峰值' + unit, peak ? fmtNum(peak.total) : '—', peak ? peak.bucket : '该区间无记录'],
    ['本月预估', fc.projected != null ? fmtCompact(fc.projected) : '—', forecastSub],
    ['区间对比', compare.delta_pct == null ? '—' : ((compare.delta_pct > 0 ? '+' : '') + compare.delta_pct + '%'), compareSub],
    ['单次调用 P50', hasCall ? fmtNum(cs.p50) : '—',
      hasCall ? ('P90 ' + fmtNum(cs.p90) + ' · P95 ' + fmtNum(cs.p95) + ' · 样本 ' + fmtNum(cs.count) + ' 次') : '旧记录没有逐轮明细'],
    ['前缀复用', os.avg_prefix_ratio == null ? '—' : pct1(os.avg_prefix_ratio),
      os.warm ? ('system 变更 ' + fmtNum(os.sys_changed) + '/' + fmtNum(os.warm) + ' 轮 · 折叠 ' + fmtNum(os.fold) + ' 次') : '旧记录没有前缀采样'],
    ['未命中构成', missTotal ? pct1(missNew / missTotal) + ' 是新增' : '—',
      missTotal ? ('首请求 ' + pct1(missCold / missTotal) + ' · 新增 ' + pct1(missNew / missTotal) +
        ' · 折叠重建 ' + pct1(missRebuild / missTotal) + ' · 漂移 ' + pct1(missDrift / missTotal) + '（' + fmtNum(mp.turns || 0) + ' 个回合）')
        : '旧记录没有拆解数据'],
    ['子代理消耗', saTok ? fmtNum(saTok) : '—', saJobs ? (saJobs + ' 次 · 占总量 ' + pctText(pctOf(saTok, s.total))) : '无子代理调用'],
    ['模型重试', retries ? fmtNum(retries) : '0', retryRounds ? (retryRounds + ' 个回合发生重试') : '无重试'],
  ];
  const cardsBox = $('#usage-cards');
  if (cardsBox) cardsBox.innerHTML = cards.map(([l, v, sub]) => '<div class="usage-card"><div class="uc-label">' + l + '</div>' +
    '<div class="uc-value">' + v + '</div>' + (sub ? '<div class="uc-sub">' + sub + '</div>' : '') + '</div>').join('');
  // 预警 / 异常提示
  const alerts = [];
  const pa = d.peak_alert || {};
  if (pa.level === 'warn' || pa.level === 'danger') {
    alerts.push('<div class="usage-alert ' + escapeHtml(pa.level) + '">峰值预警：' + escapeHtml(pa.text || '今日用量偏高') + '</div>');
  }
  const an = d.anomalies || {};
  const outlier = Number(an.outlier) || 0; const badSum = (Number(an.inconsistent) || 0) + (Number(an.cached_over) || 0)
    + (Number(an.missing_meta) || 0) + (Number(an.zero_total) || 0);
  if (outlier || badSum) {
    const parts = [];
    if (outlier) parts.push('偏高 ' + outlier + ' 条');
    if (Number(an.inconsistent)) parts.push('口径不一致 ' + an.inconsistent + ' 条');
    if (Number(an.cached_over)) parts.push('缓存数异常 ' + an.cached_over + ' 条');
    if (Number(an.missing_meta)) parts.push('元数据缺失 ' + an.missing_meta + ' 条');
    if (Number(an.zero_total)) parts.push('无有效用量 ' + an.zero_total + ' 条');
    alerts.push('<div class="usage-alert' + (badSum ? ' warn' : '') + '">用量异常：' + escapeHtml(parts.join('，')) +
      '。单次偏高阈值 = max(50,000, P95×2) = ' + fmtNum(d.anomaly_threshold || 0) + '，明细中已高亮标注。</div>');
  }
  const alertsBox = $('#usage-alerts');
  if (alertsBox) alertsBox.innerHTML = alerts.join('');
  // 数据口径 / 历史补全提示
  const quality = data.data_quality || {};
  const qNotes = Array.isArray(quality.notes) ? quality.notes : [];
  const qBox = $('#usage-quality');
  if (qBox) {
    if (qNotes.length) {
      qBox.classList.remove('hidden');
      qBox.innerHTML = '<b>数据口径与历史补全</b><ul>' + qNotes.map((n) => '<li>' + escapeHtml(String(n)) + '</li>').join('') +
        '</ul><div>区间：' + escapeHtml((data.range && data.range.from) || '') + ' ～ ' + escapeHtml((data.range && data.range.to) || '') +
        ' · 统计只含本程序发起的调用</div>';
    } else {
      qBox.classList.add('hidden');
      qBox.innerHTML = '';
    }
  }
  // 分组表
  const rows = data.rows || [];
  const byModel = data.by_model || [];
  const byTask = data.by_task || [];
  const bySession = data.by_session || [];
  const byEndpoint = data.by_endpoint || [];
  const byApi = data.by_api || [];
  const head = (cols) => '<tr>' + cols.map((c) => '<th>' + c + '</th>').join('') + '</tr>';
  const tr = (cells) => '<tr>' + cells.map((c) => '<td>' + c + '</td>').join('') + '</tr>';
  const numCols = ['占比', '输入', '输出', '合计', '缓存命中', '次数'];
  const empty = '<p class="usage-empty">该时间段暂无用量记录</p>';
  const table = (cols, list, rowFn) => list.length
    ? '<table><thead>' + head(cols) + '</thead><tbody>' + list.map(rowFn).join('') + '</tbody></table>' : empty;
  let html = '';
  html += '<h3>按模型汇总</h3>' + table(['模型'].concat(numCols), byModel, (r) => tr([
    escapeHtml(r.model), shareOf(r.total, s.total), fmtNum(r.prompt), fmtNum(r.completion), fmtNum(r.total), fmtNum(r.cached), fmtNum(r.calls),
  ]));
  html += '<h3>按任务 / 来源</h3>' + table(['任务 / 来源'].concat(numCols), byTask, (r) => tr([
    escapeHtml(usageSourceLabel(r.source)), shareOf(r.total, s.total), fmtNum(r.prompt), fmtNum(r.completion), fmtNum(r.total), fmtNum(r.cached), fmtNum(r.calls),
  ]));
  html += '<h3>按会话</h3>' + table(['会话'].concat(numCols), bySession.slice(0, 50), (r) => tr([
    escapeHtml(usageSessionLabel(r.session_id)), shareOf(r.total, s.total), fmtNum(r.prompt), fmtNum(r.completion), fmtNum(r.total), fmtNum(r.cached), fmtNum(r.calls),
  ]));
  html += '<h3>按接入通道</h3>' + table(['通道'].concat(numCols), byApi, (r) => tr([
    escapeHtml(USAGE_API_LABEL[r.api] || r.api), shareOf(r.total, s.total), fmtNum(r.prompt), fmtNum(r.completion), fmtNum(r.total), fmtNum(r.cached), fmtNum(r.calls),
  ]));
  html += '<h3>按端点（服务商）</h3>' + table(['端点'].concat(numCols), byEndpoint, (r) => tr([
    escapeHtml(r.endpoint), shareOf(r.total, s.total), fmtNum(r.prompt), fmtNum(r.completion), fmtNum(r.total), fmtNum(r.cached), fmtNum(r.calls),
  ]));
  const MAX_ROWS = 120;
  const rowCols = [gran === 'month' ? '月份' : (gran === 'hour' ? '小时' : '日期'), '模型', '输入', '输出', '合计', '缓存命中', '次数'];
  html += '<h3>按' + (gran === 'month' ? '月份' : (gran === 'hour' ? '小时' : '日期')) + ' × 模型明细</h3>';
  const rowLabel = (k) => (gran === 'hour' ? (String(k) + ':00') : String(k));
  html += rows.length
    ? '<table><thead>' + head(rowCols) + '</thead><tbody>' +
      rows.slice(0, MAX_ROWS).map((r) => tr([escapeHtml(rowLabel(r.bucket)), escapeHtml(r.model), fmtNum(r.prompt),
        fmtNum(r.completion), fmtNum(r.total), fmtNum(r.cached), fmtNum(r.calls)])).join('') + '</tbody></table>' +
      (rows.length > MAX_ROWS ? '<p class="usage-empty">仅显示前 ' + MAX_ROWS + ' 行（共 ' + rows.length + ' 行）</p>' : '')
    : empty;
  $('#usage-tables').innerHTML = html;
  const dayWord = gran === 'month' ? '每月' : (gran === 'hour' ? '每小时' : '每日');
  const ct = $('#usage-chart-title');
  if (ct) ct.textContent = '趋势（按模型 · ' + dayWord + ' tokens）';
  const bt = $('#usage-bars-title');
  if (bt) bt.textContent = dayWord + '输入 / 输出与调用次数';
  const cmpt = $('#usage-compare-title');
  if (cmpt) cmpt.textContent = '趋势对比（' + usageRangeText(data.range && data.range.key || USAGE_STATE.range) + ' vs 上一周期）';
  const sht = $('#usage-share-title');
  if (sht) sht.textContent = '用量占比（按模型）';
  // 图表最后画，避免滚动条引起宽度变化
  drawUsageChart(data);
  drawUsageCompare(data);
  drawUsageShare(data);
  drawUsageBars(data);
}
const usageAxisLabel = (gran, k) => (gran === 'month' ? String(k) : (gran === 'hour' ? (String(k) + ':00') : String(k).slice(5)));
function usageAxisColors() {
  const cs = getComputedStyle(document.documentElement);
  const pick = (name, fallback) => (cs.getPropertyValue(name) || '').trim() || fallback;
  const dark = isDarkTheme();
  return {
    axis: pick('--text-mute', dark ? '#8b93a3' : '#666e7b'),
    line: pick('--border', dark ? 'rgba(255,255,255,.12)' : 'rgba(15,23,42,.12)'),
    accent: pick('--accent', '#3560f5'),
  };
}
function usageEmptyChart(el, text) { if (el) el.innerHTML = '<p class="usage-empty">' + escapeHtml(text) + '</p>'; }
function drawUsageChart(data) {
  const el = $('#usage-chart');
  if (!el) return;
  const labels = data.labels || [];
  const models = data.models || [];
  if (!window.echarts) { usageEmptyChart(el, '图表库未加载（ECharts 未能加载），下方表格仍可查看明细。'); return; }
  if (usageChart) { usageChart.dispose(); usageChart = null; }
  if (!models.length || !(data.summary && Number(data.summary.total) > 0)) { usageEmptyChart(el, '该时间段暂无用量数据'); return; }
  el.innerHTML = '';
  const c = usageAxisColors();
  const gran = data.granularity || data.mode || 'day';
  usageChart = echarts.init(el);
  usageChart.setOption({
    tooltip: { trigger: 'axis', valueFormatter: (v) => Number(v).toLocaleString('en-US') },
    legend: { data: models, bottom: 0, textStyle: { color: c.axis }, type: 'scroll' },
    grid: { left: 8, right: 40, top: 18, bottom: models.length ? 46 : 26, containLabel: true },
    xAxis: {
      type: 'category', data: labels.map((k) => usageAxisLabel(gran, k)), boundaryGap: false,
      axisLabel: { color: c.axis, hideOverlap: true }, axisLine: { lineStyle: { color: c.line } },
    },
    yAxis: { type: 'value', axisLabel: { color: c.axis }, splitLine: { lineStyle: { color: c.line } } },
    series: models.map((m) => ({
      name: m, type: 'line', smooth: true, symbol: 'circle', symbolSize: 5,
      data: labels.map((k) => ((data.series || {})[m] || {})[k] || 0),
      areaStyle: { opacity: 0.08 },
    })),
  });
  requestAnimationFrame(() => { if (usageChart) usageChart.resize(); });
}
function drawUsageCompare(data) {
  const el = $('#usage-compare');
  if (!el) return;
  if (!window.echarts) { usageEmptyChart(el, '图表库未加载'); return; }
  if (usageCompare) { usageCompare.dispose(); usageCompare = null; }
  const cmp = data.compare || {};
  const cur = Array.isArray(cmp.current) ? cmp.current : [];
  const prev = Array.isArray(cmp.previous) ? cmp.previous : [];
  if (!cur.length || !cur.some((v) => Number(v) > 0)) { usageEmptyChart(el, '该时间段暂无对比数据'); return; }
  el.innerHTML = '';
  const c = usageAxisColors();
  const gran = data.granularity || data.mode || 'day';
  const labels = (data.labels || []).map((k) => usageAxisLabel(gran, k));
  usageCompare = echarts.init(el);
  usageCompare.setOption({
    tooltip: { trigger: 'axis', valueFormatter: (v) => Number(v).toLocaleString('en-US') },
    legend: { data: ['本区间', '上一区间'], bottom: 0, textStyle: { color: c.axis } },
    grid: { left: 8, right: 24, top: 18, bottom: 40, containLabel: true },
    xAxis: { type: 'category', data: labels, boundaryGap: false, axisLabel: { color: c.axis, hideOverlap: true }, axisLine: { lineStyle: { color: c.line } } },
    yAxis: { type: 'value', axisLabel: { color: c.axis }, splitLine: { lineStyle: { color: c.line } } },
    series: [
      { name: '本区间', type: 'line', smooth: true, symbol: 'circle', symbolSize: 4, data: cur, itemStyle: { color: c.accent }, areaStyle: { opacity: 0.08 } },
      { name: '上一区间', type: 'line', smooth: true, symbol: 'none', data: prev, lineStyle: { type: 'dashed', opacity: 0.7 } },
    ],
  });
  requestAnimationFrame(() => { if (usageCompare) usageCompare.resize(); });
}
function drawUsageShare(data) {
  const el = $('#usage-share');
  if (!el) return;
  if (!window.echarts) { usageEmptyChart(el, '图表库未加载'); return; }
  if (usageShare) { usageShare.dispose(); usageShare = null; }
  const list = (data.by_model || []).filter((r) => Number(r.total) > 0).map((r) => ({ name: r.model, value: Number(r.total) }));
  if (!list.length) { usageEmptyChart(el, '该时间段暂无占比数据'); return; }
  el.innerHTML = '';
  const c = usageAxisColors();
  usageShare = echarts.init(el);
  usageShare.setOption({
    tooltip: { trigger: 'item', formatter: (p) => escapeHtml(String(p.name)) + '：' + Number(p.value).toLocaleString('en-US') + '（' + p.percent + '%）' },
    legend: { type: 'scroll', bottom: 0, textStyle: { color: c.axis } },
    series: [{
      type: 'pie', radius: ['42%', '68%'], center: ['50%', '44%'], avoidLabelOverlap: true,
      itemStyle: { borderColor: 'transparent', borderWidth: 1 },
      label: { color: c.axis, formatter: '{b} {d}%', fontSize: 11 },
      data: list,
    }],
  });
  requestAnimationFrame(() => { if (usageShare) usageShare.resize(); });
}
function drawUsageBars(data) {
  const el = $('#usage-bars');
  if (!el) return;
  if (!window.echarts) { usageEmptyChart(el, '图表库未加载（ECharts 未能加载）。'); return; }
  const daily = data.daily || [];
  if (usageBars) { usageBars.dispose(); usageBars = null; }
  const hasBars = daily.some((r) => (Number(r.prompt) || 0) + (Number(r.completion) || 0) + (Number(r.calls) || 0) > 0);
  if (!hasBars) { usageEmptyChart(el, '该时间段暂无用量数据'); return; }
  el.innerHTML = '';
  const c = usageAxisColors();
  const gran = data.granularity || data.mode || 'day';
  const axisNum = (v) => (v >= 1e8 ? (v / 1e8).toFixed(1) + '亿' : v >= 1e4 ? (v / 1e4).toFixed(v >= 1e5 ? 0 : 1) + '万' : v);
  usageBars = echarts.init(el);
  usageBars.setOption({
    tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' }, valueFormatter: (v) => Number(v).toLocaleString('en-US') },
    legend: { data: ['输入', '输出', '调用次数'], bottom: 0, textStyle: { color: c.axis } },
    grid: { left: 8, right: 40, top: 34, bottom: 46, containLabel: true },
    xAxis: { type: 'category', data: daily.map((r) => usageAxisLabel(gran, r.bucket)),
      axisLabel: { color: c.axis, hideOverlap: true }, axisLine: { lineStyle: { color: c.line } } },
    yAxis: [
      { type: 'value', name: 'tokens', nameTextStyle: { color: c.axis, fontSize: 12 },
        axisLabel: { color: c.axis, formatter: axisNum }, splitLine: { lineStyle: { color: c.line } } },
      { type: 'value', name: '次数', nameTextStyle: { color: c.axis, fontSize: 12 },
        axisLabel: { color: c.axis }, splitLine: { show: false }, minInterval: 1 },
    ],
    series: [
      { name: '输入', type: 'bar', stack: 'tok', barMaxWidth: 28, data: daily.map((r) => r.prompt) },
      { name: '输出', type: 'bar', stack: 'tok', barMaxWidth: 28, data: daily.map((r) => r.completion) },
      { name: '调用次数', type: 'line', yAxisIndex: 1, smooth: true, symbol: 'circle', symbolSize: 5, data: daily.map((r) => r.calls) },
    ],
  });
  requestAnimationFrame(() => { if (usageBars) usageBars.resize(); });
}
function usageFlagClass(code) {
  return (code === 'outlier' || code === 'inconsistent' || code === 'cached_over') ? 'danger' : '';
}
function renderUsageCalls(res) {
  const box = $('#usage-calls-table');
  const pager = $('#usage-calls-pager');
  const countEl = $('#usage-calls-count');
  if (!box) return;
  const calls = (res && res.calls) || [];
  const total = Number(res && res.total) || 0;
  const page = Number(res && res.page) || 1;
  const pages = Math.max(1, Number(res && res.pages) || 1);
  if (countEl) countEl.textContent = '共 ' + fmtNum(total) + ' 条 · 第 ' + page + ' / ' + pages + ' 页';
  const note = $('#usage-calls-anomaly-note');
  if (note) {
    note.textContent = '异常高亮规则：单次用量 ≥ max(50,000, P95×2)（当前阈值 ' + fmtNum((res && res.anomaly_threshold) || 0) +
      '）；合计≠输入+输出、缓存命中>输入、元数据缺失、无有效用量也会标注。点击表头可排序。';
  }
  const cols = usageActiveColumns();
  if (!calls.length) {
    box.innerHTML = '<p class="usage-calls-empty">' + (USAGE_STATE.model || USAGE_STATE.source || USAGE_STATE.session || USAGE_STATE.api
      ? '当前筛选条件下暂无调用记录' : '该时间段暂无调用记录') + '</p>';
    if (pager) pager.innerHTML = '';
    return;
  }
  const sortHead = (c) => {
    if (!c.sortable) return escapeHtml(c.label);
    const active = USAGE_STATE.sort === c.sortable;
    return '<span class="usage-sort" data-usage-sort="' + escapeHtml(c.sortable) + '" title="点击排序">' + escapeHtml(c.label) +
      (active ? '<span class="usage-sort-mark">' + (USAGE_STATE.order === 'asc' ? '↑' : '↓') + '</span>' : '') + '</span>';
  };
  const rowsHtml = calls.map((r) => {
    const flags = Array.isArray(r.flags) ? r.flags : [];
    const cells = cols.map((c) => {
      if (c.key === 'ts') return '<td>' + escapeHtml(fmtTime(r.ts)) + '</td>';
      if (c.key === 'source') return '<td>' + escapeHtml(usageSourceLabel(r.source)) + '</td>';
      if (c.key === 'session') return '<td>' + escapeHtml(usageSessionLabel(r.session_id)) + '</td>';
      if (c.key === 'model') return '<td>' + escapeHtml(r.model || '未知模型') + '</td>';
      if (c.key === 'api') return '<td>' + escapeHtml(USAGE_API_LABEL[r.api] || r.api || '—') + '</td>';
      if (c.key === 'endpoint') return '<td>' + escapeHtml(r.endpoint || '—') + '</td>';
      if (c.key === 'prompt') return '<td>' + fmtNum(r.prompt) + '</td>';
      if (c.key === 'completion') return '<td>' + fmtNum(r.completion) + '</td>';
      if (c.key === 'total') return '<td>' + fmtNum(r.total) + '</td>';
      if (c.key === 'cached') return '<td>' + fmtNum(r.cached) + '</td>';
      if (c.key === 'flags') {
        return '<td>' + (flags.length
          ? flags.map((f) => '<span class="usage-flag ' + usageFlagClass(f.code) + '" title="' + escapeHtml(f.label) + '">' + escapeHtml(f.label) + '</span>').join('')
          : '—') + '</td>';
      }
      return '<td></td>';
    }).join('');
    const title = flags.map((f) => f.label).join('；');
    return '<tr' + (flags.length ? ' class="usage-call-anomaly"' : '') + (title ? ' title="' + escapeHtml(title) + '"' : '') + '>' + cells + '</tr>';
  }).join('');
  box.innerHTML = '<table><thead><tr>' + cols.map((c) => '<th>' + sortHead(c) + '</th>').join('') + '</tr></thead><tbody>' + rowsHtml + '</tbody></table>';
  // 列配置面板
  const panel = $('#usage-columns-panel');
  if (panel) {
    panel.innerHTML = USAGE_COLUMNS.map((c) => '<label><input type="checkbox" data-usage-col="' + escapeHtml(c.key) + '"' +
      (c.key === 'ts' || !USAGE_STATE.hidden[c.key] ? ' checked' : '') + (c.key === 'ts' ? ' disabled' : '') + '>' + escapeHtml(c.label) + '</label>').join('');
  }
  if (pager) {
    const btn = (label, target, disabled) => '<button type="button" class="ghost" data-usage-page="' + target + '"' + (disabled ? ' disabled' : '') + '>' + label + '</button>';
    pager.innerHTML = '<span>第 ' + page + ' / ' + pages + ' 页 · 共 ' + fmtNum(total) + ' 条</span>' +
      '<span class="usage-pager-btns">' + btn('首页', 1, page <= 1) + btn('上一页', page - 1, page <= 1) +
      btn('下一页', page + 1, page >= pages) + btn('末页', pages, page >= pages) + '</span>';
  }
}
async function exportUsageCsv() {
  try {
    const res = await fetch('/api/usage/export?' + usageQueryParams(false).toString(), { headers: authHeaders() });
    if (!res.ok) throw new Error('导出失败（HTTP ' + res.status + '）');
    const blob = await res.blob();
    const d = USAGE_STATE.data || {};
    const range = (d.range && d.range.key) || USAGE_STATE.range;
    const stamp = new Date().toISOString().slice(0, 10);
    const name = 'usage-' + range + '-' + ((d.range && d.range.from) || stamp) + '-to-' + ((d.range && d.range.to) || stamp) + '.csv';
    downloadBlob(blob, name);
    if (typeof toast === 'function') toast('已导出用量明细 CSV', 'ok');
  } catch (e) {
    if (typeof toast === 'function') toastErr('导出用量明细', e);
  }
}
function applyUsageFiltersFromState() {
  const get = (id) => { const el = document.getElementById(id); return el ? el.value : ''; };
  USAGE_STATE.model = get('usage-filter-model');
  USAGE_STATE.source = get('usage-filter-source');
  USAGE_STATE.session = get('usage-filter-session');
  USAGE_STATE.api = get('usage-filter-api');
}
function bindUsageControls() {
  if (USAGE_STATE.bound) return;
  const modal = $('#usage-modal');
  if (!modal) return;
  USAGE_STATE.bound = true;
  $$('#usage-modal .tab[data-usage-range]').forEach((t) => {
    t.onclick = () => openUsage(t.dataset.usageRange);
  });
  const apply = $('#usage-apply-custom');
  if (apply) apply.onclick = () => {
    const from = ($('#usage-from') && $('#usage-from').value) || '';
    const to = ($('#usage-to') && $('#usage-to').value) || '';
    if (!from || !to) { if (typeof toast === 'function') toast('请选择开始和结束日期'); return; }
    if (from > to) { if (typeof toast === 'function') toast('开始日期不能晚于结束日期', 'error'); return; }
    USAGE_STATE.from = from; USAGE_STATE.to = to; USAGE_STATE.range = 'custom'; USAGE_STATE.page = 1;
    syncUsageRangeUI();
    refreshUsage();
  };
  const refresh = $('#usage-refresh');
  if (refresh) refresh.onclick = () => { if (USAGE_STATE.data) refreshUsage(); else openUsage(); };
  const reset = $('#usage-filter-reset');
  if (reset) reset.onclick = () => {
    USAGE_STATE.model = ''; USAGE_STATE.source = ''; USAGE_STATE.session = ''; USAGE_STATE.api = ''; USAGE_STATE.page = 1;
    ['usage-filter-model', 'usage-filter-source', 'usage-filter-session', 'usage-filter-api'].forEach((id) => {
      const el = document.getElementById(id); if (el) el.value = '';
    });
    refreshUsage();
  };
  ['usage-filter-model', 'usage-filter-source', 'usage-filter-session', 'usage-filter-api'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.onchange = () => { applyUsageFiltersFromState(); USAGE_STATE.page = 1; refreshUsage(); };
  });
  const pageSize = $('#usage-page-size');
  if (pageSize) pageSize.onchange = () => {
    const n = parseInt(pageSize.value, 10) || 50;
    USAGE_STATE.pageSize = n; USAGE_STATE.page = 1; loadUsageCalls();
  };
  const colsBtn = $('#usage-columns-btn');
  if (colsBtn) colsBtn.onclick = () => {
    const panel = $('#usage-columns-panel');
    if (!panel) return;
    const hidden = panel.classList.toggle('hidden');
    colsBtn.setAttribute('aria-expanded', hidden ? 'false' : 'true');
    if (!hidden) renderUsageCalls(USAGE_STATE.calls || { calls: [], total: 0, page: 1, pages: 1 });
  };
  const panel = $('#usage-columns-panel');
  if (panel) panel.onchange = (e) => {
    const t = e.target;
    if (!t || !t.dataset || !t.dataset.usageCol) return;
    const key = t.dataset.usageCol;
    if (key === 'ts') return;
    USAGE_STATE.hidden[key] = !t.checked;
    usageSaveColumns();
    if (USAGE_STATE.calls) renderUsageCalls(USAGE_STATE.calls);
  };
  const exportBtn = $('#usage-export-csv');
  if (exportBtn) exportBtn.onclick = () => exportUsageCsv();
  const tableBox = $('#usage-calls-table');
  if (tableBox) tableBox.addEventListener('click', (e) => {
    const th = e.target && e.target.closest ? e.target.closest('[data-usage-sort]') : null;
    if (!th) return;
    const key = th.dataset.usageSort;
    if (!key) return;
    if (USAGE_STATE.sort === key) USAGE_STATE.order = USAGE_STATE.order === 'asc' ? 'desc' : 'asc';
    else { USAGE_STATE.sort = key; USAGE_STATE.order = (key === 'ts') ? 'desc' : 'desc'; }
    USAGE_STATE.page = 1;
    loadUsageCalls();
  });
  const pager = $('#usage-calls-pager');
  if (pager) pager.addEventListener('click', (e) => {
    const b = e.target && e.target.closest ? e.target.closest('[data-usage-page]') : null;
    if (!b || b.disabled) return;
    const p = parseInt(b.dataset.usagePage, 10);
    if (!Number.isFinite(p) || p < 1) return;
    USAGE_STATE.page = p;
    loadUsageCalls();
  });
}
function buildLearningPresetSelect(cfg) {
  cfg = cfg || settingsDraft();
  const builtin = state.builtinPresets || {};
  if (!cfg.learning_presets) cfg.learning_presets = {};
  const userPresets = cfg.learning_presets;
  const sel = $('#learning-preset');
  sel.innerHTML = '';
  const add = (value, label) => {
    const o = document.createElement('option');
    o.value = value;
    o.textContent = label;
    sel.appendChild(o);
    return o;
  };
  add('', state.builtinPresetLabel || '默认（内置）');
  Object.keys(builtin).forEach((n) => add('builtin:' + n, '内置 · ' + n));
  Object.keys(userPresets).forEach((n) => add('user:' + n, n));
  // 自动识别当前文本对应哪个预设
  const cur = $('#learning-prompt').value.trim();
  let match = '';
  if (cur) {
    Object.keys(builtin).forEach((n) => { if (!match && builtin[n].trim() === cur) match = 'builtin:' + n; });
    Object.keys(userPresets).forEach((n) => { if (!match && userPresets[n].trim() === cur) match = 'user:' + n; });
    if (!match) {
      add('__custom__', '当前内容（未保存为预设）');
      match = '__custom__';
    }
  }
  sel.value = match;
  sel.onchange = () => {
    const v = sel.value;
    if (v === '__custom__') return;
    if (!v) { $('#learning-prompt').value = ''; return; }
    const kind = v.split(':')[0];
    const name = v.slice(kind.length + 1);
    $('#learning-prompt').value = (kind === 'builtin' ? builtin[name] : userPresets[name]) || '';
  };
  $('#learning-preset-save').onclick = async () => {
    const text = $('#learning-prompt').value.trim();
    if (!text) { toast('学习指令为空，无法保存为预设'); return; }
    const name = await appPrompt('预设名称');
    if (!name || !name.trim()) return;
    const n = name.trim();
    userPresets[n] = text;
    const existing = Array.from(sel.options).find((o) => o.value === 'user:' + n);
    if (existing) existing.textContent = n;
    else add('user:' + n, n);
    sel.value = 'user:' + n;
    toast('预设「' + n + '」已加入，点「保存」生效');
    queueDirtyCheck();
  };
  $('#learning-preset-del').onclick = () => {
    const v = sel.value;
    if (!v || v.indexOf('user:') !== 0) { toast('内置预设不可删除'); return; }
    const n = v.slice(5);
    delete userPresets[n];
    const opt = Array.from(sel.options).find((o) => o.value === v);
    if (opt) opt.remove();
    sel.value = '';
    toast('已删除，点「保存」生效');
    queueDirtyCheck();
  };
}
