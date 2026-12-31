/* 工作台 · views
   由 work.js 按功能拆分；普通脚本共享全局作用域，加载顺序见 index.html。 */
'use strict';
function workDayKey(ts) {
  return workDateValue(new Date(Number(ts) * 1000));
}
function workEventsOnDay(dayStart, events) {
  return (events || WORK.events).filter((e) => {
    const t = Number(e.occurrence_at || 0);
    if (t < dayStart || t >= dayStart + 86400) return false;
    // 任务截止的镜像日程交给 workTasksOnDay 以「任务」行展示，避免同一天同一任务出现两条
    return e.source !== 'task' && e.type !== 'task_due';
  }).sort((a, b) => a.occurrence_at - b.occurrence_at);
}
function workTasksOnDay(dayStart) {
  return WORK.tasks.filter((t) => {
    const due = Number(t.due_at || (t.meta && t.meta.due_at) || 0);
    return due >= dayStart && due < dayStart + 86400;
  }).sort((a, b) => Number(a.due_at || 0) - Number(b.due_at || 0));
}
function workSetView(view) {
  const ok = ['today', 'week', 'month', 'board', 'stats'];
  WORK.view = ok.includes(view) ? view : 'board';
  try { localStorage.setItem('gm.work.view', WORK.view); } catch (e) { /* 忽略 */ }
  // 视图切换做一次交叉淡化；没有 View Transitions 时只给新视图补淡入
  const run = () => workApplyView();
  if (typeof gmPageTransition === 'function') {
    gmPageTransition(run, null, () => {
      const el = workViewEl(WORK.view);
      if (typeof gmPageIn === 'function') gmPageIn(el);
    });
  } else {
    run();
  }
}
/* 当前视图对应的容器（骨架 / 入场动画的落点） */
function workViewEl(view) {
  const v = view || WORK.view || 'board';
  if (v === 'today') return document.querySelector('#work-panel .work-cols');
  const map = { week: 'work-view-week', month: 'work-view-month', board: 'work-view-board', stats: 'work-view-stats' };
  return workEl(map[v] || '');
}
function workApplyView() {
  const view = WORK.view || 'board';
  const today = view === 'today';
  const board = view === 'board';
  const cols = document.querySelector('#work-panel .work-cols');
  if (cols) cols.classList.toggle('hidden', !today);
  // 概览 KPI 给「今天」与「看板」用；计划 / 复盘视图有自己的内容
  const overview = workEl('work-overview');
  if (overview) overview.classList.toggle('hidden', !(today || board));
  const dock = workEl('work-dock');
  if (dock) dock.classList.toggle('hidden', !today);
  const planSub = workEl('work-plan-sub');
  if (planSub) planSub.classList.toggle('hidden', !(view === 'week' || view === 'month'));
  // AI 助手面板在看板视图放到右侧栏，「今天」视图用三栏里的第三列；切走时必须搬回
  const aiPanel = workEl('work-ai-panel');
  const aiSlot = workEl('work-board-ai');
  if (aiPanel && aiSlot && cols) {
    if (board && aiPanel.parentElement !== aiSlot) aiSlot.appendChild(aiPanel);
    else if (!board && aiPanel.parentElement !== cols) cols.appendChild(aiPanel);
  }
  const boardLayout = workEl('work-board-layout');
  if (boardLayout) boardLayout.classList.toggle('hidden', !board);
  const map = { week: 'work-view-week', month: 'work-view-month', stats: 'work-view-stats' };
  Object.keys(map).forEach((v) => {
    const el = workEl(map[v]);
    if (el) el.classList.toggle('hidden', view !== v);
  });
  // 「计划」是周 / 月共用的顶级页签：month 时也让「计划」保持高亮
  const active = view === 'month' ? 'week' : view;
  document.querySelectorAll('#work-views-tabs button').forEach((b) => {
    const on = b.dataset.wview === active;
    b.classList.toggle('on', on);
    b.setAttribute('aria-selected', on ? 'true' : 'false');
  });
  document.querySelectorAll('#work-plan-sub button').forEach((b) => {
    b.classList.toggle('on', b.dataset.pview === view);
  });
  if (view === 'week') {
    workRenderWeek();
    if (!WORK.stats) {
      workLoadStats().then(() => { if (WORK.view === 'week') workRenderWeek(); });
    }
  } else if (view === 'month') {
    const key = workMonthKey(WORK.monthOffset);
    if (WORK.monthLoadedFor !== key && WORK.monthState !== 'loading') workLoadMonth();
    else workRenderMonth();
  } else if (view === 'board') workRenderBoard();
  else if (view === 'stats') workLoadStats();
}
/* ---------------- 周视图 ---------------- */
function workWeekStart(ts) {
  const d = new Date(Number(ts) * 1000);
  const dow = (d.getDay() + 6) % 7;              // 周一 = 0
  d.setHours(0, 0, 0, 0);
  return d.getTime() / 1000 - dow * 86400;
}
function workRenderWeek() {
  const box = workEl('work-view-week');
  if (!box) return;
  box.innerHTML = '';
  const start = workWeekStart(Date.now() / 1000);
  const weekEnd = start + 7 * 86400;
  const range = new Date(start * 1000);
  const focusMin = WORK.stats ? WORK.stats.focus_minutes : 0;
  // 头部摘要卡（对齐原型「本周计划 + 数量标签」）：只统计当前周范围内的真实数据
  const head = workElNew('div', 'wv-plan-head');
  const headMain = workElNew('div', 'wv-plan-head-main');
  headMain.appendChild(workElNew('div', 'wv-plan-title', '本周计划'));
  headMain.appendChild(workElNew('div', 'wv-plan-desc', (range.getMonth() + 1) + ' 月 '
    + range.getDate() + ' 日起 · 拖到「月」看整月'));
  head.appendChild(headMain);
  const tags = workElNew('div', 'wv-plan-tags');
  const taskCount = WORK.tasks.filter((t) => {
    const due = Number(t.due_at || (t.meta && t.meta.due_at) || 0);
    return due >= start && due < weekEnd;
  }).length;
  const eventCount = (WORK.events || []).filter((e) => {
    const t = Number(e.occurrence_at || 0);
    return t >= start && t < weekEnd && e.source !== 'task' && e.type !== 'task_due';
  }).length;
  tags.appendChild(workElNew('span', 'wv-plan-tag', taskCount + ' 项截止任务'));
  tags.appendChild(workElNew('span', 'wv-plan-tag', eventCount + ' 项日程'));
  if (focusMin) tags.appendChild(workElNew('span', 'wv-plan-tag', '专注 ' + focusMin + ' 分钟'));
  head.appendChild(tags);
  box.appendChild(head);
  const grid = workElNew('div', 'wv-week');
  const todayKey = workDayKey(Date.now() / 1000);
  for (let i = 0; i < 7; i++) {
    const dayStart = start + i * 86400;
    const day = new Date(dayStart * 1000);
    const col = workElNew('div', 'wv-day' + (workDayKey(dayStart) === todayKey ? ' today' : ''));
    const h = workElNew('div', 'wv-day-head');
    h.appendChild(workElNew('span', '', (day.getMonth() + 1) + '/' + day.getDate()
      + ' ' + workWeekday(dayStart)));
    const evs = workEventsOnDay(dayStart);
    const tks = workTasksOnDay(dayStart);
    if (WORK.stats && WORK.stats.focus_by_day) {
      const idx = Math.round((workDayStart(dayStart) - workDayStart(WORK.stats.start_at)) / 86400);
      const fm = (idx >= 0 && idx < (WORK.stats.focus_by_day || []).length)
        ? WORK.stats.focus_by_day[idx] : 0;
      if (fm) h.appendChild(workElNew('small', '', '专注 ' + fm + 'm'));
    }
    col.appendChild(h);
    const body = workElNew('div', 'wv-day-body');
    evs.forEach((e) => {
      const it = workElNew('div', 'wv-item event');
      it.appendChild(workElNew('div', 'wv-time', workFmt(e.occurrence_at)));
      it.appendChild(workElNew('div', '', e.title));
      it.onclick = () => workOpenEventDialog(e);
      body.appendChild(it);
    });
    tks.forEach((t) => {
      const due = Number(t.due_at || 0);
      const it = workElNew('div', 'wv-item task'
        + (due < Date.now() / 1000 && !['done', 'canceled'].includes(t.status) ? ' overdue' : ''));
      it.appendChild(workElNew('div', 'wv-time', '任务 · ' + workFmt(due)));
      it.appendChild(workElNew('div', '', t.title));
      it.onclick = () => workOpenTask(t.id);
      body.appendChild(it);
    });
    if (!evs.length && !tks.length) body.appendChild(workElNew('div', 'wv-empty', '没有安排'));
    col.appendChild(body);
    grid.appendChild(col);
  }
  box.appendChild(grid);
}
/* ---------------- 月视图 ---------------- */
function workMonthKey(offset) {
  const d = new Date();
  d.setDate(1);
  d.setMonth(d.getMonth() + (offset || 0));
  return d.getFullYear() + '-' + (d.getMonth() + 1);
}
async function workLoadMonth() {
  const key = workMonthKey(WORK.monthOffset);
  const d = new Date();
  d.setDate(1);
  d.setMonth(d.getMonth() + (WORK.monthOffset || 0));
  // 取 42 格可见范围（含前后补位），补位格子里的日程才不会被画空
  const first = new Date(d.getFullYear(), d.getMonth(), 1);
  const gridStart = new Date(d.getFullYear(), d.getMonth(), 1 - ((first.getDay() + 6) % 7));
  const start = gridStart.getTime() / 1000;
  const end = start + 42 * 86400;
  const seq = (WORK.monthSeq || 0) + 1;
  WORK.monthSeq = seq;
  WORK.monthState = 'loading';
  WORK.monthErr = '';
  workRenderMonth();                 // 先给出「加载中」，别让用户对着空月格猜
  try {
    const r = await api('/api/calendar/events', { op: 'range', start_at: start, end_at: end });
    if (seq !== WORK.monthSeq) return;      // 期间又翻月了，丢弃旧响应
    WORK.monthEvents = (r && r.events) || [];
    WORK.monthState = 'ok';
    WORK.monthLoadedFor = key;
  } catch (e) {
    if (seq !== WORK.monthSeq) return;
    WORK.monthState = 'error';
    WORK.monthErr = (e && e.message) || '网络异常';
    WORK.monthLoadedFor = '';               // 下次切回来会自动重试
  }
  workRenderMonth();
}
function workRenderMonth() {
  const box = workEl('work-view-month');
  if (!box) return;
  box.innerHTML = '';
  const base = new Date();
  base.setDate(1);
  base.setMonth(base.getMonth() + (WORK.monthOffset || 0));
  const y = base.getFullYear();
  const m = base.getMonth();
  const first = new Date(y, m, 1);
  const gridStart = new Date(y, m, 1 - ((first.getDay() + 6) % 7));
  const todayKey = workDayKey(Date.now() / 1000);
  let selKey = WORK.selectedDay || todayKey;
  if (new Date(selKey + 'T00:00:00').getMonth() !== m) {
    selKey = workDateValue(new Date(y, m, 1));   // 翻月后默认选中当月 1 号
    WORK.selectedDay = selKey;
  }
  const loading = WORK.monthState === 'loading';
  box.setAttribute('aria-busy', loading ? 'true' : 'false');
  const head = workElNew('div', 'wv-month-head');
  const prev = workElNew('button', 'work-btn small ghost', '‹');
  prev.title = '上个月';
  prev.disabled = loading;                 // 加载中连点翻月会把请求叠成一串
  prev.onclick = () => { WORK.monthOffset -= 1; workLoadMonth(); };
  const next = workElNew('button', 'work-btn small ghost', '›');
  next.title = '下个月';
  next.disabled = loading;
  next.onclick = () => { WORK.monthOffset += 1; workLoadMonth(); };
  const title = workElNew('div', 'wv-month-title', y + ' 年 ' + (m + 1) + ' 月');
  const today = workElNew('button', 'work-btn small', '回到今天');
  today.onclick = () => {
    WORK.monthOffset = 0;
    WORK.selectedDay = workDayKey(Date.now() / 1000);
    workLoadMonth();
  };
  // 标题在左、翻月 / 回到今天在右（对齐原型卡片头：左标题 + 右操作）
  head.appendChild(title);
  head.appendChild(prev);
  head.appendChild(next);
  head.appendChild(today);
  box.appendChild(head);
  if (WORK.monthState === 'loading') {
    box.appendChild(workEmpty('正在加载本月日程…'));
    return;
  }
  if (WORK.monthState === 'error') {
    const err = workEmpty('本月日程加载失败', WORK.monthErr || '网络异常');
    const retry = workElNew('button', 'work-btn small', '重试');
    retry.type = 'button';
    retry.onclick = () => workLoadMonth();
    err.appendChild(retry);
    box.appendChild(err);
    return;
  }
  const grid = workElNew('div', 'wv-month-grid');
  ['一', '二', '三', '四', '五', '六', '日'].forEach((d) => {
    grid.appendChild(workElNew('div', 'wv-month-dow', '周' + d));
  });
  // 只画本月请求到的数据：空月份就是空月份，不能回退成其它范围的日程
  const events = WORK.monthEvents;
  for (let i = 0; i < 42; i++) {
    const day = new Date(gridStart.getFullYear(), gridStart.getMonth(), gridStart.getDate() + i);
    const dayStart = day.getTime() / 1000;
    const key = workDateValue(day);
    const out = day.getMonth() !== m;
    const cell = workElNew('div', 'wv-mday' + (out ? ' out' : '')
      + (key === todayKey ? ' today' : '') + (key === selKey ? ' sel' : ''));
    cell.tabIndex = 0;
    cell.setAttribute('role', 'button');
    cell.setAttribute('aria-label', '选择 ' + key);
    const num = workElNew('div', 'wv-mday-num');
    num.textContent = String(day.getDate());
    cell.appendChild(num);
    const evs = workEventsOnDay(dayStart, events);
    const tks = workTasksOnDay(dayStart);
    evs.slice(0, 2).forEach((e) => {
      const item = workElNew('div', 'wv-mday-item', workFmt(e.occurrence_at) + ' ' + e.title);
      if (e.source !== 'task') {              // 任务截止日程跟着任务走，不拖
        item.draggable = true;
        item.title = '拖到别的日期改期';
        item.ondragstart = (de) => {
          de.stopPropagation();
          try {
            const payload = JSON.stringify({
              id: e.id, occurrence_at: e.occurrence_at, start: e.occurrence_at,
              end: e.occurrence_end || (e.occurrence_at + 3600),
            });
            de.dataTransfer.setData('text/x-gm-event', payload);
            de.dataTransfer.setData('text/plain', payload);
            de.dataTransfer.effectAllowed = 'move';
          } catch (err) { /* ignore */ }
        };
      }
      cell.appendChild(item);
    });
    tks.slice(0, 2).forEach((t) => {
      cell.appendChild(workElNew('div', 'wv-mday-item task', '任务 · ' + t.title));
    });
    const more = evs.length + tks.length - 4;
    if (more > 0) cell.appendChild(workElNew('div', 'wv-mday-more', '+' + more));
    cell.onclick = () => {
      WORK.selectedDay = key;
      workRenderMonth();
    };
    cell.onkeydown = (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      cell.onclick();
    };
    cell.ondragover = (de) => {
      const types = de.dataTransfer && de.dataTransfer.types;
      if (!types || !Array.from(types).includes('text/x-gm-event')) return;
      de.preventDefault();
      cell.classList.add('drag-over');
    };
    cell.ondragleave = () => cell.classList.remove('drag-over');
    cell.ondrop = (de) => {
      de.preventDefault();
      de.stopPropagation();
      cell.classList.remove('drag-over');
      const raw = de.dataTransfer.getData('text/x-gm-event');
      if (!raw) return;
      try {
        workMoveEventToDay(JSON.parse(raw), dayStart);
      } catch (err) { /* ignore */ }
    };
    grid.appendChild(cell);
  }
  box.appendChild(grid);
  // 选中日期的明细
  const sel = new Date(selKey + 'T00:00:00');
  const selStart = sel.getTime() / 1000;
  const list = workElNew('div', 'wv-day-list');
  list.appendChild(workElNew('div', 'wv-day-list-head', (sel.getMonth() + 1) + ' 月 ' + sel.getDate() + ' 日 · '
    + workWeekday(selStart)));
  const evs = workEventsOnDay(selStart, events);
  const tks = workTasksOnDay(selStart);
  if (!evs.length && !tks.length) list.appendChild(workElNew('div', 'wv-empty', '这一天没有安排'));
  evs.forEach((e) => list.appendChild(workAgendaRow(e, false)));
  tks.forEach((t) => list.appendChild(workTaskCard(t)));
  box.appendChild(list);
}
/* ---------------- 看板视图 ----------------
   主流程三列对齐设计原型（待开始 / 进行中 / 已完成）；
   已暂停 / 失败 / 已取消仍保留数据与拖放语义，只在其中有任务时追加到下方「其他状态」。 */
