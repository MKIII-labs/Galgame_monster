/* 工作台 · focus
   由 work.js 按功能拆分；普通脚本共享全局作用域，加载顺序见 index.html。 */
'use strict';

const WORK_FOCUS_KEY = 'gm.work.focus';

function workClock(sec) {
  const s = Math.max(0, Math.round(sec));
  return String(Math.floor(s / 60)).padStart(2, '0') + ':'
    + String(s % 60).padStart(2, '0');
}

/* 持久化：刷新 / 重启后接着计时；endAt 是绝对时间，后台标签被节流也不会走慢 */
function workFocusSave() {
  const f = WORK.focus;
  try {
    localStorage.setItem(WORK_FOCUS_KEY, JSON.stringify({
      total: f.total, remain: f.remain, running: !!f.running,
      taskId: f.taskId, title: f.title, startedAt: f.startedAt, endAt: f.endAt || 0,
      mode: f.mode || 'focus', breakMin: Number(f.breakMin) || 0,
    }));
  } catch (e) { /* 隐私模式 / 配额满：计时仍可用，只是不跨刷新 */ }
}

function workFocusClearSaved() {
  try { localStorage.removeItem(WORK_FOCUS_KEY); } catch (e) { /* 忽略 */ }
}

function workFocusRestore() {
  if (WORK.focusRestored) return;
  WORK.focusRestored = true;
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(WORK_FOCUS_KEY) || 'null'); } catch (e) { saved = null; }
  if (!saved || !saved.total) return;
  const f = WORK.focus;
  const now = Date.now() / 1000;
  f.total = Math.max(60, Number(saved.total) || 1500);
  f.taskId = String(saved.taskId || '');
  f.title = String(saved.title || '');
  f.startedAt = Number(saved.startedAt) || now;
  f.mode = saved.mode === 'break' ? 'break' : 'focus';
  f.breakMin = Math.max(0, Number(saved.breakMin) || 0);
  if (saved.running) {
    const endAt = Number(saved.endAt) || 0;
    f.remain = Math.max(0, Math.ceil(endAt - now));
    if (f.remain > 0) {
      f.running = true;
      f.endAt = endAt;
      clearInterval(f.timer);
      f.timer = setInterval(workFocusTick, 1000);
      workRenderFocusBtn();
      toast('专注计时已恢复：还剩 ' + workClock(f.remain));
      return;
    }
    // 关着页面的这段时间已经到点：专注补记一轮，休息直接结束
    f.endAt = endAt;
    f.remain = 0;
    if (f.mode === 'break') { workFocusBreakDone(); return; }
    workFocusFinish(true, true);                 // 关着页面时已到点：不再接着开休息
    return;
  }
  const remain = Math.max(0, Math.min(f.total, Number(saved.remain) || 0));
  f.remain = remain;
  f.running = false;
  f.endAt = 0;
  if (remain >= f.total) workFocusClearSaved();   // 已结束的旧记录
  workRenderFocusBtn();
}

function workRenderFocusBtn() {
  const btn = workEl('work-focus');
  const f = WORK.focus;
  const breaking = f.mode === 'break';
  const active = f.running || f.remain < f.total;
  if (btn) {
    btn.textContent = breaking
      ? (active ? '休息 ' + workClock(f.remain) : '休息')
      : (active ? '专注 ' + workClock(f.remain) : '专注');
    btn.classList.toggle('running', !!f.running);
    btn.title = breaking
      ? '休息中，点开可暂停 / 跳过'
      : (active ? '专注进行中，点开可暂停 / 结束' : '专注计时：开启一段专注');
  }
  // 顶部常驻药丸：环形进度 + 剩余时间（弹窗在「更多」里也能看到）
  const pill = workEl('work-focus-pill');
  if (pill) {
    pill.classList.toggle('hidden', !active);
    const pct = f.total ? Math.round((f.total - f.remain) * 100 / f.total) : 0;
    const ring = workEl('work-focus-ring');
    if (ring) ring.style.setProperty('--p', String(Math.max(0, Math.min(100, pct))));
    const time = workEl('work-focus-time');
    if (time) time.textContent = workClock(f.remain);
    pill.classList.toggle('break', breaking);
    pill.title = (breaking ? '休息' : '专注') + '中：' + workClock(f.remain)
      + '，点击暂停 / 结束';
  }
}

function workFocusTick() {
  const f = WORK.focus;
  if (!f.running) return;
  const now = Date.now() / 1000;
  f.remain = f.endAt ? Math.max(0, Math.ceil(f.endAt - now))
    : Math.max(0, f.remain - 1);
  if (f.remain <= 0) {
    f.remain = 0;
    if (f.mode === 'break') { workFocusBreakDone(); return; }
    workFocusFinish(true);
    return;
  }
  if (f.remain % 5 === 0) workFocusSave();
  workRenderFocusBtn();
}

function workFocusStart(minutes, taskId, title) {
  const f = WORK.focus;
  clearInterval(f.timer);
  f.mode = 'focus';
  f.total = Math.max(1, Number(minutes) || 25) * 60;
  f.remain = f.total;
  f.taskId = taskId || '';
  f.title = title || '';
  f.startedAt = Date.now() / 1000;
  f.endAt = f.startedAt + f.total;
  f.running = true;
  f.timer = setInterval(workFocusTick, 1000);
  workFocusSave();
  workRenderFocusBtn();
}

/* 休息阶段：只在专注自然结束后启动，不写入专注统计 */
function workFocusBreak(minutes) {
  const f = WORK.focus;
  clearInterval(f.timer);
  f.mode = 'break';
  f.total = Math.max(1, Number(minutes) || 5) * 60;
  f.remain = f.total;
  f.taskId = '';
  f.title = '';
  f.startedAt = 0;
  f.endAt = Date.now() / 1000 + f.total;
  f.running = true;
  f.timer = setInterval(workFocusTick, 1000);
  workFocusSave();
  workRenderFocusBtn();
  toast('休息 ' + Math.round(f.total / 60) + ' 分钟');
}

