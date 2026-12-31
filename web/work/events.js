/* 工作台 · events
   由 work.js 按功能拆分；普通脚本共享全局作用域，加载顺序见 index.html。 */
'use strict';
function workAgendaRow(e, withDate) {
  const ro = !!e.readonly;
  const card = workElNew('div', 'work-agenda');
  card.title = ro ? '只读议程' : '点击编辑';
  card.tabIndex = ro ? -1 : 0;
  if (!ro) card.setAttribute('role', 'button');
  const time = workElNew('div', 'work-agenda-time' + (withDate ? ' wide' : ''), workFmt(e.occurrence_at, withDate));
  const main = workElNew('div', 'work-agenda-main');
  main.appendChild(workElNew('div', 'work-agenda-title', e.title));
  const meta = [];
  const isReminder = e.type === 'reminder' || e.source === 'legacy_reminder';
  const isTaskDue = e.type === 'task_due' || e.source === 'task';
  if (isReminder) meta.push('提醒');
  if (isTaskDue) meta.push('任务截止');
  if (e.location) meta.push(e.location);
  if (e.rrule) meta.push('重复');
  if (e.readonly) meta.push('只读');
  if (meta.length) main.appendChild(workElNew('div', 'work-agenda-meta', meta.join(' · ')));
  const actions = workElNew('div', 'work-agenda-actions');
  if (!ro) {
    const del = workElNew('button', 'work-icon-btn', '✕');
    del.title = '删除日程';
    del.onclick = (ev) => {
      ev.stopPropagation();
      workDeleteEvent(e);
    };
    actions.appendChild(del);
  }
  card.appendChild(time);
  card.appendChild(main);
  card.appendChild(actions);
  if (!ro) {
    card.onclick = () => workOpenEventDialog(e);
    card.onkeydown = (ev) => {
      if (ev.key !== 'Enter' && ev.key !== ' ') return;
      ev.preventDefault();
      workOpenEventDialog(e);
    };
  }
  return card;
}
function workWeekday(ts) {
  return '周' + '日一二三四五六'[new Date(Number(ts) * 1000).getDay()];
}
function workRenderToday() {
  const box = workEl('work-today-body');
  if (!box) return;
  box.innerHTML = '';
  const start = workDayStart(Date.now() / 1000);
  const span = WORK.range === 'week' ? 7 : 1;
  const end = start + span * 86400;
  const agenda = Array.isArray(WORK.agenda) ? WORK.agenda : WORK.events;
  const today = agenda.filter((e) => e.occurrence_at >= start && e.occurrence_at < start + 86400);
  const badge = workEl('work-today-count');
  if (badge) {
    const n = agenda.filter((e) => e.occurrence_at >= start && e.occurrence_at < end).length;
    badge.textContent = String(n);
    badge.title = WORK.range === 'week' ? ('未来 7 天 ' + n + ' 条') : ('今日 ' + n + ' 条');
  }
  if (WORK.range === 'week') {
    for (let i = 0; i < 7; i++) {
      const dayStart = start + i * 86400;
      const items = agenda.filter((e) => e.occurrence_at >= dayStart && e.occurrence_at < dayStart + 86400);
      const d = new Date(dayStart * 1000);
      const label = (i === 0 ? '今天 · ' : '') + (d.getMonth() + 1) + ' 月 '
        + d.getDate() + ' 日 · ' + workWeekday(dayStart);
      box.appendChild(workElNew('div', 'work-agenda-sep', label));
      if (!items.length) {
        box.appendChild(workElNew('div', 'work-agenda-empty', '无日程'));
        continue;
      }
      items.forEach((e) => box.appendChild(workAgendaRow(e, false)));
    }
    return;
  }
  const upcoming = agenda.filter((e) => e.occurrence_at >= start + 86400
    && e.occurrence_at < start + 30 * 86400).slice(0, 8);
  if (!today.length && !upcoming.length) {
    box.appendChild(workEmpty('还没有安排', '直接在上方输入「明天 10 点 开会」试试', [
      { label: '新建日程', primary: true, run: () => workOpenEventDialog() },
      { label: '查看模板', run: () => { if (typeof workOpenTemplatesDialog === 'function') workOpenTemplatesDialog(); } },
    ]));
    return;
  }
  if (!today.length) box.appendChild(workElNew('div', 'work-agenda-empty', '今天没有安排'));
  today.forEach((e) => box.appendChild(workAgendaRow(e, false)));
  if (upcoming.length) {
    box.appendChild(workElNew('div', 'work-agenda-sep', '接下来'));
    upcoming.forEach((e) => box.appendChild(workAgendaRow(e, true)));
  }
}
/* 重复规则：解析成表单需要的字段（兼容旧的 daily / weekly / monthly 简写） */
function workRruleParts(raw) {
  const s = String(raw || '').trim();
  const out = { kind: '', interval: 1, days: [], until: '' };
  const low = s.toLowerCase();
  if (low === 'daily' || low === 'weekly' || low === 'monthly') {
    out.kind = low;
    return out;
  }
  const freq = s.match(/FREQ=([A-Z]+)/i);
  if (freq) out.kind = freq[1].toLowerCase();
  const iv = s.match(/INTERVAL=(\d+)/i);
  if (iv) out.interval = Math.max(1, Number(iv[1]) || 1);
  const bd = s.match(/BYDAY=([^;]+)/i);
  if (bd) out.days = bd[1].split(',').map((x) => x.trim().toUpperCase()).filter(Boolean);
  const un = s.match(/UNTIL=(\d{8})/i);
  if (un) out.until = un[1].slice(0, 4) + '-' + un[1].slice(4, 6) + '-' + un[1].slice(6, 8);
  return out;
}
function workOpenEventDialog(ev) {
  const editing = !!ev;
  const now = Date.now() / 1000;
  const start = editing ? Number(ev.occurrence_at) : Math.ceil(now / 3600) * 3600;
  const end = editing ? Number(ev.occurrence_end || start + 3600) : start + 3600;
  // 常用时长：命中整档就直接选中，否则落到「自定义」
  const DURS = [[30, '30 分钟'], [60, '1 小时'], [120, '2 小时'], [180, '3 小时']];
  let titleEl, locEl, repeatEl, remindEl, startPick, endPick, endField;
  let intervalEl, untilEl, scopeEl, dayBtns;
  workOpenDialog(editing ? '编辑日程' : '新建日程', (body) => {
    titleEl = workField(body, '标题', workElNew('input', 'work-input'));
    titleEl.id = 'work-event-title';
    titleEl.placeholder = '例如：产品周会';
    titleEl.value = editing ? (ev.title || '') : '';
    let mode = 'custom';
    DURS.forEach(([m]) => {
      if (Math.round((end - start) / 60) === m) mode = String(m);
    });
    // 结束时间由「开始 + 时长」算出来；只有自定义模式才让用户直接改
    endPick = workDateTimePicker(end, { simple: true });
    startPick = workDateTimePicker(start, {
      onChange: (ts) => {
        if (mode === 'custom') {
          if (endPick.get() <= ts) endPick.set(ts + 1800);
        } else {
          endPick.set(ts + Number(mode) * 60);
        }
      },
    });
    workFieldBox(body, '开始', startPick.el);
    const durChips = workElNew('div', 'work-dt-chips');
    workFieldBox(body, '时长', durChips);
    const durBtns = DURS.map(([m, label]) => {
      const b = workElNew('button', 'work-dt-chip', label);
      b.type = 'button';
      b.onclick = () => {
        mode = String(m);
        endPick.set(startPick.get() + m * 60);
        durBtns.forEach(([btn, v]) => btn.classList.toggle('on', v === mode));
        endField.hidden = true;
      };
      durChips.appendChild(b);
      return [b, String(m)];
    });
    const customBtn = workElNew('button', 'work-dt-chip', '自定义');
    customBtn.type = 'button';
    customBtn.onclick = () => {
      mode = 'custom';
      durBtns.forEach(([btn, v]) => btn.classList.toggle('on', v === mode));
      if (endPick.get() <= startPick.get()) endPick.set(startPick.get() + 3600);
      endField.hidden = false;
    };
    durChips.appendChild(customBtn);
    durBtns.push([customBtn, 'custom']);
    durBtns.forEach(([b, v]) => b.classList.toggle('on', v === mode));
    endField = workFieldBox(body, '结束', endPick.el);
    endField.hidden = mode !== 'custom';
    locEl = workField(body, '地点（可选）', workElNew('input', 'work-input'));
    locEl.id = 'work-event-location';
    locEl.placeholder = '例如：3 楼会议室';
    locEl.value = editing ? (ev.location || '') : '';
    const parts = editing ? workRruleParts(ev.rrule)
      : { kind: '', interval: 1, days: [], until: '' };
    repeatEl = workField(body, '重复', workElNew('select', 'work-input'));
    repeatEl.id = 'work-event-repeat';
    workFillSelect(repeatEl, [['', '不重复'], ['daily', '每天'], ['weekly', '每周'], ['monthly', '每月']]);
    repeatEl.value = parts.kind || '';
    const wk = workElNew('div', 'work-dt-chips');
    const dayNames = [['MO', '一'], ['TU', '二'], ['WE', '三'], ['TH', '四'], ['FR', '五'], ['SA', '六'], ['SU', '日']];
    dayBtns = dayNames.map(([code, label]) => {
      const b = workElNew('button', 'work-dt-chip' + (parts.days.includes(code) ? ' on' : ''), '周' + label);
      b.type = 'button';
      b.onclick = () => b.classList.toggle('on');
      wk.appendChild(b);
      return [b, code];
    });
    const wkRow = workFieldBox(body, '每周的星期（不选=开始那天）', wk);
    intervalEl = workElNew('input', 'work-input');
    intervalEl.id = 'work-event-interval';
    intervalEl.type = 'number';
    intervalEl.min = '1';
    intervalEl.max = '52';
    intervalEl.value = String(parts.interval || 1);
    const intervalRow = workFieldBox(body, '每隔（天 / 周 / 月）', intervalEl);
    untilEl = workElNew('input', 'work-input');
    untilEl.id = 'work-event-until';
    untilEl.type = 'date';
    untilEl.value = parts.until || '';
    const untilRow = workFieldBox(body, '重复截止（可选）', untilEl);
    if (editing && ev.rrule) scopeEl = workField(body, '修改范围', workSelect([['all', '整个系列'], ['one', '仅这一次']]));
    const syncRepeat = () => {
      const kind = repeatEl.value;
      intervalRow.hidden = !kind;
      wkRow.hidden = kind !== 'weekly';
      untilRow.hidden = !kind;
    };
    repeatEl.onchange = syncRepeat;
    syncRepeat();
    remindEl = workField(body, '提醒', workElNew('select', 'work-input'));
    remindEl.id = 'work-event-remind';
    const remindOpts = [[0, '不提醒'], [5, '提前 5 分钟'], [10, '提前 10 分钟'], [30, '提前 30 分钟'], [60, '提前 1 小时']];
    const curRemind = editing ? Number(ev.remind_before || 0) : 10;
    if (curRemind && !remindOpts.some(([v]) => v === curRemind)) {
      remindOpts.push([curRemind, '提前 ' + Math.round(curRemind / 60) + ' 分钟']);
    }
    workFillSelect(remindEl, remindOpts);
    remindEl.value = String(curRemind);
    if (editing && ev.rrule) body.appendChild(workElNew('div', 'work-hint', '这是重复日程：选「仅这一次」只改当前这次，其它次保持不变。'));
  }, async () => {
    const title = titleEl.value.trim();
    if (!title) { toast('请填写标题', 'error'); return false; }
    const startTs = startPick.get();
    const endTs = endPick.get();
    if (endTs <= startTs) { toast('结束时间必须晚于开始时间', 'error'); return false; }
    const kind = repeatEl.value;
    let rrule = '';
    if (kind) {
      rrule = 'FREQ=' + kind.toUpperCase();
      const iv = Math.max(1, Math.min(52, Number(intervalEl.value || 1) || 1));
      if (iv > 1) rrule += ';INTERVAL=' + iv;
      if (kind === 'weekly') {
        const days = dayBtns.filter(([b]) => b.classList.contains('on')).map(([, c]) => c);
        if (days.length) rrule += ';BYDAY=' + days.join(',');
      }
      if (untilEl.value) rrule += ';UNTIL=' + untilEl.value.replace(/-/g, '');
    }
    const scope = (editing && scopeEl) ? scopeEl.value : 'all';
    const one = editing && scope === 'one';
    const payload = {
      op: editing ? (one ? 'update_occurrence' : 'update') : 'create', title,
      start_at: workLocalInput(startTs).replace('T', ' '), end_at: workLocalInput(endTs).replace('T', ' '),
      location: locEl.value.trim(), rrule, remind_before: Number(remindEl.value || 0),
    };
    if (editing) {
      payload.id = ev.id;
      if (one) payload.occurrence_at = ev.occurrence_at;
    }
    try {
      const r = await api('/api/calendar/events', payload);
      if (!r.ok) throw new Error(r.error || (editing ? '保存失败' : '创建失败'));
      if (!editing && r.event && r.event._conflicts && r.event._conflicts.length) {
        toast('已创建，但与 ' + r.event._conflicts.length + ' 个日程重叠', 'error');
      } else {
        toast(editing ? '日程已更新' : '日程已创建', 'success');
      }
      await workLoad(true);
      return true;
    } catch (e) {
      toastErr(editing ? '保存日程失败' : '创建日程失败', e);
      return false;
    }
  }, {
    draftKey: editing && ev.id ? ('work:event:' + ev.id) : 'work:event:new',
    draftSummary: (d) => '标题：' + (d['work-event-title'] || '（空）')
      + (d['work-event-location'] ? ' ｜ 地点：' + d['work-event-location'] : ''),
  });
}
async function workDeleteEvent(ev, title) {
  if (typeof ev === 'string') {                    // 兼容旧调用
    if (!(await appConfirm('删除日程「' + title + '」？', { okText: '删除日程', danger: true }))) return;
    return workDeleteEventRequest({ op: 'delete', id: ev }, '日程已删除');
  }
  if (!ev) return;
  if (ev.rrule && ev.occurrence_at) return workDeleteRecurring(ev);
  if (!(await appConfirm('删除日程「' + (ev.title || '') + '」？', { okText: '删除日程', danger: true }))) return;
  return workDeleteEventRequest({ op: 'delete', id: ev.id }, '日程已删除');
}
async function workDeleteEventRequest(payload, okMsg) {
  // 可逆删除（UX-11）：删除前取快照，删除后给 Undo Toast 重建日程
  let snap = null;
  if (payload && payload.op === 'delete' && payload.id && payload.scope !== 'one') {
    try {
      const g = await api('/api/calendar/events', { op: 'get', id: payload.id });
      if (g && g.ok && g.event) snap = g.event;
    } catch (e) { snap = null; }
  }
  try {
    const r = await api('/api/calendar/events', payload);
    if (!r.ok) throw new Error(r.error || '删除失败');
    await workLoad(true);
    const undo = snap ? () => {
      const st = Number(snap.start_at || 0);
      const en = Number(snap.end_at || 0) || (st + 3600);
      const body = {
        op: 'create', title: snap.title || '', all_day: !!snap.all_day,
        location: snap.location || '', notes: snap.notes || '',
        rrule: snap.rrule || '', remind_before: Number(snap.remind_before || 0),
        start_at: (typeof workLocalInput === 'function' && st > 0)
          ? workLocalInput(st).replace('T', ' ') : snap.start_at,
        end_at: (typeof workLocalInput === 'function' && en > 0)
          ? workLocalInput(en).replace('T', ' ') : snap.end_at,
      };
      return api('/api/calendar/events', body).then((rr) => {
        if (!rr || !rr.ok) throw new Error((rr && rr.error) || '重建失败');
        toast('已恢复日程「' + (snap.title || '') + '」', 'success');
        return workLoad(true);
      }).catch((e2) => { toastErr('撤销删除失败', e2); });
    } : null;
    toast(okMsg, 'success', undo ? { onUndo: undo, undoLabel: '撤销' } : undefined);
  } catch (e) {
    toastErr('删除日程失败', e);
  }
}
function workDeleteRecurring(ev) {
  workOpenDialog('删除重复日程', (body) => {
    body.appendChild(workElNew('div', 'work-hint', '「' + (ev.title || '') + '」是重复日程，选择删除范围：'));
    const row = workElNew('div', 'work-detail-actions');
    const one = workElNew('button', 'work-btn small', '仅删除这一次');
    one.onclick = async () => {
      workCloseDialog();
      await workDeleteEventRequest({
        op: 'delete', id: ev.id, scope: 'one', occurrence_at: ev.occurrence_at,
      }, '已删除这一次');
    };
    const all = workElNew('button', 'work-btn small ghost', '删除整个系列');
    all.onclick = async () => {
      workCloseDialog();
      await workDeleteEventRequest({ op: 'delete', id: ev.id }, '已删除整个系列');
    };
    row.appendChild(one);
    row.appendChild(all);
    body.appendChild(row);
  }, async () => true, { okText: '取消', hideCancel: true });
}
/* 月视图拖拽改期：一次性日程直接改时间；重复日程只移动这一次 */
async function workMoveEventToDay(info, dayStart) {
  const at = Number(info && info.occurrence_at) || 0;
  if (!at) return;
  const delta = Number(dayStart) - workDayStart(at);
  if (!delta) return;
  const start = Number(info.start || at) + delta;
  const end = Number(info.end || (at + 3600)) + delta;
  try {
    const r = await api('/api/calendar/events', {
      op: 'move_occurrence', id: info.id, occurrence_at: at, start_at: workLocalInput(start).replace('T', ' '),
      end_at: workLocalInput(end).replace('T', ' '),
    });
    if (!r.ok) throw new Error(r.error || '改期失败');
    await workLoad(true);
    toast('日程已改期', 'success');
  } catch (e) {
    toastErr('改期失败', e);
  }
}
/* ---------------- ICS 导入 / 导出 ---------------- */
async function workExportIcs() {
  try {
    const r = await api('/api/calendar/events', { op: 'ics_export' });
    if (!r.ok) throw new Error(r.error || '导出失败');
    downloadText(r.ics || '', 'calendar-' + workDateValue(new Date()) + '.ics', 'text/calendar;charset=utf-8');
    toast('已导出 ICS', 'success');
  } catch (e) {
    toastErr('导出日历失败', e);
  }
}
function workImportIcsPick() {
  const inp = workEl('work-ics-file');
  if (!inp) return;
  inp.value = '';
  inp.onchange = async () => {
    const f = inp.files && inp.files[0];
    if (!f) return;
    try {
      const text = await f.text();
      const r = await api('/api/calendar/events', { op: 'ics_import', text });
      if (!r.ok) throw new Error(r.error || '导入失败');
      await workLoad(true);
      toast('导入完成：新增 ' + (r.created || 0) + '，跳过 ' + (r.skipped || 0), 'success');
    } catch (e) {
      toastErr('导入日历失败', e);
    }
  };
  inp.click();
}
async function workCleanupEvents() {
  if (!(await appConfirm('清理所有已结束的一次性日程？重复日程会保留，操作不可恢复。', { okText: '清理已结束日程', danger: true }))) return;
  try {
    const r = await api('/api/calendar/events', { op: 'cleanup' });
    if (!r.ok) throw new Error(r.error || '清理失败');
    await workLoad(true);
    toast(r.removed ? ('已清理 ' + r.removed + ' 条过期日程') : '没有可清理的过期日程', 'success');
  } catch (e) {
    toastErr('清理日程失败', e);
  }
}
/* ---------------- 数据备份 ---------------- */
async function workQuickAdd() {
  const input = workEl('work-quick');
  const text = ((input && input.value) || '').trim();
  if (!text) {
    toast('先写点什么，例如「明天 10 点 开会」', 'error');
    return;
  }
  try {
    const r = await api('/api/work/quick_add', { text });
    if (!r.ok) throw new Error(r.error || '创建失败');
    if (input) input.value = '';
    await workLoad(true);
    toast('已添加：' + ((r.event && r.event.title) || text), 'success');
  } catch (e) {
    toastErr('快速添加失败', e);
  }
}
function workToggleRange() {
  WORK.range = WORK.range === 'week' ? 'today' : 'week';
  const btn = workEl('work-range');
  if (btn) btn.textContent = WORK.range === 'week' ? '7 天' : '今天';
  workRenderToday();
}
