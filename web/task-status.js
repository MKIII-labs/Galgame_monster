'use strict';
/* ============================================================
   后台任务状态（UX-15）
   ------------------------------------------------------------
   顶栏轻量运行态指示：需要处理 / 运行中 / 排队 / 已暂停。
   - 每秒与关键交互后同步一次（签名去重，不重建 DOM）；
   - 点击展开任务气泡：运行中的会话（打开 / 停止）、排队消息
     （继续发送 / 取消 / 打开对应会话）、待处理项（去处理）；
   - 长任务完成仍走通知矩阵（notifyChatDone → showSystemNotify），
     这里只做状态可达入口，不重复提醒。
   ============================================================ */
(function () {
  const $ = (sel) => document.querySelector(sel);
  let lastSig = '';
  let ov = null;
  let bound = false;

  function st() { return (typeof state !== 'undefined' && state) ? state : {}; }
  function pendingItems() {
    try {
      if (typeof PENDING_CENTER !== 'undefined' && PENDING_CENTER && Array.isArray(PENDING_CENTER.items)) {
        return PENDING_CENTER.items;
      }
    } catch (e) { /* 忽略 */ }
    return [];
  }
  function runningSids() {
    const m = st().streamingSids || {};
    return Object.keys(m).filter((k) => m[k]);
  }
  function queueItems() {
    try {
      if (typeof sendQueue !== 'undefined' && Array.isArray(sendQueue)) return sendQueue.slice();
    } catch (e) { /* 忽略 */ }
    return [];
  }
  function pausedSids() {
    try {
      if (typeof _pausedSids !== 'undefined' && _pausedSids && typeof _pausedSids.forEach === 'function') {
        return Array.from(_pausedSids);
      }
    } catch (e) { /* 忽略 */ }
    return [];
  }
  function sessionTitle(sid) {
    const rows = (st().sessions && st().sessions.sessions) || [];
    const row = rows.find((x) => x && String(x.id) === String(sid));
    return (row && row.title) || '未命名会话';
  }
  function summarize() {
    const pend = pendingItems().length;
    const run = runningSids();
    const q = queueItems();
    const paused = pausedSids().length > 0;
    const parts = [];
    if (pend) parts.push('需要处理 ' + pend);
    if (run.length) parts.push('运行中 ' + run.length);
    if (q.length) parts.push((paused ? '排队（已暂停）' : '排队') + ' ' + q.length);
    let cls = '';
    if (pend) cls = 'is-ask';
    else if (paused) cls = 'is-paused';
    else if (run.length) cls = 'is-run';
    else if (q.length) cls = 'is-queue';
    return {
      pend: pend, run: run, q: q, paused: paused, cls: cls,
      label: parts.join(' · '),
      active: !!(pend || run.length || q.length),
    };
  }

  function mkBtn(text, cls, fn) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'gm-btn gm-sm ' + (cls || 'gm-subtle');
    b.textContent = text;
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      try { fn(); } catch (err) { if (typeof toast === 'function') toast('操作失败：' + ((err && err.message) || err), 'error'); }
    });
    return b;
  }

  function renderPopover(data) {
    const body = $('#run-state-body');
    if (!body) return;
    body.innerHTML = '';
    if (!data.active) {
      const p = document.createElement('p');
      p.className = 'rs-empty';
      p.textContent = '当前没有后台任务。';
      body.appendChild(p);
      return;
    }
    const cur = String((st().sessions && st().sessions.current) || '');
    const section = (title) => {
      const h = document.createElement('div');
      h.className = 'rs-sec-title';
      h.textContent = title;
      body.appendChild(h);
      return h;
    };
    const row = (title, sub) => {
      const r = document.createElement('div');
      r.className = 'rs-row';
      const info = document.createElement('div');
      info.className = 'rs-row-main';
      const t = document.createElement('b');
      t.className = 'rs-row-title';
      t.textContent = title;
      info.appendChild(t);
      if (sub) {
        const s = document.createElement('span');
        s.className = 'rs-row-sub';
        s.textContent = sub;
        info.appendChild(s);
      }
      r.appendChild(info);
      const acts = document.createElement('div');
      acts.className = 'rs-row-acts';
      r.appendChild(acts);
      body.appendChild(r);
      return acts;
    };
    if (data.pend) {
      section('需要处理（' + data.pend + '）');
      pendingItems().slice(0, 6).forEach((it) => {
        const label = (it.title || it.sessionTitle || (it.kind === 'approval' ? '待审批' : '待回答'));
        const sub = it.kind === 'approval' ? '等待审批'
          : it.kind === 'ask' ? '等待回答'
            : it.kind === 'task' ? '任务需要处理' : '';
        const acts = row(label, sub);
        acts.appendChild(mkBtn('去处理', 'gm-primary', () => {
          closePopover();
          if (typeof pendingGoHandle === 'function') pendingGoHandle(it);
          else if (typeof notifyCenterOpen === 'function') notifyCenterOpen('pending');
        }));
      });
    }
    if (data.run.length) {
      section('运行中（' + data.run.length + '）');
      data.run.forEach((sid) => {
        const acts = row(sessionTitle(sid), sid === cur ? '当前会话正在生成' : '后台生成中');
        acts.appendChild(mkBtn('查看', 'gm-subtle', () => {
          closePopover();
          if (typeof selectSession === 'function') selectSession(sid);
        }));
        if (sid === cur && typeof stopStreaming === 'function') {
          acts.appendChild(mkBtn('停止', 'gm-danger-ghost', () => {
            stopStreaming();
            sync();
          }));
        }
      });
    }
    if (data.q.length) {
      const bySid = new Map();
      data.q.forEach((it) => {
        const k = String(it.sid || '');
        bySid.set(k, (bySid.get(k) || 0) + 1);
      });
      const pausedSet = new Set(pausedSids());
      section('排队中（' + data.q.length + '）');
      bySid.forEach((n, sid) => {
        const isCur = sid === cur;
        const isPaused = pausedSet.has(sid);
        const acts = row((sid ? sessionTitle(sid) : '当前会话') + ' · ' + n + ' 条',
          isPaused ? '已暂停，等待你点「继续发送」' : '本轮结束后依次发送');
        if (isCur && isPaused && typeof resumeSendQueue === 'function') {
          acts.appendChild(mkBtn('继续发送', 'gm-primary', () => { resumeSendQueue(); sync(); }));
        }
        if (isCur && typeof cancelSendQueue === 'function') {
          acts.appendChild(mkBtn('取消排队', 'gm-danger-ghost', () => { cancelSendQueue(); sync(); }));
        }
        if (!isCur && typeof selectSession === 'function') {
          acts.appendChild(mkBtn('查看', 'gm-subtle', () => { closePopover(); selectSession(sid); }));
        }
      });
    }
  }

  function sync() {
    const btn = $('#btn-run-state');
    if (!btn) return;
    const data = summarize();
    const sig = JSON.stringify([data.label, data.cls, data.active, data.run, data.q.length, data.paused, data.pend]);
    if (sig === lastSig) return;
    lastSig = sig;
    btn.classList.toggle('hidden', !data.active);
    btn.classList.toggle('is-ask', data.cls === 'is-ask');
    btn.classList.toggle('is-run', data.cls === 'is-run');
    btn.classList.toggle('is-paused', data.cls === 'is-paused');
    btn.classList.toggle('is-queue', data.cls === 'is-queue');
    const label = $('#run-state-label');
    if (label) label.textContent = data.active ? data.label : '';
    btn.title = data.active ? ('后台任务：' + data.label + '（点击查看）') : '后台任务状态';
    btn.setAttribute('aria-label', btn.title);
    const pop = $('#run-state-pop');
    if (pop && !pop.classList.contains('hidden')) renderPopover(data);
  }

  function closePopover() {
    if (ov && !ov.isClosed()) { ov.close('api'); return; }
    ov = null;
    const pop = $('#run-state-pop');
    if (pop) pop.classList.add('hidden');
    const btn = $('#btn-run-state');
    if (btn) btn.setAttribute('aria-expanded', 'false');
  }
  function openPopover() {
    const pop = $('#run-state-pop');
    const btn = $('#btn-run-state');
    if (!pop || !btn) return;
    pop.classList.remove('hidden');
    btn.setAttribute('aria-expanded', 'true');
    renderPopover(summarize());
    if (window.gmOverlay && (!ov || ov.isClosed())) {
      ov = window.gmOverlay.open({
        id: 'run-state', root: pop, panel: pop, initial: 'none',
        trap: false, inert: false, esc: true, restoreFocus: false,
        onClose: () => {
          ov = null;
          pop.classList.add('hidden');
          btn.setAttribute('aria-expanded', 'false');
        },
      });
    }
  }
  function toggle() {
    const pop = $('#run-state-pop');
    if (pop && !pop.classList.contains('hidden')) closePopover();
    else openPopover();
  }
  function bindOnce() {
    if (bound) return;
    const btn = $('#btn-run-state');
    const pop = $('#run-state-pop');
    if (!btn || !pop) return;
    bound = true;
    btn.addEventListener('click', (e) => { e.stopPropagation(); toggle(); });
    const closeBtn = $('#run-state-close');
    if (closeBtn) closeBtn.addEventListener('click', closePopover);
    const pendBtn = $('#run-state-pending');
    if (pendBtn) pendBtn.addEventListener('click', () => {
      closePopover();
      if (typeof notifyCenterOpen === 'function') notifyCenterOpen('pending');
    });
    document.addEventListener('pointerdown', (e) => {
      if (pop.classList.contains('hidden')) return;
      const t = e.target;
      if (pop.contains(t) || btn.contains(t)) return;
      closePopover();
    }, true);
  }

  function boot() {
    bindOnce();
    sync();
    setInterval(sync, 1000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) sync(); });
    window.addEventListener('focus', sync);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
  window.gmTaskStatus = { sync: sync, summarize: summarize, close: closePopover };
})();