const WORK_BOARD_COLS = [['pending', '待开始'], ['running', '进行中'], ['done', '已完成']];
const WORK_BOARD_MORE = [['paused', '已暂停'], ['failed', '失败'], ['canceled', '已取消']];
function workBoardMove(id, status) {
  const task = WORK.tasks.find((t) => t.id === id);
  if (!task || task.status === status) return;
  const op = { pending: 'reopen', running: 'start', paused: 'pause', done: 'complete', canceled: 'cancel' }[status];
  if (!op) {
    toast('失败状态由执行产生，不能手动拖进去');
    return;
  }
  workTaskAct(id, op);
}
function workBoardReorder(srcId, targetId) {
  const ids = WORK.tasks.map((t) => t.id);
  const from = ids.indexOf(srcId);
  const to = ids.indexOf(targetId);
  if (from < 0 || to < 0 || from === to) return;
  ids.splice(to, 0, ids.splice(from, 1)[0]);
  api('/api/work/tasks', { op: 'reorder', ids }).then(() => workLoad(true))
    .catch((e) => toastErr('调整顺序失败', e));
}
async function workBatchAct(action, value) {
  const ids = Array.from(WORK.batch);
  if (!ids.length) return;
  if (action === 'delete' && !(await appConfirm('删除选中的 ' + ids.length + ' 个任务？', { okText: '删除 ' + ids.length + ' 个任务', danger: true }))) return;
  if (action === 'cancel' && !(await appConfirm('取消选中的 ' + ids.length + ' 个任务？\n取消后不会再继续执行。', { okText: '取消 ' + ids.length + ' 个任务' }))) return;
  api('/api/work/tasks', { op: 'batch', ids, action, value }).then(async (r) => {
      if (!r || !r.ok) throw new Error((r && r.error) || '批量操作失败');
      WORK.batch.clear();
      WORK.stats = null;
      await workLoad(true);
      toast('已处理 ' + (r.done || []).length + ' 个任务', 'success');
    }).catch((e) => toastErr('批量操作失败', e));
}
function workRenderBoard() {
  const box = workEl('work-view-board');
  if (!box) return;
  // 首屏数据未到：先铺骨架，别让空看板误报「拖到这里」
  if (!WORK.loadedOnce && typeof gmSkeleton === 'function') {
    if (!box.querySelector(':scope > .page-skeleton')) gmSkeleton(box, 4);
    return;
  }
  // 任务与勾选都没变时不重建：30 秒兜底轮询不再把列内滚动位置弹回顶部
  const sig = JSON.stringify([WORK.tasks, Array.from(WORK.batch)]);
  if (WORK.boardSig === sig && box.childElementCount) return;
  WORK.boardSig = sig;
  box.innerHTML = '';
  const tools = workElNew('div', 'wv-board-tools');
  const batch = workElNew('div', 'wv-batch' + (WORK.batch.size ? '' : ' hidden'));
  batch.appendChild(workElNew('span', '', '已选 '));
  batch.appendChild(workElNew('b', '', String(WORK.batch.size)));
  const mk = (label, fn, cls) => {
    const b = workElNew('button', 'work-btn small ' + (cls || 'ghost'), label);
    b.onclick = fn;
    batch.appendChild(b);
  };
  mk('完成', () => workBatchAct('complete'));
  mk('取消', () => workBatchAct('cancel'));
  mk('删除', () => workBatchAct('delete'));
  const pri = workSelect([['', '优先级'], ['1', 'P1'], ['2', 'P2'], ['3', 'P3']]);
  pri.onchange = () => {
    if (pri.value) { workBatchAct('priority', Number(pri.value)); pri.value = ''; }
  };
  batch.appendChild(pri);
  const clear = workElNew('button', 'work-icon-btn', '✕');
  clear.title = '清空选择';
  clear.onclick = () => { WORK.batch.clear(); workRenderBoard(); };
  batch.appendChild(clear);
  tools.appendChild(batch);
  tools.appendChild(workElNew('span', '', '拖动卡片改状态；勾选后可批量处理'));
  box.appendChild(tools);
  const makeCol = (status, label) => {
    const col = workElNew('div', 'wv-bcol');
    col.dataset.status = status;
    const head = workElNew('div', 'wv-bhead');
    head.appendChild(workElNew('span', '', label));
    const items = WORK.tasks.filter((t) => t.status === status);
    head.appendChild(workElNew('span', 'work-count', String(items.length)));
    col.appendChild(head);
    const body = workElNew('div', 'wv-bbody');
    items.forEach((t) => body.appendChild(workBoardCard(t)));
    if (!items.length) body.appendChild(workElNew('div', 'wv-empty', '拖到这里'));
    col.appendChild(body);
    col.ondragover = (e) => { e.preventDefault(); col.classList.add('drag-over'); };
    col.ondragleave = () => col.classList.remove('drag-over');
    col.ondrop = (e) => {
      e.preventDefault();
      col.classList.remove('drag-over');
      const id = e.dataTransfer.getData('text/plain');
      if (id) workBoardMove(id, status);
    };
    return col;
  };
  const board = workElNew('div', 'wv-board');
  WORK_BOARD_COLS.forEach(([status, label]) => board.appendChild(makeCol(status, label)));
  box.appendChild(board);
  const extra = WORK_BOARD_MORE.filter(([status]) => WORK.tasks.some((t) => t.status === status));
  if (extra.length) {
    const more = workElNew('div', 'wv-board-extra');
    more.appendChild(workElNew('div', 'wv-board-extra-head', '其他状态'));
    const grid = workElNew('div', 'wv-board wv-board-more');
    extra.forEach(([status, label]) => grid.appendChild(makeCol(status, label)));
    more.appendChild(grid);
    box.appendChild(more);
  }
}
function workBoardCard(t) {
  const card = workElNew('div', 'wv-bcard' + (t.status === 'done' ? ' done' : ''));
  card.dataset.id = t.id;
  card.draggable = true;
  card.tabIndex = 0;
  card.setAttribute('role', 'button');
  card.setAttribute('aria-label', '任务：' + (t.title || ''));
  card.onkeydown = (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    workOpenTaskInfoDialog(t);
  };
  const head = workElNew('div', 'wv-bcard-head');
  const cb = document.createElement('input');
  cb.type = 'checkbox';
  cb.className = 'wv-bcard-check';
  cb.checked = WORK.batch.has(t.id);
  cb.onclick = (e) => e.stopPropagation();
  cb.onchange = () => {
    if (cb.checked) WORK.batch.add(t.id); else WORK.batch.delete(t.id);
    workRenderBoard();
  };
  head.appendChild(cb);
  head.appendChild(workElNew('div', 'wv-bcard-title', t.title));
  const pri = workPriorityChip(t.priority);
  if (pri) head.appendChild(pri);
  card.appendChild(head);
  const bits = [];
  const due = Number(t.due_at || (t.meta && t.meta.due_at) || 0);
  if (due) bits.push('截止 ' + workFmt(due, true));
  if (t.parent_id) {
    const p = WORK.tasks.find((x) => x.id === t.parent_id);
    if (p) bits.push('子任务 · ' + p.title);
  }
  if (t.depends_on) {
    const wait = t.depends_on.split(',').map((id) => WORK.tasks.find((x) => x.id === id))
      .filter((x) => x && x.status !== 'done');
    if (wait.length) bits.push('等待 ' + wait.map((x) => x.title).join('、'));
  }
  if (t.tags) bits.push(t.tags);
  if (t.progress) bits.push(t.progress.done + '/' + t.progress.total + ' 步');
  const meta = workElNew('div', 'wv-bcard-meta'
    + (due && due < Date.now() / 1000 && !['done', 'canceled'].includes(t.status) ? ' overdue' : ''), bits.join(' · '));
  card.appendChild(meta);
  if (t.progress && t.progress.total) {
    const bar = workElNew('div', 'wv-bcard-bar');
    const fill = workElNew('i', '');
    fill.style.width = Math.round(Math.max(0, Math.min(1, t.progress.done / t.progress.total)) * 100) + '%';
    bar.appendChild(fill);
    card.appendChild(bar);
  }
  card.onclick = () => workOpenTask(t.id);
  card.ondragstart = (e) => {
    e.dataTransfer.setData('text/plain', t.id);
    e.dataTransfer.effectAllowed = 'move';
    card.classList.add('dragging');
  };
  card.ondragend = () => card.classList.remove('dragging');
  // 同列拖到另一张卡上 = 调整顺序；跨列仍走列容器的 drop = 改状态
  card.ondragover = (e) => { e.preventDefault(); e.stopPropagation(); };
  card.ondrop = (e) => {
    e.preventDefault();
    e.stopPropagation();
    const src = e.dataTransfer.getData('text/plain');
    const source = WORK.tasks.find((x) => x.id === src);
    if (!source || src === t.id) return;
    if (source.status === t.status) workBoardReorder(src, t.id);
    else workBoardMove(src, t.status);
  };
  return card;
}
/* ---------------- 统计视图 ---------------- */
