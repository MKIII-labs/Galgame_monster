'use strict';

/* 设置弹窗 · observe.js
   运行观测：按回合看重试 / 回滚 / 续跑 / 逐轮 completion·reasoning。
   数据来源：
   - 已落库的 msg.timing（rounds_detail / retries / rewinds / auto_continues）
   - 浏览器内存里的 window.__gmStreamObs（最近 200 条流事件） */

function obsClock(sec) {
  const n = Number(sec) || 0;
  if (!n) return '';
  return new Date(n * 1000).toLocaleTimeString();
}

function obsNum(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return '0';
  return n >= 10000 ? (n / 10000).toFixed(1) + '万' : String(Math.round(n));
}

function observeTurnRows() {
  const s = (typeof curSession === 'function') ? curSession() : null;
  const msgs = (s && s.messages) || [];
  const out = [];
  msgs.forEach((m, i) => {
    if (!m || m.role !== 'assistant') return;
    const t = m.timing || {};
    const rd = Array.isArray(t.rounds_detail) ? t.rounds_detail : [];
    const derivedRetries = rd.reduce(
      (n, r) => n + Math.max(0, (Number(r && r.attempts) || 1) - 1), 0);
    const retries = t.retries == null ? derivedRetries : (Number(t.retries) || 0);
    const rewinds = Number(t.rewinds) || 0;
    const auto = Number(t.auto_continues) || 0;
    if (!rd.length && !retries && !rewinds && !auto) return;
    out.push({ idx: i, at: m.done_at || 0, rounds: Number(t.rounds) || rd.length,
      retries: retries, rewinds: rewinds, auto: auto, detail: rd });
  });
  return out;
}

function renderObserveTurns() {
  const box = document.getElementById('observe-turns');
  if (!box) return;
  const turns = observeTurnRows().slice(-8);
  if (!turns.length) {
    box.innerHTML = '<p class="hint">当前会话还没有可观测的回合（新对话产生一轮回复后就会显示）。</p>';
    return;
  }
  box.innerHTML = turns.map((t, i) => {
    // 每回合最多渲染最近 20 轮：长任务动辄几十轮，一次拼几百行表格会明显卡顿
    const recent = t.detail.slice(-20);
    const rows = recent.map((r, j) => {
      const state = escapeHtml(String(r.state || r.finish || ''));
      const ttft = (r.ttft_ms === null || r.ttft_ms === undefined) ? '' : (r.ttft_ms + ' ms');
      const attempts = Math.max(1, Number(r.attempts) || 1);
      return '<tr>'
        + '<td>' + (j + 1) + '</td>'
        + '<td>' + escapeHtml(String(r.n || '')) + '</td>'
        + '<td>' + obsNum(r.prompt) + '</td>'
        + '<td>' + obsNum(r.completion) + '</td>'
        + '<td>' + obsNum(r.reasoning) + '</td>'
        + '<td>' + escapeHtml(state) + '</td>'
        + '<td>' + (attempts > 1 ? attempts + ' 次' : '') + '</td>'
        + '<td>' + escapeHtml(ttft) + '</td>'
        + '</tr>';
    }).join('');
    const outTokens = t.detail.reduce((n, r) => n + (Number(r.completion) || 0), 0);
    const reasonTokens = t.detail.reduce((n, r) => n + (Number(r.reasoning) || 0), 0);
    return '<div class="obs-turn">'
      + '<div class="obs-turn-head">'
      + '<b>回合 ' + (i + 1) + '</b>'
      + '<span>' + escapeHtml(obsClock(t.at)) + '</span>'
      + '<span>' + t.rounds + ' 轮</span>'
      + (t.detail.length > recent.length
        ? '<span>共 ' + t.detail.length + ' 轮，显示最近 ' + recent.length + '</span>' : '')
      + '<span class="' + (t.retries ? 'obs-warn' : '') + '">重试 ' + t.retries + '</span>'
      + '<span class="' + (t.rewinds ? 'obs-warn' : '') + '">回滚 ' + t.rewinds + '</span>'
      + '<span>' + '续跑 ' + t.auto + '</span>'
      + '<span>输出 ' + obsNum(outTokens) + ' · 思考 ' + obsNum(reasonTokens) + '</span>'
      + '</div>'
      + '<table class="act-table"><thead><tr><th>#</th><th>轮</th><th>输入</th><th>输出</th>'
      + '<th>思考</th><th>状态</th><th>尝试</th><th>首包</th></tr></thead><tbody>'
      + rows + '</tbody></table>'
      + '</div>';
  }).join('');
}

function renderObserveEvents() {
  const box = document.getElementById('observe-events');
  if (!box) return;
  const arr = Array.isArray(window.__gmStreamObs) ? window.__gmStreamObs.slice(-60) : [];
  if (!arr.length) {
    box.textContent = '（本次打开页面后还没有流事件）';
    return;
  }
  box.textContent = arr.map((e) => {
    let data = '';
    try { data = e.data ? JSON.stringify(e.data) : ''; } catch (err) { data = ''; }
    const t = new Date(Number(e.t) || Date.now()).toLocaleTimeString();
    return t + '  ' + (e.tag || '') + (data ? '  ' + data : '');
  }).join('\n');
}

