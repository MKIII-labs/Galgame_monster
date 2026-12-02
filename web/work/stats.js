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
  if (!values.some((v) => Number(v) > 0)) {
    return workElNew('div', 'wv-bars-empty', '暂无数据');
  }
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
  const tabs = workElNew('div', 'wv-board-tools');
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
  const ai = workElNew('button', 'work-btn small primary wv-ai-review', '让 AI 写复盘');
  ai.title = '回到今日驾驶舱，在 AI 助手里生成这份复盘';
  ai.onclick = () => {
    const panel = workEl('work-ai-panel');
    if (panel) panel.classList.remove('hidden');
    const toggle = workEl('work-ai-toggle');
    if (toggle) toggle.classList.add('on');
    if (typeof workSetView === 'function') workSetView('today');
    if (typeof workAiSetTab === 'function') workAiSetTab('review');
    if (typeof workAiLoadReview === 'function') workAiLoadReview(WORK.statsDays || 7);
  };
  tabs.appendChild(ai);
  box.appendChild(tabs);

  const st = WORK.stats;
  if (!st) {
    box.appendChild(workEmpty('正在统计…', '完成任务与专注记录后这里会有数据'));
    return;
  }
  const grid = workElNew('div', 'wv-stats');

  const kpi = workElNew('div', 'wv-card');
  kpi.appendChild(workElNew('h4', '', '概览'));
  const kpis = workElNew('div', 'wv-kpis');
  const addKpi = (val, label) => {
    const it = workElNew('div', 'wv-kpi');
    it.appendChild(workElNew('b', '', String(val)));
    it.appendChild(workElNew('span', '', label));
    kpis.appendChild(it);
  };
  const doneTotal = (st.done_by_day || []).reduce((a, b) => a + b, 0);
  const createdTotal = (st.created_by_day || []).reduce((a, b) => a + b, 0);
  const stc = st.status_count || {};
  const allTasks = Object.keys(stc).reduce((a, k) => a + (Number(stc[k]) || 0), 0);
  const doneAll = Number(stc.done || 0);
  addKpi(doneTotal, '完成任务');
  addKpi(createdTotal, '新建任务');
  addKpi(st.focus_minutes || 0, '专注分钟');
  addKpi(st.estimate_minutes || 0, '预估分钟');
  addKpi(st.overdue || 0, '逾期未完成');
  addKpi(allTasks ? Math.round(doneAll * 100 / allTasks) + '%' : '—', '完成率');
  const pv = st.prev || {};
  const dlt = (a, b) => {
    const n = Number(a || 0) - Number(b || 0);
    return (n > 0 ? '+' : '') + n;
  };
  kpi.appendChild(kpis);
  kpi.appendChild(workElNew('div', 'wv-compare',
    '较上期：完成 ' + dlt(doneTotal, pv.done) + ' · 新建 ' + dlt(createdTotal, pv.created)
    + ' · 专注 ' + dlt(st.focus_minutes, pv.focus) + ' 分钟'));
  grid.appendChild(kpi);

  const labels = (st.days_at || []).map((ts) => {
    const d = new Date(Number(ts) * 1000);
    return (d.getMonth() + 1) + '/' + d.getDate();
  });
  const doneCard = workElNew('div', 'wv-card');
  doneCard.appendChild(workElNew('h4', '', '每日完成任务'));
  doneCard.appendChild(workBarChart(st.done_by_day || [], labels));
  grid.appendChild(doneCard);

  const focusCard = workElNew('div', 'wv-card');
  focusCard.appendChild(workElNew('h4', '', '每日专注分钟'));
  focusCard.appendChild(workBarChart(st.focus_by_day || [], labels, 'focus'));
  grid.appendChild(focusCard);

  const tagCard = workElNew('div', 'wv-card');
  tagCard.appendChild(workElNew('h4', '', '未完成任务的标签'));
  const tags = workElNew('div', 'wv-tagbar');
  (st.tag_count || []).forEach(([tag, n]) => {
    tags.appendChild(workElNew('span', 'wv-tag', tag + ' · ' + n));
  });
  if (!(st.tag_count || []).length) tags.appendChild(workElNew('span', 'wv-empty', '没有标签'));
  tagCard.appendChild(tags);
  grid.appendChild(tagCard);

  const od = workElNew('div', 'wv-card');
  od.appendChild(workElNew('h4', '', '逾期任务'));
  const list = workElNew('div', 'wv-list');
  (st.overdue_tasks || []).forEach((t) => {
    const row = workElNew('div', 'wv-list-row');
    row.appendChild(workElNew('span', '', t.title));
    row.appendChild(workElNew('b', '', workFmt(t.due_at, true)));
    row.onclick = () => workOpenTask(t.id);
    list.appendChild(row);
  });
  if (!(st.overdue_tasks || []).length) list.appendChild(workElNew('div', 'wv-empty', '没有逾期任务'));
  od.appendChild(list);
  grid.appendChild(od);

  box.appendChild(grid);
}

/* ---------------- 专注计时 ---------------- */

