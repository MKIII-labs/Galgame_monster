'use strict';

/* 设置弹窗 · activity.js
   使用时长统计：今日 / 本周 / 本月 / 累计，趋势、场景分类与导出。
   数据来自 /api/activity/*；本文件只负责展示与筛选，不参与计时。 */

const ACTIVITY_RANGES = [
  { key: 'day', label: '今日', hint: '从 0 点到现在' },
  { key: 'week', label: '本周', hint: '周一开始' },
  { key: 'month', label: '本月', hint: '本月 1 日至今' },
  { key: 'all', label: '累计', hint: '有记录以来' },
];

let activityRange = 'day';
let activityPane = null;
let activityReq = 0;

function actFmt(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return h + ' 小时' + (m > 0 ? ' ' + m + ' 分' : '');
  if (m > 0) return m + ' 分' + (s > 0 ? ' ' + s + ' 秒' : '');
  return s > 0 ? s + ' 秒' : '0 分';
}

function actFmtShort(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  if (total >= 3600) return (Math.round(total / 360) / 10) + 'h';
  if (total >= 60) return Math.round(total / 60) + 'm';
  return total > 0 ? total + 's' : '0';
}

function actEl(id) {
  const pane = activityPane || document.querySelector('#modal .pane[data-pane="activity"]');
  return pane ? pane.querySelector('#' + id) : null;
}

function actFindPane() {
  if (activityPane && activityPane.isConnected) return activityPane;
  activityPane = document.querySelector('#modal .pane[data-pane="activity"]');
  return activityPane;
}