function observeExport() {
  const payload = {
    exported_at: new Date().toISOString(),
    session: (state.sessions && state.sessions.current) || '',
    turns: observeTurnRows(),
    stream_obs: Array.isArray(window.__gmStreamObs) ? window.__gmStreamObs : [],
  };
  try {
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'stream_observe_' + Date.now() + '.json';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
    toast('观测数据已导出', 'success');
  } catch (e) {
    toastErr('导出观测数据', e);
  }
}

/** 存储与运行状态：直接复用 /api/health 的聚合指标。 */
async function renderObserveStorage() {
  const box = document.getElementById('observe-storage');
  if (!box) return;
  box.textContent = '读取中…';
  try {
    const r = await api('/api/health', null, { method: 'GET' });
    if (!r || !r.ok) throw new Error((r && r.error) || '读取失败');
    const st = r.storage || {};
    const rt = r.runtime || {};
    const row = (label, val, warn) => '<div class="health-row' + (warn ? ' warn' : '') + '">'
      + '<span>' + escapeHtml(label) + '</span><b>' + escapeHtml(String(val)) + '</b></div>';
    let html = '';
    html += row('会话数', st.sessions || 0);
    html += row('事件流体积', fmtBytes(st.event_bytes), !!st.event_warn);
    html += row('其中旧事件备份', fmtBytes(st.event_backup_bytes));
    html += row('最大单会话事件', fmtBytes(st.largest_event_bytes), !!st.event_warn);
    html += row('物化缓存体积', fmtBytes(st.cache_bytes));
    html += row('孤儿事件目录', st.orphan_dirs || 0, Number(st.orphan_dirs) > 0);
    html += row('活跃流', rt.active_streams || 0);
    if (st.event_warn) {
      html += '<p class="hint">最大会话事件已超过 64MB：可归档旧事件备份，'
        + '或到「系统维护」做事件压缩。</p>';
    }
    box.innerHTML = html;
  } catch (e) {
    box.textContent = '读取失败：' + (e && e.message ? e.message : e);
  }
}

/** 事件压缩 / 孤儿目录清理：先预览再确认，复用 /api/storage/maintenance。 */
async function observeMaintenance() {
  try {
    const preview = await api('/api/storage/maintenance', { apply: false });
    if (!preview || !preview.ok) throw new Error((preview && preview.error) || '预览失败');
    const orph = preview.orphans || {};
    const ok = await appConfirm(
      '将压缩可清理的事件日志，并清理孤儿目录 ' + (orph.count || 0) + ' 个（'
        + fmtBytes(orph.bytes || 0) + '）。执行前会自动备份到 event_prune_backup。确认执行？',
      { okText: '执行清理' });
    if (!ok) return;
    const r = await api('/api/storage/maintenance', { apply: true, events: true, orphans: true });
    if (!r || !r.ok) throw new Error((r && r.error) || '清理失败');
    toast('清理完成：事件 ' + (r.done || 0) + ' 个，孤儿 ' + (r.moved || 0) + ' 个', 'success');
    await renderObserveStorage();
  } catch (e) {
    toastErr('存储清理', e);
  }
}

async function observeArchiveBackups() {  try {
    const preview = await api('/api/storage/archive-event-backups', { apply: false });
    if (!preview || !preview.ok) throw new Error((preview && preview.error) || '预览失败');
    if (!preview.count) { toast('没有需要归档的旧事件备份'); return; }
    const ok = await appConfirm('把 ' + preview.count + ' 份旧事件备份（' + fmtBytes(preview.bytes)
      + '）移到 event_prune_backup？归档后不再参与启动重建，磁盘占用不变。', { okText: '归档' });
    if (!ok) return;
    const r = await api('/api/storage/archive-event-backups', { apply: true });
    if (!r || !r.ok) throw new Error((r && r.error) || '归档失败');
    toast('已归档 ' + r.moved + ' 份（' + fmtBytes(r.moved_bytes) + '）', 'success');
    await renderObserveStorage();
  } catch (e) {
    toastErr('归档旧事件备份', e);
  }
}

let _observeLoadedAt = 0;
let _observeLoadedSid = '';

function loadObservePanel(force) {
  const sid = (state.sessions && state.sessions.current) || '';
  const now = Date.now();
  // 8 秒内重复切页不重新渲染 / 重新请求：观测页数据变化很慢，没必要每次切回来都重算
  if (!force && _observeLoadedSid === sid && now - _observeLoadedAt < 8000) return;
  _observeLoadedAt = now;
  _observeLoadedSid = sid;
  renderObserveTurns();
  renderObserveEvents();
  renderObserveStorage();
  const refresh = document.getElementById('observe-refresh');
  if (refresh && !refresh.dataset.bound) {
    refresh.dataset.bound = '1';
    refresh.onclick = () => loadObservePanel(true);
  }
  const exp = document.getElementById('observe-export');
  if (exp && !exp.dataset.bound) {
    exp.dataset.bound = '1';
    exp.onclick = observeExport;
  }
  const sref = document.getElementById('observe-storage-refresh');
  if (sref && !sref.dataset.bound) {
    sref.dataset.bound = '1';
    sref.onclick = renderObserveStorage;
  }
  const arc = document.getElementById('observe-archive-backups');
  if (arc && !arc.dataset.bound) {
    arc.dataset.bound = '1';
    arc.onclick = observeArchiveBackups;
  }
  const mt = document.getElementById('observe-maintenance');
  if (mt && !mt.dataset.bound) {
    mt.dataset.bound = '1';
    mt.onclick = observeMaintenance;
  }
}
