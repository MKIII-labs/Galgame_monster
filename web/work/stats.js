/* 工作台 · stats
   由 work.js 按功能拆分；普通脚本共享全局作用域，加载顺序见 index.html。 */
'use strict';
async function workLoadStats(force) {
  if (WORK.stats && !force) { workRenderStats(); return; }
  try {
    const r = await api('/api/work/stats', { days: WORK.statsDays });
    WORK.stats = r.stats || null;
  } catch (e) {
    WORK.stats = null;
  }
  workRenderStats();
}
function workBarChart(values, labels, cls) {
  if (!values.some((v) => Number(v) > 0)) return workElNew('div', 'wv-bars-empty', '暂无数据');
  const wrap = workElNew('div', 'wv-bars');
  const max = Math.max(1, ...values.map((v) => Number(v) || 0));
  values.forEach((v, i) => {
    const bar = workElNew('div', 'wv-bar' + (cls ? ' ' + cls : ''));
    const fill = document.createElement('i');
    fill.style.height = Math.max(2, Math.round((Number(v) || 0) / max * 88)) + 'px';
    bar.appendChild(fill);
    bar.appendChild(workElNew('small', '', labels[i] || ''));
    bar.title = (labels[i] || '') + '：' + (Number(v) || 0);
    wrap.appendChild(bar);
  });
  return wrap;
}
function workRenderStats() {
  const box = workEl('work-view-stats');
  if (!box) return;
  box.innerHTML = '';
  const tabs = workElNew('div', 'wv-board-tools wv-stats-bar');
  const mk = (days, label) => {
    const b = workElNew('button', 'work-btn small ' + (WORK.statsDays === days ? '' : 'ghost'), label);
    b.onclick = () => { WORK.statsDays = days; WORK.stats = null; workLoadStats(); };
    tabs.appendChild(b);
  };
  mk(7, '近 7 天');
  mk(30, '近 30 天');
  const custom = workElNew('input', 'work-input');
  custom.type = 'number';
  custom.min = '1';
  custom.max = '90';
  custom.value = String(WORK.statsDays || 7);
  custom.style.width = '74px';
  custom.title = '自定义统计范围（1–90 天）';
  const apply = workElNew('button', 'work-btn small ghost', '应用');
  apply.onclick = () => {
    const n = Math.max(1, Math.min(90, Number(custom.value) || 7));
    custom.value = String(n);
    WORK.statsDays = n;
    WORK.stats = null;
    workLoadStats();
  };
  tabs.appendChild(custom);
  tabs.appendChild(apply);
  const runAiReview = () => {
    const panel = workEl('work-ai-panel');
    if (panel) panel.classList.remove('hidden');
    const toggle = workEl('work-ai-toggle');
    if (toggle) toggle.classList.add('on');
    if (typeof workSetView === 'function') workSetView('today');
    if (typeof workAiSetTab === 'function') workAiSetTab('review');
    if (typeof workAiLoadReview === 'function') workAiLoadReview(WORK.statsDays || 7);
  };
  box.appendChild(tabs);
  const st = WORK.stats;
  if (!st) {
    box.appendChild(workEmpty('正在统计…', '完成任务与专注记录后这里会有数据'));
    return;
  }
  const dayCount = (st.days_at || []).length || WORK.statsDays || 7;
  const doneTotal = (st.done_by_day || []).reduce((a, b) => a + b, 0);
  const createdTotal = (st.created_by_day || []).reduce((a, b) => a + b, 0);
  const stc = st.status_count || {};
  const allTasks = Object.keys(stc).reduce((a, k) => a + (Number(stc[k]) || 0), 0);
  const doneAll = Number(stc.done || 0);
  const focusMin = Number(st.focus_minutes) || 0;
  const avgFocus = Math.round(focusMin / Math.max(1, dayCount));
  const overdue = Number(st.overdue) || 0;
  const pv = st.prev || {};
  const dlt = (a, b) => {
    const n = Number(a || 0) - Number(b || 0);
    return (n > 0 ? '+' : '') + n;
  };
  // 4 张 KPI 卡：对齐原型复盘页的摘要卡语言（复用今日概览的 .work-metric）
  const kpis = workElNew('div', 'wv-stats-kpis');
  const addKpi = (label, value, sub, opts) => {
    const o = opts || {};
    const card = workElNew('div', 'work-metric wv-stat-kpi'
      + (o.danger ? ' danger' : '') + (o.alert ? ' is-alert' : ''));
    card.appendChild(workElNew('span', 'work-metric-label', label));
    const b = workElNew('b', '', String(value));
    if (o.delta) b.appendChild(workElNew('em', 'wv-kpi-delta ' + o.delta.tone, o.delta.text));
    card.appendChild(b);
    card.appendChild(workElNew('span', 'work-metric-sub', sub));
    kpis.appendChild(card);
  };
  const doneDiff = doneTotal - Number(pv.done || 0);
  addKpi('完成任务', doneTotal, '本期累计完成', doneDiff === 0 ? null : {
    delta: { tone: doneDiff > 0 ? 'up' : 'down', text: dlt(doneTotal, pv.done) },
  });
  addKpi('日均专注', avgFocus + ' 分钟', '累计 ' + focusMin + ' 分钟 · 近 ' + dayCount + ' 天');
  addKpi('完成率', allTasks ? Math.round(doneAll * 100 / allTasks) + '%' : '—',
    '已完成 ' + doneAll + ' / 全部 ' + allTasks);
  addKpi('逾期未完成', overdue, overdue ? '需要优先处理' : '没有逾期任务', {
    danger: true, alert: overdue > 0,
  });
  box.appendChild(kpis);
  const meta = workElNew('div', 'wv-stats-meta');
  meta.appendChild(workElNew('span', 'wv-meta-chip', '新建任务 ' + createdTotal));
  meta.appendChild(workElNew('span', 'wv-meta-chip', '预估时长 ' + (Number(st.estimate_minutes) || 0) + ' 分钟'));
  meta.appendChild(workElNew('span', 'wv-compare',
    '较上期：完成 ' + dlt(doneTotal, pv.done) + ' · 新建 ' + dlt(createdTotal, pv.created)
    + ' · 专注 ' + dlt(focusMin, pv.focus) + ' 分钟'));
  box.appendChild(meta);
  const grid = workElNew('div', 'wv-stats-grid');
  const mkCard = (title, tagText) => {
    const c = workElNew('div', 'wv-card');
    const head = workElNew('div', 'wv-card-head');
    head.appendChild(workElNew('h4', '', title));
    if (tagText) head.appendChild(workElNew('span', 'wv-card-tag', tagText));
    c.appendChild(head);
    return c;
  };
  const labels = (st.days_at || []).map((ts) => {
    const d = new Date(Number(ts) * 1000);
    return (d.getMonth() + 1) + '/' + d.getDate();
  });
  const doneSeries = st.done_by_day || [];
  const focusSeries = st.focus_by_day || [];
  const doneCard = mkCard('完成趋势', '共 ' + doneTotal + ' 项');
  if (!doneSeries.some((v) => Number(v) > 0)) doneCard.classList.add('wv-card-empty');
  doneCard.appendChild(workBarChart(doneSeries, labels));
  grid.appendChild(doneCard);
  const focusCard = mkCard('专注趋势', '共 ' + focusMin + ' 分钟');
  if (!focusSeries.some((v) => Number(v) > 0)) focusCard.classList.add('wv-card-empty');
  focusCard.appendChild(workBarChart(focusSeries, labels, 'focus'));
  grid.appendChild(focusCard);
  const tagList = st.tag_count || [];
  const tagCard = mkCard('未完成任务的标签', tagList.length ? tagList.length + ' 个标签' : '');
  const tags = workElNew('div', 'wv-tagbar');
  tagList.forEach(([tag, n]) => {
    tags.appendChild(workElNew('span', 'wv-tag', tag + ' · ' + n));
  });
  if (!tagList.length) tags.appendChild(workElNew('span', 'wv-empty', '没有标签'));
  tagCard.appendChild(tags);
  grid.appendChild(tagCard);
  const odList = st.overdue_tasks || [];
  const od = mkCard('逾期任务', odList.length ? odList.length + ' 项' : '');
  const list = workElNew('div', 'wv-list');
  odList.forEach((t) => {
    const row = workElNew('div', 'wv-list-row');
    row.appendChild(workElNew('span', '', t.title));
    row.appendChild(workElNew('b', '', workFmt(t.due_at, true)));
    row.onclick = () => workOpenTask(t.id);
    list.appendChild(row);
  });
  if (!odList.length) list.appendChild(workElNew('div', 'wv-empty', '没有逾期任务'));
  od.appendChild(list);
  grid.appendChild(od);
  // AI 周报摘要卡：保留原有「让 AI 写复盘」入口（切回今日视图的 AI 复盘页签）
  const aiCard = workElNew('div', 'wv-card wv-ai-summary');
  const aiHead = workElNew('div', 'wv-card-head');
  aiHead.appendChild(workElNew('h4', '', 'AI 周报摘要'));
  aiHead.appendChild(workElNew('span', 'wv-card-tag', 'AI 复盘'));
  aiCard.appendChild(aiHead);
  aiCard.appendChild(workElNew('p', 'wv-ai-desc',
    '把这段统计交给 AI 助手，生成可复制的复盘：重点进展、卡点与下周建议；会自动回到「今天」视图的 AI 复盘页签。'));
  const aiActs = workElNew('div', 'wv-ai-acts');
  const ai = workElNew('button', 'work-btn wv-ai-review', '让 AI 写复盘');
  ai.title = '回到今日驾驶舱，在 AI 助手里生成这份复盘';
  ai.onclick = runAiReview;
  aiActs.appendChild(ai);
  aiCard.appendChild(aiActs);
  grid.appendChild(aiCard);
  box.appendChild(grid);
}
/* ---------------- 专注计时 ---------------- */
