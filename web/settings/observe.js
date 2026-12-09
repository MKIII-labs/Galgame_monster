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
  const turns = observeTurnRows().slice(-12);
  if (!turns.length) {
    box.innerHTML = '<p class="hint">当前会话还没有可观测的回合（新对话产生一轮回复后就会显示）。</p>';
    return;
  }
  box.innerHTML = turns.map((t, i) => {
    const rows = t.detail.slice(-40).map((r, j) => {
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

function loadObservePanel() {
  renderObserveTurns();
  renderObserveEvents();
  const refresh = document.getElementById('observe-refresh');
  if (refresh && !refresh.dataset.bound) {
    refresh.dataset.bound = '1';
    refresh.onclick = loadObservePanel;
  }
  const exp = document.getElementById('observe-export');
  if (exp && !exp.dataset.bound) {
    exp.dataset.bound = '1';
    exp.onclick = observeExport;
  }
}