function actSyncRangeButtons() {
  const pane = actFindPane();
  if (!pane) return;
  pane.querySelectorAll('[data-activity-range]').forEach(function (btn) {
    const on = btn.dataset.activityRange === activityRange;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
}

function actEmpty(text) {
  return '<p class="act-empty">' + escapeHtml(text) + '</p>';
}

function renderActivityCards(data) {
  const box = actEl('activity-cards');
  if (!box) return;
  const totals = data.totals || {};
  box.innerHTML = ACTIVITY_RANGES.map(function (item) {
    // 后端 totals 用 today / week / month / all；范围按钮的 key 是 day / week / month / all。
    const key = item.key === 'day' ? 'today' : item.key;
    const value = totals[key] || 0;
    return '<div class="act-card">'
      + '<span class="act-card-label">' + escapeHtml(item.label) + '</span>'
      + '<b class="act-card-value">' + escapeHtml(actFmt(value)) + '</b>'
      + '<span class="act-card-sub">' + escapeHtml(item.hint) + '</span>'
      + '</div>';
  }).join('');
}

function renderActivityTrend(data) {
  const box = actEl('activity-trend');
  if (!box) return;
  const series = data.series || {};
  const points = Array.isArray(series.points) ? series.points : [];
  const total = points.reduce(function (sum, p) { return sum + (Number(p.seconds) || 0); }, 0);
  if (!points.length || total <= 0) {
    box.innerHTML = actEmpty('还没有记录。应用保持在前台就会自动累计。');
    return;
  }
  const max = Math.max.apply(null, points.map(function (p) { return Number(p.seconds) || 0; }));
  const dense = points.length > 14;
  const labelStep = series.granularity === 'hour' ? 3 : (dense ? 5 : 1);
  const bars = points.map(function (p, index) {
    const seconds = Number(p.seconds) || 0;
    const height = max > 0 ? Math.max(seconds > 0 ? 3 : 1, Math.round((seconds / max) * 100)) : 1;
    const label = (index % labelStep === 0) ? (p.short || p.label) : '';
    return '<div class="act-bar" title="' + escapeHtml(p.label + '：' + actFmt(seconds)) + '">'
      + '<span class="act-bar-track"><i style="height:' + height + '%"></i></span>'
      + '<span class="act-bar-label">' + escapeHtml(label) + '</span>'
      + '</div>';
  }).join('');
  box.innerHTML = '<div class="act-bars' + (dense ? ' dense' : '') + '">' + bars + '</div>'
    + '<p class="act-trend-note">最高 ' + escapeHtml(actFmt(max)) + ' · 合计 '
    + escapeHtml(actFmt(total)) + '</p>';
}

function renderActivityCategories(data) {
  const box = actEl('activity-cats');
  if (!box) return;
  const rows = Array.isArray(data.categories) ? data.categories : [];
  if (!rows.length) {
    box.innerHTML = actEmpty('这段时间还没有分类记录。');
    return;
  }
  const html = rows.map(function (row) {
    const pct = Math.max(0, Math.min(100, Number(row.pct) || 0));
    return '<div class="act-cat">'
      + '<span class="act-cat-name"><i class="act-cat-dot cat-' + escapeHtml(row.key) + '"></i>'
      + escapeHtml(row.label) + '</span>'
      + '<span class="act-cat-track"><i class="cat-' + escapeHtml(row.key)
      + '" style="width:' + pct + '%"></i></span>'
      + '<span class="act-cat-val">' + escapeHtml(actFmt(row.seconds))
      + ' · ' + pct + '%</span>'
      + '</div>';
  }).join('');
  box.innerHTML = html;
}

function renderActivityRows(data) {
  const box = actEl('activity-rows');
  if (!box) return;
  let rows = Array.isArray(data.rows) ? data.rows : [];
  const truncated = rows.length > 31;
  if (truncated) rows = rows.slice(-31);
  if (!rows.length) {
    box.innerHTML = actEmpty('这段时间还没有明细。');
    return;
  }
  const body = rows.map(function (row) {
    return '<tr><td>' + escapeHtml(row.label) + '</td>'
      + '<td>' + escapeHtml(actFmt(row.seconds)) + '</td>'
      + '<td>' + escapeHtml(row.top_label || '—') + '</td></tr>';
  }).join('');
  box.innerHTML = '<div class="act-table-wrap"><table class="act-table">'
    + '<thead><tr><th>时间</th><th>时长</th><th>主要场景</th></tr></thead>'
    + '<tbody>' + body + '</tbody></table></div>'
    + (truncated ? '<p class="act-trend-note">只显示最近 31 条；完整数据请导出。</p>' : '');
}

function renderActivity(data) {
  renderActivityCards(data);
  renderActivityTrend(data);
  renderActivityCategories(data);
  renderActivityRows(data);
  const status = actEl('activity-status');
  if (status) {
    const at = new Date(Number(data.generated_at) || Date.now());
    status.textContent = '更新于 ' + at.toLocaleTimeString('zh-CN', { hour12: false })
      + ' · 数据只存在本机';
  }
}

async function loadActivityStats(range) {
  if (range && ACTIVITY_RANGES.some(function (r) { return r.key === range; })) {
    activityRange = range;
  }
  const pane = actFindPane();
  if (!pane) return;
  actSyncRangeButtons();
  const req = ++activityReq;
  const status = actEl('activity-status');
  if (status) status.textContent = '正在读取…';
  try {
    const res = await api('/api/activity/stats?range=' + encodeURIComponent(activityRange), null,
      { method: 'GET' });
    if (req !== activityReq) return;           // 用户已经切到别的范围
    if (!res || !res.ok) throw new Error((res && (res.message || res.error)) || '读取失败');
    renderActivity(res);
  } catch (e) {
    if (req !== activityReq) return;
    const text = '读取失败：' + (e && e.message ? e.message : e);
    if (status) status.textContent = text;
    ['activity-cards', 'activity-trend', 'activity-cats', 'activity-rows'].forEach(function (id) {
      const el = actEl(id);
      if (el) el.innerHTML = actEmpty(text);
    });
  }
}

async function exportActivity(format) {
  const pane = actFindPane();
  const status = actEl('activity-status');
  if (status) status.textContent = '正在准备导出…';
  try {
    const res = await fetch(
      '/api/activity/export?range=' + encodeURIComponent(activityRange)
      + '&format=' + encodeURIComponent(format),
      { headers: { 'X-Auth-Token': TOKEN } },
    );
    if (!res.ok) throw new Error('导出失败（HTTP ' + res.status + '）');
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const stamp = new Date().toISOString().slice(0, 10);
    a.href = url;
    a.download = 'activity-' + activityRange + '-' + stamp + '.' + format;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1500);
    if (status) status.textContent = '已导出 ' + a.download;
  } catch (e) {
    if (status) status.textContent = '导出失败：' + (e && e.message ? e.message : e);
  }
}

function bindActivityPane() {
  const pane = document.querySelector('#modal .pane[data-pane="activity"]');
  if (!pane || pane.dataset.activityBound === '1') return;
  activityPane = pane;
  pane.dataset.activityBound = '1';
  pane.addEventListener('click', function (e) {
    const target = e.target;
    if (!target || !target.closest) return;
    const rangeBtn = target.closest('[data-activity-range]');
    if (rangeBtn) {
      loadActivityStats(rangeBtn.dataset.activityRange);
      return;
    }
    if (target.closest('#activity-refresh')) {
      loadActivityStats();
      return;
    }
    if (target.closest('#activity-export-csv')) {
      exportActivity('csv');
      return;
    }
    if (target.closest('#activity-export-json')) {
      exportActivity('json');
    }
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', bindActivityPane);
} else {
  bindActivityPane();
}
