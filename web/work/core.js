/* 工作台 · core
   由 work.js 按功能拆分；普通脚本共享全局作用域，加载顺序见 index.html。 */
'use strict';
/* ============================================================
   工作台（Work）—— 个人日程 / 任务执行 / 产物
   ------------------------------------------------------------
   与大厅一样，是「整屏」模式：进入后隐藏右侧对话列。
   后端接口：
     POST /api/calendar/events  {op: range|create|update|delete}
     POST /api/agenda           {start_at, end_at} 读；{op: create|update|delete|complete|toggle} 写
     POST /api/work/tasks       {op: list|create|start|pause|resume|cancel|...}
     POST /api/work/artifacts   {op: list}
   任务进度通过 /api/events 的 task_update 事件实时刷新（auto.js 转发进来）。
   ============================================================ */
'use strict';
const WORK = {
  events: [], agenda: [], tasks: [], artifacts: [], timer: null, bound: false, onOk: null, currentTask: null,
  sig: { events: '', agenda: '', tasks: '', artifacts: '' }, scene: 'general', scenes: [],
  range: 'today',          // today | week（「今天」三栏里的日程范围）
  taskFilter: '', taskQuery: '',
  taskTotal: 0,            // 当前列表的总数（搜索时是搜索结果总数）
  taskBaseTotal: 0,        // 未搜索时的任务总数（决定「加载更多」）
  taskResults: null,       // 走服务端搜索时的结果；null = 用本地已加载列表
  taskSearchTimer: 0,
  showWorking: false,      // 产物栏是否显示工作区临时文件
  caps: null,              // 能力清单（步骤编辑用）
  wfDraft: null,           // 工作流表单草稿
  wfTemplates: [],
  // ---- 视图 ----
  view: 'board',           // board | today | week | month | stats（默认看板，与 PageHeader 方案一致）
  monthOffset: 0,          // 月视图：相对当前月的偏移
  monthEvents: [],         // 月视图单独拉取的日程
  monthState: 'ok',        // 月视图：loading | ok | error
  monthErr: '',
  monthSeq: 0,             // 月视图请求序号：连续翻月时只认最后一次
  selectedDay: '',         // 月视图选中的日期（YYYY-MM-DD）
  stats: null,             // /api/work/stats 缓存
  statsDays: 7,
  monthLoadedFor: '',      // 月视图已加载的月份 key（空 = 还没加载）
  batch: new Set(),        // 看板批量选择的 task id
  // ---- 专注计时 ----
  focus: { running: false, remain: 25 * 60, total: 25 * 60, taskId: '', title: '', startedAt: 0, endAt: 0, timer: null,
           mode: 'focus', breakMin: 5 },
  focusRestored: false,     // 进工作台时只恢复一次（刷新后接着计时）
};
function workEl(id) { return document.getElementById(id); }
function workElNew(tag, cls, text) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text != null) el.textContent = text;
  return el;
}
function workFmt(ts, withDate) {
  const d = new Date(Number(ts) * 1000);
  if (isNaN(d.getTime())) return '?';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  if (!withDate) return hh + ':' + mm;
  return (d.getMonth() + 1) + '-' + d.getDate() + ' ' + hh + ':' + mm;
}
function workDayStart(ts) {
  const d = new Date(Number(ts) * 1000);
  d.setHours(0, 0, 0, 0);
  return d.getTime() / 1000;
}
function workLocalInput(ts) {
  const d = new Date(Number(ts) * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
    + 'T' + p(d.getHours()) + ':' + p(d.getMinutes());
}
/* ---------------- 时间选择器 ----------------
   原生 datetime-local 的时/分要靠键盘和小箭头微调，点选很别扭。
   这里拆成「日期快捷 chips + 日期输入 + 时/分下拉 + 常用时间」，全部点选完成。
   simple: true 时只保留日期 + 时分（用于「自定义结束时间」这类次要场景）。 */
function workPad2(n) { return String(n).padStart(2, '0'); }
function workDateValue(d) {
  return d.getFullYear() + '-' + workPad2(d.getMonth() + 1) + '-' + workPad2(d.getDate());
}
function workDateTimePicker(initTs, opts) {
  const o = opts || {};
  const base = new Date(Number(initTs) * 1000);
  const cur = isNaN(base.getTime()) ? new Date() : base;
  cur.setSeconds(0, 0);
  const wrap = workElNew('div', 'work-dt');
  const dayRow = workElNew('div', 'work-dt-days');
  const dateIn = document.createElement('input');
  dateIn.type = 'date';
  dateIn.className = 'work-dt-date';
  dateIn.value = workDateValue(cur);
  const dayChips = [];
  if (!o.simple) {
    [['今天', 0], ['明天', 1], ['后天', 2]].forEach(([label, off]) => {
      const b = workElNew('button', 'work-dt-chip', label);
      b.type = 'button';
      b.onclick = () => {
        const d = new Date();
        d.setDate(d.getDate() + off);
        dateIn.value = workDateValue(d);
        sync(true);
      };
      dayChips.push([b, off]);
      dayRow.appendChild(b);
    });
  }
  dayRow.appendChild(dateIn);
  wrap.appendChild(dayRow);
  const timeRow = workElNew('div', 'work-dt-time');
  const hourSel = document.createElement('select');
  hourSel.className = 'work-dt-sel';
  hourSel.setAttribute('aria-label', '时');
  for (let h = 0; h < 24; h++) {
    const op = document.createElement('option');
    op.value = workPad2(h);
    op.textContent = workPad2(h);
    hourSel.appendChild(op);
  }
  hourSel.value = workPad2(cur.getHours());
  const minSel = document.createElement('select');
  minSel.className = 'work-dt-sel';
  minSel.setAttribute('aria-label', '分');
  // 分钟按 5 分钟步进；编辑到 09:07 这种非整档时间时把当前值补进列表
  const fillMinutes = (m) => {
    const val = Number(m);
    const list = [];
    for (let i = 0; i < 60; i += 5) list.push(i);
    if (Number.isFinite(val) && list.indexOf(val) < 0) list.push(val);
    list.sort((a, b) => a - b);
    minSel.innerHTML = '';
    list.forEach((v) => {
      const op = document.createElement('option');
      op.value = workPad2(v);
      op.textContent = workPad2(v);
      minSel.appendChild(op);
    });
    if (Number.isFinite(val)) minSel.value = workPad2(val);
  };
  fillMinutes(cur.getMinutes());
  timeRow.appendChild(hourSel);
  timeRow.appendChild(workElNew('span', 'work-dt-unit', '时'));
  timeRow.appendChild(minSel);
  timeRow.appendChild(workElNew('span', 'work-dt-unit', '分'));
  wrap.appendChild(timeRow);
  const quickChips = [];
  if (!o.simple) {
    const quickRow = workElNew('div', 'work-dt-quick');
    [['09:00', 9, 0], ['12:00', 12, 0], ['14:00', 14, 0], ['19:00', 19, 0]].forEach(([label, h, m]) => {
        const b = workElNew('button', 'work-dt-chip', label);
        b.type = 'button';
        b.onclick = () => {
          if (!dateIn.value) dateIn.value = workDateValue(new Date());
          hourSel.value = workPad2(h);
          fillMinutes(m);
          sync(true);
        };
        quickChips.push([b, h, m]);
        quickRow.appendChild(b);
      });
    wrap.appendChild(quickRow);
  }
  let lastTs = cur.getTime() / 1000;
  function readTs() {
    const p = String(dateIn.value || '').split('-').map(Number);
    if (p.length !== 3 || !p[0] || !p[1] || !p[2]) return NaN;
    return new Date(p[0], p[1] - 1, p[2], Number(hourSel.value), Number(minSel.value), 0, 0).getTime() / 1000;
  }
  function sync(notify) {
    const ts = readTs();
    if (isFinite(ts)) lastTs = ts;
    const dv = dateIn.value;
    dayChips.forEach(([b, off]) => {
      const d = new Date();
      d.setDate(d.getDate() + off);
      b.classList.toggle('on', dv === workDateValue(d));
    });
    const h = Number(hourSel.value);
    const m = Number(minSel.value);
    const todayStr = workDateValue(new Date());
    quickChips.forEach(([b, qh, qm]) => {
      b.classList.toggle('on', dv === todayStr && h === qh && m === qm);
    });
    if (notify && o.onChange) o.onChange(lastTs);
  }
  dateIn.onchange = () => sync(true);
  hourSel.onchange = () => sync(true);
  minSel.onchange = () => sync(true);
  sync(false);
  return {
    el: wrap, get() {
      const ts = readTs();
      if (isFinite(ts)) lastTs = ts;
      return lastTs;
    }, set(ts) {
      const d = new Date(Number(ts) * 1000);
      if (isNaN(d.getTime())) return;
      d.setSeconds(0, 0);
      dateIn.value = workDateValue(d);
      hourSel.value = workPad2(d.getHours());
      fillMinutes(d.getMinutes());
      lastTs = d.getTime() / 1000;
      sync(false);
    },
  };
}
/* ---------------- 生命周期 ---------------- */
function workEnterMode() {
  if (typeof ensurePanelMounted === 'function') ensurePanelMounted('work-panel');
  if (!WORK.bound) workBind();
  // 工作台里的任务确认 / 完成也要能发系统通知；切换模式是用户手势，适合请求权限 + 预热提示音
  if (typeof ensureNotifyPermission === 'function') ensureNotifyPermission();
  if (typeof warmNotifySound === 'function') warmNotifySound();
  const cols = document.querySelector('.work-cols');
  if (cols) cols.scrollTop = 0;      // 每次进来从「今日」顶部开始
  const boardBox = workEl('work-view-board');
  if (boardBox) boardBox.scrollTop = 0;
  // 首进要等日程 / 任务两个接口：先铺骨架，别让面板空着（看板骨架由 workRenderBoard 负责）
  if (!WORK.loadedOnce && cols && typeof gmSkeleton === 'function') gmSkeleton(cols, 5);
  workLoadScene();
  workLoad(true);
  workApplyView();
  if (typeof workFocusRestore === 'function') workFocusRestore();
  workRenderFocusBtn();
  if (typeof workAiEnter === 'function') workAiEnter();
  if (WORK.timer) clearInterval(WORK.timer);
  // 日程 / 产物变更走 SSE 推送，30 秒只做一次兜底轮询（断线时也不会停更）
  WORK.timer = setInterval(() => workLoad(false), 30000);
}
function workLeaveMode() {
  if (WORK.timer) { clearInterval(WORK.timer); WORK.timer = null; }
  workCloseDialog();
}
/* 是否有可自动执行的步骤：只有带 tool 且仍待执行的步骤才适合「开始 / 继续 / 重试」。
   纯手动步骤（无 tool）或等待用户确认的 blocked 步骤必须进任务详情里人工处理。 */
function workTaskHasAutoStep(t) {
  return ((t && t.steps) || []).some((s) =>
    s && String(s.tool || '').trim() && (s.status === 'pending' || s.status === 'failed'));
}
function workOnTaskEvent(task) {
  if (!task || !task.id) return;
  const i = WORK.tasks.findIndex((t) => t.id === task.id);
  if (i >= 0) WORK.tasks[i] = task;
  else WORK.tasks.unshift(task);
  WORK.sig.tasks = JSON.stringify(WORK.tasks);
  if (state.uiMode === 'work') workRenderTasks();
}
/* ---------------- 数据 ---------------- */
async function workLoad(showError) {
  const now = Date.now() / 1000;
  // 产物列表要扫目录，通常比日程/任务慢；先并行发出，但不让首屏等它。
  const artsP = api('/api/work/artifacts', { op: 'list', include_working: WORK.showWorking }).catch((e) => ({ __err: e }));
  try {
    const rangeStart = workDayStart(now) - 31 * 86400;
    const rangeEnd = workDayStart(now) + 90 * 86400;
    // 统一议程一次取出：items 供今日/本周列表，events 供周/月视图与编辑，
    // 避免同一轮轮询里再请求一次 /api/calendar/events。
    const [tasks, agenda] = await Promise.all([api('/api/work/tasks', { op: 'list', limit: 200 }), api('/api/agenda', {
        start_at: rangeStart, end_at: rangeEnd, include_events: true,
      }).catch(() => null), ]);
    WORK.tasks = tasks.tasks || [];
    if (agenda && agenda.ok) {
      WORK.events = Array.isArray(agenda.events) ? agenda.events : [];
      WORK.agenda = Array.isArray(agenda.items) ? agenda.items : WORK.events;
    } else {
      // /api/agenda 异常时退回原日历接口，保持工作台可用
      const cal = await api('/api/calendar/events', {
        op: 'range', start_at: rangeStart, end_at: rangeEnd,
      }).catch(() => null);
      WORK.events = (cal && cal.events) || [];
      WORK.agenda = WORK.events;
    }
    WORK.taskBaseTotal = Number(tasks.total || WORK.tasks.length);
    if (!WORK.taskQuery.trim()) WORK.taskTotal = WORK.taskBaseTotal;
    WORK.lastErr = '';
    workClearLoadError();                // 恢复正常后收起错误卡
    const firstLoad = !WORK.loadedOnce;
    WORK.loadedOnce = true;              // 先置位：workRenderAll → workApplyView → workRenderBoard 要据此画真实数据
    workRenderAll(!!showError);          // 今日 / 任务先出来
    if (firstLoad) {
      const cols = document.querySelector('#work-panel .work-cols');
      if (cols && typeof gmSkeletonClear === 'function') gmSkeletonClear(cols);
      const boardBox = workEl('work-view-board');
      if (boardBox && typeof gmSkeletonClear === 'function') gmSkeletonClear(boardBox);
    }
    const arts = await artsP;
    if (arts && arts.__err) {
      if (showError) toastErr('产物加载失败', arts.__err);
    } else if (arts) {
      WORK.artifacts = arts.artifacts || [];
      workRenderAll(!!showError);        // 产物到了再补一列
    }
  } catch (e) {
    const cols = document.querySelector('#work-panel .work-cols');
    if (cols && typeof gmSkeletonClear === 'function') gmSkeletonClear(cols);
    const boardBox = workEl('work-view-board');
    if (boardBox && typeof gmSkeletonClear === 'function') gmSkeletonClear(boardBox);
    // 失败不要停在「空白 + 骨架已清」：留一张可重试的错误卡，已有数据保持原样
    workShowLoadError(e);
    if (showError || WORK.lastErr !== e.message) {
      WORK.lastErr = e.message;
      toastErr('工作台加载失败', e);
    }
  }
}
/* 首屏 / 刷新失败：列上方给一张可重试的内联错误卡（toast 会消失，不能当唯一反馈） */
function workShowLoadError(e) {
  const cols = document.querySelector('#work-panel .work-cols');
  if (!cols || !cols.parentElement) return;
  let box = workEl('work-load-error');
  if (!box) {
    box = workElNew('div', 'work-load-error');
    box.id = 'work-load-error';
    box.setAttribute('role', 'alert');
    cols.parentElement.insertBefore(box, cols);
  }
  box.innerHTML = '';
  box.appendChild(workElNew('div', 'work-load-error-text', '工作台数据加载失败：' + ((e && e.message) || e || '网络异常')));
  const retry = workElNew('button', 'work-btn small', '重试');
  retry.type = 'button';
  retry.onclick = async () => {
    retry.disabled = true;
    retry.textContent = '重试中…';
    await workLoad(true);
    if (retry.isConnected) {
      retry.disabled = false;
      retry.textContent = '重试';
    }
  };
  box.appendChild(retry);
}
function workClearLoadError() {
  const box = workEl('work-load-error');
  if (box) box.remove();
}
/* ---------------- 渲染 ---------------- */
function workRenderAll(force) {
  // 只有数据真的变了才重绘：4 秒轮询如果每次都重建 DOM，
  // 会让正在看的卡片闪一下，也会让浏览器的元素引用失效（自动化测试踩过）。
  const se = JSON.stringify(WORK.events);
  const sAG = JSON.stringify(WORK.agenda);
  const st = JSON.stringify(WORK.tasks);
  const sa = JSON.stringify(WORK.artifacts);
  if (force || se !== WORK.sig.events || sAG !== WORK.sig.agenda) {
    WORK.sig.events = se;
    WORK.sig.agenda = sAG;
    workRenderToday();
  }
  if (force || st !== WORK.sig.tasks) {
    WORK.sig.tasks = st;
    workRenderTasks();
  }
  if (force || sa !== WORK.sig.artifacts) {
    WORK.sig.artifacts = sa;
    workRenderArtifacts();
  }
  workApplyView();
  workRenderFocusBtn();
  if (typeof workAiRenderOverview === 'function') workAiRenderOverview();
  if (typeof workAiRenderFocus === 'function') workAiRenderFocus();
}
/* 空状态统一模板（UX-12）：说明 + 下一步 CTA / 模板入口；actions: [{ label, run, primary }] */
function workEmpty(title, sub, actions) {
  const box = workElNew('div', 'work-empty');
  box.appendChild(workElNew('div', 'work-empty-title', title));
  if (sub) box.appendChild(workElNew('div', 'work-empty-sub', sub));
  if (Array.isArray(actions) && actions.length) {
    const row = workElNew('div', 'work-empty-actions');
    actions.forEach((a) => {
      if (!a || !a.label) return;
      const b = workElNew('button', 'work-btn small' + (a.primary ? ' primary' : ' ghost'), a.label);
      b.type = 'button';
      if (typeof a.run === 'function') b.onclick = a.run;
      row.appendChild(b);
    });
    box.appendChild(row);
  }
  return box;
}
/* ---------------- 弹窗 ---------------- */
function workOpenDialog(title, build, onOk, opts) {
  // 面板是惰性挂载的：从设置里直接打开备份弹窗时，先确保 DOM 已存在
  if (typeof ensurePanelMounted === 'function') ensurePanelMounted('work-panel');
  const body = workEl('work-dialog-body');
  if (!body) return;
  // 从设置里打开「备份与恢复」时可能还没进过工作台：先把弹窗的关闭/确认绑定补上，
  // 否则弹窗能弹出但右上角 ✕ 和底部按钮都没反应。
  if (!WORK.bound) workBind();
  body.innerHTML = '';
  build(body);
  workEl('work-dialog-title').textContent = title;
  const o = opts || {};
  const okBtn = workEl('work-dialog-ok');
  const cancelBtn = workEl('work-dialog-cancel');
  if (okBtn) okBtn.textContent = o.okText || '保存';
  if (cancelBtn) {
    cancelBtn.textContent = o.cancelText || '取消';
    cancelBtn.classList.toggle('hidden', !!o.hideCancel);
  }
  workEl('work-modal').classList.remove('hidden');
  WORK.onOk = onOk;
  // UX-11：带 draftKey 的表单弹窗自动写草稿，重新打开时询问是否恢复（带时间戳 + 摘要）
  WORK.dialogDraft = null;
  if (o.draftKey && window.gmDraftStore) {
    WORK.dialogDraft = window.gmDraftStore.bind({
      module: 'work', id: o.draftKey, root: body,
      summary: o.draftSummary || null,
    });
    const handle = WORK.dialogDraft;
    setTimeout(() => {
      if (WORK.dialogDraft !== handle) return;
      try { handle.checkRestore({ title: '恢复「' + title + '」的未保存草稿？' }); } catch (e) { /* 草稿恢复失败不影响填写 */ }
    }, 30);
  }
  const first = body.querySelector('input, textarea, select');
  if (first) setTimeout(() => first.focus(), 30);
}
function workDialogDraftClear() {
  if (WORK.dialogDraft) {
    const h = WORK.dialogDraft;
    WORK.dialogDraft = null;
    try { h.clear(); if (h._detach) h._detach(); } catch (e) { /* 忽略 */ }
  }
}
function workCloseDialog() {
  const m = workEl('work-modal');
  if (m) m.classList.add('hidden');
  if (WORK.dialogDraft) {
    try { if (WORK.dialogDraft._detach) WORK.dialogDraft._detach(); } catch (e) { /* 忽略 */ }
    WORK.dialogDraft = null;
  }
  WORK.onOk = null;
  WORK.currentTask = null;
}
function workField(box, label, input) {
  const wrap = workElNew('label', 'work-field');
  wrap.appendChild(workElNew('span', 'work-field-label', label));
  wrap.appendChild(input);
  box.appendChild(wrap);
  return input;
}
// 时间选择器包含多个控件，用 div 包一层：label 会把点击转发给第一个控件
function workFieldBox(box, label, el) {
  const wrap = workElNew('div', 'work-field');
  wrap.appendChild(workElNew('span', 'work-field-label', label));
  wrap.appendChild(el);
  box.appendChild(wrap);
  return wrap;
}
function workFillSelect(sel, items) {
  (items || []).forEach(([v, t]) => {
    const o = document.createElement('option');
    o.value = v; o.textContent = t; sel.appendChild(o);
  });
  return sel;
}
function workSelect(items, cls) {
  const sel = document.createElement('select');
  sel.className = 'work-input' + (cls ? ' ' + cls : '');
  return workFillSelect(sel, items);
}
function workBind() {
  WORK.bound = true;
  const bind = (id, fn) => { const el = workEl(id); if (el) el.onclick = fn; };
  bind('work-refresh', () => workLoad(true));
  bind('work-new-event', () => workOpenEventDialog());
  bind('work-clean-events', workCleanupEvents);
  bind('work-new-task', workOpenTaskDialog);
  bind('work-new-task-top', workOpenTaskDialog);
  bind('work-templates', workOpenTemplatesDialog);
  bind('work-focus', workOpenFocusDialog);
  bind('work-focus-pill', workOpenFocusDialog);
  document.querySelectorAll('#work-views-tabs button').forEach((b) => {
    b.onclick = () => workSetView(b.dataset.wview);
  });
  document.querySelectorAll('#work-plan-sub button').forEach((b) => {
    b.onclick = () => workSetView(b.dataset.pview);
  });
  // 概览数字：点一下跳到对应列（任务用筛选表达）
  document.querySelectorAll('#work-overview [data-wjump]').forEach((b) => {
    b.onclick = () => {
      const jump = b.dataset.wjump;
      // 看板 / 计划 / 复盘下点 KPI：先回到「今天」再定位，避免跳到隐藏列
      if (WORK.view !== 'today') {
        WORK.view = 'today';
        try { localStorage.setItem('gm.work.view', WORK.view); } catch (e) { /* 忽略 */ }
        workApplyView();
      }
      if (jump === 'today') {
        const col = workEl('work-today');
        if (col) col.scrollIntoView({ behavior: GM_SMOOTH, block: 'nearest' });
        const q = workEl('work-quick');
        if (q) q.focus();
      } else {
        const filter = workEl('work-task-filter');
        if (jump === 'running') { WORK.taskFilter = 'running'; if (filter) filter.value = 'running'; }
        else if (jump === 'overdue') { WORK.taskFilter = ''; if (filter) filter.value = ''; WORK.taskQuery = ''; }
        else { WORK.taskFilter = ''; if (filter) filter.value = ''; }
        workRenderTasks();
        const col = workEl('work-tasks');
        if (col) col.scrollIntoView({ behavior: GM_SMOOTH, block: 'nearest' });
      }
    };
  });
  try {
    const saved = localStorage.getItem('gm.work.view');
    if (saved) WORK.view = saved;
  } catch (e) { /* 忽略 */ }
  bind('work-workflows', workOpenWorkflows);
  bind('work-memory', workOpenMemory);
  bind('work-backup', workOpenBackupDialog);
  bind('work-range', workToggleRange);
  bind('work-quick-add', workQuickAdd);
  bind('work-ics-export', workExportIcs);
  bind('work-ics-import', workImportIcsPick);
  bind('work-artifact-toggle', workToggleWorking);
  const quick = workEl('work-quick');
  if (quick) {
    quick.onkeydown = (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      workQuickAdd();
    };
  }
  const search = workEl('work-task-search');
  if (search) {
    search.oninput = () => {
      WORK.taskQuery = search.value;
      if (!WORK.taskQuery.trim()) {
        WORK.taskResults = null;
        WORK.taskTotal = WORK.taskBaseTotal;
      }
      workRenderTasks();                       // 先按本地数据即时过滤
      clearTimeout(WORK.taskSearchTimer);
      WORK.taskSearchTimer = setTimeout(workSearchTasks, 250);
    };
  }
  const filter = workEl('work-task-filter');
  if (filter) {
    filter.onchange = () => {
      WORK.taskFilter = filter.value;
      WORK.taskResults = null;
      workRenderTasks();
      if (WORK.taskQuery.trim()) workSearchTasks();   // 服务端按新状态重查
    };
  }
  const sceneSel = workEl('work-scene');
  if (sceneSel) sceneSel.onchange = () => workSetScene(sceneSel.value);
  bind('work-dialog-close', workCloseDialog);
  bind('work-dialog-cancel', workCloseDialog);
  bind('work-dialog-ok', async () => {
    if (!WORK.onOk) return;
    const ok = await WORK.onOk();
    if (ok) { workDialogDraftClear(); workCloseDialog(); }
  });
  const modal = workEl('work-modal');
  if (modal) {
    modal.addEventListener('mousedown', (e) => {
      if (e.target === modal) workCloseDialog();
    });
  }
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const m = workEl('work-modal');
    if (m && !m.classList.contains('hidden')) {
      e.preventDefault();
      workCloseDialog();
    }
  });
  if (typeof workAiBind === 'function') workAiBind();
}
/* ============================================================
   场景 / 产物预览 / 工作流 / 记忆
   ============================================================ */