function workFocusBreakDone() {
  const f = WORK.focus;
  clearInterval(f.timer);
  f.timer = null;
  f.running = false;
  f.mode = 'focus';
  f.endAt = 0;
  f.remain = f.total;
  workFocusClearSaved();
  workRenderFocusBtn();
  toast('休息结束', 'success');
}

function workFocusPause() {
  const f = WORK.focus;
  if (!f.running) return;
  if (f.endAt) f.remain = Math.max(0, Math.ceil(f.endAt - Date.now() / 1000));
  f.endAt = 0;
  clearInterval(f.timer);
  f.timer = null;
  f.running = false;
  workFocusSave();
  workRenderFocusBtn();
}

function workFocusFinish(auto, noBreak) {
  const f = WORK.focus;
  clearInterval(f.timer);
  f.timer = null;
  const used = Math.max(1, Math.round((f.total - f.remain) / 60));
  const startAt = f.startedAt || (Date.now() / 1000 - used * 60);
  const endedAt = (f.endAt && f.remain <= 0) ? f.endAt : Date.now() / 1000;
  const payload = {
    op: 'add', task_id: f.taskId, title: f.title,
    start_at: startAt, end_at: endedAt, minutes: used,
  };
  const wasActive = f.startedAt > 0;
  f.running = false;
  f.startedAt = 0;
  f.endAt = 0;
  f.remain = f.total;
  f.taskId = '';
  f.title = '';
  workFocusClearSaved();
  workRenderFocusBtn();
  if (auto && !noBreak && Number(f.breakMin) > 0) workFocusBreak(f.breakMin);
  if (!wasActive) return;
  api('/api/work/focus', payload).then(() => {
    WORK.stats = null;
    toast((auto ? '专注完成，' : '已记录专注 ') + used + ' 分钟', 'success');
    if (WORK.view === 'stats') workLoadStats(true);
  }).catch((e) => toastErr('记录专注失败', e));
}

function workOpenFocusDialog() {
  const f = WORK.focus;
  const running = f.running;
  const hasPending = f.remain < f.total;
  let minuteSel = null;
  let breakSel = null;
  let taskSel = null;
  let titleInp = null;
  workOpenDialog('专注计时', (body) => {
    const breaking = f.mode === 'break';
    const now = workElNew('div', 'work-hint', hasPending
      ? (breaking ? '休息剩余 ' : '剩余 ') + workClock(f.remain)
        + ' · ' + (breaking ? '专注已完成' : (f.title || '未关联任务'))
      : '选一个时长，专注结束后会自动记入统计。');
    body.appendChild(now);
    if (running || hasPending) {
      const row = workElNew('div', 'work-detail-actions');
      const pause = workElNew('button', 'work-btn small', running ? '暂停' : '继续');
      pause.onclick = () => {
        if (WORK.focus.running) workFocusPause();
        else {
          WORK.focus.running = true;
          WORK.focus.startedAt = WORK.focus.startedAt || Date.now() / 1000;
          WORK.focus.endAt = Date.now() / 1000 + WORK.focus.remain;
          WORK.focus.timer = setInterval(workFocusTick, 1000);
          workFocusSave();
          workRenderFocusBtn();
        }
        workOpenFocusDialog();
      };
      row.appendChild(pause);
      const stop = workElNew('button', 'work-btn small ghost',
        breaking ? '跳过休息' : '结束并记录');
      stop.onclick = () => {
        if (WORK.focus.mode === 'break') workFocusBreakDone();
        else workFocusFinish(false);
        workCloseDialog();
      };
      row.appendChild(stop);
      body.appendChild(row);
      return;
    }
    minuteSel = workElNew('input', 'work-input');
    minuteSel.type = 'number';
    minuteSel.min = '1';
    minuteSel.max = '180';
    minuteSel.value = '25';
    workField(body, '时长（分钟，1–180）', minuteSel);
    breakSel = workSelect([['0', '不休息'], ['5', '休息 5 分钟'],
      ['10', '休息 10 分钟'], ['15', '休息 15 分钟']]);
    breakSel.value = String([0, 5, 10, 15].includes(Number(f.breakMin))
      ? Number(f.breakMin) : 5);
    workField(body, '结束后', breakSel);
    const choices = [['', '不关联任务']].concat(
      WORK.tasks.filter((t) => !['done', 'canceled'].includes(t.status))
        .map((t) => [t.id, t.title]));
    taskSel = workSelect(choices);
    workField(body, '关联任务（可选）', taskSel);
    titleInp = workField(body, '备注（可选）', workElNew('input', 'work-input'));
    titleInp.placeholder = '例如：写周报';
  }, async () => {
    if (running || hasPending) return true;      // 运行中的弹窗：确定 = 关闭，不结束计时
    const taskId = taskSel ? taskSel.value : '';
    const task = WORK.tasks.find((t) => t.id === taskId);
    const mins = Math.max(1, Math.min(180, Number(minuteSel.value || 25) || 25));
    WORK.focus.breakMin = Math.max(0, Math.min(60, Number(breakSel.value || 0) || 0));
    workFocusStart(mins, taskId,
      (titleInp && titleInp.value.trim()) || (task && task.title) || '');
    toast('已开始专注 ' + mins + ' 分钟', 'success');
    return true;
  }, { okText: running || hasPending ? '关闭' : '开始' });
}

/* ---------------- 任务模板 ---------------- */

