'use strict';

/* ============================================================
   今日概览（对话页折叠条）

   数据只读：复用工作台的日程 / 任务接口，不新增后端。
   - 折叠条：今天 N 项日程 / N 进行中 / N 待办 + 下一条日程
   - 展开面板：三栏（今日日程 / 进行中 / 待办）
   - 实时：SSE 事件 → gmTodayRefresh()，300ms 防抖；60s 兜底
   ============================================================ */
(function () {
  const OPEN_KEY = 'gm.todayBarOpen';
  const REFRESH_TTL = 30_000;      // 打开面板时超过 30s 才重新拉
  const S = {
    inited: false,
    open: false,
    loading: false,
    dirty: false,
    events: [],
    tasks: [],
    at: 0,
    error: '',
    sig: '',
    timer: 0,
  };

  const $ = (id) => document.getElementById(id);

  function nowSec() { return Math.floor(Date.now() / 1000); }
  function toSec(v) {
    if (typeof v === 'string' && v && !/^\d+$/.test(v)) {
      const t = Date.parse(v);
      return Number.isFinite(t) ? Math.floor(t / 1000) : 0;
    }
    const n = Number(v) || 0;
    return n > 1e12 ? Math.floor(n / 1000) : n;   // 兼容毫秒时间戳
  }
  function dayStart(ts) {
    const d = new Date((ts || nowSec()) * 1000);
    d.setHours(0, 0, 0, 0);
    return Math.floor(d.getTime() / 1000);
  }
  function fmtClock(ts) {
    const d = new Date(ts * 1000);
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }
  function fmtDate(ts) {
    const d = new Date(ts * 1000);
    const w = ['日', '一', '二', '三', '四', '五', '六'][d.getDay()];
    return `${d.getMonth() + 1}-${String(d.getDate()).padStart(2, '0')} 周${w}`;
  }
  function dueText(due, now) {
    const d = toSec(due);
    if (!d) return '';
    const d0 = dayStart(now);
    const d1 = d0 + 86400;
    if (d < d0) {
      const days = Math.floor((d0 - d) / 86400);
      return days >= 1 ? `逾期 ${days} 天` : '已逾期';
    }
    if (d < d1) return '今天 ' + fmtClock(d);
    const dt = new Date(d * 1000);
    return `${dt.getMonth() + 1}-${String(dt.getDate()).padStart(2, '0')} ${fmtClock(d)}`;
  }

  function eventStart(e) { return toSec(e.occurrence_at || e.start_at); }
  function eventEnd(e) { return toSec(e.occurrence_end || e.end_at) || eventStart(e); }

  /** 纯映射：过滤今天、排序、截断，供渲染与后续测试复用。 */
  function mapToday(events, tasks, now) {
    const d0 = dayStart(now);
    const d1 = d0 + 86400;
    const evs = (events || [])
      .filter((e) => {
        if (!e || String(e.status || '').toLowerCase() === 'canceled') return false;
        const s = eventStart(e);
        const en = eventEnd(e);
        if (!s) return false;
        return s < d1 && en >= d0;
      })
      .sort((a, b) => {
        const aa = !!a.all_day;
        const bb = !!b.all_day;
        if (aa !== bb) return aa ? -1 : 1;
        return eventStart(a) - eventStart(b);
      });
    const running = (tasks || []).filter((t) => t
      && (t.status === 'running' || t.status === 'paused'));
    const todos = (tasks || [])
      .filter((t) => t && t.status === 'pending')
      .map((t) => ({ t, due: toSec(t.due_at) }))
      .sort((a, b) => {
        const rank = (x) => (!x.due ? 3 : x.due < now ? 0 : x.due < d1 ? 1 : 2);
        const ra = rank(a);
        const rb = rank(b);
        if (ra !== rb) return ra - rb;
        return (a.due || 0) - (b.due || 0);
      })
      .map((x) => x.t);
    const overdue = todos.filter((t) => {
      const d = toSec(t.due_at);
      return d > 0 && d < now;
    }).length;
    return {
      events: evs,
      running,
      todos,
      next: evs.find((e) => eventEnd(e) >= now) || null,
      overdue,
    };
  }

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = String(text);
    return n;
  }

  function openWork() {
    try {
      if (typeof applyUiMode === 'function') applyUiMode('work');
    } catch (e) { /* 模式切换失败时不阻断对话 */ }
  }

  function rowButton(title, meta, extra) {
    const row = el('button', 'today-row');
    row.type = 'button';
    row.title = title + (meta ? ' · ' + meta : '');
    const main = el('span', 'today-row-main');
    main.appendChild(el('span', 'today-row-title', title));
    if (meta) main.appendChild(el('span', 'today-row-meta', meta));
    if (extra) main.appendChild(extra);
    row.appendChild(main);
    row.onclick = openWork;
    return row;
  }

  function renderEvents(box, events, now) {
    box.textContent = '';
    if (!events.length) {
      box.appendChild(el('div', 'today-empty', '今天没有日程'));
      return;
    }
    const LIMIT = 5;
    events.slice(0, LIMIT).forEach((e) => {
      const time = e.all_day ? '全天' : fmtClock(eventStart(e));
      const row = el('button', 'today-row');
      row.type = 'button';
      row.title = `${time} ${e.title || ''}${e.location ? ' · ' + e.location : ''}`;
      row.appendChild(el('span', 'today-time', time));
      const main = el('span', 'today-row-main');
      main.appendChild(el('span', 'today-row-title', e.title || '未命名日程'));
      if (e.location) main.appendChild(el('span', 'today-row-meta', e.location));
      row.appendChild(main);
      row.onclick = openWork;
      box.appendChild(row);
    });
    if (events.length > LIMIT) {
      box.appendChild(el('div', 'today-empty', `还有 ${events.length - LIMIT} 项`));
    }
  }

  function renderRunning(box, tasks) {
    box.textContent = '';
    if (!tasks.length) {
      box.appendChild(el('div', 'today-empty', '没有进行中的任务'));
      return;
    }
    const LIMIT = 3;
    tasks.slice(0, LIMIT).forEach((t) => {
      const paused = t.status === 'paused';
      const pct = Math.max(0, Math.min(100, Number(t.progress && t.progress.percent) || 0));
      const step = (t.steps || []).find((s) => s && (s.status === 'running' || s.status === 'pending'));
      const bits = [];
      bits.push(paused ? '已暂停' : '进行中');
      if (pct) bits.push(pct + '%');
      if (step && step.title) bits.push(step.title);
      const progress = el('span', 'today-progress');
      const bar = el('i');
      bar.style.width = pct + '%';
      progress.appendChild(bar);
      box.appendChild(rowButton(t.title || '未命名任务', bits.join(' · '), pct ? progress : null));
    });
    if (tasks.length > LIMIT) {
      box.appendChild(el('div', 'today-empty', `还有 ${tasks.length - LIMIT} 个`));
    }
  }

  function renderTodos(box, todos, now) {
    box.textContent = '';
    if (!todos.length) {
      box.appendChild(el('div', 'today-empty', '没有待办'));
      return;
    }
    const LIMIT = 5;
    todos.slice(0, LIMIT).forEach((t) => {
      const due = toSec(t.due_at);
      const text = dueText(due, now);
      const row = rowButton(t.title || '未命名待办', text);
      if (due && due < now) {
        const meta = row.querySelector('.today-row-meta');
        if (meta) meta.classList.add('is-overdue');
      }
      box.appendChild(row);
    });
    if (todos.length > LIMIT) {
      box.appendChild(el('div', 'today-empty', `还有 ${todos.length - LIMIT} 项`));
    }
  }

  function countNode(n, label, overdue) {
    const s = el('span', 'today-count' + (overdue ? ' is-overdue' : ''));
    s.title = `${label} ${n}`;
    s.appendChild(el('b', '', n));
    s.appendChild(el('span', 'today-count-t', ' ' + label));
    return s;
  }

  function render() {
    const counts = $('today-counts');
    const next = $('today-next');
    const hasBar = !!(counts && next);
    if (S.loading && !S.at && !S.events.length && !S.tasks.length) {
      if (hasBar) {
        counts.textContent = '加载中…';
        next.textContent = '';
      } else {
        const date = $('today-date');
        if (date) date.textContent = fmtDate(nowSec());
      }
      return;
    }
    const now = nowSec();
    const m = mapToday(S.events, S.tasks, now);
    if (hasBar) {
      counts.textContent = '';
      counts.appendChild(countNode(m.events.length, '日程'));
      counts.appendChild(countNode(m.running.length, '进行中'));
      counts.appendChild(countNode(m.todos.length, '待办', m.overdue > 0));
      counts.title = `日程 ${m.events.length} · 进行中 ${m.running.length} · 待办 ${m.todos.length}`;

      if (S.error && !S.events.length && !S.tasks.length) {
        next.textContent = '数据暂不可用';
      } else if (m.next) {
        next.textContent = `${m.next.all_day ? '全天' : fmtClock(eventStart(m.next))} ${m.next.title || ''}`;
      } else if (m.events.length) {
        next.textContent = '今日日程已结束';
      } else {
        next.textContent = '今天暂无安排';
      }
      if (S.error && (S.events.length || S.tasks.length)) next.textContent += ' · 更新失败';
    }

    const date = $('today-date');
    if (date) {
      date.textContent = fmtDate(now) + (S.error ? ' · 更新失败' : '');
    }
    const setN = (id, n) => {
      const n2 = $(id);
      if (n2) n2.textContent = n ? `· ${n}` : '';
    };
    setN('today-events-n', m.events.length);
    setN('today-running-n', m.running.length);
    setN('today-todos-n', m.todos.length);
    const evBox = $('today-events');
    const runBox = $('today-running');
    const todoBox = $('today-todos');
    if (evBox) renderEvents(evBox, m.events, now);
    if (runBox) renderRunning(runBox, m.running);
    if (todoBox) renderTodos(todoBox, m.todos, now);
    const refresh = $('today-refresh');
    if (refresh) refresh.disabled = S.loading;
  }

  function signature(events, tasks) {
    const e = (events || []).map((x) => [x.id, x.status, x.start_at, x.occurrence_at, x.end_at].join(':'));
    const t = (tasks || []).map((x) => [
      x.id, x.status, x.updated_at || '', (x.progress && x.progress.percent) || 0,
    ].join(':'));
    return e.join('|') + '#' + t.join('|');
  }

  async function load() {
    if (S.loading) { S.dirty = true; return; }
    if (typeof state !== 'undefined' && state.uiMode === 'work') return;  // 工作台自己刷新
    S.loading = true;
    render();
    try {
      const [cal, tasks] = await Promise.all([
        api('/api/calendar/events', { op: 'today' }),
        api('/api/work/tasks', { op: 'list', limit: 200 }),
      ]);
      if (cal && cal.ok === false) throw new Error(cal.message || cal.error || '日程加载失败');
      if (tasks && tasks.ok === false) throw new Error(tasks.message || tasks.error || '任务加载失败');
      const evs = Array.isArray(cal && cal.events) ? cal.events : [];
      const tks = Array.isArray(tasks && tasks.tasks) ? tasks.tasks : [];
      const wasErr = !!S.error;
      S.error = '';
      S.events = evs;
      S.tasks = tks;
      S.at = Date.now();
      // 签名除数据外还要带上「下一条 / 逾期数」：这两个值随当前时间变化，
      // 60s 兜底刷新时数据没变但日程可能已结束，必须重绘才能换到正确的下一条。
      const m0 = mapToday(evs, tks, S.at / 1000);
      const nextKey = m0.next ? [m0.next.id, eventStart(m0.next)].join(':') : '';
      const sig = signature(evs, tks) + '#' + nextKey + '@' + m0.overdue;
      if (sig !== S.sig || wasErr) {
        S.sig = sig;
        render();
      }
    } catch (e) {
      S.error = String((e && e.message) || e);
      S.at = Date.now();
      render();
    } finally {
      S.loading = false;
      const refresh = $('today-refresh');
      if (refresh) refresh.disabled = false;
      if (S.dirty) { S.dirty = false; setTimeout(load, 60); }
    }
  }

  function scheduleRefresh(delay) {
    clearTimeout(S.timer);
    S.timer = setTimeout(load, Math.max(0, Number(delay) || 300));
  }

  function setOpen(open, persist) {
    const bar = $('today-bar');
    const toggle = $('today-toggle');
    const panel = $('today-panel');
    if (!bar || !toggle || !panel) return;
    S.open = !!open;
    bar.classList.toggle('open', S.open);
    toggle.setAttribute('aria-expanded', S.open ? 'true' : 'false');
    panel.hidden = !S.open;
    if (S.open && Date.now() - S.at > REFRESH_TTL) load();
    if (persist) {
      try { localStorage.setItem(OPEN_KEY, S.open ? '1' : '0'); } catch (e) { /* 忽略 */ }
    }
  }

  function bind() {
    const toggle = $('today-toggle');
    const panel = $('today-panel');
    const refresh = $('today-refresh');
    const openWorkBtn = $('today-open-work');
    if (!panel) return false;
    refresh && (refresh.onclick = () => { scheduleRefresh(0); });
    openWorkBtn && (openWorkBtn.onclick = openWork);
    // 检查器里的「今日」页签没有折叠条：面板常开，不再记 localStorage。
    if (!toggle) {
      S.open = true;
      panel.hidden = false;
      return true;
    }
    toggle.onclick = () => setOpen(!S.open, true);
    panel.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && S.open) {
        e.stopPropagation();
        setOpen(false, true);
        toggle.focus();
      }
    });
    let saved = false;
    try { saved = localStorage.getItem(OPEN_KEY) === '1'; } catch (e) { /* 忽略 */ }
    setOpen(saved, false);
    return true;
  }

  function init() {
    if (S.inited) return;
    if (!bind()) return;
    S.inited = true;
    load();
    window.addEventListener('focus', () => scheduleRefresh(200));
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') scheduleRefresh(200);
    });
    setInterval(() => {
      if (document.visibilityState === 'visible'
          && (typeof state === 'undefined' || state.uiMode !== 'work')) {
        scheduleRefresh(0);
      }
    }, 60_000);
  }

  window.gmTodayInit = init;
  window.gmTodayRefresh = (delay) => { if (S.inited) scheduleRefresh(delay); };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
