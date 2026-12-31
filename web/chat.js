'use strict';
/* 空状态标记只在 index.html 维护一份：脚本在 body 末尾执行，此时 #empty 已存在。
   重新渲染时直接复用这份快照，避免两处各写一遍导致走样。 */
const EMPTY_HTML = (() => {
  const el = document.getElementById('empty');
  return el ? el.outerHTML : '';
})();
/* ============================================================
   会话渲染
   ============================================================ */
function curSession() {
  return state.sessions.sessions.find((s) => s.id === state.sessions.current) || null;
}
const SESSION_GROUP_COLLAPSED_KEY = 'gm.session.group.collapsed.v1';
const SESSION_GROUP_WATERMARK = 5;      // 每组默认先显示几条
const SESSION_GROUP_NONE = '__none__';   // 还没选目录的会话
const SESSION_SELECT = { active: false, ids: new Set() };
function sessionGroupMode() {
  return (state.config && state.config.session_group_mode) === 'flat' ? 'flat' : 'dir';
}
/* 折叠状态存 localStorage（跨刷新保留）；水位只存内存，刷新后回到 5 条，
   和 DSH 的 watermark 语义一致。 */
function sessionGroupPrefs() {
  if (!state.sessionGroups) {
    let collapsed = {};
    try {
      const raw = localStorage.getItem(SESSION_GROUP_COLLAPSED_KEY);
      const obj = raw ? JSON.parse(raw) : {};
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) collapsed = obj;
    } catch (e) { collapsed = {}; }
    state.sessionGroups = { collapsed: collapsed, watermark: {} };
  }
  return state.sessionGroups;
}
function sessionLive(s) {
  return !!(state.streams && state.streams[s.id]) || !!(state.streamingSids && state.streamingSids[s.id]);
}
function sessionUnread(s) {
  return !!(state.unread && state.unread[s.id]);
}
/* 待审批 / 待回答由后端登记（session_status），经 /api/state 与常驻 SSE 同步过来；
   运行中 / 未读仍是前端自己的状态。优先级：待处理 > 运行中 > 未读 > 空闲。 */
function sessionPending(s) {
  return (state.pending && state.pending[s.id]) || '';
}
function sessionStatusOf(s) {
  const pending = sessionPending(s);
  if (pending === 'approval') return { kind: 'pending-approval', label: '待批准', title: '等你批准' };
  if (pending === 'ask') return { kind: 'pending-ask', label: '待回答', title: '等你回答' };
  if (sessionLive(s)) return { kind: 'streaming', label: '', title: '正在生成' };
  if (sessionUnread(s)) return { kind: 'unread', label: '', title: '有新回复' };
  return { kind: '', label: '', title: '' };
}
/* 拖拽排序：只允许在同一分组（平铺时是整列）且同为置顶 / 非置顶的行之间移动。
   跨目录拖动没有意义（组是派生的），跨置顶分界会被 pinned-first 排序立刻弹回去。 */
function sessionDragOrder(drag, targetId, before) {
  const flat = sessionGroupMode() === 'flat';
  const key = drag.sandbox_key || SESSION_GROUP_NONE;
  const rows = (state.sessions.sessions || []).filter((x) => flat || (x.sandbox_key || SESSION_GROUP_NONE) === key);
  const ids = rows.map((x) => x.id).filter((id) => id !== drag.id);
  let at = ids.indexOf(targetId);
  if (at < 0) return null;
  if (!before) at += 1;
  ids.splice(at, 0, drag.id);
  return ids;
}
/* 键盘排序：同一分组、同一置顶分区内上下移动一格（Alt+↑/↓）。
   既给键盘用户一条路，也让拖拽逻辑有一个可自动验证的入口。 */
function moveSessionBy(s, delta) {
  const flat = sessionGroupMode() === 'flat';
  const key = s.sandbox_key || SESSION_GROUP_NONE;
  const rows = (state.sessions.sessions || []).filter((x) => {
    if (!flat && (x.sandbox_key || SESSION_GROUP_NONE) !== key) return false;
    return !!x.pinned === !!s.pinned;
  });
  const ids = rows.map((x) => x.id);
  const at = ids.indexOf(s.id);
  const to = at + delta;
  if (at < 0 || to < 0 || to >= ids.length) return;
  ids.splice(at, 1);
  ids.splice(to, 0, s.id);
  applySessionOrder(ids);
}
function applySessionOrder(ids) {
  const arr = state.sessions.sessions || [];
  const index = new Map(arr.map((s, i) => [s.id, i]));
  const picked = ids.map((id) => arr[index.get(id)]);
  const slots = ids.map((id) => index.get(id)).sort((a, b) => a - b);
  slots.forEach((slot, k) => { if (picked[k]) arr[slot] = picked[k]; });
  renderSessions();
  api('/api/session/reorder', { ids: ids }).then((r) => {
    if (r && r.sessions && typeof applySessionsPayload === 'function') {
      applySessionsPayload(r.sessions);
      renderSessions();
    }
  }).catch((e) => toastErr('保存排序', e));
}
/* ---------------- 会话多选 ---------------- */
function sessionSelectIds() {
  const alive = new Set((state.sessions.sessions || []).map((s) => String(s.id)));
  return [...SESSION_SELECT.ids].filter((id) => alive.has(String(id)));
}
function sessionSelectToggle(id) {
  const key = String(id || '');
  if (!SESSION_SELECT.active || !key) return;
  if (SESSION_SELECT.ids.has(key)) SESSION_SELECT.ids.delete(key);
  else SESSION_SELECT.ids.add(key);
  renderSessions();
  syncSessionSelectUI();
}
function sessionSelectExit() {
  SESSION_SELECT.active = false;
  SESSION_SELECT.ids.clear();
  renderSessions();
  syncSessionSelectUI();
}
function sessionSelectToggleMode(force) {
  const next = force === undefined ? !SESSION_SELECT.active : !!force;
  SESSION_SELECT.active = next;
  SESSION_SELECT.ids.clear();
  renderSessions();
  syncSessionSelectUI();
}
function sessionSelectAll() {
  const all = state.sessions.sessions || [];
  if (!all.length) return;
  const alive = new Set(all.map((s) => String(s.id)));
  for (const id of [...SESSION_SELECT.ids]) if (!alive.has(id)) SESSION_SELECT.ids.delete(id);
  if (SESSION_SELECT.ids.size >= alive.size) SESSION_SELECT.ids.clear();
  else all.forEach((s) => SESSION_SELECT.ids.add(String(s.id)));
  renderSessions();
  syncSessionSelectUI();
}
function syncSessionSelectUI() {
  const active = SESSION_SELECT.active;
  if (active) {
    const alive = new Set((state.sessions.sessions || []).map((s) => String(s.id)));
    for (const id of [...SESSION_SELECT.ids]) if (!alive.has(id)) SESSION_SELECT.ids.delete(id);
  }
  const btn = $('#session-select-btn');
  if (btn) {
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  }
  const bar = $('#session-batch-bar');
  if (bar) bar.classList.toggle('hidden', !active);
  const all = state.sessions.sessions || [];
  const n = SESSION_SELECT.ids.size;
  const count = $('#session-batch-count');
  if (count) count.textContent = '已选 ' + n + ' 个';
  const allBtn = $('#session-batch-all');
  if (allBtn) allBtn.textContent = (all.length && n === all.length) ? '取消全选' : '全选';
  for (const sel of ['#session-batch-pin', '#session-batch-unpin', '#session-batch-del']) {
    const b = $(sel);
    if (b) b.disabled = !active || n === 0;
  }
}
async function sessionBatchPin(pinned) {
  const ids = sessionSelectIds();
  if (!ids.length) return;
  try {
    const r = await api('/api/session/pin', { ids: ids, pinned: !!pinned });
    if (!r || !r.ok) throw new Error((r && r.error) || '操作失败');
    applySessionsPayload(r.sessions);
    sessionSelectExit();
    renderSessions();
    toast((pinned ? '已置顶 ' : '已取消置顶 ') + ids.length + ' 个会话', 'ok');
  } catch (e) { toastErr(pinned ? '批量置顶' : '取消置顶', e); }
}
async function sessionBatchDelete() {
  const picked = sessionSelectIds();
  if (!picked.length) return;
  const busy = picked.filter((id) => state.streams && state.streams[id]);
  const ids = picked.filter((id) => !busy.includes(id));
  if (!ids.length) {
    toast('所选会话正在生成，先点「停止」再删除');
    return;
  }
  const msg = ids.length === 1
    ? '删除选中的 1 个会话？\n会话会移入回收站，保留期内可在「回收站」中恢复。'
    : '删除选中的 ' + ids.length + ' 个会话？\n会话会移入回收站，保留期内可在「回收站」中恢复。';
  if (!(await appConfirm(msg, { danger: true, okText: '删除' }))) return;
  try {
    const body = { ids: ids };
    if (ids.includes(state.sessions.current)) body.confirm_current = 'yes';
    const r = await api('/api/session/delete', body);
    if (!r || !r.ok) throw new Error((r && r.error) || '删除失败');
    applySessionsPayload(r.sessions, { keepCurrent: false });
    for (const id of ids) {
      if (typeof dropQueuedForSession === 'function') dropQueuedForSession(id);
    }
    sessionSelectExit();
    renderSessions();
    renderMessages();
    if (typeof renderSendQueue === 'function') renderSendQueue();
    refreshSessionTrash();
    resetIdeForSession();
    if (r) renderContextBar(r.context);
    toast('已移入回收站 ' + ids.length + ' 个会话'
      + (busy.length ? '（跳过 ' + busy.length + ' 个正在生成的会话）' : ''), 'ok');
  } catch (e) { toastErr('批量删除', e); }
}
function bindSessionSelect() {
  const on = (sel, fn) => {
    const el = $(sel);
    if (el) el.addEventListener('click', fn);
  };
  on('#session-select-btn', () => sessionSelectToggleMode());
  on('#session-batch-done', () => sessionSelectToggleMode(false));
  on('#session-batch-all', sessionSelectAll);
  on('#session-batch-pin', () => sessionBatchPin(true));
  on('#session-batch-unpin', () => sessionBatchPin(false));
  on('#session-batch-del', sessionBatchDelete);
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !SESSION_SELECT.active) return;
    const tag = (e.target && e.target.tagName) || '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    sessionSelectExit();
  });
  syncSessionSelectUI();
}
/* 单个会话行：与平铺模式共用，分组只是外面套一层组头。 */
function sessionRowEl(s) {
  const status = sessionStatusOf(s);
  const selecting = SESSION_SELECT.active;
  const selected = selecting && SESSION_SELECT.ids.has(String(s.id));
  const el = document.createElement('div');
  el.className = 'session-item' + (s.id === state.sessions.current ? ' active' : '')
    + (status.kind ? ' ' + status.kind : '')
    + (s.pinned ? ' pinned' : '')
    + (selecting ? ' selecting' : '')
    + (selected ? ' selected' : '');
  // 悬停显示完整会话名：标题过长时列表里会被省略号截断，靠 title 看全名
  el.title = (s.pinned ? '已置顶 · ' : '') + (s.title || '新对话');
  const dot = document.createElement('span');
  dot.className = 'sdot';
  dot.title = status.title;
  const title = document.createElement('span');
  title.className = 'stitle';
  title.textContent = s.title || '新对话';
  const pin = document.createElement('span');
  pin.className = 'spin';
  pin.innerHTML = icon('pin');
  pin.title = s.pinned ? '取消置顶' : '置顶会话';
  pin.onclick = (e) => { e.stopPropagation(); toggleSessionPin(s.id); };
  const exp = document.createElement('span');
  exp.className = 'sexp';
  exp.textContent = '⤓';
  exp.title = '导出为 Markdown';
  exp.onclick = (e) => { e.stopPropagation(); exportSession(s.id); };
  const ren = document.createElement('span');
  ren.className = 'sren';
  ren.innerHTML = icon('pencil');
  ren.title = '重命名';
  ren.onclick = (e) => { e.stopPropagation(); renameSession(s.id); };
  const del = document.createElement('span');
  del.className = 'sdel';
  del.innerHTML = icon('trash');
  del.title = '删除会话';
  del.onclick = (e) => { e.stopPropagation(); deleteSession(s.id); };
  // 操作键收进一个悬浮层：不占标题宽度，窄侧栏下标题才不会被挤成「AI...」
  const acts = document.createElement('span');
  acts.className = 'sacts';
  acts.appendChild(pin);
  acts.appendChild(exp);
  acts.appendChild(ren);
  acts.appendChild(del);
  if (selecting) {
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.className = 'scheck';
    cb.checked = selected;
    cb.setAttribute('aria-label', '选择会话：' + (s.title || '新对话'));
    cb.onclick = (e) => {
      e.stopPropagation();
      sessionSelectToggle(s.id);
    };
    el.appendChild(cb);
  }
  el.appendChild(dot);
  if (s.pinned) {                       // 已置顶：标题前常驻一枚小图钉
    const mark = document.createElement('span');
    mark.className = 'spin-mark';
    mark.innerHTML = icon('pin');
    mark.title = '已置顶';
    el.appendChild(mark);
  }
  el.appendChild(title);
  if (status.label) {                   // 待批准 / 待回答：光靠圆点分不清，补两个字
    const st = document.createElement('span');
    st.className = 'sstatus';
    st.textContent = status.label;
    el.appendChild(st);
  }
  el.appendChild(acts);
  const primaryAction = () => {
    if (SESSION_SELECT.active) sessionSelectToggle(s.id);
    else selectSession(s.id);
  };
  el.onclick = primaryAction;
  el.onpointerenter = () => {
    if (!SESSION_SELECT.active) prefetchSessionMessages(s.id);   // 指到就开始拉最后一屏
  };
  el.ondblclick = () => { if (!SESSION_SELECT.active) renameSession(s.id); };
  // 键盘可达：会话项本身与四个操作键都能 Tab 到、Enter 触发
  makeClickable(el, primaryAction, '会话：' + (s.title || '新对话'));
  makeClickable(pin, () => toggleSessionPin(s.id), (s.pinned ? '取消置顶会话：' : '置顶会话：') + (s.title || '新对话'));
  makeClickable(exp, () => exportSession(s.id), '导出会话：' + (s.title || '新对话'));
  makeClickable(ren, () => renameSession(s.id), '重命名会话：' + (s.title || '新对话'));
  makeClickable(del, () => deleteSession(s.id), '删除会话：' + (s.title || '新对话'));
  // ---- 拖拽排序（HTML5 DnD；触屏没有 hover/drag，不启用）----
  el.draggable = !selecting;
  el.ondragstart = (e) => {
    if (SESSION_SELECT.active) { e.preventDefault(); return; }
    state.dragSession = s;
    el.classList.add('dragging');
    try {
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', s.id);
    } catch (err) { /* 老浏览器不支持 dataTransfer 时忽略 */ }
  };
  el.ondragend = () => {
    state.dragSession = null;
    el.classList.remove('dragging');
    document.querySelectorAll('.session-item.drop-before, .session-item.drop-after')
      .forEach((x) => x.classList.remove('drop-before', 'drop-after'));
  };
  el.ondragover = (e) => {
    if (SESSION_SELECT.active) return;
    const drag = state.dragSession;
    if (!drag || drag.id === s.id) return;
    if (sessionGroupMode() !== 'flat'
        && (drag.sandbox_key || SESSION_GROUP_NONE) !== (s.sandbox_key || SESSION_GROUP_NONE)) return;
    if (!!drag.pinned !== !!s.pinned) return;        // 不跨置顶分界
    e.preventDefault();
    try { e.dataTransfer.dropEffect = 'move'; } catch (err) { /* ignore */ }
    const rect = el.getBoundingClientRect();
    const before = e.clientY < rect.top + rect.height / 2;
    el.classList.toggle('drop-before', before);
    el.classList.toggle('drop-after', !before);
  };
  el.ondragleave = () => el.classList.remove('drop-before', 'drop-after');
  // 键盘可达的排序（拖拽的等价入口）
  el.addEventListener('keydown', (e) => {
    if (SESSION_SELECT.active) return;
    if (!e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
    e.preventDefault();
    moveSessionBy(s, e.key === 'ArrowUp' ? -1 : 1);
  });
  el.ondrop = (e) => {
    const drag = state.dragSession;
    e.preventDefault();
    const before = el.classList.contains('drop-before');
    el.classList.remove('drop-before', 'drop-after');
    if (SESSION_SELECT.active || !drag || drag.id === s.id) return;
    const ids = sessionDragOrder(drag, s.id, before);
    if (ids) applySessionOrder(ids);
  };
  return el;
}
/* 按 sandbox_key 分组：key/name 由后端在 slim_sessions 里算好（已做 normcase）。 */
function sessionGroupsOf(list) {
  const map = new Map();
  list.forEach((s) => {
    const key = s.sandbox_key || SESSION_GROUP_NONE;
    if (!map.has(key)) {
      map.set(key, {
        key: key, name: s.sandbox_name || '', path: s.sandbox || '', rows: [], updated: 0,
      });
    }
    const g = map.get(key);
    g.rows.push(s);
    g.updated = Math.max(g.updated, Number(s.updated_at) || 0);
  });
  const groups = Array.from(map.values());
  const cfg = state.config || {};
  const names = cfg.session_group_names || {};
  const pins = new Set(cfg.session_group_pins || []);
  groups.forEach((g) => {
    // 组内：置顶在前；sort 是稳定排序，其余保持后端给的顺序
    g.rows.sort((a, b) => (a.pinned === b.pinned ? 0 : (a.pinned ? -1 : 1)));
    g.alias = names[g.key] || '';
    g.display = g.path ? (g.alias || g.name || g.path) : '未选择目录';
    g.groupPinned = pins.has(g.key);
  });
  // 组间：置顶组最前，其余按最近更新倒序；「未选择目录」固定最后
  groups.sort((a, b) => {
    if (a.key === SESSION_GROUP_NONE) return 1;
    if (b.key === SESSION_GROUP_NONE) return -1;
    if (a.groupPinned !== b.groupPinned) return a.groupPinned ? -1 : 1;
    return b.updated - a.updated;
  });
  return groups;
}
async function openGroupFolder(path) {
  try {
    await api('/api/open/folder', { path: path });
  } catch (e) {
    toastErr('打开文件夹', e);
  }
}
function closeGroupMenus() {
  document.querySelectorAll('.sg-menu').forEach((x) => x.remove());
}
async function setGroupPin(group, pinned) {
  try {
    const r = await api('/api/session/group', { op: 'pin', key: group.key, pinned: !!pinned });
    state.config = Object.assign({}, state.config || {}, {
      session_group_pins: (r && r.group_pins) || [],
    });
    renderSessions();
    toast(pinned ? '已置顶分组' : '已取消置顶', 'ok');
  } catch (e) { toastErr('分组置顶', e); }
}
async function renameGroup(group) {
  const name = await appPrompt('重命名分组（只改显示名，不动磁盘目录）', group.alias || group.name || '');
  if (name === null) return;
  try {
    const r = await api('/api/session/group', {
      op: 'rename', key: group.key, name: String(name).trim(),
    });
    state.config = Object.assign({}, state.config || {}, {
      session_group_names: (r && r.group_names) || {},
    });
    renderSessions();
    toast(String(name).trim() ? '已重命名分组' : '已恢复原名称', 'ok');
  } catch (e) { toastErr('重命名分组', e); }
}
async function deleteGroup(group) {
  const label = group.display || group.name || '未选择目录';
  const n = group.rows.length;
  if (!(await appConfirm('删除分组「' + label + '」？\n将删除组内 ' + n
               + ' 个会话，会话会移入回收站，保留期内可恢复。', { danger: true, okText: '删除' }))) return;
  try {
    const body = { op: 'delete', key: group.key, ids: group.rows.map((s) => s.id) };
    if (group.rows.some((s) => s.id === state.sessions.current)) body.confirm_current = 'yes';
    const r = await api('/api/session/group', body);
    if (!r || !r.ok) throw new Error((r && r.error) || '删除失败');
    applySessionsPayload(r.sessions, { keepCurrent: false });
    renderSessions();
    refreshSessionTrash();
    toast('已删除分组「' + label + '」', 'ok');
  } catch (e) { toastErr('删除分组', e); }
}
/* 组头的「⋯」菜单：置顶 / 重命名只写 config，删除才是真删会话 */
function openGroupMenu(anchor, group) {
  closeGroupMenus();
  const menu = document.createElement('div');
  menu.className = 'sg-menu';
  const add = (label, fn, danger) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    if (danger) b.className = 'danger';
    b.onclick = (e) => {
      e.stopPropagation();
      closeGroupMenus();
      fn();
    };
    menu.appendChild(b);
  };
  if (group.key !== SESSION_GROUP_NONE) {
    add(group.groupPinned ? '取消置顶分组' : '置顶分组', () => setGroupPin(group, !group.groupPinned));
    add('重命名分组', () => renameGroup(group));
  }
  add('删除组内全部会话', () => deleteGroup(group), true);
  anchor.appendChild(menu);
  const rect = anchor.getBoundingClientRect();
  menu.classList.toggle('up', rect.bottom + 150 > window.innerHeight);
  setTimeout(() => {
    const off = (ev) => {
      if (!menu.contains(ev.target)) {
        menu.remove();
        document.removeEventListener('click', off, true);
      }
    };
    document.addEventListener('click', off, true);
  }, 0);
}
function sessionGroupEl(group) {
  const prefs = sessionGroupPrefs();
  const collapsed = !!prefs.collapsed[group.key];
  const wrap = document.createElement('div');
  wrap.className = 'session-group' + (collapsed ? ' collapsed' : '');
  const headWrap = document.createElement('div');
  headWrap.className = 'session-group-head-wrap';
  const head = document.createElement('button');
  head.type = 'button';
  head.className = 'session-group-head';
  head.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
  head.title = group.path || '这些会话还没有选择目录';
  head.innerHTML = icon('folder')
    + '<span class="sg-name"></span>'
    + (group.groupPinned ? '<span class="sg-pin">' + icon('pin') + '</span>' : '')
    + '<span class="sg-count">' + group.rows.length + '</span>'
    + '<span class="sg-caret">' + icon('chevron') + '</span>';
  head.querySelector('.sg-name').textContent = group.display;
  head.onclick = () => {
    const next = !prefs.collapsed[group.key];          // true = 收起
    if (next) prefs.collapsed[group.key] = true;
    else delete prefs.collapsed[group.key];
    try {
      localStorage.setItem(SESSION_GROUP_COLLAPSED_KEY, JSON.stringify(prefs.collapsed));
    } catch (e) { /* 隐私模式 / 配额满：只影响跨刷新记忆 */ }
    // 只动这一组，不整列表重绘，折叠才有过渡动画
    foldTransition(wrap, wrap.querySelector('.session-group-body'), !next, {
      cls: 'collapsed',
    });
    head.setAttribute('aria-expanded', next ? 'false' : 'true');
  };
  headWrap.appendChild(head);
  // 目录分组：一键在文件管理器里打开真实目录（「未选择目录」没有路径，不显示）
  if (group.path) {
    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'session-group-open';
    openBtn.title = '在文件管理器中打开';
    openBtn.setAttribute('aria-label', '在文件管理器中打开：' + group.display);
    openBtn.innerHTML = icon('external');
    openBtn.onclick = (e) => {
      e.stopPropagation();
      openGroupFolder(group.path);
    };
    headWrap.appendChild(openBtn);
  }
  const menuBtn = document.createElement('button');
  menuBtn.type = 'button';
  menuBtn.className = 'session-group-menu';
  menuBtn.title = '分组操作';
  menuBtn.setAttribute('aria-label', '分组操作：' + group.display);
  menuBtn.textContent = '⋯';
  menuBtn.onclick = (e) => {
    e.stopPropagation();
    openGroupMenu(headWrap, group);
  };
  headWrap.appendChild(menuBtn);
  wrap.appendChild(headWrap);
  const body = document.createElement('div');
  body.className = 'session-group-body';
  const limit = Math.max(SESSION_GROUP_WATERMARK, Number(prefs.watermark[group.key]) || SESSION_GROUP_WATERMARK);
  let shown = 0;
  group.rows.forEach((s, i) => {
    // 过了水位但「有状态」的会话照样露出来：正在跑 / 未读 / 当前会话
    if (i < limit || sessionLive(s) || sessionUnread(s) || s.id === state.sessions.current) {
      body.appendChild(sessionRowEl(s));
      shown += 1;
    }
  });
  wrap.appendChild(body);
  const rest = group.rows.length - shown;
  if (rest > 0) {
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'session-group-more';
    more.textContent = '显示更多（还有 ' + rest + ' 条）';
    more.onclick = () => {
      prefs.watermark[group.key] = limit + SESSION_GROUP_WATERMARK;
      renderSessions();
    };
    wrap.appendChild(more);
  } else if (limit > SESSION_GROUP_WATERMARK) {
    const less = document.createElement('button');
    less.type = 'button';
    less.className = 'session-group-more';
    less.textContent = '收起';
    less.onclick = () => {
      delete prefs.watermark[group.key];
      renderSessions();
    };
    wrap.appendChild(less);
  }
  return wrap;
}
function syncSessionGroupToggle() {
  const btn = $('#session-group-toggle');
  if (!btn) return;
  const grouped = sessionGroupMode() === 'dir';
  btn.classList.toggle('active', grouped);
  btn.setAttribute('aria-pressed', grouped ? 'true' : 'false');
  btn.title = grouped ? '按目录分组（点击切为平铺）' : '平铺（点击按目录分组）';
}
function bindSessionGroupToggle() {
  const btn = $('#session-group-toggle');
  if (!btn) return;
  btn.onclick = () => {
    const next = sessionGroupMode() === 'dir' ? 'flat' : 'dir';
    state.config = Object.assign({}, state.config || {}, { session_group_mode: next });
    renderSessions();
    api('/api/config', { session_group_mode: next }).catch((e) => toastErr('保存分组方式', e));
  };
}
let _sessionsRenderSig = '';
// 平铺模式的显示水位：会话很多时先只建前 N 行，点「显示更多」再加一页
let _flatWatermark = 0;
/* 消费 done 的增量会话摘要：只更新对应会话行与当前消息，避免每轮解析整份 sessions。 */
function applySessionPatch(p, message) {
  if (!p || !p.sid) return false;
  const rows = (state.sessions && state.sessions.sessions) || [];
  const row = rows.find((x) => x && x.id === p.sid);
  if (!row) return false;
  if (p.title) row.title = p.title;
  if (p.updated_at) row.updated_at = p.updated_at;
  if (typeof p.msg_total === 'number') row.msg_total = p.msg_total;
  if (typeof p.pinned === 'boolean') row.pinned = p.pinned;
  if (Array.isArray(p.compress_marks)) row.compress_marks = p.compress_marks;
  const idx = Number(p.msg_idx);
  if (!message || !Number.isFinite(idx)) return true;
  const total = Number(p.msg_total);
  const put = (list, start) => {
    if (!Array.isArray(list)) return;
    const s0 = Math.max(0, Number(start) || 0);
    // messages 有两种形态：全量（前面用 null 补齐过，长度就是总条数）和窗口
    // （长度 = 总条数 - 起点，来自预取 / 按需分页）。
    // 只有窗口数组才需要减起点；全量数组再减会把刚生成的一条写到几十条之前，
    // 表现就是「最新的 AI 输出消失、刷新后才回来」。用「长度 + 起点」是否超过
    // 总条数来区分：窗口数组正好等于总条数，全量数组会多出起点。
    const windowed = s0 > 0 && (list.length + s0) <= (Number.isFinite(total) ? total : idx + 1);
    const at = windowed ? idx - s0 : idx;
    if (at >= 0 && at < list.length) list[at] = message;
    else if (at === list.length) list.push(message);
  };
  put(row.messages, row.msg_loaded_start !== undefined ? row.msg_loaded_start : row.msg_start);
  const cached = state.msgCache && state.msgCache[p.sid];
  if (cached) put(cached.messages, cached.msg_loaded_start);
  return true;
}
let _sessionsRenderRaf = 0;
/* 后台会话的 SSE / 标题更新会高频触发重绘：合并到下一帧，避免同帧多次全量重建 */
function renderSessions() {
  if (_sessionsRenderRaf) return;
  _sessionsRenderRaf = requestAnimationFrame(() => {
    _sessionsRenderRaf = 0;
    renderSessionsNow();
  });
}
function renderSessionsNow() {
  const box = $('#session-list');
  const all = state.sessions.sessions || [];
  // 选中的会话被别处删掉时同步清理，避免批量操作指向不存在的会话
  if (SESSION_SELECT.active) {
    const alive = new Set(all.map((s) => String(s.id)));
    for (const id of [...SESSION_SELECT.ids]) if (!alive.has(id)) SESSION_SELECT.ids.delete(id);
  }
  // 侧栏被 SSE 的 pending 事件高频触发；数据没变时不要 innerHTML='' 全量重建。
  const sig = sessionGroupMode() + '|' + (state.sessions.current || '') + '|'
    + (_flatWatermark || 0) + '|'
    + (SESSION_SELECT.active ? 'sel:' + [...SESSION_SELECT.ids].sort().join(',') : '') + '|'
    + all.map((s) => {
      const st = sessionStatusOf(s);
      return [s.id, s.title || '', s.pinned ? 1 : 0, s.updated_at || 0,
        st.kind, st.label || '', s.sandbox_key || ''].join(':');
    }).join(';');
  if (sig === _sessionsRenderSig && box.childElementCount) {
    syncSessionSelectUI();
    updateStatusLine();
    if (typeof window.gmHomeRefresh === 'function') window.gmHomeRefresh();
    return;
  }
  _sessionsRenderSig = sig;
  box.innerHTML = '';
  if (sessionGroupMode() === 'flat') {
    // 平铺模式也走水位：几百个会话时不再一次性建全部行
    const limit = Math.max(SESSION_GROUP_WATERMARK, _flatWatermark || SESSION_GROUP_WATERMARK);
    let shown = 0;
    all.forEach((s, i) => {
      if (i < limit || sessionLive(s) || sessionUnread(s) || s.id === state.sessions.current) {
        box.appendChild(sessionRowEl(s));
        shown += 1;
      }
    });
    const rest = all.length - shown;
    if (rest > 0) {
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'session-group-more';
      more.textContent = '显示更多（还有 ' + rest + ' 条）';
      more.onclick = () => {
        _flatWatermark = limit + SESSION_GROUP_WATERMARK;
        renderSessions();
      };
      box.appendChild(more);
    } else if (limit > SESSION_GROUP_WATERMARK) {
      const less = document.createElement('button');
      less.type = 'button';
      less.className = 'session-group-more';
      less.textContent = '收起';
      less.onclick = () => {
        _flatWatermark = 0;
        renderSessions();
      };
      box.appendChild(less);
    }
  } else {
    sessionGroupsOf(all).forEach((g) => box.appendChild(sessionGroupEl(g)));
  }
  syncSessionGroupToggle();
  syncSessionSelectUI();
  updateStatusLine();
  syncAgentUI();
  if (typeof renderKbBadge === 'function') renderKbBadge();   // 侧栏知识库「未绑定」角标
  // 首屏状态（会话数 / 未读 / 项目 / 最近会话）跟着侧栏一起刷新
  if (typeof window.gmHomeRefresh === 'function') window.gmHomeRefresh();
}
/* ---------------- 会话消息预取 ----------------
   切会话时要等一次网络往返（实测 30–90ms + 渲染 30ms）。悬停 / 空闲时先把
   最后一屏拉进 msgCache，点击时走已有的缓存路径：先出内容，网络只做校准。 */
const _prefetchBusy = new Set();
async function prefetchSessionMessages(id) {
  if (!id || id === DRAFT_SID) return;
  if (state.sessions.current === id) return;
  if (state.msgCache && state.msgCache[id]) return;
  if (_prefetchBusy.has(id)) return;
  if (state.streamingSids && state.streamingSids[id]) return;   // 生成中的会话不抢带宽
  const s = (state.sessions.sessions || []).find((x) => x.id === id);
  if (!s) return;
  _prefetchBusy.add(id);
  try {
    const r = await api('/api/session/messages', { session_id: id, before: 999999, limit: 40 });
    if (!r || !r.ok || !Array.isArray(r.messages) || !r.messages.length) return;
    if (state.msgCache && state.msgCache[id]) return;           // 期间已经缓存过
    if (!state.msgCache) state.msgCache = {};
    // 缓存统一存「全局长度」的数组（前面用 null 补齐）：切会话时 renderMessages
    // 按全局下标定位，直接放窗口数组会画出一屏空白；applySessionsPayload 的合并
    // 分支也假定缓存是按全局下标存的，窗口数组放进去会把后续消息挪位。
    const from = Math.max(0, Number(r.from) || 0);
    state.msgCache[id] = {
      messages: from > 0 ? new Array(from).fill(null).concat(r.messages) : r.messages, msg_loaded_start: from,
      msg_total: Number(r.total) || (from + r.messages.length),
    };
    if (typeof trimMsgCache === 'function') trimMsgCache();
  } catch (e) { /* 预取失败静默：点开时还有正常请求兜底 */ }
  finally {
    _prefetchBusy.delete(id);
  }
}
/* ---------------- 会话搜索浮层 ---------------- */
const ssState = { open: false, items: [], timer: null, q: '', ctrl: null, sel: 0 };
function ssOpen() {
  const modal = $('#session-search-modal');
  const input = $('#ss-input');
  if (!modal || !input) return;
  ssState.open = true;
  ssState.sel = 0;
  modal.classList.remove('hidden');
  input.value = '';
  input.focus();
  ssFetch('');
}
function ssClose() {
  const modal = $('#session-search-modal');
  const input = $('#ss-input');
  ssState.open = false;
  ssState.items = [];
  clearTimeout(ssState.timer);
  if (ssState.ctrl) { try { ssState.ctrl.abort(); } catch (e) { /* 忽略 */ } ssState.ctrl = null; }
  if (modal) modal.classList.add('hidden');
  if (input) input.value = '';
}
// 侧栏搜索按钮：和命令面板的「搜索会话」共用同一个浮层，给一个一眼可见的入口
(function bindSessionSearchEntry() {
  const bind = () => {
    const btn = document.getElementById('session-search-btn');
    if (btn) btn.addEventListener('click', () => ssOpen());
    // 局部会话搜索底部提供「在全局搜索中继续」：带着当前关键词切到命令中心（UX-02）
    const toGlobal = document.getElementById('ss-to-global');
    if (toGlobal) toGlobal.addEventListener('click', () => {
      const q = (document.getElementById('ss-input') || {}).value || '';
      ssClose();
      if (window.gmCommands && typeof window.gmCommands.open === 'function') {
        window.gmCommands.open({ scope: 'session', query: q });
      } else if (window.uiPalette) {
        window.uiPalette.open();
      }
    });
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bind, { once: true });
  } else {
    bind();
  }
})();
async function ssFetch(q) {
  const list = $('#ss-results');
  ssState.q = String(q || '');
  // 新的按键取消上一发请求：长会话下避免旧结果覆盖新结果 / 白白等服务端扫完
  if (ssState.ctrl) { try { ssState.ctrl.abort(); } catch (e) { /* 忽略 */ } }
  const ctrl = new AbortController();
  ssState.ctrl = ctrl;
  if (list) list.innerHTML = '<div class="ss-empty">读取中…</div>';
  try {
    const r = await api('/api/session/search', { q: q }, { signal: ctrl.signal });
    if (!ssState.open || ssState.ctrl !== ctrl) return;   // 已关闭 / 已被更新的请求取代
    ssState.items = (r && r.items) || [];
    ssState.sel = 0;
    ssRender(q);
  } catch (e) {
    if (ssState.ctrl !== ctrl || (e && e.name === 'AbortError')) return;
    if (list) list.innerHTML = '<div class="ss-empty">搜索失败：' + escapeHtml(String(e)) + '</div>';
  } finally {
    if (ssState.ctrl === ctrl) ssState.ctrl = null;
  }
}
/* 键盘选中：↑↓ 移动高亮，Enter 打开当前项 */
function ssSelect(i, scroll) {
  const rows = $$('#ss-results .ss-row');
  if (!rows.length) return;
  ssState.sel = Math.max(0, Math.min(rows.length - 1, i));
  rows.forEach((r, idx) => {
    const on = idx === ssState.sel;
    r.classList.toggle('sel', on);
    r.setAttribute('aria-selected', on ? 'true' : 'false');
  });
  const input = $('#ss-input');
  if (input) input.setAttribute('aria-activedescendant', rows[ssState.sel].id || '');
  if (scroll) { try { rows[ssState.sel].scrollIntoView({ block: 'nearest' }); } catch (e) { /* 忽略 */ } }
}
function ssRender(q) {
  const list = $('#ss-results');
  if (!list) return;
  list.setAttribute('role', 'listbox');
  list.innerHTML = '';
  if (!ssState.items.length) {
    const d = document.createElement('div');
    d.className = 'ss-empty';
    d.textContent = q ? '没有匹配的会话' : '还没有会话';
    list.appendChild(d);
    return;
  }
  ssState.items.forEach((it, i) => {
    const row = document.createElement('div');
    row.className = 'ss-row' + (i === ssState.sel ? ' sel' : '');
    row.id = 'ss-opt-' + i;
    row.setAttribute('role', 'option');
    row.setAttribute('aria-selected', i === ssState.sel ? 'true' : 'false');
    row.onmouseenter = () => ssSelect(i);
    const head = document.createElement('div');
    head.className = 'ss-row-head';
    const title = document.createElement('span');
    title.className = 'ss-title';
    title.textContent = it.title || '新对话';
    const meta = document.createElement('span');
    meta.className = 'ss-meta';
    meta.textContent = (it.msg_count || 0) + ' 条';
    head.appendChild(title);
    head.appendChild(meta);
    row.appendChild(head);
    (it.hits || []).slice(0, 2).forEach((h) => {
      const p = document.createElement('div');
      p.className = 'ss-hit';
      p.textContent = h.snippet;
      p.title = '跳到这条消息';
      // 点命中片段 → 打开会话并滚到那条消息；点行内其它区域只打开会话
      p.onclick = (e) => { e.stopPropagation(); ssPick(it.id, h.index, ssState.q); };
      row.appendChild(p);
    });
    row.onclick = () => ssPick(it.id);
    list.appendChild(row);
  });
  ssSelect(ssState.sel);
}
async function ssPick(id, msgIndex, q) {
  ssClose();
  await selectSession(id);
  if (Number.isFinite(msgIndex)) await ssFocusMessage(msgIndex, q);
}
/* 把一条已经在 DOM 里的消息滚到视口中间，**不重建任何节点**。
   点通知回来时用这个：后台刚结束、内存里的消息可能还没同步，整窗重建会把
   正在显示的实时行冲掉（表现就是「AI 输出消失」）。 */
function chatScrollRow(row) {
  const chat = $('#chat');
  if (!chat || !row || !chat.contains(row)) return false;
  const cr = chat.getBoundingClientRect();
  const rr = row.getBoundingClientRect();
  const pad = rr.height <= chat.clientHeight ? (chat.clientHeight - rr.height) / 2 : 24;
  chat.scrollTop += (rr.top - cr.top) - pad;
  return true;
}
/* 跳到某条消息：先把「更早」的分页补到目标之前，再以它上方几行为起点重排。
   重排后 renderMessages 会按「保持视觉位置」重设 scrollTop（展开更早的语义），
   这里必须覆盖它；单条消息可能上万像素，所以优先按命中词的真实位置对齐。
   富媒体/图片异步加载还会改高度，因此再跟几帧做校正。 */
async function ssFocusMessage(idx, q) {
  const s = curSession();
  const chat = $('#chat');
  if (!s || !chat) return;
  const total = Math.max(Array.isArray(s.messages) ? s.messages.length : 0, Number(s.msg_total) || 0);
  // 通知里的 messageIndex 可能比本地已同步的消息还新（后台刚结束、落库还没回传）：
  // 越界时直接放弃定位，绝不拿它去整窗重建，否则会渲染出一个空窗口
  if (!Number.isFinite(idx) || idx < 0 || idx >= total) {
    toast('这条消息已不在当前视图里');
    return;
  }
  // 先钉住目标并给提示：补载较早分页可能要几百毫秒，静默等待会像「点了没反应」
  if (typeof tdMarkJumpTarget === 'function') tdMarkJumpTarget(idx);
  const start = Math.max(0, idx - 3);
  if ((Number(s.msg_loaded_start) || 0) > start || !s.messages[start]) toast('正在加载目标附近的消息…');
  try {
    await ensureMessageRange(s, start, Math.min(total, start + RENDER_PAGE * 2));
  } catch (e) {
    toast('加载历史消息失败：' + ((e && e.message) || e), 'error');
    return;
  }
  renderMessages(start, true);
  setFollowBottom(false);     // 别让后续增量渲染把视图拉回底部
  const align = () => {
    const row = chat.querySelector('[data-idx="' + idx + '"]');
    if (!row) return false;
    const cr = chat.getBoundingClientRect();
    const range = ssFindTextRange(row, q);
    if (!range) {
      // 没有关键词（或在富文本里被拆散）：短消息居中，超长消息贴顶
      const rr = row.getBoundingClientRect();
      const pad = rr.height <= chat.clientHeight ? (chat.clientHeight - rr.height) / 2 : 24;
      chat.scrollTop += (rr.top - cr.top) - pad;
    } else {
      ssScrollSideways(range);
      const rect = range.getClientRects()[0];
      chat.scrollTop += (rect.top - cr.top) - chat.clientHeight / 2;
    }
    return true;
  };
  if (!align()) { toast('这条消息已不在当前视图里'); return; }
  for (let i = 0; i < 5; i++) {
    await new Promise((r) => setTimeout(r, 90));
    align();
  }
  // 跳转目标就是「当前提问」：导轨 / 提问记录面板直接指到它。
  // 只靠滚动位置推算会停在上一条（目标被居中时目标顶边落在取样线以下）。
  if (typeof tdMarkJumpTarget === 'function') tdMarkJumpTarget(idx);
  const row = chat.querySelector('[data-idx="' + idx + '"]');
  if (!row) return;
  // 高亮要画在命中词上：这条消息可能有上万像素高，画在外框上根本看不见
  const range = ssFindTextRange(row, q);
  if (range) ssFlashTextRange(range);
  else {
    row.classList.add('ss-msg-flash');
    setTimeout(() => row.classList.remove('ss-msg-flash'), 1600);
  }
}
/* 在一条消息的文本节点里找关键词，返回 Range；找不到返回 null。
   跨节点拆散（富文本把词切开）时会退化成整条消息定位。 */
function ssFindTextRange(row, q) {
  const needle = String(q || '').trim().toLowerCase();
  if (!needle) return null;
  const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
  let node;
  while ((node = walker.nextNode())) {
    const pos = (node.nodeValue || '').toLowerCase().indexOf(needle);
    if (pos < 0) continue;
    const range = document.createRange();
    range.setStart(node, pos);
    range.setEnd(node, pos + needle.length);
    if (range.getClientRects().length) return range;
  }
  return null;
}
/* 用 fixed 定位的浮层框住命中词：不改消息 DOM，不会被富文本重排冲掉。
   一个词可能跨行（或落在可横向滚动的代码块里），所以每个矩形都画一层。 */
function ssFlashTextRange(range) {
  const rects = Array.from(range.getClientRects()).filter((r) => r.height);
  if (!rects.length) return;
  const boxes = rects.map((rect) => {
    const box = document.createElement('div');
    box.className = 'ss-text-flash';
    box.style.left = (rect.left - 3) + 'px';
    box.style.top = (rect.top - 2) + 'px';
    box.style.width = (rect.width + 6) + 'px';
    box.style.height = (rect.height + 4) + 'px';
    document.body.appendChild(box);
    return box;
  });
  setTimeout(() => boxes.forEach((b) => b.remove()), 1800);
}
/* 命中落在可横向滚动的代码块里时，把那个块横向滚到命中处，
   否则文字被 clip 在聊天列外，浮层也跟着跑出视口。 */
function ssScrollSideways(range) {
  const rect = range.getClientRects()[0];
  if (!rect) return;
  let el = range.startContainer.parentElement;
  while (el && el !== document.body) {
    if (el.scrollWidth > el.clientWidth + 4) {
      const er = el.getBoundingClientRect();
      if (rect.left < er.left || rect.right > er.right) {
        el.scrollLeft += (rect.left - er.left) - (el.clientWidth - rect.width) / 2;
      }
      return;
    }
    el = el.parentElement;
  }
}
function bindSessionSearch() {
  const modal = $('#session-search-modal');
  const input = $('#ss-input');
  if ($('#ss-close')) $('#ss-close').onclick = () => ssClose();
  if (modal) modal.addEventListener('click', (e) => { if (e.target === modal) ssClose(); });
  // Esc 在整个弹层范围内都生效：焦点不在输入框（如点过结果 / 遮罩）时也能关闭
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const m = $('#session-search-modal');
    if (!m || m.classList.contains('hidden')) return;
    e.preventDefault();
    ssClose();
  });
  if (input) {
    input.setAttribute('aria-controls', 'ss-results');
    input.setAttribute('aria-autocomplete', 'list');
    input.addEventListener('input', (e) => {
      clearTimeout(ssState.timer);
      const v = e.target.value;
      ssState.timer = setTimeout(() => ssFetch(v), 180);
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        if (!ssState.items.length) return;
        e.preventDefault();
        ssSelect(ssState.sel + (e.key === 'ArrowDown' ? 1 : -1), true);
      } else if (e.key === 'Enter' && ssState.items.length) {
        e.preventDefault();
        const cur = ssState.items[ssState.sel] || ssState.items[0];
        const hit = (cur.hits || [])[0];
        ssPick(cur.id, hit ? hit.index : undefined);
      }
    });
  }
}
/* 把某个会话导出成 Markdown 文件下载到本地 */
async function exportSession(sid) {
  try {
    const r = await api('/api/session/export', { session_id: sid });
    if (!r || !r.ok) throw new Error((r && r.error) || '导出失败');
    const blob = new Blob([r.markdown || ''], { type: 'text/markdown;charset=utf-8' });
    saveBlobUrl(URL.createObjectURL(blob), r.filename || 'conversation.md');
    toast('已导出 ' + (r.filename || ''));
  } catch (e) {
    toast('导出失败：' + (e && e.message ? e.message : e), 'error');
  }
}
/* 最后一条用户气泡上的文档标签（附件解析进度往它上面写；多附件按顺序返回） */
function lastUserDocChips() {
  const users = document.querySelectorAll('#chat .msg.user');
  const lastU = users[users.length - 1];
  return lastU ? Array.prototype.slice.call(lastU.querySelectorAll('.msg-doc')) : [];
}
/* ============================================================
   对话内查找（Ctrl+F）：高亮命中并逐条跳转
   ============================================================ */
const findState = { hits: [], idx: -1, q: '' };
function findClear() {
  const marks = Array.prototype.slice.call(document.querySelectorAll('#chat mark.find-hit'));
  const parents = new Set();
  marks.forEach((m) => {
    if (!m.parentNode) return;
    parents.add(m.parentNode);
    m.parentNode.replaceChild(document.createTextNode(m.textContent), m);   // 还原成纯文本
  });
  parents.forEach((p) => { try { p.normalize(); } catch (e) { /* 忽略 */ } });
  findState.hits = [];
  findState.idx = -1;
}
function findRun(q) {
  findClear();
  findState.q = q || '';
  const box = $('#find-count');
  if (!findState.q) { if (box) box.textContent = ''; return; }
  const root = $('#chat');
  if (!root) return;
  const needle = findState.q.toLowerCase();
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(n) {
      if (!n.nodeValue || n.nodeValue.toLowerCase().indexOf(needle) < 0) return NodeFilter.FILTER_REJECT;
      const p = n.parentElement;
      // 操作条按钮、搜索过程、图片、查找框本身都不该被高亮
      if (!p || p.closest('.msg-actions, .find-bar, .msg-image, .search-steps')) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  nodes.forEach((n) => {
    const text = n.nodeValue;
    const low = text.toLowerCase();
    const frag = document.createDocumentFragment();
    let i = 0;
    while (i < text.length) {
      const k = low.indexOf(needle, i);
      if (k < 0) { frag.appendChild(document.createTextNode(text.slice(i))); break; }
      if (k > i) frag.appendChild(document.createTextNode(text.slice(i, k)));
      const mk = document.createElement('mark');
      mk.className = 'find-hit';
      mk.textContent = text.slice(k, k + needle.length);
      frag.appendChild(mk);
      i = k + needle.length;
    }
    if (n.parentNode) n.parentNode.replaceChild(frag, n);
  });
  findState.hits = Array.prototype.slice.call(root.querySelectorAll('mark.find-hit'));
  if (findState.hits.length) findGo(0);
  else if (box) box.textContent = '0/0';
}
function findGo(step) {
  const hits = findState.hits;
  const box = $('#find-count');
  if (!hits.length) { if (box) box.textContent = '0/0'; return; }
  if (findState.idx >= 0 && hits[findState.idx]) hits[findState.idx].classList.remove('cur');
  findState.idx = ((findState.idx + (step || 1)) % hits.length + hits.length) % hits.length;
  const cur = hits[findState.idx];
  cur.classList.add('cur');
  try { cur.scrollIntoView({ block: 'center', behavior: GM_SMOOTH }); } catch (e) { cur.scrollIntoView(); }
  if (box) box.textContent = (findState.idx + 1) + '/' + hits.length;
}
function findClose() {
  const bar = $('#find-bar');
  if (bar) bar.classList.add('hidden');
  findClear();
  findState.q = '';
}
function findOpen() {
  const bar = $('#find-bar');
  if (!bar) return;
  bar.classList.remove('hidden');
  const inp = $('#find-input');
  if (inp) { inp.focus(); inp.select(); }
}
function setupFindBar() {
  const inp = $('#find-input');
  if (!inp) return;
  let timer = null;
  inp.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => findRun(inp.value.trim()), 180);    // 防抖：别每敲一下就重排一次 DOM
  });
  inp.addEventListener('keydown', (e) => {
    if (isImeComposing(e)) return;
    if (e.key === 'Enter') { e.preventDefault(); findGo(e.shiftKey ? -1 : 1); }
    else if (e.key === 'Escape') { e.preventDefault(); findClose(); }
  });
  if ($('#find-next')) $('#find-next').onclick = () => findGo(1);
  if ($('#find-prev')) $('#find-prev').onclick = () => findGo(-1);
  if ($('#find-close')) $('#find-close').onclick = () => findClose();
}
function updateStatusLine() {
  const c = state.config || {};
  const p = state.profile || {};
  const el = $('#status-line');
  if (!el) return;
  const tag = (v) => (v && String(v).trim() ? '已配置' : '未配置');
  const text = '聊天 API：' + tag(c.chat_api_key) + ' · 图像 API：' + tag(c.vision_api_key)
    + ' · AI 记录画像：' + (p.auto_learn_enabled ? '开启' : '关闭');
  el.innerHTML = text;
  el.title = text;
  el.setAttribute('aria-label', text);
}
/* ---------------- 上下文容量圆环 ---------------- */
const ctxRemind = { session: null, fired: {} };   // 每会话已触发的提醒档位（10 / 5）
const CTX_RING_R = 9.5;
const CTX_RING_LEN = 2 * Math.PI * CTX_RING_R;
let _ctxRing = null;
/* 懒建圆环 DOM：首次有上下文数据时创建，之后复用同一份节点 */
function ctxRingEnsure() {
  if (_ctxRing) return _ctxRing;
  const dock = document.createElement('div');
  dock.id = 'ctx-ring-dock';
  dock.className = 'ctx-ring-dock hidden';
  const wrap = document.createElement('div');
  wrap.className = 'ctx-ring-wrap';
  const ring = document.createElement('button');
  ring.id = 'btn-ctx-ring';
  ring.type = 'button';
  ring.className = 'ctx-ring';
  ring.title = '压缩历史对话';
  ring.setAttribute('aria-label', '压缩历史对话');
  ring.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true">' +
      '<circle class="ctx-ring-track" cx="12" cy="12" r="' + CTX_RING_R + '"/>' +
      '<circle class="ctx-ring-arc" cx="12" cy="12" r="' + CTX_RING_R + '"/>' + '</svg>';
  const pct = document.createElement('button');
  pct.id = 'btn-ctx-detail';
  pct.type = 'button';
  pct.className = 'ctx-ring-pct';
  pct.title = '查看上下文占用明细 / 恢复原文';
  pct.setAttribute('aria-label', '查看上下文占用明细');
  wrap.appendChild(ring);
  wrap.appendChild(pct);
  dock.appendChild(wrap);
  ring.onclick = () => compressContextManually();
  pct.onclick = () => openCtxDetail();
  const arc = ring.querySelector('.ctx-ring-arc');
  arc.style.strokeDasharray = CTX_RING_LEN;
  arc.style.strokeDashoffset = CTX_RING_LEN;
  _ctxRing = { hasCtx: false, dock, arc, pct };
  return _ctxRing;
}
/* 圆环只挂在最后一条 AI 回复的操作条里（与复制 / 选择文本同一行，靠右）；其余情况收起 */
function placeCtxRing() {
  const r = _ctxRing;
  if (!r || !r.hasCtx) return;
  const chat = $('#chat');
  const rows = chat ? chat.querySelectorAll('.msg') : [];
  const last = rows[rows.length - 1];
  if (!chat || !last || !last.classList.contains('ai')) {
    r.dock.classList.add('hidden');
    return;
  }
  const bar = last.querySelector('.msg-actions');
  if (!bar) { r.dock.classList.add('hidden'); return; }
  if (r.dock.parentNode !== bar) bar.appendChild(r.dock);
  r.dock.classList.remove('hidden');
}
/* 输入区的上下文预算：圆环只挂在最后一条 AI 回复上，打字时看不到还剩多少。
   这里把「本轮已用 + 当前草稿估算」压成一行小字，常驻在提示行右侧。 */
let _lastCtx = null;
let _ctxMeterBound = false;
function fmtTok(n) {
  n = Math.max(0, Number(n) || 0);
  if (n < 1000) return String(Math.round(n));
  if (n < 1e6) return (n / 1000).toFixed(n < 10000 ? 1 : 0).replace(/\.0$/, '') + 'k';
  return (n / 1e6).toFixed(2).replace(/\.?0+$/, '') + 'M';
}
// 草稿的 token 估算：中文按 ~0.62 token/字，其余按 4 字符/token（和服务端估算同一量级）
function estTokens(s) {
  const t = String(s || '');
  if (!t) return 0;
  let cjk = 0;
  for (let i = 0; i < t.length; i += 1) {
    const c = t.charCodeAt(i);
    if (c >= 0x2e80 && c <= 0x9fff) cjk += 1;
  }
  return Math.round(cjk * 0.62 + (t.length - cjk) / 4);
}
function updateCtxMeter() {
  const el = $('#ctx-meter');
  if (!el) return;
  if (!_ctxMeterBound) {
    _ctxMeterBound = true;
    const inp = $('#input');
    if (inp) inp.addEventListener('input', () => updateCtxMeter());
  }
  if (!_lastCtx) { el.classList.add('hidden'); el.textContent = ''; return; }
  if (_lastCtx.unlimited || !_lastCtx.limit) {
    el.classList.remove('hidden', 'warn', 'danger');
    el.textContent = '上下文不限';
    el.title = '当前窗口上限为 0（不限），进度圆环与按窗口压缩都不会触发';
    return;
  }
  const used = Math.max(0, Number(_lastCtx.used) || 0);
  const draft = estTokens($('#input') ? $('#input').value : '');
  const total = used + draft;
  const pct = Math.min(100, (total / _lastCtx.limit) * 100);
  el.classList.remove('hidden');
  el.classList.toggle('warn', pct >= 70 && pct < 90);
  el.classList.toggle('danger', pct >= 90);
  el.textContent = '上下文 ' + Math.round(pct) + '% · ' + fmtTok(total) + ' / ' + fmtTok(_lastCtx.limit)
    + (draft ? '（草稿 ' + fmtTok(draft) + '）' : '');
  el.title = '已用 ' + total + ' tokens（其中草稿 ' + draft + '），窗口 ' + _lastCtx.limit + ' tokens';
}
function renderContextBar(ctx) {
  syncCompressMarks(ctx);      // 压缩标记跟着 context 一起同步
  _lastCtx = ctx || null;
  // 新壳层的右侧检查器复用同一份上下文数据（P1）；缓存一份供 ui-shell 初始化
  window.__lastContext = ctx || null;
  if (typeof uiInspectorSetContext === 'function') uiInspectorSetContext(ctx);
  updateCtxMeter();
  const r = ctxRingEnsure();
  r.hasCtx = !!(ctx && ctx.limit);
  if (!r.hasCtx) { r.dock.classList.add('hidden'); return; }
  const pct = Math.max(0, Math.min(100, ctx.pct || 0));
  const remainPct = ctx.remain / ctx.limit;
  let level = '';
  if (remainPct < 0.05) level = 'danger';
  else if (remainPct < 0.10) level = 'warn';
  r.dock.classList.toggle('warn', level === 'warn');
  r.dock.classList.toggle('danger', level === 'danger');
  r.arc.style.strokeDashoffset = CTX_RING_LEN * (1 - pct / 100);
  r.pct.textContent = Math.round(pct) + '%';
  r.pct.setAttribute('aria-label', '上下文占用 ' + pct + '%，点击查看明细');
  placeCtxRing();
  remindContext(ctx, remainPct);
}
function remindContext(ctx, remainPct) {
  const sid = state.sessions.current;
  if (ctxRemind.session !== sid) { ctxRemind.session = sid; ctxRemind.fired = {}; }
  if (remainPct >= 0.10) { ctxRemind.fired = {}; return; }   // 回落后重置，允许再次提醒
  if (remainPct < 0.05) {
    if (!ctxRemind.fired['5']) {
      ctxRemind.fired['5'] = true; ctxRemind.fired['10'] = true;
      toast('上下文剩余不足 5%，超出上限时会临时省略较早消息');
    }
  } else if (!ctxRemind.fired['10']) {
    ctxRemind.fired['10'] = true;
    toast('上下文剩余不足 10%，可点回复末尾的圆环压缩历史，或稍后新建会话');
  }
}
async function compressContextManually() {
  // 只拦「本轮真的还在产流」：本地流最近 15 秒还有事件（后端每 5 秒一个 tick）。
  // 不用 state.streaming —— 断线 / 刷新后它可能一直是 true，导致中断的轮次永远压不了。
  const _st = (state.streams || {})[String(state.sessions.current || '')];
  if (_st && Date.now() - (_st.lastEvent || 0) < 15000) { toast('正在生成回复，请稍后再试'); return; }
  if (!(await appConfirm('把较早的对话历史压缩成摘要？\n摘要会替换那部分原文（本地原文仍保留，可在「明细 / 恢复」里撤销）。', { okText: '压缩' }))) return;
  const btn = $('#btn-ctx-ring');
  if (btn) { btn.disabled = true; btn.classList.add('busy'); }
  compressPending();
  try {
    const r = await api('/api/context/compress', { session_id: state.sessions.current });
    if (r && r.sessions) applySessionsPayload(r.sessions);
    renderSessions();
    if (r && r.context) renderContextBar(r.context);   // 成功时自动把 pending 升级成分隔线
    if (!r || !r.ok) {
      compressPendingClear();
      toast((r && r.message) || '未能压缩', 'error');
    } else if (!(r.context && Array.isArray(r.context.compress_marks))) {
      compressPendingClear();                          // 旧后端没有标记字段：别留下假进行中
    }
    if ($('#ctx-modal') && !$('#ctx-modal').classList.contains('hidden')) openCtxDetail();
  } catch (e) {
    compressPendingClear();
    toastErr('压缩', e);
  } finally {
    if (btn) { btn.disabled = false; btn.classList.remove('busy'); }
  }
}
/* ---------------- 上下文详情（占用明细 / 摘要 / 恢复） ---------------- */
async function openCtxDetail() {
  try {
    const r = await api('/api/context/summary', { session_id: state.sessions.current });
    if (r && r.context) renderContextBar(r.context);
    ctxRenderDetail(r);
    showWithAnim($('#ctx-modal'));
  } catch (e) {
    toastErr('读取压缩详情', e);
  }
}
function closeCtxDetail() {
  hideWithAnim($('#ctx-modal'));
}
function ctxRenderDetail(r) {
  if (!r || !r.ok) { toast((r && r.message) || '读取压缩详情失败', 'error'); return; }
  const c = r.context || {};
  $('#ctx-detail-total').textContent = '已用 ' + fmtNum(c.used) + ' / ' + fmtNum(c.limit) + ' · 剩余 ' +
    fmtNum(c.remain) + '（' + (c.pct || 0) + '%）';
  const parts = c.parts || {};
  const rows = [['系统提示', parts.system], ['历史摘要', parts.summary], ['对话正文', parts.dialog], ['附件正文', parts.attachment],
    ['图片', parts.image], ];
  const total = Math.max(1, c.used || 0);
  $('#ctx-parts').innerHTML = rows.map(([name, v]) => {
    const n = Number(v || 0);
    const w = Math.min(100, Math.round(n * 100 / total));
    return '<div class="ctx-part"><span class="ctx-part-name">' + name + '</span>' +
      '<span class="ctx-part-bar"><i style="width:' + w + '%"></i></span>' +
      '<span class="ctx-part-val">' + fmtNum(n) + '</span></div>';
  }).join('');
  const meta = [];
  if (r.compressed) {
    meta.push('已压缩 ' + r.compressed + ' 条（剩余 ' + r.remaining + ' / ' + r.total + ' 条原文）');
    if (r.at) meta.push(new Date(r.at * 1000).toLocaleString());
    meta.push('摘要 ' + fmtNum(r.chars) + ' 字');
  } else {
    meta.push('尚未压缩');
  }
  if (r.busy) meta.push('后台压缩中…');
  $('#ctx-detail-meta').textContent = meta.join(' · ');
  const box = $('#ctx-summary-text');
  if (r.summary) {
    box.textContent = r.summary;
    box.classList.remove('hidden');
  } else {
    box.textContent = '';
    box.classList.add('hidden');
  }
  $('#ctx-detail-restore').disabled = !r.compressed;
  ctxRenderInput(r.input);
}
/* token 明细：整回合累计 vs 逐轮调用（输入 / 输出 / 推理都在这看）。和「占用明细」同一个入口，不同页签。 */
/* 输入构成的分类与展示顺序（后端 context.input_breakdown 的 key） */
const CTX_IN_ORDER = ['rules', 'memory', 'other_sys', 'summary', 'user', 'reply', 'tool_result', 'tools_doc', 'schema'];
const CTX_IN_LABELS = {
  rules: '规则/画像', memory: '记忆/任务', other_sys: '其他系统', summary: '摘要', user: '用户消息', reply: '回复历史', tool_result: '工具结果',
  tools_doc: '工具说明', schema: '工具定义'
};
function ctxInParts(r) {
  const p = r && r.in_parts;
  if (!p || typeof p !== 'object') return null;
  let total = 0;
  // 用全部 key 求和（不只已知分类）：后端以后加分类时，百分比也不会算错
  Object.keys(p).forEach((k) => { total += Number(p[k] || 0); });
  if (!(total > 0)) return null;
  return { p: p, total: total };
}
function ctxInBar(p, total, small) {
  const segs = CTX_IN_ORDER.filter((k) => Number(p[k] || 0) > 0).map((k) => {
    const pct = Number(p[k]) * 100 / total;
    return '<span class="ctx-in-seg ctx-in-' + k + '" style="width:'
      + pct.toFixed(2) + '%"></span>';
  }).join('');
  return '<span class="ctx-in-bar' + (small ? ' small' : '') + '">' + segs + '</span>';
}
function ctxInputMix(r) {
  const it = ctxInParts(r);
  if (!it) return '';
  const chips = CTX_IN_ORDER.filter((k) => Number(it.p[k] || 0) > 0).map((k) => {
    const v = Number(it.p[k]);
    const pct = v * 100 / it.total;
    return '<span class="ctx-in-chip"><i class="ctx-in-dot ctx-in-' + k + '"></i>'
      + CTX_IN_LABELS[k] + ' <b>' + fmtNum(v) + '</b>（' + pct.toFixed(1) + '%）</span>';
  }).join('');
  return '<p class="ctx-in-title">第 ' + (r.n || '?') + ' 次调用的输入构成（按 token 估算拆分）</p>'
    + ctxInBar(it.p, it.total, false)
    + '<div class="ctx-in-legend">' + chips + '</div>';
}
function ctxRenderInput(inp) {
  const totalEl = $('#ctx-input-total');
  const metaEl = $('#ctx-input-meta');
  const tableEl = $('#ctx-input-table');
  const mixEl = $('#ctx-input-mix');
  if (!totalEl || !metaEl || !tableEl) return;
  if (!inp || !inp.usage) {
    totalEl.textContent = '还没有带 token 用量的回复';
    metaEl.textContent = '';
    tableEl.innerHTML = '';
    if (mixEl) { mixEl.innerHTML = ''; mixEl.classList.add('hidden'); }
    return;
  }
  const u = inp.usage || {};
  const prompt = Number(u.prompt || 0);
  const cached = Number(u.cached || 0);
  const uncached = Math.max(0, prompt - cached);
  const pct = prompt > 0 ? (cached * 100 / prompt) : 0;
  const rd = inp.rounds_detail || [];
  totalEl.textContent = '总输入 ' + fmtNum(prompt)
    + (rd.length ? '（' + rd.length + ' 次调用相加）' : '')
    + ' · 缓存 ' + fmtNum(cached) + '（' + pct.toFixed(1) + '%）'
    + ' · 未命中 ' + fmtNum(uncached)
    + ' · 总输出 ' + fmtNum(u.completion)
    + ' · 合计 ' + fmtNum(u.total);
  const meta = [];
  if (inp.at) meta.push('回合 ' + clockText(inp.at));
  if (inp.rounds) meta.push('工具轮 ' + inp.rounds);
  if (rd.length) meta.push('模型调用 ' + rd.length + ' 次');
  if (inp.total_ms) meta.push('耗时 ' + (inp.total_ms / 1000).toFixed(1) + ' 秒');
  const lastPrompt = Number(u.last_prompt || (rd.length ? rd[rd.length - 1].prompt : 0) || 0);
  if (lastPrompt) meta.push('末轮输入 ' + fmtNum(lastPrompt));
  // 派生量放在这里：用量行保持短，口径细节在明细里看
  if (rd.length > 1) meta.push('平均每轮输入 ' + fmtNum(Math.round(prompt / rd.length)));
  if (Number(u.reasoning || 0) > 0) meta.push('推理输出 ' + fmtNum(u.reasoning));
  if (inp.source === 'usage_log') meta.push('逐轮明细来自 token_usage.jsonl（旧消息）');
  metaEl.textContent = meta.join(' · ');
  if (!rd.length) {
    tableEl.innerHTML = '<p class="hint">这一轮没有保存逐轮明细（旧数据或未启用）。</p>';
    if (mixEl) { mixEl.innerHTML = ''; mixEl.classList.add('hidden'); }
    return;
  }
  // 构成面板取最近一次「有构成数据」的调用：旧回合没记 in_parts 就自动跳过
  const lastMix = rd.slice().reverse().find((r) => ctxInParts(r));
  if (mixEl) {
    mixEl.innerHTML = lastMix ? ctxInputMix(lastMix)
      : '<p class="hint">这一轮的明细没有保存输入构成（旧数据）；下一次生成后即可看到分类。</p>';
    mixEl.classList.remove('hidden');
  }
  const rows = rd.map((r, i) => {
    const last = i === rd.length - 1;
    const state = escapeHtml(r.state || r.finish || '');
    const ttft = (r.ttft_ms === null || r.ttft_ms === undefined)
      ? '' : (r.ttft_ms + ' ms');
    const it = ctxInParts(r);
    let mixCell = '<span class="hint">—</span>';
    if (it) {
      const tip = CTX_IN_ORDER.filter((k) => Number(it.p[k] || 0) > 0)
        .map((k) => CTX_IN_LABELS[k] + ' ' + fmtNum(it.p[k])).join(' · ');
      mixCell = '<span title="' + escapeHtml(tip) + '">'
        + ctxInBar(it.p, it.total, true) + '</span>';
    }
    return '<tr' + (last ? ' class="ctx-last"' : '') + '><td>' + (i + 1)
      + '</td><td>' + (r.n || '') + '</td><td>' + fmtNum(r.prompt)
      + '</td><td>' + fmtNum(r.completion) + '</td><td>' + state
      + '</td><td>' + ttft + '</td><td class="ctx-in-cell">' + mixCell
      + '</td></tr>';
  }).join('');
  tableEl.innerHTML = '<table><thead><tr><th>#</th><th>轮次</th><th>输入</th><th>输出</th><th>状态</th><th>首包</th><th>构成</th></tr></thead><tbody>'
    + rows + '</tbody></table>';
}
async function ctxRestore() {
  if (!(await appConfirm('恢复原文？摘要会被清空，较早的对话重新计入上下文，可能立刻再次触发压缩。', { okText: '恢复' }))) return;
  try {
    const r = await api('/api/context/restore', { session_id: state.sessions.current });
    if (r && r.sessions) applySessionsPayload(r.sessions);
    renderSessions();
    compressClearAll();
    renderMessages();
    if (r && r.context) renderContextBar(r.context);
    toast((r && r.message) || '已恢复原文');
    await openCtxDetail();
  } catch (e) {
    toastErr('恢复', e);
  }
}
let _selectSeq = 0;   // 连点会话时只认最后一次响应，避免旧响应把界面刷回去
/* 每个会话各自保留「还没发出去的东西」：文字、图片、文档、引用、长文本、# 引用。
   以前这些全是全局的：在 A 会话贴的图切到 B 会话还在，一发送就发错了会话。 */
function saveComposerDraft(sid) {
  if (!sid) return;
  const input = $('#input');
  const d = {
    text: input ? input.value : '', images: (state.pendingImages || []).slice(), image: state.pendingImage || null,
    docs: (state.pendingDocs || []).slice(), pastes: (state.pendingPastes || []).slice(),
    quotes: (state.pendingQuotes || []).slice(), refs: (state.pendingRefs || []).slice(),
  };
  if (!state.composerDrafts) state.composerDrafts = {};
  const empty = !d.text && !d.images.length && !d.docs.length && !d.pastes.length && !d.quotes.length && !d.refs.length;
  if (empty) delete state.composerDrafts[sid];
  else state.composerDrafts[sid] = d;
}
function loadComposerDraft(sid) {
  const d = (state.composerDrafts && state.composerDrafts[sid]) || null;
  const input = $('#input');
  state.pendingImages = d ? d.images.slice() : [];
  state.pendingImage = d ? (d.image || d.images[0] || null) : null;
  state.pendingDocs = d ? d.docs.slice() : [];
  state.pendingPastes = d ? d.pastes.slice() : [];
  state.pendingQuotes = d ? d.quotes.slice() : [];
  state.pendingRefs = d ? d.refs.slice() : [];
  if (input) {
    input.value = d ? d.text : '';
    if (typeof autoGrow === 'function') {
      try { autoGrow(); } catch (e) { /* 输入框还没初始化完 */ }
    }
  }
  if (typeof renderAttach === 'function') renderAttach();
  if (typeof renderQuoteBar === 'function') renderQuoteBar();
  if (typeof renderRefBar === 'function') renderRefBar();
}
/* 切完会话把焦点放回输入框（仅桌面）：以前点完会话想直接打字，还得再点一次输入框。 */
function expandComposerIfCollapsed() {
  const c = document.querySelector('.composer');
  if (!c || !c.classList.contains('collapsed')) return;
  const h = $('#composer-handle');
  if (h) h.click();
}
function focusComposerAfterSwitch() {
  if (window.matchMedia && !window.matchMedia('(hover: hover)').matches) return;
  const modal = $('#modal');
  if (modal && !modal.classList.contains('hidden')) return;
  expandComposerIfCollapsed();
  const input = $('#input');
  if (input) input.focus();
}
/* 会话 / 历史加载反馈：延迟 120ms 才显示，避免本地秒开时闪一下进度条。 */
let _chatProgressTimer = 0;
function chatProgress(on) {
  clearTimeout(_chatProgressTimer);
  const el = $('#chat-progress');
  if (!el) return;
  if (!on) { el.classList.add('hidden'); return; }
  _chatProgressTimer = setTimeout(() => el.classList.remove('hidden'), 120);
}
let _chatHintTimer = 0;
function chatLoadHint(text) {
  const col = document.querySelector('.chat-col');
  if (!col || !text) return;
  let el = document.getElementById('chat-load-chip');
  if (!el) {
    el = document.createElement('div');
    el.id = 'chat-load-chip';
    el.className = 'chat-load-chip';
    el.setAttribute('role', 'status');
    col.appendChild(el);
  }
  el.textContent = text;
  clearTimeout(_chatHintTimer);
  requestAnimationFrame(() => el.classList.add('show'));
  _chatHintTimer = setTimeout(() => el.classList.remove('show'), 1600);
}
async function selectSession(id) {
  // 切会话时收起搜索结果侧栏：里面的结果是上一个会话的
  if (typeof closeSearchPanel === 'function') closeSearchPanel();
  // 点会话就是「要回到对话」：插件页是整屏页面，不退出的话会看不到切换结果
  if (state.uiMode === 'plugins' && typeof setUiMode === 'function') setUiMode('solo');
  // 换会话时取消「修改历史消息」状态，避免下次回来误把它当成正在编辑
  if (typeof cancelEditTarget === 'function') cancelEditTarget(false);
  const prev = state.sessions.current;
  if (prev && prev !== id) {
    if (prev === DRAFT_SID) {
      if (state.composerDrafts) delete state.composerDrafts[DRAFT_SID];   // 草案没发出去：直接丢
    } else {
      rememberChatScroll(true);           // 切走前记住上一个会话读到哪（含消息锚点）
      saveComposerDraft(prev);            // 切走前收好没发出去的内容
    }
  }
  cacheLooseMessages();                   // 切走前把已加载的消息留在内存里，切回来能秒出
  const seq = ++_selectSeq;
  state.sessions.current = id;
  loadComposerDraft(id);                  // 换成本会话自己的草稿
  // 切会话也换了一份提问列表 / 输入历史：轨道高亮、面板缓存、↑↓ 浏览位置都要归位，
  // 否则会把上一个会话的高亮或历史位置带过来（看起来就是「跳转后状态没更新」）。
  if (typeof tdSessionChanged === 'function') tdSessionChanged();
  if (typeof cmpHistoryReset === 'function') cmpHistoryReset();
  _lastCtx = null;                       // 换会话先清掉旧预算，等新的 context 到了再显示
  if (typeof updateCtxMeter === 'function') updateCtxMeter();
  delete state.unread[id];
  renderSessions();                       // 先高亮，给出即时反馈（不等网络往返）
  if (typeof renderSendQueue === 'function') renderSendQueue();   // 队列按会话切换显示
  // 回访过的会话：先用缓存渲染，网络返回后再校准，避免每次都干等请求
  const cached = state.msgCache && state.msgCache[id];
  const target = (state.sessions.sessions || []).find((x) => x.id === id);
  const hadCache = !!(cached && target && Array.isArray(cached.messages));
  if (!hadCache) chatProgress(true);
  const cacheStart = hadCache ? (Number(cached.msg_loaded_start) || 0) : -1;
  const cacheTotal = hadCache ? cached.messages.length : -1;
  if (cached && target && Array.isArray(cached.messages)) {
    target.messages = cached.messages;
    target.msg_loaded_start = Number(cached.msg_loaded_start) || 0;
    target.msg_total = Number(cached.msg_total) || cached.messages.length;
    renderMessages();
    if (typeof refreshStreamingUI === 'function') refreshStreamingUI();
    if (typeof renderPendingCards === 'function') renderPendingCards();
    restoreChatScroll(id);              // 缓存快照：先回到上次读到的地方
    focusComposerAfterSwitch();
  }
  try {
    // 服务端返回的是精简数据：新选中的会话只带最近 80 条（msg_total / msg_start）
    const r = await api('/api/session/select', { id });
    if (seq !== _selectSeq) return;       // 更晚的一次点击已经接管
    if (r && r.sessions) applySessionsPayload(r.sessions, { keepCurrent: false });
    renderSessions();
    // 缓存那份窗口没变就不再整段重建（以前有缓存也照样再渲染一次，白花 200ms+）
    const now2 = (state.sessions.sessions || []).find((x) => x.id === id);
    const sameWindow = hadCache && now2 && Array.isArray(now2.messages)
      && (Number(now2.msg_loaded_start) || 0) === cacheStart && now2.messages.length === cacheTotal;
    if (!sameWindow) renderMessages();
    // 这个会话可能还在后台生成：把它的 live DOM 重新挂到末尾
    if (typeof attachStreamHost === 'function') attachStreamHost(id);
    if (typeof refreshStreamingUI === 'function') refreshStreamingUI();
    if (typeof renderPendingCards === 'function') renderPendingCards();
    restoreChatScroll(id);              // 网络数据落屏后按记录的阅读位置还原
    focusComposerAfterSwitch();
    resetIdeForSession();
    if (r) renderContextBar(r.context);
    chatProgress(false);
  } catch (e) {
    if (seq !== _selectSeq) return;       // 已被后续点击取代：不要还原成旧会话
    chatProgress(false);
    state.sessions.current = prev;        // 失败 → 还原高亮，别让界面和实际内容对不上
    loadComposerDraft(prev);              // 草稿也跟着回到原会话，否则会把 B 的内容留在 A
    renderSessions();
    if (typeof renderSendQueue === 'function') renderSendQueue();
    toastErr('切换会话', e);
  }
}
async function deleteSession(id) {
  const s = state.sessions.sessions.find((x) => x.id === id);
  const label = (s && s.title) || '这个会话';
  if (state.streams && state.streams[id]) {
    // 生成中的会话不能删：后端收尾时会把这条会话重新写回文件（表现为删了又出现）
    toast('这个会话正在生成，先点「停止」再删除');
    return;
  }
  if (!(await appConfirm('删除会话「' + label + '」？\n会话会移入回收站，保留期内可在「回收站」中恢复。', { danger: true, okText: '删除' }))) return;
  try {
    const body = { id };
    if (id === state.sessions.current) body.confirm_current = 'yes';
    const r = await api('/api/session/delete', body);
    applySessionsPayload(r.sessions, { keepCurrent: false });
    if (typeof dropQueuedForSession === 'function') dropQueuedForSession(id);
    renderSessions();
    renderMessages();
    if (typeof renderSendQueue === 'function') renderSendQueue();
    refreshSessionTrash();
    resetIdeForSession();
    if (r) renderContextBar(r.context);
    toast('已移入回收站：' + label);
  } catch (e) { toastErr('删除', e); }
}
/* ---------------- 会话回收站（最近删除） ---------------- */
async function refreshSessionTrash() {
  const box = $('#session-trash');
  const list = $('#session-trash-list');
  const count = $('#session-trash-count');
  if (!box || !list) return;
  let r = null;
  try { r = await api('/api/session/trash/list', {}); } catch (e) { return; }
  const items = (r && r.ok && Array.isArray(r.items)) ? r.items : [];
  box.classList.toggle('hidden', !items.length);
  if (count) count.textContent = items.length ? '（' + items.length + '）' : '';
  if (!items.length) { list.textContent = ''; return; }
  list.textContent = '';
  items.forEach((it) => {
    const row = document.createElement('div');
    row.className = 'session-trash-row';
    const t = document.createElement('span');
    t.className = 't';
    t.textContent = it.title || it.sid || '未命名会话';
    t.title = it.title || it.sid || '';
    const w = document.createElement('span');
    w.className = 'w';
    const ts = Number(it.deleted_at) * 1000;
    w.textContent = ts ? new Date(ts).toLocaleDateString() : '';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = '恢复';
    btn.onclick = () => restoreTrashedSession(it.slot);
    row.appendChild(t); row.appendChild(w); row.appendChild(btn);
    list.appendChild(row);
  });
  const acts = document.createElement('div');
  acts.className = 'session-trash-acts';
  const empty = document.createElement('button');
  empty.type = 'button';
  empty.textContent = '清空回收站';
  empty.onclick = emptySessionTrash;
  acts.appendChild(empty);
  list.appendChild(acts);
}
async function restoreTrashedSession(slot) {
  try {
    const r = await api('/api/session/trash/restore', { slot: slot });
    if (!r || !r.ok) throw new Error((r && r.error) || '恢复失败');
    applySessionsPayload(r.sessions, { keepCurrent: false });
    renderSessions();
    renderMessages();
    if (r.context && typeof renderContextBar === 'function') renderContextBar(r.context);
    refreshSessionTrash();
    toast('已恢复会话', 'success');
  } catch (e) { toastErr('恢复会话', e); }
}
async function emptySessionTrash() {
  if (!(await appConfirm('清空回收站后将无法恢复这些会话，继续？', { danger: true, okText: '清空' }))) return;
  try {
    const r = await api('/api/session/trash/purge', { confirm: 'purge', days: 0 });
    if (!r || !r.ok) throw new Error((r && r.error) || '清空失败');
    refreshSessionTrash();
    toast('回收站已清空', 'ok');
  } catch (e) { toastErr('清空回收站', e); }
}
/* 带摘要续（对齐 Trae 的 new_context）：把当前会话压成交接摘要，开一个新会话继续。 */
async function handoffSession() {
  const sid = state.sessions.current;
  if (!sid || sid === DRAFT_SID) { toast('当前还没有可交接的会话'); return; }
  if (typeof isStreaming === 'function' && isStreaming(sid)) {
    toast('会话正在生成，先点「停止」再交接');
    return;
  }
  if (!(await appConfirm('把当前会话整理成交接摘要，并在新会话里继续？\n'
    + '摘要包含：目标、计划进度、最近请求与结论；不会复制历史消息。'))) return;
  try {
    const r = await api('/api/session/handoff', { session_id: sid });
    if (!r || !r.ok) { toast((r && r.error) || '交接失败', 'error'); return; }
    applySessionsPayload(r.sessions, { keepCurrent: false });
    if (typeof refreshStreamingUI === 'function') refreshStreamingUI();
    renderSessions();
    renderMessages();
    if (r && typeof renderContextBar === 'function') renderContextBar(r.context);
    toast('已在新会话里继续（交接摘要放在第一条消息）', 'success');
  } catch (e) { toastErr('交接失败', e); }
}
/* 清空当前会话的对话内容（保留会话条目本身）：
   `/clear` 的唯一入口，必须先经过危险确认框；生成中禁止执行。 */
async function clearCurrentConversation() {
  const sid = String((state.sessions && state.sessions.current) || '');
  const s = curSession();
  if (!sid || sid === DRAFT_SID || !s) { toast('当前没有可清空的对话'); return; }
  const streaming = typeof isStreaming === 'function'
    ? isStreaming(sid)
    : !!(state.streams && state.streams[sid]);
  if (streaming) { toast('当前会话正在生成回复，请先停止再清空'); return; }
  const count = Array.isArray(s.messages) ? s.messages.length : 0;
  if (!count) { toast('当前会话没有对话可清空'); return; }
  const title = String(s.title || '新对话');
  const ok = await appConfirm(
    '清空当前会话「' + title + '」的全部对话？\n'
    + '将删除 ' + count + ' 条消息，以及会话摘要、计划、问答标记和已上传文件；此操作不可恢复。\n'
    + '会话条目本身会保留在侧栏。',
    { danger: true, okText: '清空对话' }
  );
  if (!ok) return;
  try {
    const r = await api('/api/session/clear', { id: sid });
    if (!r || !r.sessions) throw new Error((r && r.error) || '清空失败');
    applySessionsPayload(r.sessions, { keepCurrent: true });
    if (typeof dropQueuedForSession === 'function') dropQueuedForSession(sid);
    renderSessions();
    renderMessages();
    if (typeof renderSendQueue === 'function') renderSendQueue();
    if (typeof resetIdeForSession === 'function') resetIdeForSession();
    if (r && typeof renderContextBar === 'function') renderContextBar(r.context || null);
    if (typeof refreshStreamingUI === 'function') refreshStreamingUI();
    toast('已清空当前会话对话', 'success');
  } catch (e) { toastErr('清空对话', e); }
}
async function newSession() {
  // 从插件页新建对话 → 回到 Solo（否则新会话建好了却还停在插件页）
  if (state.uiMode === 'plugins' && typeof setUiMode === 'function') await setUiMode('solo');
  // 先进本地「草案」，不发请求、不写侧栏；发第一条消息时才落库
  if (state.sessions.current === DRAFT_SID) {      // 已经在草案里：复用，不重复建
    renderSessions();
    renderMessages();
    const cur = $('#input');
    if (cur) cur.focus();
    return;
  }
  const prev = state.sessions.current;
  if (prev) {
    try { rememberChatScroll(true); } catch (e) { /* 还没初始化 */ }
    if (prev !== DRAFT_SID) saveComposerDraft(prev);
  }
  state.sessions.current = DRAFT_SID;
  loadComposerDraft(DRAFT_SID);
  if (typeof cmpHistoryReset === 'function') cmpHistoryReset();
  _lastCtx = null;
  if (typeof updateCtxMeter === 'function') updateCtxMeter();
  renderSessions();                                 // 草案不占侧栏条目
  renderMessages();                                 // curSession() 为空 → 首屏
  // 别的会话还在后台生成时，state.streaming 会残留为 true：按新会话重算一次，
  // 否则在草案里发消息会被误判成「排队」。
  if (typeof refreshStreamingUI === 'function') refreshStreamingUI();
  if (typeof renderSendQueue === 'function') renderSendQueue();
  resetIdeForSession();
  const inp = $('#input');
  if (inp) {
    try { inp.focus({ preventScroll: true }); } catch (e) { inp.focus(); }
  }
}
function isDraftSession() {
  return state.sessions.current === DRAFT_SID;
}
/* 草案 → 真实会话：只在第一次发送时调用。失败返回空串，调用方放弃本次发送。 */
async function materializeDraft() {
  if (!isDraftSession()) return state.sessions.current;
  const da = state.draftAgent || { enabled: false, sandbox: '' };
  try {
    const r = await api('/api/session/new', {
      agent_enabled: !!da.enabled, sandbox: da.sandbox || '',
    });
    applySessionsPayload(r.sessions, { keepCurrent: false });
    // 新会话不是生成中的会话：重算发送 / 停止按钮状态（否则会沿用别的会话的「排队」）
    if (typeof refreshStreamingUI === 'function') refreshStreamingUI();
    // 草案里的 Agent 设置已落到新会话；下一个草案回到默认（关）
    state.draftAgent = { enabled: false, sandbox: '' };
    if (typeof syncAgentUI === 'function') syncAgentUI();
    const id = (r && r.sessions && r.sessions.current) || state.sessions.current;
    // 草案里没发出去的内容跟着搬过去
    if (state.composerDrafts && state.composerDrafts[DRAFT_SID]) {
      state.composerDrafts[id] = state.composerDrafts[DRAFT_SID];
      delete state.composerDrafts[DRAFT_SID];
    }
    renderSessions();
    return id;
  } catch (e) {
    toastErr('新建会话', e);
    return '';
  }
}
async function renameSession(id) {
  const s = state.sessions.sessions.find((x) => x.id === id);
  // Electron 不支持 window.prompt，统一走应用内输入框
  const name = await appPrompt('重命名会话', (s && s.title) || '');
  if (!name || !name.trim()) return;
  try {
    const r = await api('/api/session/rename', { id, title: name.trim() });
    if (!r || !r.ok) throw new Error((r && r.error) || '重命名失败');
    applySessionsPayload(r.sessions);
    renderSessions();
  } catch (e) { toastErr('重命名', e); }
}
async function toggleSessionPin(id) {
  const s = state.sessions.sessions.find((x) => x.id === id);
  if (!s) return;
  const next = !s.pinned;
  try {
    const r = await api('/api/session/pin', { id, pinned: next });
    if (!r || !r.ok) throw new Error((r && r.error) || '置顶失败');
    applySessionsPayload(r.sessions);
    renderSessions();
    toast(next ? '已置顶' : '已取消置顶');
  } catch (e) { toastErr('置顶', e); }
}
/* ============================================================
   消息渲染
   ============================================================ */
function hideEmpty() {
  const e = $('#empty');
  if (e) e.remove();
}
// 「回到底部」按钮与 Toast 的定位：按输入区实际高度动态设置 bottom，
// 避免输入区变高（进度条/附件条/提示换行）时压到输入框上。
// 大厅 / 工作台把 .composer 整块 display:none（高度 0），Toast 自动回到默认位置。
function positionToBottomBtn() {
  const composer = document.querySelector('.composer');
  const h = composer ? composer.getBoundingClientRect().height : 0;
  document.documentElement.style.setProperty('--toast-bottom', (h > 0 ? h + 12 : 40) + 'px');
  // 提问标记等悬浮件跟着输入区高度走；收起态至少留 80px，避免压到折叠按钮。
  const col = document.querySelector('.chat-col');
  if (col) col.style.setProperty('--composer-h', Math.max(h, 80) + 'px');
  const btn = $('#btn-bottom');
  if (!btn) return;
  btn.style.bottom = (h + 10) + 'px';
}
function openTrajectoryAtMessage(index) {
  const cs = curSession();
  const msgs = (cs && cs.messages) || [];
  let turn = 0;
  for (let i = Math.min(Number(index) || 0, msgs.length - 1); i >= 0; i -= 1) {
    const m = msgs[i];
    if (m && m.role === 'user' && m.traj_turn) {
      turn = Number(m.traj_turn) || 0;
      break;
    }
  }
  if (typeof window.openTrajectory !== 'function') return;
  window.openTrajectory(turn ? { turn: turn } : undefined);
}
function buildActions(row, getText, index, role) {
  const bar = document.createElement('div');
  bar.className = 'msg-actions';
  // 按钮组单独一层：只有它在悬停时淡入，圆环（上下文占用）保持常显、靠右
  const list = document.createElement('div');
  list.className = 'msg-act-list';
  // 图标按钮：文字放到 data-tip，悬停由 CSS 气泡显示（无原生 title 的延迟）
  const mk = (ico, label, fn) => {
    const b = document.createElement('button');
    b.className = 'msg-act tip';
    b.dataset.tip = label;
    b.setAttribute('aria-label', label);
    b.innerHTML = icon(ico);
    b.onclick = fn;
    list.appendChild(b);
    return b;
  };
  // 复制成功就在按钮上给一下 ✓ 反馈：底部 toast 离光标太远
  const flashCopied = (btn) => {
    if (!btn) return;
    const keep = btn.innerHTML;
    const tip = btn.dataset.tip || '复制';
    btn.classList.add('copied');
    btn.dataset.tip = '已复制';
    btn.setAttribute('aria-label', '已复制');
    btn.innerHTML = '<span class="msg-act-check" aria-hidden="true">✓</span>';
    clearTimeout(btn._copyTimer);
    btn._copyTimer = setTimeout(() => {
      btn.classList.remove('copied');
      btn.dataset.tip = tip;
      btn.setAttribute('aria-label', tip);
      btn.innerHTML = keep;
    }, 1200);
  };
  mk('copy', '复制', (e) => {
    const btn = e && e.currentTarget;
    copyText(getText()).then((ok) => {
      if (ok) flashCopied(btn);
      else toast('复制失败，请手动选择文本', 'error');
    });
  });
  // 显式捕获：把这条消息（或是选中的一段）记进笔记；不复制会话，也不改会话
  mk('note', '整段记入笔记', (e) => {
    if (typeof window.notesCapture !== 'function') return toast('笔记面板未加载，请刷新页面', 'error');
    const cs = curSession();
    // 学习笔记通常是问答对：AI 回复默认带上紧邻的上一条提问（捕获弹层可取消）
    let question = '';
    if (role === 'ai' && cs && typeof index === 'number') {
      const prev = (cs.messages || [])[index - 1];
      if (prev && prev.role === 'user') question = String(prev.content || '').trim().slice(0, 4000);
    }
    window.notesCapture(getText(), {
      session_id: cs && cs.id, session_title: cs && cs.title, msg_index: index, role: role, whole: true, question: question,
      rect: e && e.currentTarget ? e.currentTarget.getBoundingClientRect() : row.getBoundingClientRect(),
    });
  });
  if (role === 'user') {
    mk('history', '撤回（含文件改动）', () => withdrawUserMessage(index));
    mk('pencil', '修改', () => editUserMessage(index));
    // 提问标记：命名后出现在 Solo 右侧悬浮按钮，便于反复回看关键提问
    const pin = mk('pin', '标记提问', () => qmarkEdit(index));
    pin.dataset.qmark = '1';
    if (typeof qmarkOf === 'function' && qmarkOf(index)) pin.classList.add('act-on');
    mk('trash', '删除', () => deleteMessage(index)).classList.add('act-danger');
  } else {
    row._selBtn = mk('select', '选择文本', () => toggleRawView(row));
    // mousedown 阻止默认：点按钮会先清空选区，那样就拿不到用户划选的文字了
    mk('chat', '添加到对话', () => addSelectionToChat(row)).addEventListener('mousedown', (e) => e.preventDefault());
    if (typeof index === 'number') mk('history', '查看轨迹', () => openTrajectoryAtMessage(index));
    if (typeof index === 'number') mk('branch', '创建分支', () => forkFromMessage(index));
    if (typeof index === 'number') mk('refresh', '重新发言', () => regenerateReply(index));
    if (typeof index === 'number') mk('external', '分享', () => shareMessage(index));
    // 「继续输出」：仅当该条是最后一条、被中断过时提供
    const cs = curSession();
    const cms = (cs && typeof index === 'number') ? (cs.messages || [])[index] : null;
    const isLastMsg = cs && typeof index === 'number' && index === (cs.messages || []).length - 1;
    const _remoteRunning = !!(cs && state.streamingSids && state.streamingSids[String(cs.id)]);
    // 刷新 / 重开窗口时，最后一条可能只是「任务仍在运行」的进度快照。
    // 这时给一个「回到流式输出」按钮：把 attach 流接回来，实时重建输出。
    if (isLastMsg && cms && cms._progress && _remoteRunning) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'msg-run-chip msg-run-resume';
      chip.textContent = '回到流式输出';
      chip.title = '任务仍在后台运行：点击把实时输出接回这个会话';
      chip.onclick = () => resumeLiveOutput(cs.id);
      bar.appendChild(chip);
    }
    // 步骤时间线：步级撤销 / 重做（整轮回滚之外更细的一层）
    if (isLastMsg) mk('list', '步骤', () => openStepsPanel());
    // 「回滚本轮」：只在该条是本轮最后一条、且本轮确实写过文件时出现
    if (isLastMsg && row._wroteTurn) mk('reset', '回滚本轮改动', () => turnUndo());
    // 有 end_reason 时「继续输出」已经在中断提示条里，操作条不再重复放一个
    if (isLastMsg && cms && cms.interrupted && !cms.end_reason && !_remoteRunning) {
      mk('play', '继续输出', () => continueReply(index));
    }
    mk('trash', '删除', () => deleteMessage(index)).classList.add('act-danger');
  }
  if (role === 'ai') return installFooterActionLayout(row, bar, list);
  bar.appendChild(list);
  // 触屏：默认只露一个「更多」，点开再展开整组操作；桌面由 CSS 隐藏这个入口。
  const more = document.createElement('button');
  more.type = 'button';
  more.className = 'msg-act msg-act-more tip';
  more.dataset.tip = '更多操作';
  more.setAttribute('aria-label', '更多操作');
  more.setAttribute('aria-expanded', 'false');
  more.innerHTML = icon('more');
  more.onclick = (e) => {
    e.stopPropagation();
    const on = !row.classList.contains('act-open');
    closeMsgActionMenus(row);
    row.classList.toggle('act-open', on);
    more.setAttribute('aria-expanded', on ? 'true' : 'false');
  };
  bar.appendChild(more);
  return bar;
}
/* AI 回复的操作条：复制 / 分享常显，其余低频动作收进「更多」菜单。
   仍保留 .msg-actions 容器，上下文圆环 dock 继续按旧逻辑挂在同一行右侧。 */
function installFooterActionLayout(row, bar, list) {
  bar.classList.add('rf-action-bar');
  const prim = document.createElement('div');
  prim.className = 'rf-act-primary';
  const moreWrap = document.createElement('div');
  moreWrap.className = 'rf-more-wrap';
  const moreBtn = document.createElement('button');
  moreBtn.type = 'button';
  moreBtn.className = 'rf-more-btn tip';
  moreBtn.dataset.tip = '更多操作';
  moreBtn.title = '更多操作';
  moreBtn.setAttribute('aria-label', '更多操作');
  moreBtn.setAttribute('aria-haspopup', 'menu');
  moreBtn.setAttribute('aria-expanded', 'false');
  moreBtn.innerHTML = icon('more');
  const menu = document.createElement('div');
  menu.className = 'rf-more-menu hidden';
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', '更多操作');
  let hasMenuItem = false;
  Array.from(list.children).forEach((btn) => {
    if (!btn || !btn.classList || !btn.classList.contains('msg-act')) return;
    const label = String(btn.dataset.tip || btn.getAttribute('aria-label') || '');
    if (label && !btn.title) btn.title = label;
    if (label === '复制') {
      const sp = document.createElement('span');
      sp.className = 'rf-act-label';
      sp.textContent = '复制';
      btn.appendChild(sp);
    } else if (label === '分享') {
      btn.classList.add('rf-icon-only');
    }
    if (label === '复制' || label === '分享') {
      prim.appendChild(btn);
      return;
    }
    const sp = document.createElement('span');
    sp.className = 'rf-menu-label';
    sp.textContent = label || '操作';
    btn.appendChild(sp);
    btn.classList.add('rf-menu-item');
    btn.setAttribute('role', 'menuitem');
    if (btn.classList.contains('act-danger') && hasMenuItem) {
      const sep = document.createElement('div');
      sep.className = 'rf-menu-sep';
      sep.setAttribute('role', 'separator');
      menu.appendChild(sep);
    }
    menu.appendChild(btn);
    hasMenuItem = true;
  });
  moreBtn.onclick = (e) => {
    e.stopPropagation();
    const open = menu.classList.contains('hidden');
    closeMsgActionMenus(row);
    row.classList.toggle('act-open', open);
    if (!open) {
      menu.classList.add('hidden');
      menu.classList.remove('up');
      menu.style.maxHeight = '';
      moreBtn.setAttribute('aria-expanded', 'false');
      return;
    }
    // 文末展开时下方通常没有足够空间：先量可视滚动区，放不下就向上弹，
    // 避免绝对定位把聊天滚动区往下撑出一块空白并导致整条回复上跳。
    menu.classList.remove('up');
    menu.style.maxHeight = '';
    menu.classList.remove('hidden');
    const br = moreBtn.getBoundingClientRect();
    const host = (moreBtn.closest && moreBtn.closest('#chat')) || document.getElementById('chat');
    const hb = host ? host.getBoundingClientRect() : { top: 0, bottom: window.innerHeight };
    const below = hb.bottom - br.bottom;
    const above = br.top - hb.top;
    const up = below < menu.offsetHeight + 8 && above > below;
    menu.classList.toggle('up', up);
    const avail = Math.max(120, Math.floor((up ? above : below) - 8));
    menu.style.maxHeight = Math.min(avail, Math.floor(window.innerHeight * 0.6)) + 'px';
    moreBtn.setAttribute('aria-expanded', 'true');
  };
  menu.addEventListener('click', (e) => {
    if (!e.target || !e.target.closest || !e.target.closest('.msg-act')) return;
    setTimeout(() => closeMsgActionMenus(null), 0);
  });
  moreWrap.appendChild(moreBtn);
  moreWrap.appendChild(menu);
  if (prim.children.length) bar.appendChild(prim);
  if (hasMenuItem) bar.appendChild(moreWrap);
  return bar;
}
/** 关闭已展开的消息操作菜单（用户消息的触屏展开 + AI 收尾区的「更多」）。 */
function closeMsgActionMenus(except) {
  document.querySelectorAll('.msg.act-open').forEach((m) => {
    if (m === except) return;
    m.classList.remove('act-open');
    const b = m.querySelector('.msg-act-more, .rf-more-btn');
    if (b) b.setAttribute('aria-expanded', 'false');
    const menu = m.querySelector('.rf-more-menu');
    if (menu) menu.classList.add('hidden');
  });
}
document.addEventListener('click', (e) => {
  if (e.target && e.target.closest && e.target.closest('.rf-more-btn, .rf-more-menu, .msg-act-more, .msg-act-list')) return;
  closeMsgActionMenus(null);
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeMsgActionMenus(null);
});
/* 写操作步骤：步级撤销 / 重做。数据来自 agent.list_steps（跨进程持久化）。 */
async function openStepsPanel() {
  const sid = state.sessions.current;
  if (!sid) return;
  const old = document.querySelector('.steps-panel');
  if (old) old.remove();
  let steps = [];
  try {
    const res = await fetch('/api/agent/steps', {
      method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ session_id: sid }),
    });
    const data = await res.json();
    steps = (data && data.steps) || [];
  } catch (e) {
    toast('读取步骤失败：' + e.message, 'error');
    return;
  }
  const panel = document.createElement('div');
  panel.className = 'steps-panel';
  const head = document.createElement('div');
  head.className = 'steps-head';
  head.innerHTML = '<span>写操作步骤（' + steps.length + '）</span>';
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'steps-close';
  close.textContent = '×';
  close.onclick = () => panel.remove();
  head.appendChild(close);
  panel.appendChild(head);
  const body = document.createElement('div');
  body.className = 'steps-body';
  if (!steps.length) body.innerHTML = '<div class="steps-empty">本次会话还没有可撤销的写操作。</div>';
  steps.forEach((s, i) => {
    const row = document.createElement('div');
    row.className = 'steps-row' + (s.undone ? ' undone' : '');
    const info = document.createElement('div');
    info.className = 'steps-info';
    const short = (s.files || []).map((p) => String(p).split(/[\\/]/).slice(-2).join('/'));
    info.innerHTML = '<b>' + (i + 1) + '.</b> ' + escapeHtml(s.label || '写操作')
      + '<div class="steps-files">'
      + escapeHtml(short.slice(0, 4).join('、') || '（无文件）')
      + (short.length > 4 ? ' …' : '') + '</div>';
    row.appendChild(info);
    const act = document.createElement('button');
    act.type = 'button';
    act.className = 'steps-act';
    act.textContent = s.undone ? '重做' : '撤销';
    act.onclick = async () => {
      act.disabled = true;
      try {
        const r = await fetch(s.undone ? '/api/agent/redo' : '/api/agent/undo', {
          method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ session_id: sid, token: s.token }),
        });
        const d = await r.json();
        if (!d || !d.ok) toast((d && d.error) || '操作失败', 'error');
        else toast(s.undone ? '已重做' : '已撤销', 'success');
      } catch (e) {
        toast('请求失败：' + e.message, 'error');
      }
      openStepsPanel();
    };
    row.appendChild(act);
    // 「回到这里」：把这一步和它之后的写操作一起撤销（时间线回滚）
    if (!s.undone) {
      const back = document.createElement('button');
      back.type = 'button';
      back.className = 'steps-act';
      back.title = '撤销这一步以及之后的所有写操作';
      back.textContent = '回到这里';
      back.onclick = async () => {
        back.disabled = true;
        // 先列出「这一步及之后」会撤销哪些文件，再让用户确认
        const todo = steps.filter((x) => (x.ts || 0) >= (s.ts || 0) && !x.undone);
        const pv = await fetchRollbackPreview({
          session_id: sid, tokens: todo.map((x) => x.token),
        });
        if (!(await rollbackConfirm({
          title: '确定要回到第 ' + (i + 1) + ' 步吗？', sub: '这一步和之后的 ' + todo.length + ' 次写操作会被撤销。', files: pv ? pv.files : [],
          empty: '这一步之后没有可撤销的文件改动。',
        }))) { back.disabled = false; return; }
        try {
          const r = await fetch('/api/agent/checkpoint', {
            method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ session_id: sid, token: s.token }),
          });
          const d = await r.json();
          if (!d || !d.ok) toast((d && d.error) || '回滚失败', 'error');
          else toast('已回到第 ' + (i + 1) + ' 步（撤销 ' + (d.done || 0) + ' 次写操作）', 'success');
        } catch (e) {
          toast('请求失败：' + e.message, 'error');
        }
        // 磁盘文件已经回滚，编辑器里打开的内容要跟着重读
        if (typeof ideReloadAll === 'function') ideReloadAll();
        openStepsPanel();
      };
      row.appendChild(back);
    }
    body.appendChild(row);
  });
  panel.appendChild(body);
  document.body.appendChild(panel);
}
/* 「添加到对话」：优先取该条消息里划选的文字，没有选区就用整条回复 */
function addSelectionToChat(row) {
  const box = row._content;
  let text = '';
  const sel = window.getSelection();
  if (sel && sel.rangeCount && !sel.isCollapsed && box) {
    const rng = sel.getRangeAt(0);
    // 选区必须落在这一条消息的内容里，避免把别处的选中误引进来
    if (box.contains(rng.commonAncestorContainer)) text = String(sel.toString());
  }
  if (!text.trim()) text = String(row._raw || (box && box.innerText) || '');
  if (!addQuote(text)) { toast('这条回复没有可引用的文字', 'error'); return; }
  toast('已添加到对话');
}
// 记忆写入标记：AI 本轮改了哪些记忆 + 可撤销
function buildMemoryChip(mem, index) {
  const box = document.createElement('div');
  box.className = 'mem-chip' + (mem.undone ? ' undone' : '');
  box._memData = mem || null;
  const problems = mem.problems || [];
  const warnOnly = !mem.applied && problems.length;   // 一条都没生效：只提示，不给撤销
  if (warnOnly) box.classList.add('warn');
  const ico = document.createElement('span');
  ico.className = 'mem-icon';
  ico.innerHTML = warnOnly ? icon('alert') : icon('brain');
  const text = document.createElement('span');
  text.className = 'mem-text';
  if (warnOnly) {
    text.textContent = '记忆未生效：' + problems.join('、');
  } else {
    const scopes = (mem.scopes || []).join('、');
    text.textContent = '已更新记忆：' + (mem.summary || '') + (scopes ? '（' + scopes + '）' : '') +
      (problems.length ? '；未生效：' + problems.join('、') : '');
  }
  box.appendChild(ico);
  box.appendChild(text);
  if (mem.undone) {
    const tag = document.createElement('span');
    tag.className = 'mem-undone';
    tag.textContent = '已撤销';
    box.appendChild(tag);
    return box;
  }
  // 本轮有节点/连线变更 → 直接跳到图谱看新增/修改内容（不要求用户自己找）
  const changed = mem.changed || {};
  const hasChanges = Object.keys(changed).some((k) => {
    const c = changed[k] || {};
    return (c.node_add || []).length || (c.node_update || []).length || (c.edge_add || []).length;
  });
  if (hasChanges && typeof kbOpenChanges === 'function') {
    const jump = document.createElement('button');
    jump.className = 'mem-jump';
    jump.textContent = '查看更新';
    jump.title = '打开知识图谱，高亮本轮新增 / 修改的节点与连线';
    jump.onclick = () => kbOpenChanges(changed);
    box.appendChild(jump);
  }
  if (!mem.undo) return box;        // 没有实际变更时不给撤销按钮，避免死按钮
  const btn = document.createElement('button');
  btn.className = 'mem-undo';
  btn.textContent = '撤销';
  btn.onclick = () => undoMemory(mem.undo, index, btn);
  box.appendChild(btn);
  return box;
}
async function undoMemory(token, index, btn) {
  if (isStreaming() || !token) return;
  if (btn) btn.disabled = true;
  try {
    const r = await api('/api/memory/undo', {
      token: token, session_id: state.sessions.current, index: index,
    });
    if (!r || !r.ok) { toast('撤销失败'); if (btn) btn.disabled = false; return; }
    if (r.sessions) applySessionsPayload(r.sessions);
    renderSessions();
    renderMessages();
    if (r.context) renderContextBar(r.context);
    toast('已撤销这次记忆更新');
    refreshKbIfOpen();
  } catch (e) {
    toast('撤销失败：' + e);
    if (btn) btn.disabled = false;
  }
}
// 版本预览状态：点箭头只改显示（不请求接口、不改数据），确认后才真正切换
let verPreview = null;   // { sid, index, vidx }
// 聊天图片附件：按需拉取（带鉴权）→ 缓存 Blob URL，供消息气泡预览
const attachBlobCache = new Map();
function attachBlobUrl(sid, name) {
  const key = sid + '/' + name;
  if (attachBlobCache.has(key)) return Promise.resolve(attachBlobCache.get(key));
  return fetch('/api/attach/get', {
    method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ session_id: sid, name: name }),
  }).then((res) => {
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return res.blob();
  }).then((blob) => {
    const url = URL.createObjectURL(blob);
    attachBlobCache.set(key, url);
    return url;
  });
}
// 点击消息图片 → 全屏查看器（与图寻的题面放大同一套手感）：
// 滚轮以指针为锚点缩放、按住拖动平移、双击切换「适应窗口 / 原始尺寸」、Esc 关闭。
const IMG_ZOOM_MIN = 0.1;
const IMG_ZOOM_MAX = 8;
let imgZoom = null;
function imgZoomBuild() {
  const wrap = document.createElement('div');
  wrap.className = 'img-zoom hidden';
  wrap.innerHTML = ['<div class="img-zoom-bar">', '  <span class="img-zoom-pct">100%</span>',
    '  <button type="button" data-z="out" title="缩小">−</button>',
    '  <button type="button" data-z="in" title="放大">＋</button>',
    '  <button type="button" data-z="fit" title="缩放到刚好放得下整张图">适应窗口</button>',
    '  <button type="button" data-z="one" title="一个图片像素对应一个屏幕像素">原始尺寸</button>', '  <span class="img-zoom-spacer"></span>',
    '  <button type="button" data-z="close" title="关闭（Esc）">✕ 关闭</button>', '</div>',
    '<div class="img-zoom-stage"><img alt="图片预览"></div>',
    '<div class="img-zoom-hint">滚轮缩放 · 按住拖动平移 · 双击切换「适应窗口 / 原始尺寸」 · 图片外轻点或 Esc 关闭</div>', ].join('');
  document.body.appendChild(wrap);
  const stage = wrap.querySelector('.img-zoom-stage');
  const z = imgZoom = {
    overlay: wrap, img: wrap.querySelector('img'), stage: stage, pct: wrap.querySelector('.img-zoom-pct'),
    open: false, scale: 1, x: 0, y: 0, drag: null, onKey: null,
  };
  wrap.querySelector('.img-zoom-bar').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-z]');
    if (!btn) return;
    const k = btn.dataset.z;
    if (k === 'close') imgZoomClose();
    else if (k === 'fit') imgZoomFit();
    else if (k === 'one') imgZoomTo(1, 0, 0);
    else imgZoomTo(z.scale * (k === 'in' ? 1.25 : 1 / 1.25), 0, 0);
  });
  stage.addEventListener('wheel', imgZoomWheel, { passive: false });
  stage.addEventListener('pointerdown', imgZoomDown);
  stage.addEventListener('pointermove', imgZoomMove);
  stage.addEventListener('pointerup', imgZoomUp);
  stage.addEventListener('pointercancel', imgZoomCancel);
  stage.addEventListener('dblclick', () => {
    if (Math.abs(z.scale - 1) < 0.01) imgZoomFit(); else imgZoomTo(1, 0, 0);
  });
  z.onKey = (e) => {
    if (e.key === 'Escape' && z.open) { e.stopPropagation(); imgZoomClose(); }
  };
  return z;
}
function imgZoomOpen(src, alt) {
  if (!src) return;
  const z = imgZoom || imgZoomBuild();
  if (z.open) return;
  z.img.alt = alt || '图片预览';
  z.img.src = src;
  z.open = true;
  z.overlay.classList.remove('hidden');
  window.addEventListener('keydown', z.onKey, true);
  // 先按「适应窗口」开场；图片可能还没解码完，等 load 再算一次
  if (z.img.complete && z.img.naturalWidth) requestAnimationFrame(imgZoomFit);
  else z.img.onload = () => requestAnimationFrame(imgZoomFit);
}
function imgZoomClose() {
  const z = imgZoom;
  if (!z || !z.open) return;
  z.open = false;
  z.drag = null;
  z.stage.classList.remove('dragging');
  z.overlay.classList.add('hidden');
  window.removeEventListener('keydown', z.onKey, true);
  z.img.removeAttribute('src');          // 松掉大图，别一直占着解码后的内存
  z.scale = 1; z.x = 0; z.y = 0;
  imgZoomApply();
}
/* 以舞台内某点（相对舞台中心的偏移）为锚点缩放：
   锚点对应的图像位置保持不动 → x' = ax - (ax - x) · (s'/s) */
function imgZoomTo(scale, ax, ay) {
  const z = imgZoom;
  if (!z) return;
  const next = Math.max(IMG_ZOOM_MIN, Math.min(IMG_ZOOM_MAX, scale));
  if (next === z.scale) return;
  const k = next / z.scale;
  z.x = ax - (ax - z.x) * k;
  z.y = ay - (ay - z.y) * k;
  z.scale = next;
  imgZoomApply();
}
function imgZoomFit() {
  const z = imgZoom;
  if (!z || !z.img.naturalWidth) return;
  const r = z.stage.getBoundingClientRect();
  if (!r.width || !r.height) return;
  z.scale = Math.max(IMG_ZOOM_MIN, Math.min(IMG_ZOOM_MAX,
    Math.min(r.width / z.img.naturalWidth, r.height / z.img.naturalHeight)));
  z.x = 0;
  z.y = 0;
  imgZoomApply();
}
function imgZoomApply() {
  const z = imgZoom;
  if (!z) return;
  // translate(-50%,-50%) 先把图片摆到舞台正中（配合 CSS 的 left/top:50%），
  // 于是「图片中心相对舞台中心的偏移」正好等于 (x, y)，锚点缩放公式才成立
  z.img.style.transform = 'translate(-50%,-50%) translate(' + z.x + 'px,' + z.y + 'px)'
    + ' scale(' + z.scale + ')';
  z.pct.textContent = Math.round(z.scale * 100) + '%';
}
function imgZoomWheel(e) {
  const z = imgZoom;
  if (!z || !z.open) return;
  e.preventDefault();
  const r = z.stage.getBoundingClientRect();
  imgZoomTo(z.scale * (e.deltaY < 0 ? 1.12 : 1 / 1.12),
    e.clientX - (r.left + r.width / 2), e.clientY - (r.top + r.height / 2));
}
function imgZoomDown(e) {
  const z = imgZoom;
  if (!z || !z.open || e.button !== 0) return;
  z.drag = { sx: e.clientX, sy: e.clientY, x: z.x, y: z.y, moved: 0, onImg: e.target === z.img };
  z.stage.classList.add('dragging');
  try { z.stage.setPointerCapture(e.pointerId); } catch (err) { /* 不支持捕获也能拖 */ }
}
function imgZoomMove(e) {
  const z = imgZoom;
  if (!z || !z.drag) return;
  z.x = z.drag.x + (e.clientX - z.drag.sx);
  z.y = z.drag.y + (e.clientY - z.drag.sy);
  z.drag.moved = Math.max(z.drag.moved, Math.abs(e.clientX - z.drag.sx), Math.abs(e.clientY - z.drag.sy));
  imgZoomApply();
}
function imgZoomUp() {
  const z = imgZoom;
  if (!z) return;
  const d = z.drag;
  z.drag = null;
  z.stage.classList.remove('dragging');
  // 图片外的空白处轻点即关；点在图片上不关，免得看细节时误触
  if (d && !d.onImg && d.moved < 4) imgZoomClose();
}
function imgZoomCancel() {
  const z = imgZoom;
  if (!z) return;
  z.drag = null;
  z.stage.classList.remove('dragging');
}
/* ---------------- 文档附件预览 ----------------
   发送前用 base64 直接预览；发送后消息里只留落盘名（doc.file），走 /api/attach/get 取回。 */
const DOC_PV_TEXT = ['txt', 'md', 'markdown', 'tex', 'csv', 'json', 'log', 'xml', 'yaml', 'yml',
  'html', 'htm', 'css', 'js', 'ts', 'py', 'rs', 'go', 'java', 'c', 'cpp', 'h', 'ini', 'toml'];
let docPv = null;
function docPvBuild() {
  const wrap = document.createElement('div');
  wrap.className = 'doc-pv hidden';
  wrap.innerHTML =
    '<div class="doc-pv-bar">  <span class="doc-pv-name"></span>  <button type="button" class="doc-pv-reader hidden" title="在阅读器中打开（翻译 / 批注 / 检索）">阅读器打开</button>  <a class="doc-pv-dl" download>下载</a>' +
    '  <span class="doc-pv-spacer"></span>  <button type="button" class="doc-pv-close" title="关闭（Esc）">✕ 关闭</button></div>' +
    '<div class="doc-pv-body"></div>';
  document.body.appendChild(wrap);
  const z = docPv = {
    wrap, body: wrap.querySelector('.doc-pv-body'), name: wrap.querySelector('.doc-pv-name'),
    dl: wrap.querySelector('.doc-pv-dl'), reader: wrap.querySelector('.doc-pv-reader'), url: '', open: false, onKey: null,
  };
  wrap.querySelector('.doc-pv-close').onclick = () => docPreviewClose();
  wrap.addEventListener('click', (e) => { if (e.target === wrap) docPreviewClose(); });
  z.onKey = (e) => {
    if (e.key === 'Escape' && z.open) { e.stopPropagation(); docPreviewClose(); }
  };
  return z;
}
function docPreviewOpen(blob, name, mime, opts) {
  if (!blob) { toast('无法读取附件'); return; }
  const z = docPv || docPvBuild();
  const ext = String(name || '').split('.').pop().toLowerCase();
  z.name.textContent = name || '附件';
  if (z.url) URL.revokeObjectURL(z.url);
  z.url = URL.createObjectURL(blob);
  z.dl.href = z.url;
  z.dl.download = name || 'attachment';
  const readerPath = (opts && opts.readerPath) ? String(opts.readerPath) : '';
  if (z.reader) {
    z.reader.classList.toggle('hidden', !readerPath);
    z.reader.onclick = readerPath ? () => {
      docPreviewClose();
      if (window.Reader && typeof window.Reader.open === 'function') {
        window.Reader.open(readerPath, { name: name || '' });
      } else {
        toast('阅读器未加载，请刷新后重试', 'error');
      }
    } : null;
  }
  z.body.innerHTML = '';
  if (opts && typeof opts.text === 'string') {
    // 后端已抽好的文本（Office 文件）：版式不可还原，但至少能直接看内容
    if (opts.note) {
      const tip = document.createElement('p');
      tip.className = 'doc-pv-tip';
      tip.textContent = opts.note;
      z.body.appendChild(tip);
    }
    const pre = document.createElement('pre');
    pre.className = 'doc-pv-text';
    const LIMIT = 300000;
    pre.textContent = opts.text.length > LIMIT
      ? opts.text.slice(0, LIMIT) + '\n\n…（超过 300KB，已截断；可点「下载」看全文）'
      : (opts.text || '（空文件）');
    z.body.appendChild(pre);
  } else if (DOC_PV_TEXT.indexOf(ext) >= 0 || String(mime || '').indexOf('text/') === 0) {
    const pre = document.createElement('pre');
    pre.className = 'doc-pv-text';
    pre.textContent = '读取中…';
    z.body.appendChild(pre);
    blob.text().then((t) => {
      const LIMIT = 300000;
      pre.textContent = t.length > LIMIT
        ? t.slice(0, LIMIT) + '\n\n…（超过 300KB，已截断；可点「下载」看全文）'
        : (t || '（空文件）');
    }).catch(() => { pre.textContent = '读取失败，可点「下载」查看'; });
  } else if (ext === 'pdf' || String(mime || '') === 'application/pdf') {
    const frame = document.createElement('iframe');
    frame.className = 'doc-pv-frame';
    frame.src = z.url;
    z.body.appendChild(frame);
  } else {
    const p = document.createElement('p');
    p.className = 'doc-pv-tip';
    p.textContent = '这种格式暂不支持在应用内预览，可点右上角「下载」用本机应用打开。';
    z.body.appendChild(p);
  }
  z.open = true;
  z.wrap.classList.remove('hidden');
  window.addEventListener('keydown', z.onKey, true);
}
function docPreviewClose() {
  const z = docPv;
  if (!z || !z.open) return;
  z.open = false;
  z.wrap.classList.add('hidden');
  window.removeEventListener('keydown', z.onKey, true);
  z.body.innerHTML = '';                       // iframe / pre 一起清掉
  if (z.url) { URL.revokeObjectURL(z.url); z.url = ''; }
}
/* 待发送的文档：附件对象里带 base64，直接转 Blob */
function docPreviewPending(doc) {
  if (!doc || !doc.b64) { toast('无法读取附件'); return; }
  try {
    const raw = atob(String(doc.b64));
    const buf = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) buf[i] = raw.charCodeAt(i);
    docPreviewOpen(new Blob([buf], { type: doc.mime || 'application/octet-stream' }), doc.name || '附件', doc.mime);
  } catch (e) {
    toast('附件读取失败');
  }
}
/* 刚发出的附件：消息里还没拿到落盘名，先把 base64 留在内存里，
   这样发完立刻点标签也能预览（刷新后自动失效，改走落盘文件）。 */
const SENT_DOC_CACHE_MAX = 8;
const sentDocCache = new Map();
function sentDocKey(name, size) {
  return String(name || '') + '|' + (Number(size) || 0);
}
function rememberSentDoc(d) {
  if (!d || !d.b64) return;
  const k = sentDocKey(d.name, d.size);
  sentDocCache.delete(k);
  sentDocCache.set(k, { b64: d.b64, mime: d.mime || '' });
  while (sentDocCache.size > SENT_DOC_CACHE_MAX) {
    sentDocCache.delete(sentDocCache.keys().next().value);
  }
}
function recallSentDoc(dc) {
  if (!dc) return null;
  return sentDocCache.get(sentDocKey(dc.name, dc.size)) || null;
}
/* 落盘附件按扩展名兜底 MIME：旧消息可能没存 mime，PDF 缺了类型 iframe 会变成下载 */
function docMimeOf(dc) {
  const mime = String((dc && dc.mime) || '');
  if (mime && mime !== 'application/octet-stream') return mime;
  const ext = String((dc && dc.name) || '').split('.').pop().toLowerCase();
  const map = {
    pdf: 'application/pdf', txt: 'text/plain', md: 'text/plain', markdown: 'text/plain', csv: 'text/csv',
    json: 'application/json', xml: 'application/xml', html: 'text/html', htm: 'text/html',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  };
  return map[ext] || mime;
}
/* 已发送的文档：消息里只留了落盘名，按它去后端取字节 */
async function docPreviewStored(dc, sid) {
  if (!dc) return;
  const file = dc.file || dc.name;
  if (!file) { toast('找不到附件文件'); return; }
  const ext = String(dc.name || file).split('.').pop().toLowerCase();
  // 阅读器支持 PDF / Word / PPT；聊天附件在 data/uploads，用 @upload/ 前缀交给阅读器解析
  const readerPath = ['pdf', 'docx', 'pptx'].indexOf(ext) >= 0 ? ('@upload/' + file) : '';
  try {
    const res = await fetch('/api/attach/get', {
      method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ session_id: sid, name: file }),
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const blob = await res.blob();
    const mime = docMimeOf(dc) || blob.type || 'application/octet-stream';
    // Office 文件不能直接在浏览器里渲染：取后端抽好的纯文本做「文本预览」，
    // 版式与图表仍以右上角「下载」为准。
    if (OFFICE_PV_EXT.indexOf(ext) >= 0) {
      try {
        const r = await api('/api/attach/text', { session_id: sid, name: file });
        if (r && r.ok) {
          const note = ['文本预览（版式与图表请下载原文件）'].concat(r.truncated ? ['内容较长，已截断'] : [])
            .concat(r.warn ? [String(r.warn)] : []).join(' · ');
          docPreviewOpen(new Blob([blob], { type: mime }), dc.name || file, mime,
                         { text: r.text || '（空文件）', note: note, readerPath: readerPath });
        } else {
          docPreviewOpen(new Blob([blob], { type: mime }), dc.name || file, mime,
                         { text: '（无法提取文本：' + ((r && r.error) || '未知原因') + '）',
                           note: '可点右上角「下载」用本机应用打开', readerPath: readerPath });
        }
        return;
      } catch (e) {
        // 提取文本失败就退回原来的「不支持预览」提示
      }
    }
    // 重新包一层：服务端 Content-Type 与消息里记录的 mime 不一致时，以消息为准
    docPreviewOpen(new Blob([blob], { type: mime }), dc.name || file, mime, { readerPath: readerPath });
  } catch (e) {
    toast('附件已不存在或读取失败');
  }
}
/* Office 附件：后端抽取纯文本做应用内预览 */
const OFFICE_PV_EXT = ['docx', 'xlsx', 'xlsm', 'pptx'];
/* 重画一个文档标签（解析状态 / 字数 / 失败原因变化时复用） */
function paintDocChip(chip, dc, msgIndex, docIndex) {
  if (!chip) return;
  dc = dc || {};
  const name = dc.name || chip.dataset.name || '附件';
  chip.dataset.name = name;
  if (Number.isFinite(msgIndex)) chip.dataset.msgIndex = String(msgIndex);
  if (Number.isFinite(docIndex)) chip.dataset.docIndex = String(docIndex);
  const err = !!dc.error;
  chip.className = 'msg-doc' + (err ? ' err' : (dc.warn ? ' warn' : ''));
  chip.innerHTML = icon('attach') + ' ' + escapeHtml(name)
    + (err ? '（解析失败）' : docChipSuffix(dc));
  chip.title = err
    ? ('解析失败：' + String(dc.error || '未知原因') + ' · 点击重试')
    : (dc.warn ? String(dc.warn) + ' · 点击预览' : '点击预览');
}
/* 解析失败后重试：重新读落盘文件、重跑 docparse，并回写消息里的字数 / 原因 */
async function docReparse(msgIndex, docIndex, chip) {
  if (!chip || !Number.isFinite(msgIndex) || chip.dataset.busy === '1') return;
  chip.dataset.busy = '1';
  const name = chip.dataset.name || '附件';
  chip.className = 'msg-doc parsing';
  chip.innerHTML = icon('attach') + ' ' + escapeHtml(name) + '（重新解析…）';
  chip.title = '正在重新解析…';
  const s = curSession();
  const m = s && s.messages ? s.messages[msgIndex] : null;
  let dc = null;
  if (m) dc = (Array.isArray(m.docs) && m.docs.length) ? m.docs[docIndex] : m.doc;
  try {
    const r = await api('/api/attach/reparse', {
      session_id: state.sessions.current, index: msgIndex, doc_index: Number.isFinite(docIndex) ? docIndex : 0,
    });
    if (r && r.ok) {
      if (dc) {
        dc.chars = r.chars || 0;
        delete dc.error;
        if (r.warn) dc.warn = r.warn; else delete dc.warn;
      }
      paintDocChip(chip, dc || { name: name, chars: r.chars || 0, warn: r.warn }, msgIndex, docIndex);
      toast('已重新解析：' + (r.chars || 0) + ' 字');
    } else {
      const err = (r && r.error) || '未知原因';
      if (dc) dc.error = err;
      paintDocChip(chip, dc || { name: name, error: err }, msgIndex, docIndex);
      toast('重新解析失败：' + err, 'error');
    }
  } catch (e) {
    const err = (e && e.message) ? e.message : String(e);
    if (dc) dc.error = err;
    paintDocChip(chip, dc || { name: name, error: err }, msgIndex, docIndex);
    toastErr('重新解析', e);
  } finally {
    chip.dataset.busy = '0';
  }
}
function buildUserRow(text, index, msg) {
  const row = document.createElement('div');
  row.className = 'msg user';
  if (typeof index === 'number') row.dataset.idx = index;
  const wrap = document.createElement('div');
  wrap.className = 'user-wrap';
  // 图片附件：气泡上方展示缩略图（点击放大 / 还原；多张并排）
  const ims = (msg && (msg.images || (msg.image ? [msg.image] : []))) || [];
  if (ims.length) {
    const gallery = document.createElement('div');
    gallery.className = 'msg-images';
    ims.forEach((im) => {
      if (!im || (!im.name && !im.url)) return;
      const box = document.createElement('div');
      box.className = 'msg-image';
      box.title = im.size
        ? ('图片 · ' + Math.max(1, Math.round(im.size / 1024)) + ' KB（点击查看大图）')
        : '点击查看大图（滚轮缩放 / 拖动平移）';
      const el = document.createElement('img');
      el.alt = '图片';
      el.loading = 'lazy';
      el.decoding = 'async';
      el.addEventListener('load', () => box.classList.add('is-loaded'));
      el.addEventListener('error', () => box.classList.add('is-loaded', 'missing'));
      box.appendChild(el);
      // 点击开全屏查看器：滚轮缩放、拖动平移、双击切换适应/原始尺寸
      box.onclick = () => imgZoomOpen(el.currentSrc || el.src, '图片预览');
      if (im.url) {
        el.src = im.url;                              // 刚发出：直接用本地预览图
      } else if (im.name) {
        attachBlobUrl(state.sessions.current, im.name).then((u) => { el.src = u; })
          .catch(() => {
            // 文件已不在 data/uploads（历史清理 / 测试误删）：不要静默消失，给个明确占位
            box.classList.add('missing');
            box.title = '附件文件已不在 data/uploads 中（消息里的记录还在）';
            box.textContent = '图片已丢失';
            box.onclick = null;
          });
      }
      gallery.appendChild(box);
    });
    if (gallery.children.length) wrap.appendChild(gallery);
  }
  // 文档附件：气泡上方显示文件名标签（解析结果稍后由 SSE 补上字数 / 失败原因）
  // 多附件时逐个渲染；旧会话只有 doc 字段，同样走这里
  const docs = (msg && Array.isArray(msg.docs) && msg.docs.length)
    ? msg.docs
    : ((msg && msg.doc) ? [msg.doc] : []);
  if (docs.length) {
    const dbox = document.createElement('div');
    dbox.className = 'msg-docs';
    docs.forEach((dc, di) => {
      if (!dc || !dc.name) return;
      const chip = document.createElement('div');
      chip.className = 'msg-doc';
      const rowIndex = (typeof index === 'number') ? index : NaN;
      paintDocChip(chip, dc, rowIndex, di);
      chip.onclick = () => {
        // 解析失败的标签：点一下先重试解析；其余情况打开预览
        const mi = Number(chip.dataset.msgIndex);
        const dj = Number(chip.dataset.docIndex);
        if (chip.classList.contains('err') && Number.isFinite(mi)) {
          docReparse(mi, dj, chip);
          return;
        }
        // 刚发出的附件还在内存里，直接用 base64 预览；刷新后走落盘文件
        const hit = recallSentDoc(dc);
        if (hit) docPreviewPending({ name: dc.name, mime: dc.mime || hit.mime, b64: hit.b64 });
        else docPreviewStored(dc, state.sessions.current);
      };
      dbox.appendChild(chip);
    });
    if (dbox.children.length) wrap.appendChild(dbox);
  }
  // `#` 菜单的显式引用：新消息与刷新后的历史都显示在气泡上方
  const refsBox = buildUserRefs(msg && msg.refs);
  if (refsBox) wrap.appendChild(refsBox);
  // 「添加到对话」的引用：已随消息落库，历史里可展开查看
  const quotesBox = buildUserQuotes(msg && msg.quotes);
  if (quotesBox) wrap.appendChild(quotesBox);
  const b = document.createElement('div');
  b.className = 'bubble';
  b.textContent = text;
  const imgOnlyLabel = /^【(?:\d+ 张)?图片】$/.test(text || '');
  if (!(ims.length && imgOnlyLabel)) wrap.appendChild(b);   // 纯图片消息不再重复「【图片】」占位
  // 历史版本切换（DeepSeek 式 ‹ n/N ›）：只有被「修改」过的消息才有多版本。
  // 点箭头只「预览」（改显示、不发请求）；确认后点「发送此版本」才真正切换并重新生成。
  const vers = msg && Array.isArray(msg.versions) ? msg.versions : null;
  if (vers && vers.length > 1 && typeof index === 'number') {
    const committed = typeof msg.vidx === 'number' ? msg.vidx : vers.length - 1;
    const pv = (verPreview && verPreview.sid === state.sessions.current
                && verPreview.index === index) ? verPreview.vidx : null;
    const shown = pv === null ? committed : pv;
    if (pv !== null) b.textContent = vers[shown];     // 预览：只覆盖显示内容
    const nav = document.createElement('div');
    nav.className = 'ver-nav';
    const mkArrow = (label, target, tip, disabled) => {
      const btn = document.createElement('button');
      btn.className = 'ver-btn'; btn.textContent = label; btn.title = tip;
      btn.disabled = disabled;
      btn.onclick = () => previewVersion(index, target);
      return btn;
    };
    const info = document.createElement('span');
    info.className = 'ver-idx';
    info.textContent = (shown + 1) + '/' + vers.length;
    nav.appendChild(mkArrow('‹', shown - 1, '上一个版本', shown <= 0));
    nav.appendChild(info);
    nav.appendChild(mkArrow('›', shown + 1, '下一个版本', shown >= vers.length - 1));
    if (pv !== null && pv !== committed) {
      const tip = document.createElement('span');
      tip.className = 'ver-preview-tip';
      tip.textContent = '预览中';
      const send = document.createElement('button');
      send.className = 'ver-send'; send.textContent = '发送此版本';
      send.onclick = () => switchVersion(index, pv);
      const cancel = document.createElement('button');
      cancel.className = 'ver-cancel'; cancel.textContent = '取消';
      cancel.onclick = () => cancelVersionPreview(index);
      nav.appendChild(tip); nav.appendChild(send); nav.appendChild(cancel);
    }
    wrap.appendChild(nav);
  }
  if (typeof index === 'number') wrap.appendChild(buildActions(row, () => text, index, 'user'));
  row.appendChild(wrap);
  row._wrap = wrap;
  row._bubble = b;
  return row;
}
function appendUser(text, index, msg) {
  const row = buildUserRow(text, index, msg);   // 必须把 index 传下去，否则这条消息没有「撤回/修改」按钮
  row.classList.add('enter');                    // 只有新消息播入场动画，历史重渲染不播
  $('#chat').appendChild(row);
  scrollToBottom(true);
  return row;
}
function buildThinkBlock(text, open, opts) {
  const noToggle = !!(opts && opts.noToggle);
  const box = document.createElement('div');
  box.className = 'think' + (open ? ' open' : '');
  const head = document.createElement('div');
  head.className = 'think-head';
  const dot = document.createElement('span');
  dot.className = 'think-ico';
  dot.textContent = '✦';
  const label = document.createElement('span');
  label.className = 'think-label';
  label.textContent = '深度思考';
  const caret = document.createElement('span');
  caret.className = 'think-caret';
  caret.textContent = '▸';
  head.appendChild(dot);
  head.appendChild(label);
  head.appendChild(caret);
  const body = document.createElement('div');
  body.className = 'think-body';
  body.textContent = text || '';
  // mousedown 时先记下「是否正在拖选」：click 触发时选区已被浏览器清掉
  let selGuard = false;
  head.addEventListener('mousedown', () => {
    selGuard = typeof foldSelectionActive === 'function' && foldSelectionActive(box);
  });
  const toggleThink = (fromClick) => {
    if (fromClick && selGuard) { selGuard = false; return; }
    selGuard = false;
    const next = !foldIsOpen(box, 'open', true);
    head.setAttribute('aria-expanded', next ? 'true' : 'false');
    foldTransition(box, body, next, { cls: 'open', positive: true, ms: 180 });
  };
  head.onclick = noToggle ? null : () => toggleThink(true);
  if (!noToggle) {
    makeClickable(head, () => toggleThink(false), '展开 / 收起思考过程');
    head.setAttribute('aria-expanded', open ? 'true' : 'false');
  }
  box.appendChild(head);
  box.appendChild(body);
  box._body = body;
  box._label = label;
  return box;
}
// 思考收起时的一行摘要：流式中取「最后一个已完成段落」的首行，结束后取全文首行。
// 去掉 ** 标记，避免摘要里出现 Markdown 符号。
function thinkLineSummary(text, settled) {
  const s = String(text || '');
  if (!s.trim()) return '';
  if (settled) return (s.split('\n')[0] || '').replace(/\*\*/g, '').trim();
  const parts = s.split(/\r?\n[\t ]*\r?\n/).filter((p) => p.trim());
  if (!parts.length) return '';
  const pick = parts.length > 1 ? parts[parts.length - 2] : parts[parts.length - 1];
  return (pick.split('\n')[0] || '').replace(/\*\*/g, '').trim();
}
// 来源条目（可复用于「参考来源」块和「联网搜索」过程块）
function sourceItemRows(items) {
  const frag = document.createDocumentFragment();
  (items || []).forEach((it, i) => {
    const row = document.createElement('div');
    row.className = 'src-item';
    const a = document.createElement('a');
    a.href = window.safeHref ? window.safeHref(it.url) : '#';
    a.target = '_blank';
    a.rel = 'noreferrer';
    a.textContent = '[' + (i + 1) + '] ' + (it.title || it.url || '来源');
    row.appendChild(a);
    const meta = [];
    if (it.site) meta.push(it.site);
    if (it.snippet) meta.push(it.snippet.slice(0, 130) + (it.snippet.length > 130 ? '…' : ''));
    if (meta.length) {
      const m = document.createElement('span');
      m.className = 'src-meta';
      m.textContent = meta.join(' · ');
      row.appendChild(m);
    }
    frag.appendChild(row);
  });
  return frag;
}
function buildSourcesBlock(items, open) {
  const box = buildThinkBlock('', !!open);
  box.classList.add('sources');
  box._label.textContent = '参考来源 · ' + items.length;
  box._body.textContent = '';
  box._body.appendChild(sourceItemRows(items));
  return box;
}
/* 代码 / 文件引用：回答底部列出「路径:行号」，点击直接在 IDE 里打开 */
async function openReference(it) {
  if (!it || !it.path) return;
  if (typeof setUiMode !== 'function' || typeof openIdeFile !== 'function') return;
  try {
    if (state.uiMode !== 'ide') await setUiMode('ide');
    await openIdeFile(it.path);
    if (it.start && typeof ideRevealLine === 'function') ideRevealLine(it.path, it.start);
  } catch (e) {
    toast('打开引用失败：' + (e && e.message ? e.message : e), 'error');
  }
}
function referenceText(it) {
  let loc = it.path || '';
  if (it.start) loc += ':' + it.start + (it.end && it.end !== it.start ? '-' + it.end : '');
  if (it.page) loc += ' · 第 ' + it.page + ' 页';
  return loc;
}
/* ---------- 用户消息里的显式引用（# 菜单 chip） ----------
   发送时先在气泡上方显示一份「预置」chip，done 事件再用服务端解析出的
   显式引用（references 里 auto=false 的条目）校正一次，保证刷新前后一致。 */
const USER_REF_ICONS = {
  file: 'note', folder: 'folder', code: 'code', terminal: 'terminal',
  git: 'branch', doc: 'book', memory: 'brain', chat: 'chat', problems: 'alert', rule: 'check-square', workspace: 'search',
};
const USER_REF_LABELS = {
  terminal: '终端输出', git: '未提交改动', problems: 'IDE 问题', rule: '项目规则', workspace: '全仓检索',
};
function userRefIcon(it) {
  if (it && it.type && USER_REF_ICONS[it.type]) return USER_REF_ICONS[it.type];
  return (it && it.start) ? 'code' : 'note';
}
function userRefLabel(it) {
  if (!it) return '';
  if (it.path) return referenceText(it);
  if (it.title) return String(it.title);
  if (it.type && USER_REF_LABELS[it.type]) return USER_REF_LABELS[it.type];
  return '引用';
}
function buildUserRefs(items) {
  // workspace 只是「全仓检索」开关，不产生引用正文；历史里不显示，避免刷新后消失
  const list = (items || []).filter((it) => it && !it.auto && it.type !== 'workspace'
    && (it.path || it.title || it.type));
  if (!list.length) return null;
  const box = document.createElement('div');
  box.className = 'msg-refs';
  list.forEach((it) => {
    const chip = document.createElement('span');
    chip.className = 'msg-ref';
    const clickable = !it.virtual && it.path && (!it.type || it.type === 'file' || it.type === 'code');
    const label = userRefLabel(it);
    if (clickable) {
      chip.classList.add('link');
      chip.title = label + '（点击在 IDE 中打开）';
      chip.onclick = () => openReference(it);
    } else {
      chip.classList.add('virtual');
      chip.title = label + '（注入的上下文，不对应沙箱文件）';
    }
    chip.innerHTML = icon(userRefIcon(it)) + '<span class="msg-ref-label">' + escapeHtml(label) + '</span>';
    box.appendChild(chip);
  });
  return box;
}
/* 「添加到对话」的引用：随用户消息落库，刷新 / 重新发言后仍在 */
function buildUserQuotes(items) {
  const list = (items || []).filter((q) => q && String(q.text || '').trim());
  if (!list.length) return null;
  const box = document.createElement('details');
  box.className = 'msg-quotes';
  // 短引用直接展开；长引用默认收起，避免一条消息占满屏幕
  box.open = list.every((q) => String(q.text || '').length <= 240);
  const sum = document.createElement('summary');
  sum.textContent = '引用 · ' + list.length;
  box.appendChild(sum);
  list.forEach((q) => {
    const bq = document.createElement('blockquote');
    if (q.label) {
      const lab = document.createElement('span');
      lab.className = 'msg-quote-label';
      lab.textContent = String(q.label);
      bq.appendChild(lab);
    }
    const t = document.createElement('div');
    t.className = 'msg-quote-text';
    t.textContent = String(q.text || '');
    bq.appendChild(t);
    box.appendChild(bq);
  });
  return box;
}
/* 用服务端解析后的显式引用替换用户气泡上的临时 chip */
function setUserRefs(userRow, items) {
  if (!userRow || !userRow._wrap) return;
  const wrap = userRow._wrap;
  const old = wrap.querySelector('.msg-refs');
  if (old) old.remove();
  const box = buildUserRefs(items);
  if (!box) return;
  const bubble = wrap.querySelector('.bubble');
  if (bubble) wrap.insertBefore(box, bubble);
  else wrap.appendChild(box);
}
function buildReferencesBlock(items, open) {
  const box = buildThinkBlock('', !!open);
  box.classList.add('refs');
  const codeLike = (items || []).some((it) => it && it.start);
  box._label.innerHTML = icon(codeLike ? 'code' : 'book') + ' 引用 · ' + items.length;
  box._body.textContent = '';
  (items || []).forEach((it) => {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'ref-item';
    row.appendChild(spanHtml('span', 'ref-path', referenceText(it)));
    if (it.symbol) row.appendChild(spanHtml('span', 'ref-meta', it.symbol));
    else if (it.auto) row.appendChild(spanHtml('span', 'ref-meta', '自动检索'));
    else if (it.virtual) row.appendChild(spanHtml('span', 'ref-meta', '上下文'));
    if (it.virtual) {
      row.classList.add('virtual');
      row.title = '这是注入的上下文，不对应沙箱文件';
    } else {
      row.onclick = () => openReference(it);
    }
    box._body.appendChild(row);
  });
  return box;
}
/* 小工具：创建带文本的 span（避免逐个 createElement/textContent 的重复代码） */
function spanHtml(tag, cls, text) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  el.textContent = text == null ? '' : String(text);
  return el;
}
/* 联网搜索过程块：一条极简 trace。
   头行：搜索图标 + 「搜索到 N 个网页」+ 站点 favicon 叠层；
   体行：「浏览 N 个页面」+ 页面标题外链，检索式 / 警告作为小字。
   不再单独渲染「参考来源」列表：答案上方本来就有统一的来源块。 */
function _searchHost(url) {
  try {
    return new URL(String(url || '')).hostname.replace(/^www\./i, '');
  } catch (e) {
    return '';
  }
}
function _searchFavColor(host) {
  const s = String(host || '');
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 360;
  return 'hsl(' + h + ' 52% 46%)';
}
function _searchFavInitial(host) {
  const s = String(host || '').replace(/^www\./i, '');
  return (s[0] || '?').toUpperCase();
}
function _searchFaviconUrls(url) {
  const raw = String(url || '').trim();
  if (!raw) return [];
  let u = null;
  try {
    u = new URL(raw);
  } catch (e) {
    try { u = new URL('https://' + raw); } catch (e2) { return []; }
  }
  if (!/^https?:$/.test(u.protocol)) return [];
  const base = u.origin;
  // 先试站点根目录的常见图标；全失败再退回字母头像
  return [base + '/favicon.ico', base + '/favicon.svg', base + '/favicon.png'];
}
// host → {ok:true, src} / {ok:false, at}：同一站点在多个结果、多条消息里只探测一次。
// 失败只缓存 10 分钟：临时断网 / 被墙恢复后还能重新拿到图标。
const _searchFavCache = new Map();
const _SEARCH_FAV_FAIL_TTL = 10 * 60 * 1000;
function _searchFaviconImg(urls, textEl, host) {
  if (!urls || !urls.length) return null;
  const key = String(host || urls[0]);
  const hit = _searchFavCache.get(key);
  if (hit && hit.ok === false) {
    if (Date.now() - (hit.at || 0) < _SEARCH_FAV_FAIL_TTL) return null;  // 已知失败：用字母头像
    _searchFavCache.delete(key);
  }
  const img = document.createElement('img');
  img.className = 'search-favicon-img';
  img.alt = '';
  img.loading = 'lazy';
  img.decoding = 'async';
  img.referrerPolicy = 'no-referrer';
  let i = 0;
  const setSrc = (idx) => { i = idx; img.src = urls[idx]; };
  img.onload = () => {
    // 有些站点根目录返回 1×1 空白图（或代理错误页），按失败处理继续换下一个
    if (img.naturalWidth <= 1 || img.naturalHeight <= 1) {
      if (i + 1 >= urls.length) {
        _searchFavCache.set(key, { ok: false, at: Date.now() });
        img.remove();
        return;
      }
      setSrc(i + 1);
      return;
    }
    _searchFavCache.set(key, { ok: true, src: img.src });
    if (textEl) textEl.style.visibility = 'hidden';
  };
  img.onerror = () => {
    if (i + 1 >= urls.length) {
      _searchFavCache.set(key, { ok: false, at: Date.now() });
      img.remove();
      return;
    }
    setSrc(i + 1);
  };
  const cachedIdx = (hit && hit.ok && hit.src) ? urls.indexOf(hit.src) : -1;
  setSrc(cachedIdx >= 0 ? cachedIdx : 0);
  return img;
}
/** 搜索来源 favicon 节点：主框与结果列表共用同一结构，只差 class 前缀与图标 URL。 */
function _searchFavNode(host, cls, imgUrls) {
  const s = document.createElement('span');
  s.className = cls;
  s.style.setProperty('--fv', _searchFavColor(host));
  s.title = host;
  const t = document.createElement('span');
  t.className = cls + '-text';
  t.textContent = _searchFavInitial(host);
  s.appendChild(t);
  const img = _searchFaviconImg(imgUrls, t, host);
  if (img) s.appendChild(img);
  return s;
}
function _searchFaviconNode(box, host) {
  const src = (box._favUrlByHost && box._favUrlByHost[host]) || host;
  return _searchFavNode(host, 'search-favicon', _searchFaviconUrls(src));
}
function searchAddFavicon(box, url) {
  const host = _searchHost(url);
  if (!box || !host || !box._favicons) return;
  if (!box._favHosts) box._favHosts = [];
  if (!box._favUrlByHost) box._favUrlByHost = {};
  if (box._favHosts.indexOf(host) >= 0) return;
  box._favHosts.push(host);
  box._favUrlByHost[host] = String(url || '');
  // 只追加新站点，不重建已有图标（图标加载是异步的，重建会让它们重新闪烁）
  if (box._favHosts.length <= 4) {
    const node = _searchFaviconNode(box, host);
    box._favicons.insertBefore(node, box._favMore || null);
  }
  if (box._favHosts.length > 4) {
    if (!box._favMore) {
      box._favMore = document.createElement('span');
      box._favMore.className = 'search-favicon more';
      box._favicons.appendChild(box._favMore);
    }
    box._favMore.textContent = '+' + (box._favHosts.length - 4);
    box._favMore.title = '共 ' + box._favHosts.length + ' 个站点';
  }
}
function buildSearchBox() {
  const box = buildThinkBlock('', true, { noToggle: true });
  box.classList.add('sources', 'search-trace');
  const head = box.querySelector('.think-head');
  const dot = head && head.querySelector('span');
  if (dot) {
    dot.className = 'search-trace-ico';
    dot.innerHTML = icon('search');
  }
  box._label.textContent = '联网搜索中…';
  const caret = head && head.querySelector('.think-caret');
  if (caret) caret.innerHTML = icon('chevron');
  box._favicons = document.createElement('span');
  box._favicons.className = 'search-favicons';
  if (head && caret) head.insertBefore(box._favicons, caret);
  box._body.textContent = '';
  // 点击头行（计数 / favicon / 箭头）展开 / 收起右侧搜索结果侧栏
  const togglePanel = () => {
    const panel = $('#search-panel');
    if (panel && panel.classList.contains('open') && _searchPanelBox === box) {
      closeSearchPanel(true);
    } else {
      openSearchPanel(box);
    }
  };
  if (head) {
    head.title = '查看全部搜索结果';
    head.onclick = togglePanel;
    head.setAttribute('aria-haspopup', 'dialog');
    head.setAttribute('aria-controls', 'search-panel');
    head.setAttribute('aria-expanded', 'false');
    makeClickable(head, togglePanel, '查看全部搜索结果');
  }
  const pages = document.createElement('div');
  pages.className = 'search-pages';
  const pLabel = document.createElement('span');
  pLabel.className = 'search-pages-label';
  pLabel.innerHTML = icon('list') + '<span>浏览 0 个页面</span>';
  const links = document.createElement('div');
  links.className = 'search-page-links';
  pages.appendChild(pLabel);
  pages.appendChild(links);
  box._body.appendChild(pages);
  const meta = document.createElement('div');
  meta.className = 'search-meta';
  box._body.appendChild(meta);
  box._pages = pages;
  box._pagesLabel = pLabel.lastElementChild;
  box._pageLinks = links;
  box._meta = meta;
  box._favHosts = [];
  box._favMore = null;
  box._hits = -1;
  box._seenPages = {};
  box._pagesTotal = 0;
  box._readDone = 0;
  box._readItems = [];
  box._allItems = [];
  return box;
}
function searchSetHits(box, n) {
  if (!box) return;
  // 一轮可能搜多次：单个批次的命中数不能把累计值改小
  box._hits = Math.max(box._hits || 0, Math.max(0, Number(n) || 0));
  box._label.textContent = '搜索到 ' + box._hits + ' 个网页';
  if (_searchPanelBox === box) renderSearchPanel(box);
}
function searchSetQueries(box, queries) {
  if (!box || !box._meta) return;
  const qs = (queries || []).map(String).filter(Boolean);
  if (qs.length) box._meta.textContent = '检索式：' + qs.join(' / ');
}
function _searchPageLabel(box) {
  if (!box || !box._pagesLabel) return;
  const total = box._pagesTotal || box._readDone || 0;
  box._pagesLabel.textContent = box._readDone < total
    ? '浏览 ' + box._readDone + '/' + total + ' 个页面'
    : '浏览 ' + total + ' 个页面';
}
function searchSetFetching(box, total) {
  if (!box || !box._pagesLabel) return;
  // 一轮可能搜多次：页面总数按次累加，进度用累计 done / 总页面数
  box._pagesTotal = (box._pagesTotal || 0) + Math.max(0, Number(total) || 0);
  _searchPageLabel(box);
}
function buildSearchPageLink(title, url) {
  const a = document.createElement('a');
  a.className = 'search-page-link';
  a.href = window.safeHref ? window.safeHref(url) : '#';
  if (url) { a.target = '_blank'; a.rel = 'noreferrer'; }
  const t = document.createElement('span');
  t.className = 'search-page-title';
  t.textContent = title || url || '页面';
  a.appendChild(t);
  const ar = document.createElement('span');
  ar.className = 'search-page-arrow';
  ar.setAttribute('aria-hidden', 'true');
  ar.innerHTML = icon('external');
  a.appendChild(ar);
  return a;
}
function searchAddPage(box, obj) {
  if (!box) return;
  const o = obj || {};
  const url = String(o.url || '');
  const title = String(o.title || url || '页面');
  const key = url || title;
  if (!box._seenPages) box._seenPages = {};
  if (box._seenPages[key]) {
    // 同一页面在多次搜索里被重复抓取：后端已经把它算进本次 total，
    // 这里不再计一次 done，同时把虚高的总数减回去，避免永远停在 3/8。
    if (box._pagesTotal > box._readDone) box._pagesTotal -= 1;
    _searchPageLabel(box);
    return;
  }
  box._seenPages[key] = true;
  box._readDone = (box._readDone || 0) + 1;
  if (!box._readItems) box._readItems = [];
  box._readItems.push({ title: title, url: url });
  searchAddFavicon(box, url);
  if (o.ok !== false && box._pageLinks) box._pageLinks.appendChild(buildSearchPageLink(title, url));
  if (!box._pagesTotal) box._pagesTotal = box._readDone;
  _searchPageLabel(box);
  if (o.ok === false) {
    const why = String(o.reason || '').trim().slice(0, 180);
    searchWarn(box, title + '（正文抓取失败，改用摘要' + (why ? '：' + why : '') + '）');
  }
  if (_searchPanelBox === box && !(box._allItems && box._allItems.length)) renderSearchPanel(box);
}
function searchWarn(box, text) {
  if (!box || !box._body) return;
  const d = document.createElement('div');
  d.className = 'search-warn';
  d.textContent = String(text || '');
  box._body.appendChild(d);
}
function searchSetAllItems(box, items) {
  if (!box) return;
  const list = items || [];
  box._allItems = list.slice();
  list.slice(0, 4).forEach((it) => searchAddFavicon(box, it && it.url));
  if (_searchPanelBox === box) renderSearchPanel(box);
}
/* 按落库消息重建搜索 trace：历史回显与「整段会话」分享共用。 */
function buildSearchTraceFromMessage(m) {
  if (!m || !m.sources || !m.sources.length) return null;
  const box = buildSearchBox();
  const pages = (m.search && Array.isArray(m.search.pages)) ? m.search.pages : [];
  const hits = (m.search && Number(m.search.hits)) || m.sources.length;
  searchSetHits(box, hits);
  if (pages.length) {
    pages.forEach((p) => searchAddPage(box, {
      ok: true, title: (p && (p.title || p.url)) || '', url: (p && p.url) || '',
    }));
  } else if (box._pages) {
    // 老消息没有「抓取过哪些页面」的元数据：不伪造浏览列表
    box._pages.style.display = 'none';
  }
  searchSetAllItems(box, m.sources);
  return box;
}
// 兼容旧调用：来源只用来补「浏览页面」列表。
// 注意 sources 是全部命中（可能几十条），不能整批塞进列表；
// 已经通过 search_read 拿到浏览页面时直接跳过，只补站点 favicon。
function appendSearchSources(box, items, opts) {
  if (!box) return box;
  const list = items || [];
  // 一轮可能搜多次：按 URL 去重合并，侧栏里保留全部结果
  const seen = {};
  const merged = (box._allItems || []).concat(list).filter((it) => {
    const k = String((it && (it.url || it.title)) || '');
    if (!k || seen[k]) return false;
    seen[k] = true;
    return true;
  });
  box._allItems = merged;
  // 单个批次的 search_hits 只是增量；来源合并后的去重总数才是最终命中数。
  // 「复用上一轮来源」保留自己的标题，不做这次回写。
  if (!(opts && opts.keepHits)) {
    box._hits = Math.max(0, merged.length);
    box._label.textContent = '搜索到 ' + box._hits + ' 个网页';
  }
  if (box._readDone > 0 || box._pagesTotal > 0) {
    list.slice(0, 4).forEach((it) => searchAddFavicon(box, it && it.url));
  } else {
    const shown = list.slice(0, 5);
    if (!box._pagesTotal) box._pagesTotal = shown.length;
    shown.forEach((it) => {
      searchAddPage(box, { ok: true, title: it && (it.title || it.url), url: it && it.url });
    });
  }
  if (_searchPanelBox === box) renderSearchPanel(box);
  return box;
}
/* ---------------- 搜索结果侧栏 ---------------- */
let _searchPanelBox = null;
function _searchItemsOf(box) {
  if (!box) return [];
  if (box._allItems && box._allItems.length) return box._allItems;
  return box._readItems || [];
}
function _searchResultFavicon(it) {
  const host = _searchHost(it && it.url) || String((it && it.site) || '');
  return _searchFavNode(host, 'search-result-fav', _searchFaviconUrls(it && it.url));
}
function _searchResultNode(it, i) {
  const url = String((it && it.url) || '');
  const n = Number(it && it.n) || (i + 1);
  const a = document.createElement('a');
  a.className = 'search-result';
  a.href = window.safeHref ? window.safeHref(url) : '#';
  a.dataset.n = String(n);
  if (url) { a.target = '_blank'; a.rel = 'noreferrer'; }
  const meta = document.createElement('div');
  meta.className = 'search-result-meta';
  const idx = document.createElement('span');
  idx.className = 'search-result-idx';
  idx.textContent = String(n);
  meta.appendChild(idx);
  meta.appendChild(_searchResultFavicon(it));
  const site = document.createElement('span');
  site.className = 'search-result-site';
  const host = _searchHost(url);
  site.textContent = [String((it && it.site) || '').trim() || host,
    String((it && it.published_at) || '').trim().slice(0, 10), ].filter(Boolean).join(' · ');
  meta.appendChild(site);
  const title = document.createElement('div');
  title.className = 'search-result-title';
  title.textContent = String((it && it.title) || url || '未命名结果');
  const snippet = document.createElement('div');
  snippet.className = 'search-result-snippet';
  snippet.textContent = String((it && it.snippet) || '');
  a.appendChild(meta);
  a.appendChild(title);
  a.appendChild(snippet);
  return a;
}
function _searchPanelEmpty(list, box, msg) {
  list.textContent = '';
  const d = document.createElement('div');
  d.className = 'search-panel-empty';
  d.textContent = msg;
  list.appendChild(d);
  list._box = box;
  list._items = null;
  list._count = 0;
  list._emptyMsg = msg;
}
function _searchFocusTarget(box, n) {
  const list = $('#search-panel-list');
  if (!list || !n) return;
  const hit = list.querySelector('.search-result[data-n="' + Number(n) + '"]');
  if (!hit) return;                 // 目标还没返回：保留 pending，下一批结果到了再定位
  box._pendingTarget = 0;
  hit.classList.add('is-target');
  try { hit.scrollIntoView({ block: 'center' }); } catch (e) { hit.scrollIntoView(); }
  setTimeout(() => hit.classList.remove('is-target'), 1600);
}
function renderSearchPanel(box) {
  const list = $('#search-panel-list');
  const count = $('#search-panel-count');
  if (!list) return;
  const items = _searchItemsOf(box);
  if (count) {
    if (!items.length) {
      count.textContent = '';
    } else if (box && box._hits >= 0 && box._hits !== items.length) {
      count.textContent = '已加载 ' + items.length + ' / 共 ' + box._hits;
    } else {
      count.textContent = items.length + ' 条';
    }
  }
  if (!items.length) {
    const msg = (box && box._hits === 0)
      ? '没有找到相关结果' : '搜索结果还在返回…';
    if (list._box !== box || list._emptyMsg !== msg) _searchPanelEmpty(list, box, msg);
    return;
  }
  // 列表只增长：同一批结果里新到的页面直接追加，已渲染的条目不再重建，
  // 用户正在看结果时不会被重置滚动位置。
  const same = list._box === box && list._items === items && !(list._count > items.length);
  if (!same) {
    const top = list.scrollTop;
    list.textContent = '';
    list._box = box;
    list._items = items;
    list._count = 0;
    list._emptyMsg = '';
    items.forEach((it, i) => list.appendChild(_searchResultNode(it, i)));
    list._count = items.length;
    list.scrollTop = top;
  } else {
    while (list._count < items.length) {
      list.appendChild(_searchResultNode(items[list._count], list._count));
      list._count += 1;
    }
  }
  if (box && box._pendingTarget) _searchFocusTarget(box, box._pendingTarget);
}
function openSearchPanel(box, target) {
  const panel = $('#search-panel');
  if (!panel) return;
  // 1280 左右同时开搜索栏（340）+ 检查器（320）会把聊天区挤到 400px 以下
  if (window.innerWidth < 1400 && window.uiShell && typeof window.uiShell.closeInspector === 'function') {
    window.uiShell.closeInspector();
  }
  const prev = _searchPanelBox;
  if (prev && prev !== box) {
    prev.classList.remove('active');
    const ph = prev.querySelector('.think-head');
    if (ph) ph.setAttribute('aria-expanded', 'false');
  }
  _searchPanelBox = box || null;
  if (box) box._pendingTarget = Number(target) || 0;
  renderSearchPanel(box);
  panel.classList.add('open');
  panel.setAttribute('aria-hidden', 'false');
  if (box) {
    box.classList.add('active');
    const head = box.querySelector('.think-head');
    if (head) head.setAttribute('aria-expanded', 'true');
  }
  // 焦点放到面板本身（而不是关闭按钮）：键盘用户可直接 Tab 到结果 / 关闭，
  // 也不会在鼠标点击后在 ✕ 上留一个突兀的焦点环。
  try { panel.focus({ preventScroll: true }); } catch (e) { panel.focus(); }
}
function closeSearchPanel(restoreFocus) {
  const panel = $('#search-panel');
  if (!panel) return;
  const prev = _searchPanelBox;
  if (prev) {
    prev.classList.remove('active');
    const head = prev.querySelector('.think-head');
    if (head) head.setAttribute('aria-expanded', 'false');
  }
  panel.classList.remove('open');
  panel.setAttribute('aria-hidden', 'true');
  _searchPanelBox = null;
  if (restoreFocus && prev) {
    const head = prev.querySelector('.think-head');
    if (head && head.isConnected) {
      try { head.focus({ preventScroll: true }); } catch (e) { head.focus(); }
    }
  }
}
/* 正文里的 [n] 变成可点击的来源索引：点击展开该条消息的搜索结果侧栏并定位。
   只在消息本身带搜索 trace 时才装饰，普通正文里的 [1] 保持原样。 */
function decorateCitations(root, box) {
  if (!root || !box) return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
  const targets = [];
  let node;
  while ((node = walker.nextNode())) {
    const p = node.parentElement;
    if (!p || p.closest('a, button, pre, code, script, style, .katex, .math, .md-toc')) continue;
    if (!/\[\d{1,3}\]/.test(node.nodeValue || '')) continue;
    targets.push(node);
  }
  targets.forEach((tn) => {
    const text = tn.nodeValue || '';
    const frag = document.createDocumentFragment();
    const re = /\[(\d{1,3})\]/g;
    let last = 0;
    let m;
    while ((m = re.exec(text))) {
      if (m.index > last) frag.appendChild(document.createTextNode(text.slice(last, m.index)));
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'cite-ref';
      b.dataset.cite = m[1];
      b.textContent = m[0];
      b.title = '查看来源 ' + m[1];
      frag.appendChild(b);
      last = m.index + m[0].length;
    }
    if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
    tn.parentNode.replaceChild(frag, tn);
  });
}
document.addEventListener('click', (e) => {
  const btn = e.target && e.target.closest && e.target.closest('.cite-ref');
  if (!btn) return;
  const row = btn.closest('.msg.ai');
  const box = row && row.querySelector('.search-trace');
  if (!box) return;
  e.preventDefault();
  openSearchPanel(box, Number(btn.dataset.cite) || 0);
});
// 缓存命中率：命中的 token 本来就是输入的一部分，所以分母用 prompt。
// 没有命中 / 输入为 0 时返回空串，调用处直接拼在后面。
function cacheHitPct(cached, prompt) {
  const c = Number(cached) || 0;
  const p = Number(prompt) || 0;
  if (c <= 0 || p <= 0) return '';
  const pct = Math.round(Math.max(0, Math.min(100, (c / p) * 100)) * 10) / 10;
  return '（' + pct + '%）';
}
// 输出完成的系统时间（本地时区）：排查「这轮到底什么时候结束的」比浏览器相对时间可靠。
// 带日期：跨天回看历史时，只显示时分秒分不清是哪一天。
function clockText(ts) {
  const n = Number(ts) || 0;
  if (n <= 0) return '';
  const d = new Date(n * 1000);
  if (!Number.isFinite(d.getTime())) return '';
  const p = (v) => String(v).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
    ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}
// 结束原因 → 时间行的标签：中断 / 失败时不能再写「完成」，否则会被误认为正常跑完
function endLabel(kind) {
  const k = String(kind || '');
  if (!k || k === 'done') return '完成';
  if (k === 'stopped' || k === 'paused' || k === 'budget') return '停止';
  return '失败';
}
// 用量行：拆成「标签 + 数值」的行，窄栏里按组换行，不再被 pre-line 拆成一堆碎字。
// usage.prompt 是整回合「每轮输入相加」的累计值，不是单次请求。
// timing.total_ms：从用户发出指令（服务端收到请求）到整轮输出完成，精确到毫秒。
function usageRows(u, doneAt, calls, timing, endKind) {
  const ms = Number(timing && timing.total_ms) || 0;
  const f = (n) => (n || 0).toLocaleString('en-US');
  const rows = [];
  if (u) {
    const head = [];
    if (u.model) head.push(['模型', u.model]);
    const n = Number(calls) || 0;
    if (n > 0) head.push(['调用', n + ' 次']);
    if (ms > 0) head.push(['耗时', (ms / 1000).toFixed(1) + ' 秒']);
    if (head.length) rows.push(head);
    rows.push([['输入', f(u.prompt)], ['输出', f(u.completion)], ['合计', f(u.total)]]);
    if (u.cached) {
      const uncached = Math.max(0, Number(u.prompt || 0) - Number(u.cached || 0));
      const row = [['缓存', f(u.cached) + cacheHitPct(u.cached, u.prompt)], ['未命中', f(uncached)]];
      if (u.last_prompt) row.push(['末轮', f(u.last_prompt)]);
      rows.push(row);
    }
  } else if (ms > 0) {
    rows.push([['耗时', (ms / 1000).toFixed(1) + ' 秒']]);
  }
  const t = clockText(doneAt);
  if (t) rows.push([[endLabel(endKind), t]]);
  return rows;
}
function usageTitle(u, timing) {
  const base = '总输入是整回合累计（每次调用都会重发完整上下文）；' + '缓存命中已包含在输入里，计费只按未命中部分；末轮输入是最后一次请求的输入大小。';
  const ms = Number(timing && timing.total_ms) || 0;
  return ms > 0
    ? base + '完成耗时从服务端收到指令算起，包含工具执行与等待审批的时间，精确到毫秒。'
    : base;
}
// 统一入口：结构化数值 + 悬停解释一起设置，避免各调用点重复。
function setUsage(el, u, doneAt, calls, timing, endKind) {
  if (!el) return;
  el.textContent = '';
  usageRows(u, doneAt, calls, timing, endKind).forEach((row) => {
    const line = document.createElement('span');
    line.className = 'ug-row';
    row.forEach((pair) => {
      const item = document.createElement('span');
      item.className = 'ug';
      const k = document.createElement('i');
      k.className = 'ug-k';
      k.textContent = pair[0];
      const v = document.createElement('span');
      v.className = 'ug-v';
      v.textContent = pair[1];
      item.appendChild(k);
      item.appendChild(v);
      line.appendChild(item);
    });
    el.appendChild(line);
  });
  el.title = usageTitle(u, timing);
  el._usageInfo = {
    u: u || null, doneAt: Number(doneAt) || 0, calls: Number(calls) || 0, timing: timing || null, endKind: endKind || '',
  };
  if (typeof refreshRunFooter === 'function' && el._ownerRow) refreshRunFooter(el._ownerRow);
}
// 这一回合实际调用模型几次：优先逐轮明细条数，其次 rounds（旧消息）。
function usageCalls(m) {
  const t = (m && m.timing) || {};
  const rd = t.rounds_detail || [];
  return rd.length || Number(t.rounds) || 0;
}
/* ---------- Agent：工具卡片 / 提问卡片 ---------- */
const TOOL_LABELS = {
  list_dir: ['folder', '列目录'], read_file: ['note', '读文件'], read_files: ['note', '读取'], search_files: ['search', '搜索文件'],
  search_code: ['search', '语义检索'], repo_map: ['list', '仓库结构'], fetch_url: ['globe', '抓取网页'],
  attachment_read: ['note', '读取附件'], 'memory.apply': ['brain', '写入记忆'], memory_apply: ['brain', '写入记忆'],
  'note.search': ['search', '检索笔记'], 'note.read': ['note', '读笔记'],
  write_file: ['pencil', '写文件'], edit_file: ['pencil', '修改文件'],
  multi_edit: ['pencil', '修改'], make_dir: ['folder-plus', '新建目录'], archify: ['branch', '架构图'],
  move_file: ['box', '移动'], delete_file: ['trash', '删除'], ask_user: ['question', '提问'], finish: ['check', '声明完成'],
  run_command: ['terminal', '运行命令'], render_check: ['image', '渲染自检'], computer_open: ['globe', '打开网页'],
  computer_see: ['search', '查看页面'], computer_act: ['pencil', '页面操作'], computer_read: ['list', '读取页面'],
  computer_shot: ['image', '页面截图'], computer_windows: ['list', '桌面窗口'], set_reminder: ['history', '定时提醒'],
  lsp_diagnostics: ['check-square', '类型检查'], lsp_definition: ['branch', '跳转定义'],
  lsp_references: ['search', '查找引用'], lsp_rename: ['pencil', '语义重命名'],
  git_status: ['branch', 'Git 状态'], git_diff: ['history', 'Git 改动'],
  git_log: ['history', '提交历史'], git_commit: ['check', 'Git 提交'], explore: ['search', '并行探索'], delegate: ['brain', '子代理团队'],
  apply_worktree: ['check', '回写子代理改动'],
};
// 步骤组摘要：按「动作 + 数量」聚合，比「读文件×3」更像人话（对齐 Trae 的 trace 文案）
const TOOL_SUMMARY = {
  list_dir: (n) => '查看 ' + n + ' 个目录', read_file: (n) => '读取 ' + n + ' 个文件', read_files: (n) => '批量读取 ' + n + ' 次',
  search_files: (n) => '搜索 ' + n + ' 次', search_code: (n) => '语义检索 ' + n + ' 次', repo_map: (n) => '查看结构 ' + n + ' 次',
  fetch_url: (n) => '抓取 ' + n + ' 个网页', attachment_read: (n) => '读取 ' + n + ' 个附件',
  'memory.apply': (n) => '写入记忆 ' + n + ' 次', 'note.search': (n) => '检索笔记 ' + n + ' 次',
  'note.read': (n) => '读取笔记 ' + n + ' 次', write_file: (n) => '写入 ' + n + ' 个文件', edit_file: (n) => '修改 ' + n + ' 个文件',
  make_dir: (n) => '新建 ' + n + ' 个目录', move_file: (n) => '移动 ' + n + ' 个文件', delete_file: (n) => '删除 ' + n + ' 个文件',
  run_command: (n) => '执行 ' + n + ' 条命令', render_check: (n) => '渲染自检 ' + n + ' 次', computer_open: (n) => '打开 ' + n + ' 个页面',
  computer_see: (n) => '查看页面 ' + n + ' 次', computer_act: (n) => '页面操作 ' + n + ' 次',
  computer_read: (n) => '读取页面 ' + n + ' 次', computer_shot: (n) => '页面截图 ' + n + ' 次',
  computer_windows: (n) => '列出窗口 ' + n + ' 次', set_reminder: (n) => '设置 ' + n + ' 个提醒',
  lsp_diagnostics: (n) => '类型检查 ' + n + ' 次', lsp_definition: (n) => '跳转定义 ' + n + ' 次',
  lsp_references: (n) => '查找引用 ' + n + ' 次', lsp_rename: (n) => '语义重命名 ' + n + ' 次',
  git_status: (n) => '查看 Git 状态 ' + n + ' 次', git_diff: (n) => '查看改动 ' + n + ' 个文件', git_log: (n) => '查看提交历史 ' + n + ' 次',
  git_commit: (n) => 'Git 提交 ' + n + ' 次',
};
// 运行中「正在…」用的动词（要短，后面直接跟参数）
const TOOL_VERBS = {
  list_dir: '查看目录', read_file: '读取', search_files: '搜索', write_file: '写入',
  edit_file: '修改', make_dir: '新建目录', move_file: '移动', delete_file: '删除',
  set_reminder: '设置提醒', search_code: '检索', repo_map: '查看结构', run_command: '执行', render_check: '渲染自检',
  computer_open: '打开网页', computer_see: '查看页面', computer_act: '操作页面', computer_read: '读取页面', computer_shot: '页面截图',
  computer_windows: '桌面窗口', lsp_diagnostics: '类型检查', lsp_definition: '跳转定义', lsp_references: '查找引用', lsp_rename: '语义重命名',
  git_status: '查看 Git 状态', git_diff: '查看改动', git_log: '查看提交历史', git_commit: 'Git 提交',
};
function toolArgText(name, args) {
  args = args || {};
  if (name === 'run_command') {
    return (Array.isArray(args.argv) ? args.argv.join(' ') : '') || args.cmd || args.command || '';
  }
  if (name === 'read_files') {
    const paths = Array.isArray(args.paths) ? args.paths : (args.path ? [args.path] : []);
    return paths.map(String).filter(Boolean).join('  ');
  }
  if (name === 'multi_edit') {
    const paths = Array.isArray(args.edits)
      ? args.edits.map((e) => e && e.path).filter(Boolean)
      : (args.path ? [args.path] : []);
    return [...new Set(paths.map(String))].join('  ');
  }
  if (name === 'move_file') return (args.from || '') + ' → ' + (args.to || '');
  if (name === 'computer_open') return args.url || '';
  if (name === 'computer_act') {
    return [args.target, args.action, args.ref != null ? '[' + args.ref + ']' : '', args.value]
      .filter((x) => x !== '' && x != null).join(' ');
  }
  if (name === 'computer_see') return args.target || '';
  if (name === 'computer_shot') return args.target || '';
  if (name === 'computer_read') return [args.kind || 'console', args.target].filter(Boolean).join(' ');
  if (name === 'render_check') return [args.path, args.viewport].filter(Boolean).join('   ');
  if (name === 'search_files') return [args.pattern, args.glob].filter(Boolean).join('   ');
  if (name === 'lsp_rename') {
    return [args.path, args.symbol && (args.symbol + ' → ' + (args.new_name || ''))].filter(Boolean).join('   ');
  }
  if (String(name).startsWith('lsp_')) {
    return [args.path, args.line && ('第 ' + args.line + ' 行'), args.symbol].filter(Boolean).join('   ');
  }
  if (name === 'git_commit') return String(args.message || '').replace(/\n/g, ' ');
  return args.path || '';
}
// 能定位到具体文件的工具 → 其路径在工具卡里渲染成可点击链接（点了切到 IDE 打开）
const TOOL_PATH_TOOLS = ['read_file', 'write_file', 'edit_file', 'delete_file', 'render_check',
  'lsp_diagnostics', 'lsp_definition', 'lsp_references', 'lsp_rename', 'git_diff'];
// Git 高危子命令：与后端 agent._cmd_kind 的高风险集合保持一致（只用于前端标注）
const GIT_RISK_SUBS = ['checkout', 'restore', 'reset', 'clean', 'push', 'switch', 'rebase'];
function toolGitInfo(name, args) {
  if (name !== 'run_command') return null;
  args = args || {};
  let argv = args.argv;
  if (typeof argv === 'string') argv = argv.split(/\s+/).filter(Boolean);
  if (!Array.isArray(argv) || !argv.length) {
    const cmd = String(args.cmd || args.command || '').trim();
    argv = cmd ? cmd.split(/\s+/).filter(Boolean) : [];
  }
  if (!argv.length) return null;
  const exe = String(argv[0]).replace(/\\/g, '/').split('/').pop().toLowerCase();
  if (exe !== 'git' && exe !== 'git.exe') return null;
  let sub = '';
  for (let i = 1; i < argv.length; i += 1) {
    const t = String(argv[i]);
    if (t.startsWith('-')) continue;
    sub = t;
    break;
  }
  sub = sub || 'git';
  return { sub: sub, risk: GIT_RISK_SUBS.includes(sub.toLowerCase()) };
}
async function openGitPanel() {
  if (typeof setUiMode === 'function') await setUiMode('ide');
  if (typeof ideSwitchSide === 'function') ideSwitchSide('git');
  if (typeof gitRefresh === 'function') gitRefresh();
}
function toolArgHtml(name, args) {
  args = args || {};
  const link = (p) => '<a class="tool-path" data-path="' + escapeHtml(String(p)) +
    '" title="在 IDE 中打开">' + escapeHtml(String(p)) + '</a>';
  if (name === 'move_file') {
    if (args.from || args.to) return (args.from ? link(args.from) : '') + ' → ' + (args.to ? link(args.to) : '');
  } else if (name === 'read_files') {
    const paths = Array.isArray(args.paths) ? args.paths : (args.path ? [args.path] : []);
    if (paths.length) return paths.map((p) => link(p)).join('  ');
  } else if (name === 'multi_edit') {
    const paths = Array.isArray(args.edits)
      ? args.edits.map((e) => e && e.path).filter(Boolean)
      : (args.path ? [args.path] : []);
    const uniq = [...new Set(paths.map(String))];
    if (uniq.length) return uniq.map((p) => link(p)).join('  ');
  } else if (TOOL_PATH_TOOLS.includes(name) && args.path) {
    return link(args.path);
  }
  return escapeHtml(toolArgText(name, args));
}
// 点工具卡里的路径：切到 IDE 模式并在应用内打开该文件
async function openToolPath(path) {
  if (!path) return;
  const rel = String(path).replace(/\\/g, '/');
  await setUiMode('ide');
  await openIdeFile(rel);
}
/* ---------------- 正文里的路径：双击在 IDE 打开 ----------------
   Trae 里点文件路径会直接跳到编辑器；这里对齐成「双击」，避免和选词 / 复制冲突。
   识别范围：带常见扩展名的路径（`app/api/chat.py`、`D:\p\index.html`、`foo.ts:42`）。 */
const PATH_EXT_RE = new RegExp('\\.(?:py|pyi|js|mjs|cjs|jsx|ts|tsx|json|jsonc|md|markdown|mdx|html?|xhtml|css|scss|sass|less|vue|svelte|txt|ya?ml|toml|ini|cfg|conf|'
  + 'xml|svg|sql|sh|ps1|bat|cmd|c|cc|cpp|cxx|h|hh|hpp|hxx|cs|java|kt|kts|scala|go|rs|rb|php|lua|r|jl|swift|dart|proto|gradle|cmake|lock|log|csv|tsv|ipynb|pdf|'
  + 'png|jpe?g|gif|webp|bmp|ico|mp[34]|wav|woff2?|ttf|otf|docx?|xlsx?|pptx?)$', 'i');
function parsePathSelection(raw) {
  let t = String(raw || '').trim();
  if (!t || t.length > 300) return null;
  t = t.replace(/^[\s`'"“”‘’()\[\]<>]+/, '')
       .replace(/[\s`'"“”‘’()\[\]<>，。；：、！？]+$/, '');
  if (!t || /\s/.test(t)) return null;
  const m = /^(.*?):(\d+)(?::\d+)?$/.exec(t) || /^(.*?)#L(\d+)$/i.exec(t);
  const path = (m ? m[1] : t).replace(/\\/g, '/');
  const line = m ? (parseInt(m[2], 10) || 0) : 0;
  if (!path || /^[a-z]+:\/\//i.test(path)) return null;   // URL 不是文件
  if (!PATH_EXT_RE.test(path)) return null;
  return { path: path, line: line };
}
/* 会话工作目录 / 相对路径解析（Codex 风格）：
   聊天里的相对路径先按 沙箱根 → 会话项目根 / 同消息绝对链接的祖先目录 → 沙箱内路径后缀
   依次找。解析成功的项目根记进 localStorage，后续同会话的相对路径优先按它解析。 */
const CHAT_PATH_BASE_KEY = 'gm.chat.pathbase.v1';
function chatPathBaseMap() {
  try {
    const obj = JSON.parse(localStorage.getItem(CHAT_PATH_BASE_KEY) || '{}');
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
  } catch (e) { return {}; }
}
function chatPathBaseGet(sid) {
  return String(chatPathBaseMap()[String(sid || '')] || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}
function chatPathBaseSet(sid, base) {
  const id = String(sid || '');
  const b = String(base || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!id || !b) return;
  const map = chatPathBaseMap();
  if (map[id] === b) return;
  map[id] = b;
  try { localStorage.setItem(CHAT_PATH_BASE_KEY, JSON.stringify(map)); } catch (e) { /* 存储不可用时忽略 */ }
}
/* 同一条消息里的绝对文件链接（如已生成的成片）所在目录及其祖先，作为相对路径的候选项目根。 */
function chatPathMessageBases(el, sandbox) {
  const out = [];
  const root = String(sandbox || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const row = el && el.closest ? el.closest('.msg') : null;
  if (!row || !root) return out;
  const addDirs = (file) => {
    const p = String(file || '').replace(/\\/g, '/');
    if (!/^[A-Za-z]:\//.test(p) || p.toLowerCase().indexOf(root.toLowerCase() + '/') !== 0) return;
    const parts = p.slice(root.length + 1).split('/').filter(Boolean);
    parts.pop();
    while (parts.length) {
      const dir = parts.join('/');
      if (dir && !out.includes(dir)) out.push(dir);
      parts.pop();
    }
  };
  row.querySelectorAll('a.file-link[data-file]').forEach((a) => addDirs(a.dataset && a.dataset.file));
  return out;
}
async function resolveChatRelativePath(rel, el) {
  const s = curSession();
  const sid = String(state.sessions.current || '');
  const sb = (s && s.sandbox) || '';
  const rawRel = String(rel || '').replace(/\\/g, '/');
  if (!sid || !sb || !rawRel || /^[A-Za-z]:\//.test(rawRel)) return { path: rawRel, resolved: false };
  const bases = [];
  // 当前消息里的绝对链接（本次项目）优先于上次记住的项目根，避免跨项目同名误开。
  chatPathMessageBases(el, sb).forEach((b) => { if (!bases.includes(b)) bases.push(b); });
  const saved = chatPathBaseGet(sid);
  if (saved && !bases.includes(saved)) bases.push(saved);
  try {
    const r = await api('/api/sandbox/resolve', { session_id: sid, path: rawRel, bases: bases.slice(0, 8) });
    if (r && r.ok) {
      if (r.path) {
        if (r.base) chatPathBaseSet(sid, r.base);
        return { path: String(r.path), resolved: true };
      }
      if (Array.isArray(r.candidates) && r.candidates.length) {
        return { path: '', resolved: false, ambiguous: true, candidates: r.candidates.map(String) };
      }
    }
  } catch (e) { /* 网络异常 / 旧服务端：保持原行为 */ }
  return { path: rawRel, resolved: false };
}
async function openPathFromText(raw, el) {
  const hit = parsePathSelection(raw);
  if (!hit) return false;
  const s = curSession();
  const sb = (s && s.sandbox) || '';
  let rel = hit.path;
  if (sb && /^[A-Za-z]:\//.test(rel)) {
    const root = sb.replace(/\\/g, '/').replace(/\/+$/, '');
    if (rel.toLowerCase().indexOf(root.toLowerCase() + '/') === 0) {
      rel = rel.slice(root.length + 1);     // 沙箱内的绝对路径 → 相对路径，树里才能定位
    }
  } else if (sb && rel) {
    const res = await resolveChatRelativePath(rel, el);
    if (res.ambiguous) {
      toast('找到多个同名文件，无法确定要打开哪个：' + res.candidates.slice(0, 4).join('、'), 'error');
      return true;
    }
    if (res.resolved) rel = res.path;
  }
  if (typeof setUiMode !== 'function' || typeof openIdeFile !== 'function') return false;
  try {
    if (state.uiMode !== 'ide') await setUiMode('ide');
    await openIdeFile(rel);
    if (hit.line && typeof ideRevealLine === 'function') ideRevealLine(rel, hit.line);
    return true;
  } catch (e) {
    toast('打开失败：' + (e && e.message ? e.message : e), 'error');
    return true;
  }
}
/* 行内代码只在确认是路径后才挂「可双击」样式，普通代码片段不受影响 */
function decoratePathCode(el) {
  if (!el || el.dataset.pathReady) return;
  el.dataset.pathReady = '1';
  const hit = parsePathSelection(el.textContent || '');
  if (!hit) return;
  el.classList.add('path-jump');
  el.title = '双击在 IDE 中打开：' + hit.path + (hit.line ? ':' + hit.line : '');
}
function onChatPathDblClick(e) {
  if (!e.target || !e.target.closest || !e.target.closest('#chat')) return;
  if (e.target.closest('button, a, input, textarea, pre code, .tool-card, .ide-preview')) return;
  const code = e.target.closest('code.inline');
  // 优先用整段行内代码（双击只会选中一个词，路径会被 / 切开）；否则用选中的文本
  let text = code ? (code.textContent || '') : '';
  if (!text) {
    try { text = String((window.getSelection() || {}).toString() || ''); } catch (err) { text = ''; }
  }
  if (!parsePathSelection(text)) return;
  e.preventDefault();
  openPathFromText(text, code || e.target);
}
/* Trae 式文件链接：回答里 `[名](file:///绝对路径#L12)` 单击在 IDE 打开。
   沙箱内的绝对路径先转成相对路径；沙箱外的文件不打开（IDE 只认沙箱内）。 */
async function openFileLink(a) {
  const raw = String((a && a.dataset && a.dataset.file) || '').trim();
  if (!raw) return;
  const line = parseInt((a.dataset && a.dataset.line) || '', 10) || 0;
  const s = curSession();
  const sb = (s && s.sandbox) || '';
  let rel = raw.replace(/\\/g, '/');
  if (sb && /^[A-Za-z]:\//.test(rel)) {
    const root = sb.replace(/\\/g, '/').replace(/\/+$/, '');
    if (rel.toLowerCase().indexOf(root.toLowerCase() + '/') === 0) {
      rel = rel.slice(root.length + 1);
    } else {
      toast('这个文件不在当前沙箱内，无法在 IDE 打开');
      return;
    }
  } else if (sb && rel) {
    const res = await resolveChatRelativePath(rel, a);
    if (res.ambiguous) {
      toast('找到多个同名文件，无法确定要打开哪个：' + res.candidates.slice(0, 4).join('、'), 'error');
      return;
    }
    if (res.resolved) rel = res.path;
  }
  if (typeof setUiMode !== 'function' || typeof openIdeFile !== 'function') return;
  try {
    if (state.uiMode !== 'ide') await setUiMode('ide');
    await openIdeFile(rel);
    if (line && typeof ideRevealLine === 'function') ideRevealLine(rel, line);
  } catch (e) {
    toast('打开失败：' + (e && e.message ? e.message : e), 'error');
  }
}
document.addEventListener('click', (e) => {
  const a = e.target && e.target.closest ? e.target.closest('a.file-link') : null;
  if (!a) return;
  e.preventDefault();
  e.stopPropagation();
  openFileLink(a);
}, true);
document.addEventListener('mouseover', (e) => {
  const el = e.target && e.target.closest && e.target.closest('#chat code.inline');
  if (el) decoratePathCode(el);
}, true);
document.addEventListener('dblclick', onChatPathDblClick, true);
function fmtToolMs(ms) {
  ms = parseInt(ms, 10) || 0;
  return ms >= 1000 ? (ms / 1000).toFixed(1) + 's' : ms + 'ms';
}
/* ---------- 执行计划卡（Plan / TODO） ----------
   模型通过 update_plan 工具维护；这里只负责把最新计划画成一张可折叠清单。 */
const PLAN_MARK = { done: '✓', doing: '●', pending: '○', blocked: '!' };
/* ---------------- 复盘：把模型常写的 Python dict / JSON / 标签文本统一成三段 ----------------
   典型输入：
     {'实际结果': '...', '与计划偏差': '...', '可复用经验': '...'}
   目标输出：实际结果 / 与计划的偏差 / 可复用经验 三段，而不是把整串对象原样贴出来。 */
const RETRO_LABELS = {
  '实际结果': ['实际结果', 'ok'], '结果': ['实际结果', 'ok'], '与计划的偏差': ['与计划的偏差', 'warn'], '与计划偏差': ['与计划的偏差', 'warn'],
  '偏差': ['与计划的偏差', 'warn'], '可复用经验': ['可复用经验', 'accent'], '经验': ['可复用经验', 'accent'],
};
function retroMeta(key) {
  const hit = RETRO_LABELS[String(key || '').trim()];
  return hit ? { label: hit[0], tone: hit[1] }
             : { label: String(key || '').trim(), tone: 'muted' };
}
function retroSectionsFromObj(obj) {
  const out = [];
  const seen = new Set();
  Object.keys(obj || {}).forEach((key) => {
    let text = String(obj[key] == null ? '' : obj[key]).trim();
    if (!text) return;
    // ①②③ 这类编号本来就是列表：在它们前面断行，扫读更顺
    text = text.replace(/[；;]\s*(?=[①②③④⑤⑥⑦⑧⑨])/g, '\n');
    const meta = retroMeta(key);
    if (seen.has(meta.label)) return;
    seen.add(meta.label);
    out.push({ key: meta.label, label: meta.label, text: text, tone: meta.tone });
  });
  return out;
}
// Python repr：单引号 key/value，可能含 \n / \' 转义；严格失败时走宽松切分。
function parsePyDictStrict(text) {
  let i = 0;
  const n = text.length;
  const skip = () => { while (i < n && /\s/.test(text[i])) i++; };
  const readStr = () => {
    const quote = text[i++];
    let out = '';
    while (i < n) {
      const ch = text[i++];
      if (ch === '\\') {
        const nx = text[i++] || '';
        if (nx === 'n') out += '\n';
        else if (nx === 't') out += '\t';
        else if (nx === 'r') out += '\r';
        else out += nx;
      } else if (ch === quote) {
        return out;
      } else {
        out += ch;
      }
    }
    return out;
  };
  const obj = {};
  skip();
  if (text[i] !== '{') return null;
  i++;
  while (i < n) {
    skip();
    if (text[i] === '}') return obj;
    if (text[i] !== "'" && text[i] !== '"') return null;
    const key = readStr();
    skip();
    if (text[i] !== ':') return null;
    i++;
    skip();
    if (text[i] === "'" || text[i] === '"') {
      obj[key] = readStr();
    } else {
      const start = i;
      while (i < n && text[i] !== ',' && text[i] !== '}') i++;
      obj[key] = text.slice(start, i).trim();
    }
    skip();
    if (text[i] === ',') { i++; continue; }
    if (text[i] === '}') return obj;
    return null;
  }
  return null;
}
function parsePyDictLoose(text) {
  const re = /['"]([^'"]+)['"]\s*:/g;
  const marks = [];
  let m;
  while ((m = re.exec(text))) {
    marks.push({ key: m[1], keyStart: m.index, valueStart: re.lastIndex });
  }
  if (!marks.length) return null;
  const obj = {};
  marks.forEach((mark, idx) => {
    const end = idx + 1 < marks.length ? marks[idx + 1].keyStart : text.length;
    let val = text.slice(mark.valueStart, end).trim().replace(/,\s*$/, '').trim();
    if ((val[0] === "'" && val[val.length - 1] === "'") || (val[0] === '"' && val[val.length - 1] === '"')) {
      val = val.slice(1, -1);
    } else if (val[0] === "'" || val[0] === '"') {
      val = val.slice(1);                    // 被截断的最后一段
    }
    val = val.replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\'/g, "'").replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    obj[mark.key] = val.trim();
  });
  return obj;
}
function parseLabeledRetro(text) {
  const keys = Object.keys(RETRO_LABELS).sort((a, b) => b.length - a.length);
  const re = new RegExp('(' + keys.join('|') + ')\\s*[:：]\\s*', 'g');
  const marks = [];
  let m;
  while ((m = re.exec(text))) {
    marks.push({ key: m[1], keyStart: m.index, valueStart: re.lastIndex });
  }
  if (!marks.length) return null;
  const obj = {};
  marks.forEach((mark, idx) => {
    const end = idx + 1 < marks.length ? marks[idx + 1].keyStart : text.length;
    obj[mark.key] = text.slice(mark.valueStart, end).trim().replace(/[；;]\s*$/, '').trim();
  });
  return obj;
}
function parsePlanRetro(text) {
  if (text && typeof text === 'object' && !Array.isArray(text)) return retroSectionsFromObj(text);
  const raw = String(text || '').trim();
  if (!raw) return [];
  if (raw[0] === '{') {
    try {
      const json = JSON.parse(raw);
      if (json && typeof json === 'object' && !Array.isArray(json)) return retroSectionsFromObj(json);
    } catch (e) { /* 继续按 Python repr 解析 */ }
    const py = parsePyDictStrict(raw) || parsePyDictLoose(raw);
    if (py) return retroSectionsFromObj(py);
  }
  const labeled = parseLabeledRetro(raw);
  if (labeled) return retroSectionsFromObj(labeled);
  return [{ key: 'raw', label: '', text: raw, tone: 'raw' }];
}
function planRetroHtml(text) {
  const secs = parsePlanRetro(text);
  if (!secs.length) return '';
  const head = '<div class="plan-retro-head"><span class="plan-retro-ico" aria-hidden="true">✦</span><span>复盘</span><span class="plan-retro-tag">收尾</span></div>';
  if (secs.length === 1 && secs[0].key === 'raw') {
    return '<div class="plan-retro">' + head
      + '<div class="plan-retro-body"><div class="plan-retro-text">'
      + escapeHtml(secs[0].text) + '</div></div></div>';
  }
  const body = secs.map((sec) => '<div class="plan-retro-sec ' + sec.tone + '"><div class="plan-retro-label"><i aria-hidden="true"></i>'
    + escapeHtml(sec.label) + '</div>'
    + '<div class="plan-retro-text">' + escapeHtml(sec.text) + '</div></div>').join('');
  return '<div class="plan-retro">' + head
    + '<div class="plan-retro-body">' + body + '</div></div>';
}
function buildPlanCard(plan, collapsed) {
  const card = document.createElement('div');
  card.className = 'plan-card';
  card.innerHTML = '<div class="plan-head">' + '<span class="plan-ico">' + icon('check-square') + '</span>' +
      '<span class="plan-title"></span><span class="plan-delta-count"></span>' +
      '<span class="tool-caret">' + icon('chevron') + '</span>' +
    '</div><div class="plan-progress" aria-hidden="true"><i></i></div><div class="plan-sub"></div>' +
    '<div class="plan-body"></div>';
  const head = card.querySelector('.plan-head');
  const body = card.querySelector('.plan-body');
  const toggle = () => {
    const next = !foldIsOpen(card, 'collapsed');
    foldTransition(card, body, next, { cls: 'collapsed' });
    // 记住这是用户自己开合的：之后新计划到达时保持当前状态
    card._userCollapsed = !next;
    head.setAttribute('aria-expanded', next ? 'true' : 'false');
  };
  head.addEventListener('click', toggle);
  makeClickable(head, toggle, '展开 / 收起执行计划');
  planFill(card, plan || { steps: [] });
  if (collapsed) {
    card.classList.add('collapsed');
    head.setAttribute('aria-expanded', 'false');
  } else {
    head.setAttribute('aria-expanded', 'true');
  }
  return card;
}
/* 计划 diff：比较「上一版 → 这一版」，标出这次具体改了哪几步。
   返回 { map: {id: {label, cls}}, added, changed, removed }；没有基准时全空。 */
function planDiff(prev, next) {
  const out = { map: {}, added: 0, changed: 0, removed: 0 };
  const before = Array.isArray(prev) ? prev : ((prev && prev.steps) || []);
  const after = Array.isArray(next) ? next : ((next && next.steps) || []);
  if (!before.length || !after.length) return out;
  const old = {};
  before.forEach((s) => { if (s && s.id != null) old[String(s.id)] = s; });
  const now = {};
  after.forEach((s) => { if (s && s.id != null) now[String(s.id)] = s; });
  after.forEach((s) => {
    const id = String((s && s.id) || '');
    if (!id) return;
    const p = old[id];
    if (!p) { out.map[id] = { label: '新增', cls: 'new' }; out.added += 1; return; }
    const bits = [];
    const st = String(s.status || '');
    if (String(p.status || '') !== st) {
      bits.push(st === 'done' ? '完成'
        : st === 'blocked' ? '受阻'
          : st === 'doing' ? '进行中' : '重置');
    }
    if (String(p.text || '') !== String(s.text || '')) bits.push('改写');
    if (String(p.verify || '') !== String(s.verify || '')) bits.push('验收');
    if (String(p.ref || '') !== String(s.ref || '')) bits.push('引用');
    if (String(p.milestone || '') !== String(s.milestone || '')) bits.push('移组');
    if (String((p.deps || []).join(',')) !== String((s.deps || []).join(','))) bits.push('依赖');
    if (String((p.accept || []).join(',')) !== String((s.accept || []).join(','))) bits.push('验收项');
    if (bits.length) { out.map[id] = { label: bits.join('·'), cls: 'mod' }; out.changed += 1; }
  });
  before.forEach((s) => {
    const id = String((s && s.id) || '');
    if (id && !now[id]) out.removed += 1;
  });
  return out;
}
function planStepHtml(s, delta) {
  const st = (s && s.status) || 'pending';
  const verify = (s && s.verify) ? String(s.verify) : '';
  const ref = (s && s.ref) ? String(s.ref) : '';
  const accept = (s && Array.isArray(s.accept)) ? s.accept.filter(Boolean).join(' ') : '';
  const d = delta || null;
  return '<div class="plan-step ' + st + (d ? ' changed ' + d.cls : '') + '"'
      + ' data-pid="' + escapeHtml(String((s && s.id) || '')) + '">' +
      '<span class="plan-mark">' + (PLAN_MARK[st] || PLAN_MARK.pending) + '</span>' +
      '<span class="plan-text">' + escapeHtml((s && s.text) || '') + '</span>' +
      (accept ? '<span class="plan-accept" title="关联的验收项">⚑ ' + escapeHtml(accept) + '</span>' : '') +
      (d ? '<span class="plan-delta ' + d.cls + '">' + escapeHtml(d.label) + '</span>' : '') +
      (verify ? '<span class="plan-verify">↳ ' + escapeHtml(verify) + '</span>' : '') +
      (ref ? '<span class="plan-ref">↗ ' + escapeHtml(ref) + '</span>' : '') + '</div>';
}
function planFill(card, plan) {
  // 兼容旧调用：plan 直接是 steps 数组
  const isArr = Array.isArray(plan);
  const steps = isArr ? plan : ((plan && plan.steps) || []);
  // 同一版计划重复到达时不重画：否则刚闪出来的改动徽标会被擦掉
  if (card._diffBase && JSON.stringify(card._diffBase) === JSON.stringify(isArr ? steps : plan)) return;
  const mss = isArr ? [] : ((plan && plan.milestones) || []);
  const rev = Number(!isArr && plan && plan.revision) || 1;
  const goal = (!isArr && plan && plan.goal) || '';
  const doneWhen = (!isArr && plan && plan.done_when) || [];
  const log = (!isArr && plan && plan.log) || {};
  const diff = planDiff(card._diffBase, isArr ? steps : plan);
  card._diffBase = isArr ? steps : plan;
  const done = steps.filter((s) => s.status === 'done').length;
  const doing = steps.find((s) => s.status === 'doing');
  const blocked = steps.filter((s) => s.status === 'blocked').length;
  const pct = steps.length ? Math.round((done / steps.length) * 100) : 0;
  const next = steps.find((s) => s.status === 'pending');
  const title = card.querySelector('.plan-title');
  const doingMs = doing ? mss.find((m) => m.id === doing.milestone) : null;
  if (title) {
    let t = done === steps.length && steps.length
      ? '执行计划 · 已完成'
      : '执行计划 · ' + done + '/' + steps.length + ' 步';
    if (rev > 1) t += ' · v' + rev;
    title.textContent = t;
    card.title = goal || '';
  }
  // 计划推进时同步输入区提示（长任务不必上翻找「第几步」）
  if (typeof cmpUpdateHint === 'function') {
    try { cmpUpdateHint(); } catch (e) { /* 提示刷新失败不影响计划卡 */ }
  }
  // 副标题只留最关键的一行：正在做什么 > 目标 > 下一步（不在折叠时也被藏起来）
  const subEl = card.querySelector('.plan-sub');
  if (subEl) {
    let sub = '';
    if (steps.length && done === steps.length) {
      sub = blocked ? blocked + ' 步受阻，其余已完成' : '全部步骤已完成';
    } else if (doing) {
      sub = '正在：' + (doingMs ? (doingMs.id || '') + ' ' + (doingMs.title || '') + ' · ' : '')
        + (doing.text || '');
    } else if (goal) {
      sub = '目标：' + goal;
    } else if (next) {
      sub = '下一步：' + (next.text || '');
    }
    if (blocked && !(steps.length && done === steps.length)) sub += (sub ? ' · ' : '') + blocked + ' 步受阻';
    subEl.textContent = sub;
    subEl.title = sub;
    subEl.style.display = sub ? '' : 'none';
  }
  const bar = card.querySelector('.plan-progress i');
  if (bar) {
    bar.style.width = pct + '%';
    bar.parentNode.title = done + '/' + steps.length + '（' + pct + '%）';
  }
  card.classList.toggle('plan-blocked', blocked > 0);
  // 本次改动：头部一行小字 + 具体步骤上的徽标（步骤徽标在 planStepHtml 里）
  const deltaEl = card.querySelector('.plan-delta-count');
  if (deltaEl) {
    const bits = [];
    if (diff.added) bits.push('新增 ' + diff.added);
    if (diff.changed) bits.push('改动 ' + diff.changed);
    if (diff.removed) bits.push('删除 ' + diff.removed);
    deltaEl.textContent = bits.length ? '本次 ' + bits.join(' · ') : '';
    deltaEl.style.display = bits.length ? '' : 'none';
  }
  const body = card.querySelector('.plan-body');
  if (body) {
    let html = '';
    if (goal) {
      html += '<div class="plan-meta"><div class="plan-goal">目标：'
        + escapeHtml(goal) + '</div></div>';
    }
    if (diff.removed) html += '<div class="plan-delta-note">本次删除了 ' + diff.removed + ' 步</div>';
    if (mss.length) {
      const used = new Set();
      mss.forEach((m) => {
        const ss = steps.filter((s) => s.milestone === m.id);
        ss.forEach((s) => used.add(s));
        if (!ss.length) return;
        const d = ss.filter((s) => s.status === 'done').length;
        const blocked = ss.some((s) => s.status === 'blocked');
        const cls = d === ss.length ? ' done' : (blocked ? ' blocked' : (ss.some((s) => s.status === 'doing') ? ' doing' : ''));
        html += '<div class="plan-ms' + cls + '">'
          + '<div class="plan-ms-head"><span class="plan-ms-id">' + escapeHtml(m.id || '') + '</span>'
          + '<span class="plan-ms-title">' + escapeHtml(m.title || '') + '</span>'
          + '<span class="plan-ms-count">' + d + '/' + ss.length + '</span></div>'
          + (m.done_when ? '<div class="plan-ms-done">验收：' + escapeHtml(m.done_when) + '</div>' : '')
          + ss.map((s) => planStepHtml(s, diff.map[String(s.id || '')])).join('')
          + '</div>';
      });
      const rest = steps.filter((s) => !used.has(s));
      if (rest.length) html += rest.map((s) => planStepHtml(s, diff.map[String(s.id || '')])).join('');
    } else {
      html += steps.map((s) => planStepHtml(s, diff.map[String(s.id || '')])).join('');
    }
    // 完成判据 / 复盘属于「收尾信息」：默认收起，避免计划卡一开始就过长
    const retro = (!isArr && plan && plan.retro) ? plan.retro : '';
    if (doneWhen.length || retro) {
      let extra = '';
      if (doneWhen.length) {
        const dw = doneWhen.slice(0, 4).map((x) => '<li>' + escapeHtml(String(x)) + '</li>').join('');
        extra += '<div class="plan-done-when"><span>完成判据</span><ul>' + dw + '</ul></div>';
      }
      if (retro) extra += planRetroHtml(retro);
      html += '<details class="plan-extra"><summary>完成判据与复盘</summary>' + extra + '</details>';
    }
    const logs = [].concat((log.decisions || []).slice(-3).map((x) => '决策：' + (x.text || '')))
      .concat((log.discoveries || []).slice(-3).map((x) => '发现：' + (x.text || '')));
    if (logs.length) {
      html += '<details class="plan-log"><summary>变更记录（' + logs.length + '）</summary>'
        + logs.map((x) => '<div class="plan-log-item">' + escapeHtml(x) + '</div>').join('')
        + '</details>';
    }
    body.innerHTML = html;
  }
  card.classList.toggle('all-done', steps.length > 0 && done === steps.length);
}
// 流式更新：同一个 row 复用同一张卡，只刷新内容
/** 卡片优先插到正文上方；没有可用正文节点时退回行尾。 */
function insertBeforeContent(row, card) {
  if (row._content && row._content.parentNode === row._wrap) {
    row._wrap.insertBefore(card, row._content);
  } else if (row._wrap) {
    row._wrap.appendChild(card);
  }
}
/** 复核类卡片插到工具区之后；没有工具区就接到行尾。 */
function insertAfterToolsBox(row, wrap, card) {
  if (row._toolsBox && row._toolsBox.parentNode === wrap) wrap.insertBefore(card, row._toolsBox.nextSibling);
  else wrap.appendChild(card);
}
function planRender(row, plan, note) {
  if (!row) return;
  const isArr = Array.isArray(plan);
  const steps = isArr ? plan : ((plan && plan.steps) || []);
  if (!steps.length) return;
  const full = isArr ? { steps: steps } : plan;
  let card = row._planCard;
  if (!card) {
    card = buildPlanCard(full, true);
    insertBeforeContent(row, card);     // 计划在正文上方
    row._planCard = card;
    row._planNote = note || '';
  }
  if (full && full.carried) planMarkCarried(card);
  planFill(card, full);
  row._planSteps = steps;
  row._plan = full;
  state.lastPlan = steps;          // 输入框上方的审阅提示栏要展开「任务项」
  setSessionPlan(full);            // 右侧检查器的计划面板同步进度
  // 同一会话只留一张「活卡」：续跑接管后旧块的卡自动折叠，避免两张展开的卡同时存在
  planMarkLive(card);
  window.gmCallHook('applyRunEnvelope', row, full);
}
/* 继承卡标记：接管 / 续跑新起的行里，计划是从上一轮继承来的，标题旁挂一个「续」徽标 */
function planMarkCarried(card) {
  if (!card || card._carried) return;
  card._carried = true;
  card.classList.add('plan-carried');
  const head = card.querySelector('.plan-head');
  const title = card.querySelector('.plan-title');
  if (!head || !title) return;
  const badge = document.createElement('span');
  badge.className = 'plan-carried-badge';
  badge.textContent = '续';
  badge.title = '从上一轮继承的计划';
  head.insertBefore(badge, title.nextSibling);
}
/* 旧卡：折叠 + 标注「已续至最新输出」；历史仍在，点开可看。
   instant：历史渲染时直接落成折叠态，不播动画——动画会在定位之后继续改高度，
   把窗口从恢复的位置带到中间。 */
function planSupersede(card, instant) {
  if (!card || card.classList.contains('plan-superseded')) return;
  const body = card.querySelector('.plan-body');
  if (instant) {
    if (card._foldAnim) {
      card._foldAnim.onfinish = null;
      card._foldAnim.oncancel = null;
      try { card._foldAnim.cancel(); } catch (e) { /* 忽略 */ }
      card._foldAnim = null;
    }
    if (body) {
      body.style.display = '';
      body.style.maxHeight = '';
      body.style.overflow = '';
    }
    card.classList.add('collapsed');
    card._foldOpen = false;
  } else {
    foldTransition(card, body, false, { cls: 'collapsed' });
  }
  card.classList.add('plan-superseded');
  const head = card.querySelector('.plan-head');
  if (head) head.setAttribute('aria-expanded', 'false');
  if (head && !card.querySelector('.plan-superseded-note')) {
    const note = document.createElement('span');
    note.className = 'plan-superseded-note';
    note.textContent = '已续至最新输出';
    head.insertBefore(note, card.querySelector('.tool-caret') || null);
  }
}
/* 当前会话只允许一张展开的活卡：新事件指向哪张，其它卡就收起来 */
function planMarkLive(card) {
  if (!card || !card.parentNode) return;
  const chat = $('#chat');
  if (!chat) return;
  chat.querySelectorAll('.plan-card').forEach((other) => {
    if (other !== card) planSupersede(other);
  });
}
/* 渲染完历史：最新那条计划保留（默认收起），更早的卡收成「已续至最新输出」。
   instant：渲染历史时用，立即落态（折叠会改高度，必须赶在定位之前完成）。 */
function planSweepHistory(instant) {
  const chat = $('#chat');
  if (!chat) return;
  const cards = Array.prototype.slice.call(chat.querySelectorAll('.plan-card'));
  if (cards.length < 2) return;
  const live = cards[cards.length - 1];
  cards.forEach((c) => { if (c !== live) planSupersede(c, instant); });
}
/* 接管 / 续跑新建一行时，先把当前计划「继承」过来：
   不让新块空着等模型下一次 update_plan，进度从这里就能继续看。 */
function planSeedFromSession(row) {
  if (!row || row._planCard) return false;
  const s = (typeof curSession === 'function') ? curSession() : null;
  const msgs = (s && s.messages) || [];
  let plan = null;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const p = msgs[i] && msgs[i].plan;
    if (p && Array.isArray(p.steps) && p.steps.length) { plan = p; break; }
  }
  if (!plan && (state.lastPlan || []).length) plan = { steps: state.lastPlan };
  if (!plan) return false;
  planRender(row, Object.assign({}, plan, { carried: true }));
  return true;
}
/* 切会话 / 刷新后恢复「任务」面板：取当前会话最后一条带 plan 的消息。
   实时 plan 事件只覆盖正在生成的这一轮，历史里必须从落库消息重建，
   否则会出现「当前会话有计划却显示没有」或「显示上一个会话的旧计划」。 */
function planSyncFromSession(s) {
  const msgs = (s && s.messages) || [];
  let plan = null;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const p = msgs[i] && msgs[i].plan;
    if (p && Array.isArray(p.steps) && p.steps.length) { plan = p; break; }
  }
  // 正在生成的那一轮：落库历史可能还落后，优先用 live 数据里的计划
  const livePlan = s && state.live && state.live[s.id] && state.live[s.id].plan;
  if (livePlan && Array.isArray(livePlan.steps) && livePlan.steps.length) plan = livePlan;
  state.lastPlan = (plan && plan.steps) || [];
  state.sessionPlanReview = '';
  setSessionPlan(plan, true);
  if (typeof ideReviewTipRefresh === 'function') ideReviewTipRefresh();
}
/* ============================================================
   右侧检查器：计划面板
   ------------------------------------------------------------
   消息里的计划卡适合「回看」，但用户要的是随时知道整体进度。
   这里把当前会话最新的完整计划常驻在检查器里：进度条、正在做、接下来、
   全部步骤；点步骤会定位到消息里的那张卡。计划更新时给检查器一个红点，
   不强行抢焦点。
   ============================================================ */
let _planPanelSig = '';
function setSessionPlan(plan, silent) {
  const ok = plan && Array.isArray(plan.steps) && plan.steps.length;
  state.sessionPlan = ok ? plan : null;
  const p = state.sessionPlan;
  const sig = p ? JSON.stringify([p.revision || 1, p.goal || '',
    (p.steps || []).map((s) => s.id + ':' + s.status).join('|'), ]) : '';
  const changed = sig !== _planPanelSig;
  _planPanelSig = sig;
  planPanelSync(changed && !silent);
}
function planPanelNotify() {
  const insp = $('#inspector');
  const open = !!(insp && !insp.classList.contains('hidden'));
  const active = document.querySelector('.insp-tab.active');
  const onPlan = !!(active && active.dataset.itab === 'plan');
  if (open && onPlan) return;              // 正在看计划页：重绘就够了
  const btn = $('#btn-inspector');
  if (btn) btn.classList.add('has-dot');
  const tab = document.querySelector('.insp-tab[data-itab="plan"]');
  if (tab) tab.classList.add('has-dot');
}
function planPanelSync(notify) {
  // 检查器收起时不重画（计划事件可能很频繁）；下次打开计划页会按最新状态渲染
  const insp = $('#inspector');
  if (insp && !insp.classList.contains('hidden')) planPanelRender();
  if (notify) planPanelNotify();
}
function planPanelStepHtml(s, msById, withMs) {
  const st = (s && s.status) || 'pending';
  const ms = withMs && s && msById[s.milestone];
  return '<button type="button" class="insp-plan-step ' + st + '"'
    + ' data-pid="' + escapeHtml(String((s && s.id) || '')) + '"'
    + ' title="' + escapeHtml(String((s && s.text) || '')) + '">'
    + '<span class="mark">' + (PLAN_MARK[st] || PLAN_MARK.pending) + '</span>'
    + '<span class="txt">' + escapeHtml(String((s && s.text) || '')) + '</span>'
    + (ms ? '<span class="ms">' + escapeHtml(String(ms.id || '')) + '</span>' : '')
    + '</button>';
}
function planPanelRender() {
  const box = $('#insp-plan');
  if (!box) return;
  const plan = state.sessionPlan;
  const steps = (plan && plan.steps) || [];
  if (!steps.length) {
    box.innerHTML = '<p class="insp-plan-empty">本会话还没有执行计划。多步任务开始时，规划者会自动给出草案，由主代理落成计划卡。</p>';
    return;
  }
  const done = steps.filter((s) => s.status === 'done').length;
  const blocked = steps.filter((s) => s.status === 'blocked').length;
  const doing = steps.find((s) => s.status === 'doing') || null;
  const total = steps.length;
  const pct = Math.round((done / total) * 100);
  const allDone = done === total;
  const msById = {};
  (plan.milestones || []).forEach((m) => { if (m && m.id) msById[m.id] = m; });
  const next = steps.filter((s) => s !== doing && s.status !== 'done' && s.status !== 'blocked').slice(0, 4);
  const review = !!state.sessionPlanReview;
  let html = '<div class="insp-plan-head">';
  if (plan.goal) {
    html += '<div class="insp-plan-goal" title="' + escapeHtml(String(plan.goal)) + '">'
      + escapeHtml(String(plan.goal)) + '</div>';
  }
  html += '<div class="insp-plan-bar' + (allDone ? ' all-done' : '') + '" title="'
    + done + '/' + total + '（' + pct + '%）"><i style="width:' + pct + '%"></i></div>';
  html += '<div class="insp-plan-metrics">'
    + '<span>完成 <b>' + done + '</b></span>'
    + (doing ? '<span class="doing">进行 <b>1</b></span>' : '')
    + (blocked ? '<span class="blocked">受阻 <b>' + blocked + '</b></span>' : '')
    + '<span>共 <b>' + total + '</b> 步</span></div></div>';
  if (review) {
    html += '<div class="insp-plan-review"><b>计划待你批准</b><span>确认后开始执行</span><button type="button" id="insp-plan-review-go">去审批</button></div>';
  }
  if (doing) {
    const m = msById[doing.milestone];
    const meta = [m ? (m.id || '') + ' ' + (m.title || '') : '', doing.verify || ''].filter(Boolean).join(' · ');
    html += '<div class="insp-plan-current"><div class="insp-plan-label">正在做</div>'
      + '<div class="insp-plan-current-text">' + escapeHtml(String(doing.text || '')) + '</div>'
      + (meta ? '<div class="insp-plan-current-meta">' + escapeHtml(meta) + '</div>' : '')
      + '</div>';
  } else {
    html += '<div class="insp-plan-current' + (allDone ? ' done' : '') + '">'
      + '<div class="insp-plan-label">' + (allDone ? '状态' : '下一步') + '</div><div class="insp-plan-current-text">'
      + (allDone ? '全部步骤已完成'
        : escapeHtml(String((next[0] && next[0].text) || '等待模型补充步骤')))
      + '</div></div>';
  }
  if (next.length) {
    html += '<div class="insp-plan-next"><div class="insp-plan-label">接下来</div>'
      + next.map((s) => planPanelStepHtml(s, msById, false)).join('') + '</div>';
  }
  html += '<details class="insp-plan-all"><summary>全部步骤（' + total + '）</summary>'
    + steps.map((s) => planPanelStepHtml(s, msById, true)).join('') + '</details>';
  if (plan.retro) {
    const retro = String(plan.retro).replace(/\s+/g, ' ').trim();
    html += '<div class="insp-plan-retro" title="' + escapeHtml(retro) + '">复盘：'
      + escapeHtml(retro.length > 160 ? retro.slice(0, 160) + '…' : retro) + '</div>';
  }
  html += '<div class="insp-plan-foot"><span>v' + (plan.revision || 1) + '</span><button type="button" id="insp-plan-locate">定位计划卡</button></div>';
  box.innerHTML = html;
  box.querySelectorAll('[data-pid]').forEach((b) => {
    b.onclick = () => planPanelLocate(b.dataset.pid);
  });
  const loc = box.querySelector('#insp-plan-locate');
  if (loc) loc.onclick = () => planPanelLocate('');
  const go = box.querySelector('#insp-plan-review-go');
  if (go) go.onclick = () => planPanelLocateReview();
}
function planPanelLocate(pid) {
  const chat = $('#chat');
  if (!chat) return;
  const cards = chat.querySelectorAll('.plan-card');
  const card = cards.length ? cards[cards.length - 1] : null;
  if (!card) { toast('消息里还没有计划卡'); return; }
  const runFold = card.closest('.process-fold.collapsed');
  if (runFold) {
    const rb = runFold.querySelector('.process-fold-body');
    if (typeof syncRunSheet === 'function') syncRunSheet(runFold, true);
    if (rb) foldTransition(runFold, rb, true, { cls: 'collapsed' });
    const rh = runFold.querySelector('.process-fold-head');
    if (rh) rh.setAttribute('aria-expanded', 'true');
    if (typeof syncFoldAria === 'function') syncFoldAria(runFold);
  }
  if (card.classList.contains('collapsed')) {
    foldTransition(card, card.querySelector('.plan-body'), true, { cls: 'collapsed' });
  }
  let target = card;
  if (pid) target = Array.prototype.find.call(card.querySelectorAll('.plan-step'), (n) => n.dataset.pid === pid) || card;
  try { target.scrollIntoView({ block: 'center', behavior: GM_SMOOTH }); } catch (e) { /* 忽略 */ }
  target.classList.add('insp-flash');
  setTimeout(() => target.classList.remove('insp-flash'), 1200);
}
function planPanelLocateReview() {
  const chat = $('#chat');
  if (!chat) return;
  const cards = chat.querySelectorAll('.plan-review-card');
  const card = cards.length ? cards[cards.length - 1] : null;
  if (!card) { toast('审批已经结束'); return; }
  if (card.classList.contains('collapsed')) {
    foldTransition(card, card.querySelector('.plan-review-body'), true, { cls: 'collapsed' });
  }
  try { card.scrollIntoView({ block: 'center', behavior: GM_SMOOTH }); } catch (e) { /* 忽略 */ }
  card.classList.add('insp-flash');
  setTimeout(() => card.classList.remove('insp-flash'), 1200);
}
window.uiInspectorSyncPlan = planPanelSync;
window.planPanelSet = (plan) => setSessionPlan(plan, true);
// 本轮结束：全部完成时收起（用户自己展开过的保持不变）
function planAutoCollapse(row) {
  const card = row && row._planCard;
  const steps = (row && row._planSteps) || [];
  if (!card || !steps.length || !steps.every((s) => s.status === 'done')) return;
  if (card._userCollapsed === false) return;
  // 用户正在悬停 / 选中卡片内容时不要自动收走
  if (typeof foldAutoCollapseBlocked === 'function' && foldAutoCollapseBlocked(card)) return;
  foldTransition(card, card.querySelector('.plan-body'), false, { cls: 'collapsed' });
  planPanelSync(false);
  const head = card.querySelector('.plan-head');
  if (head) head.setAttribute('aria-expanded', 'false');
}
/* ---------- 计划审批卡（Claude 式 plan mode）----------
   计划第一次出现时后端会挂起，等这里批准 / 提意见 / 逐条改步骤。
   回答后卡片留在原地当记录；批准之后的计划微调不会再弹。 */
function planReviewRender(row, obj) {
  const wrap = row && row._wrap;
  if (!wrap) return;
  if (row._planReviewCard) row._planReviewCard.remove();
  const plan = (obj && obj.plan) || row._plan || {};
  const steps = Array.isArray(plan.steps) ? plan.steps : [];
  const card = document.createElement('div');
  card.className = 'plan-review-card';
  card._rid = (obj && obj.rid) || '';
  if (card._rid) card.dataset.pendingPlan = card._rid;
  const head = document.createElement('div');
  head.className = 'plan-review-head';
  head.innerHTML = '<span class="plan-review-ico">' + icon('check-square') + '</span><span class="plan-review-title">计划待你批准 · 可逐条修改</span><span class="plan-review-state"></span>'
    + '<span class="plan-review-caret">' + icon('chevron') + '</span>';
  const toggle = () => {
    const next = !foldIsOpen(card, 'collapsed');
    foldTransition(card, card.querySelector('.plan-review-body'), next, { cls: 'collapsed' });
    head.setAttribute('aria-expanded', next ? 'true' : 'false');
  };
  head.onclick = toggle;
  makeClickable(head, toggle, '展开 / 收起计划审批');
  card.appendChild(head);
  const body = document.createElement('div');
  body.className = 'plan-review-body';
  const list = document.createElement('div');
  list.className = 'plan-review-list';
  steps.forEach((s) => {
    const item = document.createElement('div');
    item.className = 'plan-review-item';
    const tag = document.createElement('span');
    tag.className = 'plan-review-id';
    tag.textContent = s.id || '';
    const ta = document.createElement('textarea');
    ta.className = 'plan-review-text';
    ta.rows = 1;
    ta.value = s.text || '';
    ta.dataset.id = s.id || '';
    ta.dataset.status = s.status || 'pending';
    ta.dataset.milestone = s.milestone || '';
    ta.dataset.verify = s.verify || '';
    item.appendChild(tag);
    item.appendChild(ta);
    list.appendChild(item);
  });
  const comment = document.createElement('textarea');
  comment.className = 'plan-review-comment';
  comment.rows = 2;
  comment.placeholder = '写一句意见让模型重排计划（留空 = 只批准）';
  body.appendChild(list);
  body.appendChild(comment);
  const acts = document.createElement('div');
  acts.className = 'plan-review-actions';
  const ok = document.createElement('button');
  ok.type = 'button';
  ok.className = 'plan-review-ok';
  ok.textContent = '批准并执行';
  const re = document.createElement('button');
  re.type = 'button';
  re.className = 'plan-review-replan';
  re.textContent = '按意见重排';
  acts.appendChild(ok);
  acts.appendChild(re);
  body.appendChild(acts);
  card.appendChild(body);
  const fit = () => {
    list.querySelectorAll('.plan-review-text').forEach((t) => {
      t.style.height = 'auto';
      t.style.height = Math.max(26, t.scrollHeight) + 'px';
    });
    comment.style.height = 'auto';
    comment.style.height = Math.max(40, comment.scrollHeight) + 'px';
  };
  // 单行 textarea 会被内部滚动截掉上半行：按内容自动撑高，避免文字被遮挡
  list.addEventListener('input', (e) => {
    const t = e.target;
    if (!t || !t.classList || !t.classList.contains('plan-review-text')) return;
    t.style.height = 'auto';
    t.style.height = Math.max(26, t.scrollHeight) + 'px';
  });
  comment.addEventListener('input', () => {
    comment.style.height = 'auto';
    comment.style.height = Math.max(40, comment.scrollHeight) + 'px';
  });
  const settle = (text, cls) => {
    card.classList.add(cls || 'settled');
    releaseInteractionFocus(card);
    state.sessionPlanReview = '';
    planPanelSync(false);
    // 交互完就收起：卡片留在原地当记录，但不再占一屏
    foldTransition(card, body, false, { cls: 'collapsed' });
    head.setAttribute('aria-expanded', 'false');
    const stateEl = card.querySelector('.plan-review-state');
    if (stateEl) stateEl.textContent = text;
    if (acts.parentNode) acts.remove();
    comment.disabled = true;
    list.querySelectorAll('.plan-review-text').forEach((t) => { t.disabled = true; });
  };
  card._settle = settle;
  const send = (action) => {
    const edited = Array.from(list.querySelectorAll('.plan-review-text')).map((t) => ({
      id: t.dataset.id, text: t.value, status: t.dataset.status, milestone: t.dataset.milestone, verify: t.dataset.verify,
    }));
    const text = comment.value.trim();
    if (action === 'comment' && !text) {
      toast('先写一句要改什么，再让模型重排');
      comment.focus();
      return;
    }
    ok.disabled = true;
    re.disabled = true;
    api('/api/plan/review', {
      session_id: state.sessions.current, rid: card._rid, action: action, comment: text,
      steps: action === 'approve' ? edited : null,
    }).then((r) => {
      if (!r || !r.ok) {
        ok.disabled = false;
        re.disabled = false;
        toast((r && r.error) || '提交失败');
        return;
      }
      settle(action === 'approve' ? '已批准，开始执行…' : '已提交意见，等模型重排…', action === 'approve' ? 'approved' : 'replan');
    }).catch((e) => {
      ok.disabled = false;
      re.disabled = false;
      toast('提交失败：' + e);
    });
  };
  ok.onclick = () => send('approve');
  re.onclick = () => send('comment');
  // 计划审批卡是交互卡：置顶在 Run Header 上方并保持展开，不进入过程折叠。
  card.classList.remove('collapsed');
  card.querySelectorAll('.plan-review-body').forEach((b) => b.classList.remove('collapsed'));
  pinInteractionCard(wrap, card);
  row._planReviewCard = card;
  if (obj && obj.plan) setSessionPlan(obj.plan, true);
  state.sessionPlanReview = card._rid;
  planPanelSync(true);
  try { requestAnimationFrame(fit); } catch (e) { fit(); }
  setTimeout(fit, 60);               // 字体 / 布局稳定后再量一次
  try { card.scrollIntoView({ block: 'nearest' }); } catch (e) { /* 老浏览器忽略 */ }
}
function planReviewDone(row, obj) {
  const card = row && row._planReviewCard;
  if (!card || typeof card._settle !== 'function') return;
  state.sessionPlanReview = '';
  planPanelSync(false);
  const a = String((obj && obj.action) || '');
  card._settle(a === 'comment' ? '已提交意见，等模型重排…' : '已批准，开始执行…', a === 'comment' ? 'replan' : 'approved');
}
/* ---------- 验收子代理判定卡（结构化 acceptance_reviews：独立复核记录卡） ---------- */
function reviewReportList(reports) {
  const arr = Array.isArray(reports) ? reports : (reports ? [reports] : []);
  return arr.filter((r) => r && typeof r === 'object');
}
function reviewReportBodyHtml(report) {
  const crit = Array.isArray(report.criteria) ? report.criteria : [];
  const gaps = Array.isArray(report.gaps) ? report.gaps : [];
  const sug = Array.isArray(report.suggestions) ? report.suggestions : [];
  const critHtml = crit.map((c) => {
    const okc = !!c.passed;
    const evText = String(c.evidence || '');
    const ev = evText
      ? '<span class="review-ev" title="' + escapeHtml(evText) + '">' + escapeHtml(evText) + '</span>'
      : '';
    return '<div class="review-crit' + (okc ? '' : ' bad') + '">'
      + '<span class="review-mark">' + (okc ? '✓' : '✗') + '</span>'
      + '<span class="review-crit-text">' + escapeHtml(String(c.criterion || '')) + '</span>'
      + ev + '</div>';
  }).join('');
  const listHtml = (label, items) => (items.length
    ? '<div class="review-gaps"><b>' + label + '</b><ul>'
      + items.map((g) => '<li>' + escapeHtml(String(g)) + '</li>').join('') + '</ul></div>'
    : '');
  return (critHtml ? '<div class="review-crits">' + critHtml + '</div>' : '')
    + listHtml('差距', gaps)
    + listHtml('建议', sug)
    + (report.next_action
      ? '<div class="review-next">下一步：' + escapeHtml(String(report.next_action)) + '</div>'
      : '');
}
/* 构建单张可折叠「复核记录」卡：多条报告合成一张，头部显示最终判定，展开后按次列出。 */
function buildReviewCard(reports) {
  const list = reviewReportList(reports);
  if (!list.length) return null;
  const latest = list[list.length - 1];
  const pass = !!latest.passed;
  const critCount = (Array.isArray(latest.criteria) ? latest.criteria : []).length;
  const gapCount = (Array.isArray(latest.gaps) ? latest.gaps : []).length;
  const metaBits = [];
  if (critCount) metaBits.push(critCount + ' 项检查');
  if (gapCount) metaBits.push(gapCount + ' 条差距');
  if (list.length > 1) metaBits.push('共复核 ' + list.length + ' 次');
  const card = document.createElement('div');
  card.className = 'review-card review-fold collapsed ' + (pass ? 'pass' : 'fail');
  card.dataset.verdict = pass ? 'pass' : 'fail';
  const head = document.createElement('button');
  head.type = 'button';
  head.className = 'review-head';
  head.setAttribute('aria-expanded', 'false');
  head.innerHTML = '<span class="review-ico">' + icon(pass ? 'check' : 'alert') + '</span>'
    + '<span class="review-verdict">复核记录 · ' + (pass ? '验收通过' : '验收未通过') + '</span>'
    + (latest.model ? '<span class="review-model">' + escapeHtml(String(latest.model)) + '</span>' : '')
    + (metaBits.length ? '<span class="review-meta">' + escapeHtml(metaBits.join(' · ')) + '</span>' : '')
    + '<span class="review-caret" aria-hidden="true">▾</span>';
  const body = document.createElement('div');
  body.className = 'review-body';
  if (list.length > 1) {
    body.innerHTML = list.map((rep, i) => ('<div class="review-attempt ' + (rep.passed ? 'pass' : 'fail') + '">'
      + '<div class="review-attempt-head">第 ' + (i + 1) + ' 次复核 · '
      + (rep.passed ? '通过' : '未通过') + '</div>'
      + (reviewReportBodyHtml(rep) || '<div class="review-empty">没有更多复核明细</div>')
      + '</div>'
    )).join('');
  } else {
    body.innerHTML = reviewReportBodyHtml(latest) || '<div class="review-empty">没有更多复核明细</div>';
  }
  head.onclick = () => {
    const open = card.classList.contains('collapsed');
    card.classList.toggle('collapsed', !open);
    head.setAttribute('aria-expanded', open ? 'true' : 'false');
  };
  card.appendChild(head);
  card.appendChild(body);
  return card;
}
/* L3 收尾区（Run Footer）：ensureRunEvidence / placeRunEvidence / refreshRunFooter
   统一由 web/run-footer.js 提供；.run-evidence 作为 C 区展开体内部堆栈保留。 */
function interactionCardActive(card) {
  if (!card || !card.classList) return false;
  if (card.dataset && card.dataset.done === '1') return false;
  return !(card.classList.contains('done') || card.classList.contains('allowed') || card.classList.contains('denied')
    || card.classList.contains('settled') || card.classList.contains('approved')
    || card.classList.contains('replan') || card.classList.contains('timed-out'));
}
/* 一次最多一张视觉焦点卡：待操作的最新一张高亮，其余置顶卡降级为次要样式（仍展开、不折叠）。 */
function refreshInteractionFocus(wrap) {
  if (!wrap || !wrap.querySelectorAll) return;
  const cards = Array.from(wrap.querySelectorAll(':scope > .interaction-pin'));
  if (!cards.length) return;
  let focus = null;
  for (let i = cards.length - 1; i >= 0; i -= 1) {
    if (interactionCardActive(cards[i])) { focus = cards[i]; break; }
  }
  cards.forEach((c) => {
    const isFocus = c === focus;
    c.classList.toggle('interaction-focus', isFocus);
    c.classList.toggle('interaction-secondary', !!focus && !isFocus);
  });
}
function releaseInteractionFocus(card) {
  if (!card || !card.closest) return;
  const wrap = card.closest('.content-wrap');
  if (wrap) refreshInteractionFocus(wrap);
}
/* 审批 / 计划审批卡：仍置顶到消息最上方、默认展开，绝不折叠进过程。
   提问卡不在这里处理：它作为正文流节点内联在提问发生的位置（见 buildBlocksView / stream-core splitAtAsk）。 */
function pinInteractionCard(wrap, card) {
  if (!wrap || !card || !card.classList) return;
  card.classList.add('interaction-pin');
  let last = null;
  for (let i = 0; i < wrap.children.length; i += 1) {
    const n = wrap.children[i];
    if (n !== card && n.classList && n.classList.contains('interaction-pin')) last = n;
  }
  if (last) wrap.insertBefore(card, last.nextSibling);
  else wrap.insertBefore(card, wrap.firstChild);
  refreshInteractionFocus(wrap);
}
/* 后续出现通过的复核时，早期失败节点改判「已恢复」：红色只留给最终未通过。 */
function reviewReportRecovered(reports) {
  const arr = reviewReportList(reports);
  let lastPassAt = -1;
  arr.forEach((r, i) => { if (r && r.passed) lastPassAt = i; });
  return arr.map((r, i) => !(r && r.passed) && lastPassAt > i);
}
function applyReviewNodeRecovered(node, recovered) {
  if (!node || !node.classList) return;
  node.classList.toggle('review-recovered', !!recovered);
  if (node.dataset) {
    node.dataset.verdict = recovered
      ? 'recovered' : (node.classList.contains('pass') ? 'pass' : 'fail');
  }
  const meta = node.querySelector('.review-meta');
  if (meta) {
    const base = meta.textContent.replace(/ · 已恢复$/, '');
    meta.textContent = recovered ? (base ? base + ' · 已恢复' : '已恢复') : base;
  }
}
/* 验收复核节点：时间线里只显示一行判定 + 展开证据；答案尾部另保留汇总卡。 */
function buildReviewTimelineNode(report, recovered) {
  const node = buildReviewCard([report]);
  if (!node) return null;
  node.classList.add('review-node');
  node.dataset.reviewNode = '1';
  node.setAttribute('role', 'listitem');
  const latest = report || {};
  const crit = Array.isArray(latest.criteria)
    ? latest.criteria.filter((c) => c && typeof c === 'object') : [];
  const okCount = crit.filter((c) => !!c.passed).length;
  const verdict = node.querySelector('.review-verdict');
  if (verdict) verdict.textContent = '验收复核';
  const meta = node.querySelector('.review-meta');
  if (meta && crit.length) meta.textContent = okCount + '/' + crit.length + ' 通过 · 证据 ' + crit.length + ' 项';
  applyReviewNodeRecovered(node, !!recovered);
  return node;
}
function appendReviewTimelineNode(row, report, recovered) {
  if (!row || !report) return null;
  const body = (row._flow && row._flow.isConnected)
    ? row._flow
    : ((row._flowWrap && row._flowWrap.querySelector)
      ? row._flowWrap.querySelector('.chat-flow') : null);
  if (!body) return null;
  const node = buildReviewTimelineNode(report, recovered);
  if (!node) return null;
  body.appendChild(node);
  if (!Array.isArray(row._reviewNodes)) row._reviewNodes = [];
  row._reviewNodes.push(node);
  return node;
}
/* 把复核汇总并入 Run Footer：未通过进 B 区待确认（详情默认收起），
   通过进 C 区产物与证据；旧独立卡片不再直接挂在消息尾部。 */
function renderRowReviewCards(row) {
  if (!row) return;
  if (typeof refreshRunFooter === 'function') refreshRunFooter(row);
  if (row._wrap && typeof ensureStepConnectors === 'function') ensureStepConnectors(row._wrap);
}
// replay=true：收尾重排后按已有报告重绘卡片与时间线节点，不重复记入 row._acceptanceReports。
function acceptanceReviewRender(row, report, replay) {
  if (!row || !report) return;
  if (!replay) (row._acceptanceReports = row._acceptanceReports || []).push(report);
  const list = row._acceptanceReports || [];
  const flags = reviewReportRecovered(list);
  (row._reviewNodes || []).forEach((node, i) => applyReviewNodeRecovered(node, !!flags[i]));
  renderRowReviewCards(row);
  const idx = replay ? (row._reviewNodes || []).length : list.length - 1;
  appendReviewTimelineNode(row, report, !!flags[idx]);
  if (!replay) window.gmCallHook('applyRunEnvelope', row, row._plan || null, row._runMeta || null);
}
/* ---------- 验收申诉裁决卡（主模型申诉 → 验收代理裁决） ---------- */
const CHALLENGE_LABEL = {
  env_impossible: '环境不可行', not_in_user_scope: '不在用户要求内', plan_drift: '计划已漂移', already_covered: '已被其他项覆盖',
};
function acceptanceChallengeRender(row, obj) {
  const wrap = row && row._wrap;
  if (!wrap || !obj) return;
  const items = Array.isArray(obj.challenges) ? obj.challenges : [];
  const results = Array.isArray(obj.results) ? obj.results : [];
  const byKey = {};
  results.forEach((r) => { byKey[String((r && r.criterion) || '')] = r; });
  const rows = items.map((c) => {
    const key = String((c && c.criterion) || '');
    const has = Object.prototype.hasOwnProperty.call(byKey, key);
    const r = has ? byKey[key] : {};
    const ok = has && !!r.accepted;
    const mark = has ? (ok ? '✓' : '✗') : '…';
    // 验收代理没答复的申诉按「未接受」处理：不能因为漏写就悄悄降级
    const reasonText = has ? r.reason : '验收代理未裁决，按未接受处理';
    const reason = reasonText
      ? '<span class="review-ev">' + escapeHtml(String(reasonText)) + '</span>' : '';
    return '<div class="review-crit' + (has && !ok ? ' bad' : '') + '">'
      + '<span class="review-mark">' + mark + '</span>'
      + '<span class="review-crit-text">' + escapeHtml(key)
      + ' · ' + escapeHtml(CHALLENGE_LABEL[c && c.type] || String((c && c.type) || ''))
      + '</span>' + reason + '</div>';
  }).join('');
  const arbitrate = !!obj.arbitrate;
  const card = document.createElement('div');
  card.className = 'review-card ' + (arbitrate ? 'fail' : 'pass');
  card.innerHTML = '<div class="review-head">'
      + '<span class="review-ico">' + icon(arbitrate ? 'alert' : 'check') + '</span><span class="review-verdict">'
      + (arbitrate ? '申诉未被采纳 · 需要你裁决' : '申诉已由验收代理裁决') + '</span></div>'
    + (rows ? '<div class="review-crits">' + rows + '</div>' : '');
  insertAfterToolsBox(row, wrap, card);
}
/* ---------- 计划完成判据修订卡（done_when 中途变更） ---------- */
function planRevisedRender(row, obj) {
  const wrap = row && row._wrap;
  const ch = (obj && obj.change) || null;
  if (!wrap || !ch) return;
  const oldVal = Array.isArray(ch.old) ? ch.old : [];
  const newVal = Array.isArray(ch.new) ? ch.new : [];
  const card = document.createElement('div');
  card.className = 'plan-revised-card';
  card.innerHTML = '<div class="plan-revised-head">完成判据已修订 · v'
      + escapeHtml(String((obj && obj.revision) || '')) + '</div><div class="plan-revised-body">'
    + (oldVal.length ? '<div class="plan-revised-old">原：'
      + escapeHtml(oldVal.join('；')) + '</div>' : '')
    + '<div class="plan-revised-new">新：' + escapeHtml(newVal.join('；')) + '</div>'
    + (ch.reason ? '<div class="plan-revised-reason">原因：'
      + escapeHtml(String(ch.reason)) + '</div>' : '')
    + '</div>';
  insertAfterToolsBox(row, wrap, card);
}
/* ---------- 工作流卡（run_workflow）：节点状态 + 暂停 / 继续 / 取消 ---------- */
const WF_MARK = { done: '✓', failed: '✗', skipped: '⏭', running: '●', pending: '○' };
const WF_STATUS = { running: '执行中', completed: '已完成', failed: '失败', paused: '已暂停', cancelled: '已取消', blocked: '受阻' };
function wfNodeInfo(s) {
  const bits = [];
  if (s.ms) bits.push((s.ms / 1000).toFixed(1) + 's');
  if (s.tokens) bits.push(s.tokens + 'tok');
  if (s.status === 'failed' && s.error) bits.push(s.error);
  return bits.join(' · ');
}
function wfButton(text, onClick) {
  const b = document.createElement('button');
  b.className = 'wf-btn';
  b.type = 'button';
  b.textContent = text;
  b.addEventListener('click', (e) => { e.stopPropagation(); onClick(); });
  return b;
}
async function wfPost(action, id) {
  try {
    const r = await api('/api/workflow/' + action, { id: id });
    if (!r || !r.ok) toast('操作失败（' + action + '）');
  } catch (e) { toast('操作失败：' + e); }
}
function wfResume(id) {
  toast('继续执行工作流…');
  const p = streamChat({ workflow: id, content: '继续执行工作流 ' + id });
  if (p && p.catch) p.catch((e) => toast('继续失败：' + e));
}
function workflowRender(row, wf) {
  if (!row || !wf || !wf.id) return;
  let card = row._wfCard;
  if (!card) {
    card = document.createElement('div');
    card.className = 'wf-card';
    card.innerHTML = '<div class="wf-head"><span class="wf-title"></span><span class="wf-meta"></span></div><div class="wf-body"></div><div class="wf-actions"></div>';
    insertBeforeContent(row, card);      // 工作流在正文上方
    row._wfCard = card;
  }
  const steps = wf.steps || [];
  const done = steps.filter((s) => s.status === 'done').length;
  const title = card.querySelector('.wf-title');
  if (title) title.textContent = '工作流 · ' + (wf.name || wf.id);
  const meta = card.querySelector('.wf-meta');
  if (meta) {
    const tok = (wf.used && wf.used.tokens) ? ' · ' + wf.used.tokens + ' tok' : '';
    meta.textContent = (WF_STATUS[wf.status] || wf.status || '') + ' '
      + done + '/' + steps.length + tok;
  }
  const body = card.querySelector('.wf-body');
  if (body) {
    body.innerHTML = steps.map((s) => '<div class="wf-node ' + escapeHtml(s.status || 'pending') + '">'
      + '<span class="wf-mark">' + (WF_MARK[s.status] || '○') + '</span>'
      + '<span class="wf-id">' + escapeHtml(s.id || '') + '</span>'
      + '<span class="wf-type">' + escapeHtml(s.type || '') + '</span>'
      + '<span class="wf-info">' + escapeHtml(wfNodeInfo(s)) + '</span>'
      + '</div>').join('');
  }
  const acts = card.querySelector('.wf-actions');
  if (acts) {
    acts.innerHTML = '';
    const st = wf.status || '';
    if (st === 'running') acts.appendChild(wfButton('暂停', () => wfPost('pause', wf.id)));
    if (st === 'paused' || st === 'blocked' || st === 'failed' || st === 'cancelled') {
      acts.appendChild(wfButton('继续', () => wfResume(wf.id)));
    }
    if (st === 'running' || st === 'paused') acts.appendChild(wfButton('取消', () => wfPost('cancel', wf.id)));
    acts.style.display = acts.children.length ? '' : 'none';
  }
  row._wfState = wf;
}
/* ---------- 回滚本轮 / 写入审批 ---------- */
async function turnUndo() {
  const s = curSession();
  if (!s) return;
  const pv = await fetchRollbackPreview({ session_id: s.id, scope: 'turn' });
  if (!(await rollbackConfirm({
    title: '回滚本轮所有写操作？', sub: '文件会恢复到本轮开始前的状态（对话不会回退）。', files: pv ? pv.files : [], empty: '本轮没有可回滚的文件改动。',
  }))) return;
  try {
    const r = await api('/api/agent/turn_undo', { session_id: s.id });
    if (!r || !r.ok) { toast((r && r.error) || '回滚失败'); return; }
    toast('已回滚 ' + r.done + ' 处改动' + (r.failed ? '，' + r.failed + ' 处已过期' : ''));
    if (state.uiMode === 'ide' && typeof loadIdeTree === 'function') loadIdeTree();
  } catch (e) { toast('回滚失败：' + e); }
}
// 写入 / 命令审批卡：后端在真正执行前挂起，等这里点「允许 / 拒绝」
// 「提问」是可选项：不点就不发请求、不花 token；解释由模型给出，不会执行任何操作
/* 当前挂起的审批卡（aid → card）：给全局键盘快捷方式找目标 */
const PENDING_APPROVALS = new Map();
/* 与后端 approvals.ts 的 APPROVAL_TIMEOUT 保持一致（10 分钟） */
const APPROVAL_TTL_MS = 600000;
/** 键盘快捷键的落点：优先聚焦卡，其次视口内最后一张可见卡；不可见时不动。 */
function approvalShortcutTarget() {
  const active = document.activeElement;
  const focused = active && active.closest ? active.closest('.approve-card') : null;
  if (focused) return focused;
  const vh = window.innerHeight || document.documentElement.clientHeight || 0;
  let target = null;
  PENDING_APPROVALS.forEach((c) => {
    if (!c || !c.isConnected) return;
    const r = c.getBoundingClientRect();
    if (r.height > 0 && r.bottom > 8 && r.top < vh - 8) target = c;
  });
  return target;
}
function buildApprovalCard(obj) {
  const info = TOOL_LABELS[obj.name] || [null, obj.name];
  const arg = (typeof toolArgText === 'function') ? toolArgText(obj.name, obj.args) : '';
  const reason = obj.reason ? String(obj.reason) : '';
  // 命令与浏览器操作不支持「本轮都允许」：放开一次等于交出任意代码执行权 / 任意站点访问权
  // apply_worktree 不是模型可调的工具（回写阶段专用），给它「本轮都允许」没有意义
  const canRemember = obj.name !== 'run_command' && obj.name !== 'apply_worktree' &&
    !String(obj.name || '').startsWith('computer_');
  // 「始终允许」= 往 .gm/agent-rules.json 写一条最窄的规则；
  // 持久 shell / 浏览器桌面操作不提供（等于把任意命令或任意站点一次放开）
  const canAlways = canRemember && obj.name !== 'shell' && obj.name !== 'lsp_rename';
  const card = document.createElement('div');
  card.className = 'approve-card';
  card.innerHTML = '<div class="approve-head"><span class="approve-ico">' + icon('alert') + '</span>' +
      '<span class="approve-title">等待确认：' + escapeHtml(info[1]) + (arg ? ' · ' + escapeHtml(arg) : '') + '</span></div>' +
    (reason ? '<div class="approve-reason">' + escapeHtml(reason) + '</div>' : '') +
    '<div class="approve-expiry" aria-hidden="true"></div><div class="approve-actions"><button class="approve-ok" type="button">允许</button>' +
      (canRemember ? '<button class="approve-always" type="button">本轮都允许</button>' : '') +
      (canAlways ? '<button class="approve-always-rule" type="button" ' +
        'title="把这一条写进 .gm/agent-rules.json，以后同类操作不再询问">始终允许</button>' : '') +
      '<button class="approve-no" type="button">拒绝</button><button class="approve-ask-btn" type="button">提问</button></div><div class="approve-ask" hidden>' +
      '<div class="approve-ask-note">模型解释，未执行任何操作</div><div class="approve-qa"></div><div class="approve-ask-row"><input class="approve-ask-input" type="text" maxlength="400" ' +
          'placeholder="例如：这条命令会改什么？为什么要跑它？"><button class="approve-ask-send" type="button">发送</button></div>' + '</div>';
  const askBox = card.querySelector('.approve-ask');
  const askInput = card.querySelector('.approve-ask-input');
  const askSend = card.querySelector('.approve-ask-send');
  const qaBox = card.querySelector('.approve-qa');
  const qa = [];                        // 已问过的 [{q,a}]，追问时一并回传
  card.querySelector('.approve-ask-btn').onclick = () => {
    askBox.hidden = !askBox.hidden;
    if (!askBox.hidden) askInput.focus();
  };
  const addQA = (q, a) => {
    const item = document.createElement('div');
    item.className = 'approve-qa-item';
    const qEl = document.createElement('div');
    qEl.className = 'approve-q';
    qEl.textContent = q;
    const aEl = document.createElement('div');
    aEl.className = 'approve-a';
    aEl.textContent = a;
    item.appendChild(qEl);
    item.appendChild(aEl);
    qaBox.appendChild(item);
    return aEl;
  };
  const ask = () => {
    if (askSend.disabled) return;
    const q = askInput.value.trim();
    const shown = q || '这次操作要做什么？为什么需要？会不会改动已有内容？';
    const aEl = addQA(shown, '正在询问…');
    askSend.disabled = true;
    askInput.disabled = true;
    api('/api/agent/explain', { aid: obj.aid, question: q, history: qa }).then((r) => {
        const answer = (r && r.answer) || '';
        aEl.textContent = answer || '（无回答）';
        qa.push({ q: shown, a: answer });
        askInput.value = '';
      }).catch((e) => { aEl.textContent = '解释失败：' + (e && e.message ? e.message : e); })
      .finally(() => {
        // 卡片已被允许 / 拒绝时不再恢复输入，避免误以为审批还开着
        if (!card.classList.contains('allowed') && !card.classList.contains('denied')) {
          askSend.disabled = false;
          askInput.disabled = false;
          askInput.focus();
        }
      });
  };
  askSend.onclick = ask;
  askInput.onkeydown = (e) => {
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); ask(); }
  };
  const expiryEl = card.querySelector('.approve-expiry');
  const startedAt = (() => {
    const ts = Number(obj.ts);
    if (Number.isFinite(ts) && ts > 1e12) return ts;
    if (Number.isFinite(ts) && ts > 1e9) return ts * 1000;
    return Date.now();
  })();
  let expiryTimer = 0;
  const stopExpiryTimer = () => {
    if (expiryTimer) {
      clearInterval(expiryTimer);
      expiryTimer = 0;
    }
  };
  const expireApproval = () => {
    stopExpiryTimer();
    if (obj.aid) PENDING_APPROVALS.delete(String(obj.aid));
    card.classList.add('denied');
    releaseInteractionFocus(card);
    const acts = card.querySelector('.approve-actions');
    if (acts) acts.remove();
    if (askBox) askBox.hidden = true;
    if (expiryEl) expiryEl.textContent = '已超时';
    const t = card.querySelector('.approve-title');
    if (t) t.textContent = '审批已超时：' + info[1] + (arg ? ' · ' + arg : '');
    if (card.isConnected) toast('审批已超时，已按拒绝处理');
  };
  const tickExpiry = () => {
    const left = Math.ceil((startedAt + APPROVAL_TTL_MS - Date.now()) / 1000);
    if (left <= 0) {
      expireApproval();
      return;
    }
    if (!expiryEl) return;
    const text = left >= 60
      ? Math.floor(left / 60) + ' 分 ' + (left % 60) + ' 秒'
      : left + ' 秒';
    expiryEl.textContent = '将在 ' + text + ' 后失效';
  };
  tickExpiry();
  if (expiryEl && !card.classList.contains('denied')) expiryTimer = setInterval(tickExpiry, 1000);
  const settle = (ok, remember, always) => {
    stopExpiryTimer();
    card.classList.add(ok ? 'allowed' : 'denied');
    releaseInteractionFocus(card);
    if (obj.aid) PENDING_APPROVALS.delete(String(obj.aid));
    const acts = card.querySelector('.approve-actions');
    if (acts) acts.remove();
    if (askBox) askBox.hidden = true;
    const t = card.querySelector('.approve-title');
    const head = ok
      ? (always ? '已允许（已写入项目规则）：' : (remember ? '已允许（本轮不再询问）：' : '已允许：'))
      : '已拒绝：';
    if (t) t.textContent = head + info[1] + (arg ? ' · ' + arg : '');
  };
  const send = (ok, remember, always) => {
    card.querySelectorAll('button').forEach((b) => { b.disabled = true; });
    api('/api/agent/approve', {
      // 审批卡可能来自切走前的流：优先用它自己的 sid，避免写到当前会话
      session_id: obj.sid || state.sessions.current, aid: obj.aid, ok: ok, remember: !!remember, always: !!always,
    }).then((r) => {
        if (!r || !r.ok) {
          // 审批记录已经不存在（超时 / 被别的操作处理）：不能再显示「已允许」
          stopExpiryTimer();
          card.classList.add('denied');
          releaseInteractionFocus(card);
          if (obj.aid) PENDING_APPROVALS.delete(String(obj.aid));
          const acts = card.querySelector('.approve-actions');
          if (acts) acts.remove();
          if (askBox) askBox.hidden = true;
          const t = card.querySelector('.approve-title');
          if (t) t.textContent = '审批已失效：' + info[1] + (arg ? ' · ' + arg : '');
          return toast('这次审批已失效（可能已超时或被处理）');
        }
        settle(ok, remember, always && !!r.rule);
        if (always) toast(r.rule || '已允许（本次）');
      }).catch((e) => {
        // 网络失败不代表操作已被拒绝：恢复按钮，让用户重试
        card.querySelectorAll('button').forEach((b) => { b.disabled = false; });
        toast('确认失败：' + e);
      });
  };
  card.querySelector('.approve-ok').onclick = () => send(true, false, false);
  const alwaysBtn = card.querySelector('.approve-always');
  if (alwaysBtn) alwaysBtn.onclick = () => send(true, true, false);
  const alwaysRuleBtn = card.querySelector('.approve-always-rule');
  if (alwaysRuleBtn) alwaysRuleBtn.onclick = () => send(true, true, true);
  card.querySelector('.approve-no').onclick = () => send(false, false, false);
  if (obj.aid) {
    // 记住这张卡，键盘 Y / N / A 才有落点；settle 时删掉
    PENDING_APPROVALS.set(String(obj.aid), card);
    const keys = document.createElement('div');
    keys.className = 'approve-keys';
    keys.textContent = '快捷键：Y 允许 · N 拒绝' + (canRemember ? ' · A 本轮都允许' : '');
    card.appendChild(keys);
  }
  return card;
}
/* ---------- 断线 / 刷新后重建待处理交互卡 ----------
   审批卡、提问卡、计划审批卡只随 SSE 事件出现一次；连接断了 / 页面刷新了 /
   窗口重开了就再也没有了，但服务端还在原地等。这里按 /api/interactions 的
   快照把缺的卡补回到消息流末尾。 */
let _pendingCardsSeq = 0;
function pendingCssEsc(v) {
  const s = String(v == null ? '' : v);
  return (window.CSS && CSS.escape) ? CSS.escape(s) : s.replace(/["\\]/g, '\\$&');
}
function pendingCardHost() {
  const chat = $('#chat');
  if (!chat) return null;
  let host = chat.querySelector('.pending-interactions');
  if (!host) {
    host = document.createElement('div');
    host.className = 'pending-interactions';
    chat.appendChild(host);
  }
  return host;
}
/* 提问卡唯一实例表：qid -> card。
   实时流 / 待处理快照 / blocks 重建三条路径都会建卡，只靠 DOM 上的
   data-pending-ask 去重会出现「先到的待处理卡 + 后到的实时卡」双实例；
   这里按 qid 登记，后到者接管先到者，保证同一个提问只留一张卡。 */
const ASK_CARD_REG = new Map();
function askCardAlive(qid) {
  const key = String(qid || '');
  if (!key) return null;
  const card = ASK_CARD_REG.get(key);
  if (!card) return null;
  if (!card.isConnected) { ASK_CARD_REG.delete(key); return null; }
  return card;
}
function mountAskCard(card, qid) {
  const key = String(qid || '');
  if (!card) return card;
  if (!key) return card;
  const old = askCardAlive(key);
  if (old && old !== card) {
    const oldHost = old.parentElement;
    old.remove();                            // 后到者接管，先到的实例让位
    if (oldHost && oldHost.classList.contains('pending-interactions') && !oldHost.childElementCount) oldHost.remove();
  }
  card.dataset.pendingAsk = key;
  ASK_CARD_REG.set(key, card);
  return card;
}
function releaseAskCard(qid) {
  const key = String(qid || '');
  if (key) ASK_CARD_REG.delete(key);
}
async function renderPendingCards() {
  const sid = String(state.sessions.current || '');
  const chat = $('#chat');
  if (!sid || !chat || typeof api !== 'function') return;
  const seq = ++_pendingCardsSeq;
  let items = [];
  try {
    const r = await api('/api/interactions', { session_id: sid });
    items = (r && r.items) || [];
  } catch (e) { return; }
  // 异步返回时用户可能已经切走 / 又触发了一轮
  if (seq !== _pendingCardsSeq || String(state.sessions.current || '') !== sid) return;
  // 快照里已经没有的提问卡：后端不再等待，锁成失效，避免留下一张永远“等待中”的卡
  const askQids = new Set(items.filter((it) => it && it.kind === 'ask').map((it) => String(it.qid || '')));
  if (typeof expirePendingAskCards === 'function') {
    expirePendingAskCards('服务端已不再等待这张卡（可能已取消、已停止或已超时）。需要时请重新向 AI 提问。', askQids,);
  }
  if (!items.length) return;
  const host = pendingCardHost();
  if (!host) return;
  items.forEach((it) => {
    if (it.kind === 'approval') {
      const aid = String(it.aid || '');
      if (!aid || PENDING_APPROVALS.has(aid)) return;    // 实时流已经画过
      if (chat.querySelector('[data-pending-approval="' + pendingCssEsc(aid) + '"]')) return;
      const card = buildApprovalCard({
        aid: aid, name: it.name, args: it.args || {}, reason: it.reason || '', sid: it.sid || sid,
      });
      card.dataset.pendingApproval = aid;
      host.appendChild(card);
    } else if (it.kind === 'ask') {
      const qid = String(it.qid || '');
      if (!qid || askCardAlive(qid)) return;
      if (chat.querySelector('[data-pending-ask="' + pendingCssEsc(qid) + '"]')) return;
      const meta = it.expires_at ? { expiresAt: Number(it.expires_at) * 1000 } : {};
      const card = buildAskGroup(it.questions || [], qid, meta);
      host.appendChild(mountAskCard(card, qid));
    } else if (it.kind === 'plan_review') {
      const rid = String(it.rid || '');
      if (!rid || chat.querySelector('[data-pending-plan="' + pendingCssEsc(rid) + '"]')) return;
      const row = { _wrap: host, _plan: it.plan || {} };
      planReviewRender(row, { rid: rid, plan: it.plan || {} });
      if (row._planReviewCard) row._planReviewCard.dataset.pendingPlan = rid;
    }
  });
  if (!host.childElementCount) host.remove();
  scrollToBottom();
}
/* AI 过程与各类输出默认收起：工具结果也不自动展开，用户点哪张看哪张。 */
/* collapse=true：结果默认收起，点这一行才展开 */
function buildToolCard(name, args, collapse) {
  const gi = toolGitInfo(name, args);
  const info = gi ? ['branch', 'Git · ' + gi.sub] : (TOOL_LABELS[name] || ['gear', name]);
  const card = document.createElement('div');
  card.className = 'tool-card card-base running'
    + (gi ? ' git-op' : '')
    + (gi && gi.risk ? ' git-risk' : '')
    + (collapse === false ? ' always-open' : '');
  // 完成事件（tool_done）不带 args，这里记一份，收尾时算 +/− 行数要用
  card._toolName = name;
  card._toolArgs = args;
  card.innerHTML = '<div class="tool-head">' + '<span class="tool-ico">' + icon(info[0]) + '</span>' +
      '<span class="tool-main"><span class="tool-line">' + '<span class="tool-name">' + escapeHtml(info[1]) + '</span>' +
          // 展开箭头紧跟工具名：和折叠头一致，不再固定到整行最右侧
          '<span class="tool-caret">' + icon('chevron') + '</span>' +
          (gi && gi.risk ? '<span class="tool-git-risk">高危</span>' : '') +
          '<span class="tool-arg">' + toolArgHtml(name, args) + '</span>' +
          '<span class="tool-stat"></span><span class="tool-state">执行中…</span><span class="tool-meta"></span></span><span class="tool-preview"></span></span></div><pre class="tool-result"></pre>' +
    '<div class="tool-actions"></div>';
  if (gi) {
    const hint = document.createElement('div');
    hint.className = 'tool-git-hint';
    hint.textContent = gi.risk
      ? '高危 Git 操作：可能覆盖工作区。可在 IDE「源代码管理 → AI 操作」核对。'
      : '';
    if (hint.textContent) {
      const head = card.querySelector('.tool-head');
      if (head) head.insertAdjacentElement('afterend', hint);
    }
    const acts = card.querySelector('.tool-actions');
    if (acts) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'review-btn';
      btn.textContent = '查看 Git';
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        openGitPanel();
      });
      acts.appendChild(btn);
    }
  }
  const toolHead = card.querySelector('.tool-head');
  const toolToggle = () => {
    if (!card.classList.contains('has-result')) return;
    const next = !foldIsOpen(card, 'open', true);
    toolHead.setAttribute('aria-expanded', next ? 'true' : 'false');
    foldTransition(card, card.querySelector('.tool-result'), next, {
      cls: 'open', positive: true, ms: 180,
    });
  };
  // 可访问性等结果到达后再补：没有结果的卡不是按钮，不该进 Tab 顺序。
  card._toolToggle = toolToggle;
  toolHead.addEventListener('click', toolToggle);
  // 路径可点击：切到 IDE 模式并在应用内打开（stopPropagation 避免触发上面的折叠）
  card.querySelectorAll('.tool-path').forEach((a) => {
    a.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      openToolPath(a.dataset.path);
    });
  });
  return card;
}
function addWriteActions(card, obj) {
  const act = card.querySelector('.tool-actions');
  const token = obj && obj.undo;
  if (!act || !token) return;
  const settled = (state.ideSettledTokens || {})[token];
  const _wa = obj.args || {};
  const path = String(_wa.path || _wa.to || _wa.from || '');
  const view = document.createElement('button');
  if (path && typeof reviewOpenFor === 'function') {
    view.type = 'button';
    view.className = 'tool-undo';
    view.dataset.role = 'view';
    view.dataset.reviewToken = token;
    view.textContent = '查看变更';
    view.onclick = () => reviewOpenFor(path, token);
    if (settled) { view.disabled = true; view.textContent = '已处理'; }
    act.appendChild(view);
  }
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'tool-undo';
  b.dataset.role = 'undo';
  b.dataset.reviewToken = token;
  b.textContent = '撤回';
  b.onclick = async () => {
    b.disabled = true;
    try {
      const r = await api('/api/agent/undo', { session_id: state.sessions.current, token: token });
      if (r && r.ok) {
        b.textContent = '已撤回';
        state.ideSettledTokens[token] = 'undone';
        if (typeof ideReviewSyncCards === 'function') ideReviewSyncCards([token], '已撤回');
        if (typeof reviewForgetToken === 'function') reviewForgetToken(token);
        toast('已撤回该次改动');
      } else { b.disabled = false; toast('撤回失败或已过期'); }
    } catch (e) { b.disabled = false; toast('撤回失败：' + e); }
  };
  if (settled) { b.disabled = true; b.textContent = settled === 'accepted' ? '已保留' : '已撤回'; }
  act.appendChild(b);
}
/* ---------- 命令执行中的增量输出 ----------
   只保留最后 200 行，避免长日志把 DOM 撑爆；完整输出仍由工具完成时的
   result 覆盖（finishToolCard 会去掉 streaming 并把 pre 换成最终结果）。 */
const TOOL_OUTPUT_MAX_LINES = 200;
function appendToolOutput(card, text) {
  if (!card || !text) return;
  const pre = card.querySelector('.tool-result');
  if (!pre) return;
  const wasEmpty = !pre.textContent;
  // 用户往上翻看时不要强行拉回底部
  const atBottom = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 40;
  card.classList.add('streaming');
  // 只追加新片段：以前每来一段就把整份日志 split/join 一次，长日志是 O(n²)。
  const piece = String(text);
  const addedLines = (piece.match(/\n/g) || []).length;
  const tail = pre.lastChild;
  if (tail && tail.nodeType === 3) tail.appendData(piece);
  else pre.appendChild(document.createTextNode(piece));
  pre._outLines = (pre._outLines || 0) + addedLines;
  // 超出行数上限才裁剪，且只裁一次到上限（每次都从头扫一遍整份日志才是真正的开销）
  if (pre._outLines > TOOL_OUTPUT_MAX_LINES) {
    const lines = pre.textContent.split('\n');
    const kept = lines.slice(lines.length - TOOL_OUTPUT_MAX_LINES);
    pre.textContent = kept.join('\n');
    pre._outLines = kept.length;
  }
  if (wasEmpty || atBottom) pre.scrollTop = pre.scrollHeight;
}
/* ---------- 工具结果里的图片 / 实机截图 ----------
   后端截图工具会把图片落到沙箱 .gm/screenshots/，并在结果里带一行
   `![实机截图](.gm/screenshots/xxx.png)`；这里把它变成真正可见的图。
   同时兼容 data URI、绝对路径、远程 URL 和 JSON 里的 image 字段。 */
const TOOL_IMAGE_RE = /\.(png|jpe?g|gif|webp|bmp)(?:[?#][^\s)]*)?$/i;
function extractToolImage(result) {
  const s = String(result || '').trim();
  if (!s) return '';
  if (s.length > 2 * 1024 * 1024 && !/^data:image\//i.test(s)) return '';
  const data = s.match(/data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+/i);
  if (data) return data[0].replace(/\s+/g, '');
  const md = s.match(/!\[[^\]\n]*\]\(([^)\s]+)\)/);
  if (md && (TOOL_IMAGE_RE.test(md[1]) || /^data:image\//i.test(md[1])
      || /^(https?:)?\/\//i.test(md[1]) || /^\//.test(md[1]))) return md[1];
  if (s.startsWith('{') || s.startsWith('[')) {
    try {
      const o = JSON.parse(s);
      const v = (o && (o.image || o.image_url || o.imageUrl || o.screenshot || o.screenshot_path)) || '';
      if (typeof v === 'string' && (TOOL_IMAGE_RE.test(v) || /^data:image\//i.test(v))) return v;
      if (o && typeof o.data === 'string' && /^data:image\//i.test(o.data)) return o.data;
    } catch (e) { /* 非 JSON */ }
  }
  const lines = s.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  if (lines.length > 40) return '';            // 长日志不猜图片路径
  const onlyLine = lines.length === 1;
  for (const line of lines) {
    const hasWord = /(截图|screenshot|image|shot)/i.test(line);
    // 单行直接是图片路径也算；多行日志必须出现「截图 / screenshot」之类的词
    if (!hasWord && !(onlyLine && TOOL_IMAGE_RE.test(line))) continue;
    const m = line.match(/(?:^|[\s(（"'`])([^\s()（）"'`]+\.(?:png|jpe?g|gif|webp|bmp)(?:[?#][^\s)]*)?)/i);
    if (m) return m[1];
  }
  return '';
}
function applyToolResultImage(card, result) {
  if (!card) return;
  const src = extractToolImage(result);
  if (!src || src.length > 12 * 1024 * 1024) return;
  let media = card.querySelector('.tool-result-media');
  if (!media) {
    media = document.createElement('div');
    media.className = 'tool-result-media';
    media.setAttribute('role', 'group');
    media.setAttribute('aria-label', '工具生成的图片');
    const head = card.querySelector('.tool-head');
    if (head && head.parentNode === card) head.insertAdjacentElement('afterend', media);
    else card.appendChild(media);
    media.addEventListener('click', (e) => {
      const img = e.target && e.target.closest ? e.target.closest('img') : null;
      if (!img) return;
      const src = img.currentSrc || img.src || '';
      if (src) imgZoomOpen(src, img.alt || '实机截图');
    });
  }
  media.innerHTML = '';
  if (/^data:image\//i.test(src)) {
    const img = document.createElement('img');
    img.className = 'tool-shot';
    img.alt = '实机截图';
    img.title = '点击查看大图';
    img.loading = 'lazy';
    img.decoding = 'async';
    img.src = src;
    media.appendChild(img);
  } else {
    media.innerHTML = safeRenderMarkdown('![实机截图](' + src + ')');
    // 沙箱相对路径由 rich-media.js 带鉴权换成 blob；这里先补一次
    if (window.enhanceRichMedia) window.enhanceRichMedia(media);
  }
  card.classList.add('has-media');
  // 有截图的回合给过程体多留一点高度，尽量让图完整露出，不逼用户马上滚
  const fold = card.closest && card.closest('.process-fold');
  if (fold) fold.classList.add('has-media');
  else setTimeout(() => {
    // 建卡时还没插进 DOM：等一拍再找所属过程折叠
    const f = card.closest && card.closest('.process-fold');
    if (f) f.classList.add('has-media');
  }, 0);
  // 截图到达时工具组可能已经被自动收起：直接展开，别让图片藏在 0 高度里。
  // 用户手动收起过的组保持用户选择。
  const group = card.closest && card.closest('.tool-group');
  if (group && group.classList.contains('collapsed') && !(group._group && group._group.userToggled)) {
    if (group._group && typeof setToolGroupOpen === 'function') {
      setToolGroupOpen(group._group, true, false);
    } else {
      group.classList.remove('collapsed');
      const gb = group.querySelector('.tool-group-body');
      if (gb) {
        gb.inert = false;
        gb.removeAttribute('aria-hidden');
        gb.style.maxHeight = '';
      }
    }
  }
}
function finishToolCard(card, obj) {
  obj = obj || {};
  card.classList.remove('running');
  card.classList.remove('streaming');
  unmarkProcessStep(card);                   // 当前步骤高亮：完成 / 失败即熄灭
  const ok = obj.ok !== false;                 // 旧记录没有 ok 字段 → 视为成功
  card.classList.add(ok ? 'ok' : 'failed');
  const st = card.querySelector('.tool-state');
  if (st) st.textContent = ok ? (obj.write ? '已写入' : '完成') : '失败';
  const meta = card.querySelector('.tool-meta');
  if (meta) {
    const bits = [];
    if (obj.ms != null) bits.push(fmtToolMs(obj.ms));
    if (parseInt(obj.lines, 10) > 1) bits.push(obj.lines + ' 行');
    meta.textContent = bits.join(' · ');
  }
  // 命令 / 搜索 / 诊断类工具给一行结果预览；点开完整结果后由 CSS 隐藏
  const toolName = String(obj.name || card._toolName || '');
  const preview = card.querySelector('.tool-preview');
  let hasPassTag = false;
  if (preview) {
    const show = /run_command|search|fetch|web|lsp|git|render|computer_/i.test(toolName);
    const lines = String(obj.result || '').trim().split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
    let line = '';
    if (show) {
      if (toolName === 'run_command') {
        // 成功命令优先取输出里的结果行（3 passed / tests passed），失败时保留结论原因
        const concl = lines.find((x) => /^结论[:：]/.test(x)) || '';
        const outIdx = lines.findIndex((x) => /^输出[:：]/.test(x));
        if (/成功/.test(concl) && outIdx >= 0) {
          const rest = lines.slice(outIdx + 1);
          line = rest.find((x) => /\b\d+\s+(?:passed|failed)\b|passed in|tests? passed/i.test(x))
            || rest.find((x) => !/^[-=._\s]+$/.test(x)) || '';
        }
        if (!line) line = (concl || lines.find((x) => !/^(命令|工作目录|输出|退出码)[:：]/.test(x)) || '').replace(/^结论[:：]\s*/, '');
      } else {
        line = lines[0] || '';
      }
    }
    preview.textContent = line.length > 56 ? line.slice(0, 55) + '…' : line;
    // 命令结果标签（3 passed / 1 failed）：与 05 方案的步骤徽标一致
    let rtag = card.querySelector('.tool-result-tag');
    if (show && /\b\d+\s+(?:passed|failed)\b/i.test(line)) {
      hasPassTag = true;
      if (!rtag) {
        rtag = document.createElement('span');
        rtag.className = 'tool-result-tag';
        const lineEl = card.querySelector('.tool-line');
        const stEl = card.querySelector('.tool-state');
        if (lineEl) lineEl.insertBefore(rtag, stEl || null);
      }
      const rm = line.match(/\b\d+\s+(?:passed|failed)\b/i);
      rtag.textContent = rm ? rm[0] : '';
      rtag.classList.toggle('fail', /failed/i.test(line));
    } else if (rtag) {
      rtag.remove();
    }
  }
  // 退出码徽标：命令类工具解析「退出码：N」；0 且已有 passed 徽标时不再重复显示
  const resultText = String(obj.result || '');
  const isCommand = /run_command|terminal|exec|bash|shell/i.test(toolName);
  const exitMatch = isCommand ? resultText.match(/(?:退出码|exit\s*code)\s*[:：]?\s*(-?\d+)/i) : null;
  const exitCode = exitMatch ? parseInt(exitMatch[1], 10) : null;
  let exitTag = card.querySelector('.tool-exit');
  if (exitCode !== null && (exitCode !== 0 || !hasPassTag)) {
    if (!exitTag) {
      exitTag = document.createElement('span');
      exitTag.className = 'tool-exit';
      const lineEl = card.querySelector('.tool-line');
      const stEl = card.querySelector('.tool-state');
      if (lineEl) lineEl.insertBefore(exitTag, stEl || null);
    }
    exitTag.textContent = 'exit ' + exitCode;
    exitTag.classList.toggle('fail', exitCode !== 0);
  } else if (exitTag) {
    exitTag.remove();
  }
  // 失败原因标签：环境不可用与普通命令失败分开标，避免把环境问题当成代码问题
  let reasonTag = card.querySelector('.tool-reason');
  if (!ok) {
    if (!reasonTag) {
      reasonTag = document.createElement('span');
      reasonTag.className = 'tool-reason';
      const lineEl = card.querySelector('.tool-line');
      const metaEl = card.querySelector('.tool-meta');
      if (lineEl) lineEl.insertBefore(reasonTag, metaEl || null);
    }
    const envFail = /No module named|command not found|not recognized as an internal|不是内部或外部命令|Cannot find module|MODULE_NOT_FOUND|ENOENT|Permission denied|EACCES|EPERM/i
      .test(resultText);
    reasonTag.textContent = envFail ? '环境失败' : '命令失败';
    reasonTag.classList.toggle('env', envFail);
  } else if (reasonTag) {
    reasonTag.remove();
  }
  // 写文件的工具卡：右侧补上和「文件改动卡」一致的 +adds −dels（口径同 ideReviewCounts）
  const stat = card.querySelector('.tool-stat');
  if (stat) {
    // tool_done 事件不带 args：用建卡时记下的参数算增删行数
    const a = obj.args || card._toolArgs;
    const n = String(obj.name || card._toolName || '');
    const c = (obj.write && ok && a && typeof ideReviewCounts === 'function')
      ? ideReviewCounts(n, a) : null;
    if (c && (c.adds || c.dels)) {
      stat.innerHTML = '<b class="add">+' + c.adds + '</b> '
        + '<b class="del">−' + c.dels + '</b>';
    }
  }
  card._toolOk = ok;
  card._toolMs = Number(obj.ms) || 0;
  card._toolResult = String(obj.result || '').slice(0, 800);
  card._toolPreview = preview ? preview.textContent : '';
  const pre = card.querySelector('.tool-result');
  if (pre && obj.result) {
    pre.textContent = obj.result;
    card.classList.add('has-result');
    applyToolResultImage(card, obj.result);
  }
  if (obj.undo) addWriteActions(card, obj);
  syncToolCardAffordance(card);
}
/* 只有「真的有结果可展开」的工具卡才是按钮：没有结果时不进 Tab 顺序，
   也不暴露 role=button / aria-expanded，避免按了没反应的假折叠入口。 */
function syncToolCardAffordance(card) {
  const head = card && card.querySelector('.tool-head');
  if (!head) return;
  if (!card.classList.contains('has-result')) {
    head.removeAttribute('tabindex');
    head.removeAttribute('role');
    head.removeAttribute('aria-label');
    head.removeAttribute('aria-expanded');
    return;
  }
  if (!head._a11yReady) {
    makeClickable(head, card._toolToggle || (() => {}), '展开 / 收起工具结果');
    head._a11yReady = true;
  }
  head.setAttribute('aria-expanded', card.classList.contains('open') ? 'true' : 'false');
}
/* ---------- 一轮的工具调用归成一个「步骤组」 ----------
   过程折叠内（row._flow 存在）只保留一行汇总，不再单独折叠：
   折叠层级压到「过程折叠 + 工具卡」两层，避免三层折叠互相遮挡。
   旧消息没有过程流时仍沿用原来的可折叠步骤组。 */
function toolGroup(row) {
  if (row._toolGroup) {
    // 平铺组没有组 DOM，一直复用直到流程关闭
    if (row._toolGroup.flat) return row._toolGroup;
    // 已有组属于当前这条过程折叠才复用；属于上一条折叠时另起一组，
    // 否则新步骤会被追加到旧折叠里，打开旧折叠看到的是最后一步。
    if (!row._flow || row._toolGroup.el.parentNode === row._flow) return row._toolGroup;
    row._toolGroup = null;
  }
  // 过程流内（含懒加载展开后的工具容器）一律平铺：工具卡直接作为时间线节点，
  // 不再生成工具组这一层折叠 / 汇总行。
  const flatTarget = row._flow || (row._toolsBox && row._toolsBox.closest && row._toolsBox.closest('.chat-flow')
      ? row._toolsBox : null);
  const flat = !!flatTarget;
  const el = document.createElement('div');
  el.className = 'tool-group running' + (flat ? ' static' : '');
  el.innerHTML = '<div class="tool-group-head">' + '<span class="tool-group-ico">' + icon('gear') + '</span>' +
      '<span class="tool-group-title">运行中…</span>' +
      (flat ? '' : '<span class="tool-caret">' + icon('chevron') + '</span>') + '</div>' +
    '<div class="tool-group-body"></div>';
  const gHead = el.querySelector('.tool-group-head');
  const g = { el: el, body: flat ? flatTarget : el.querySelector('.tool-group-body'),
              pending: 0, done: 0, ms: 0, failed: 0, kinds: {}, current: null, userToggled: false, static: flat, flat: flat,
              row: row, step: row._toolStep || 0 };
  el._group = g;
  if (!flat) {
    gHead.addEventListener('click', () => setToolGroupOpen(g, el.classList.contains('collapsed'), true));
    makeClickable(gHead, () => setToolGroupOpen(g, el.classList.contains('collapsed'), true), '展开 / 收起这组工具');
    // 有过程流就放进流里（与思考块按时间线排开），否则退回旧的末尾容器
    if (row._flow) row._flow.appendChild(el);
    else if (row._toolsBox) row._toolsBox.appendChild(el);
    else row._wrap.appendChild(el);
  }
  row._toolGroup = g;
  return g;
}
/* 展开 / 收起：与外层折叠、工具卡统一 180ms；收起时把内容移出焦点顺序，
   避免键盘 / 读屏进入被裁剪的区域。 */
function setToolGroupOpen(g, open, byUser) {
  if (!g || g.static) return;
  const head = g.el.querySelector('.tool-group-head');
  const body = g.body;
  body.inert = !open;
  if (open) body.removeAttribute('aria-hidden');
  else body.setAttribute('aria-hidden', 'true');
  if (!open && body.contains(document.activeElement) && head) head.focus();
  foldTransition(g.el, body, open, {
    cls: 'collapsed', ms: 180,
    // foldTransition 结束时清空内联高度；收起态要把 0 高度落回去，
    // 否则 body 会按内容重新撑开（透明但仍占位）。
    done: () => { if (!open) body.style.maxHeight = '0px'; },
  });
  if (head) head.setAttribute('aria-expanded', open ? 'true' : 'false');
  if (byUser) {
    g.userToggled = true;
    // 给外层展开逻辑留标记：用户手动收起过的组，不再被自动打开
    g.el.dataset.userToggled = open ? 'open' : 'closed';
  }
}
// 本轮结束 / 历史回显：默认折成一行；用户手动展开过就不再自动收。
// 有失败的步骤不收：错误必须留在视线里（折叠起来用户就看不见问题了）。
function autoCollapseToolGroup(g) {
  if (!g || g.static || g.pending > 0 || g.userToggled || g.failed > 0) return;
  if (typeof foldAutoCollapseBlocked === 'function' && foldAutoCollapseBlocked(g.el)) return;
  // 工具卡里有实机截图：不要自动收起，否则图片被折叠在 0 高度里
  if (g.el.querySelector('.tool-card.has-media')) return;
  if (g.el.classList.contains('collapsed')) return;
  setToolGroupOpen(g, false, false);
}
function toolGroupTitle(g) {
  const t = g.el.querySelector('.tool-group-title');
  const ico = g.el.querySelector('.tool-group-ico');
  if (!t) return;
  const running = g.pending > 0;
  g.el.classList.toggle('running', running);
  g.el.classList.toggle('failed', !running && g.failed > 0);
  // 状态图标：运行中齿轮转、完成打勾、失败警示
  if (ico) ico.innerHTML = icon(running ? 'gear' : (g.failed > 0 ? 'alert' : 'check'));
  if (running) {
    let s = '运行中 · 已完成 ' + g.done + ' 步';
    // 有计划时把当前步骤带上：用户能对上「现在在第几步」
    const steps = (g.row && g.row._planSteps) || [];
    if (steps.length) {
      const doing = steps.find((x) => x.status === 'doing');
      const idx = doing ? steps.indexOf(doing) + 1 : g.done;
      s = '步骤 ' + Math.min(idx, steps.length) + '/' + steps.length
        + ' · 已完成 ' + g.done + ' 步';
      if (doing && doing.text) {
        const t2 = String(doing.text);
        s += ' · ' + (t2.length > 18 ? t2.slice(0, 18) + '…' : t2);
      }
    }
    if (g.current && g.current.name) {
      const verb = TOOL_VERBS[g.current.name] || (TOOL_LABELS[g.current.name] || [null, '调用'])[1];
      let arg = String(g.current.arg || '');
      if (arg.length > 28) arg = arg.slice(0, 28) + '…';
      s += ' · 正在' + verb + (arg ? ' ' + arg : '');
    }
    // 存一份「基础文案」：stream.js 的每秒计时器在它后面追加「· 已 Ns」，
    // 不存的话每次刷新都会把上一次的秒数再叠一遍。
    g.el._titleBase = s;
    t.textContent = s;
    // 平铺模式下工具组没有 DOM，把实时进度写到过程折叠头
    if (g.flat && g.row && g.row._flowLabel) g.row._flowLabel.textContent = s;
    return;
  }
  const kinds = Object.keys(g.kinds).sort((a, b) => g.kinds[b] - g.kinds[a])
    .slice(0, 3).map((k) => {
      const n = g.kinds[k];
      const fmt = TOOL_SUMMARY[k];
      return fmt ? fmt(n) : ((TOOL_LABELS[k] || [null, k])[1] + ' ' + n + ' 次');
    }).join(' · ');
  let s = '已执行 ' + g.done + ' 个步骤';
  if (kinds) s += ' · ' + kinds;
  if (g.ms) s += ' · ' + fmtToolMs(g.ms);
  if (g.failed) s += ' · ' + g.failed + ' 个失败';
  g.el._titleBase = s;
  t.textContent = s;
  if (g.flat && g.row && g.row._flowLabel) g.row._flowLabel.textContent = s;
  // 每完成一步都刷新过程折叠头的「N 步 / N 步失败」，收起时也能看出这一轮的规模
  if (typeof updateFlowMeta === 'function') updateFlowMeta(g.row);
}
/* 提问卡的工具函数：选项规范化 / 富文本 / 草稿持久化 */
function askOption(o) {
  if (o && typeof o === 'object') {
    return {
      label: String(o.label || o.text || ''), desc: String(o.desc || o.detail || ''), recommended: !!o.recommended,
    };
  }
  return { label: String(o == null ? '' : o), desc: '', recommended: false };
}
/* 题面 / 选项里的 Markdown（模型可能给方案说明、代码片段）；失败回落纯文本 */
function askRich(text) {
  const s = String(text == null ? '' : text);
  return typeof safeRenderMarkdown === 'function' ? safeRenderMarkdown(s) : escapeHtml(s);
}
const ASK_DRAFT_KEY = 'ask_drafts_v1';
function askDraftLoad(qid, count) {
  if (!qid || !count) return null;
  try {
    const all = JSON.parse(localStorage.getItem(ASK_DRAFT_KEY) || '{}') || {};
    const one = all[qid];
    if (!one || !Array.isArray(one.drafts) || one.drafts.length !== count) return null;
    const chosen = Array.isArray(one.chosen) ? one.chosen : [];
    return {
      drafts: one.drafts.map((x) => String(x || '')), chosen: Array.from({ length: count },
        (_v, i) => (Array.isArray(chosen[i]) ? chosen[i].map((x) => String(x)) : [])),
      cur: Math.max(0, Math.min(count - 1, Number(one.cur) || 0)),
    };
  } catch (e) { return null; }
}
function askDraftSave(qid, drafts, chosen, cur) {
  if (!qid) return;
  try {
    const all = JSON.parse(localStorage.getItem(ASK_DRAFT_KEY) || '{}') || {};
    all[qid] = { drafts: drafts.slice(), chosen: chosen.map((x) => x.slice()), cur: cur };
    const keys = Object.keys(all);
    if (keys.length > 20) keys.slice(0, keys.length - 20).forEach((k) => { delete all[k]; });
    localStorage.setItem(ASK_DRAFT_KEY, JSON.stringify(all));
  } catch (e) { /* 存不了就算了，不影响答题 */ }
}
function askDraftDrop(qid) {
  if (!qid) return;
  try {
    const all = JSON.parse(localStorage.getItem(ASK_DRAFT_KEY) || '{}') || {};
    delete all[qid];
    localStorage.setItem(ASK_DRAFT_KEY, JSON.stringify(all));
  } catch (e) { /* 忽略 */ }
}
/* 提问卡自带的输入区：和主输入框一样支持附件 / 语音 / 粘贴 / 拖入。
   附件先放本地（base64），提交回答时一起发给后端落盘，模型可用
   attachment_read 回看（图片走视觉链路，文档返回抽取的正文）。 */
let askComposerSeq = 0;
function askClipboardFiles(dt) {
  if (!dt) return [];
  if (dt.files && dt.files.length) return Array.from(dt.files);
  const out = [];
  Array.from(dt.items || []).forEach((it) => {
    if (it.kind !== 'file') return;
    const f = it.getAsFile ? it.getAsFile() : null;
    if (f) out.push(f);
  });
  return out;
}
function askReadAttach(file, kind, done) {
  const reader = new FileReader();
  reader.onload = () => {
    const url = String(reader.result || '');
    done({
      kind: kind, name: file.name || (kind === 'image' ? '图片' : '附件'),
      mime: file.type || (url.match(/^data:([^;]+);/) || [])[1] || '', b64: url.split(',')[1] || '', url: url,
    });
  };
  reader.onerror = () => done(null);
  reader.readAsDataURL(file);
}
/* 提问卡等待态的统一辅助：文案 / 视觉状态（等待·提交中·失败·超时）与流状态通知 */
function askCardSetWait(card, text, state) {
  const w = card && card.querySelector('.ask-wait');
  if (!w) return;
  w.textContent = text;
  w.classList.toggle('is-busy', state === 'busy');
  w.classList.toggle('is-error', state === 'error');
  w.classList.toggle('is-expired', state === 'expired');
}
function askCardEmit(card, name, detail) {
  try {
    card.dispatchEvent(new CustomEvent(name, { bubbles: true, detail: detail || {} }));
  } catch (e) { /* 老环境忽略 */ }
}
function askNetFailure(e) {
  const s = String((e && (e.message || e.name)) || e || '');
  return /Failed to fetch|NetworkError|Load failed|network error|ERR_CONNECTION|ECONN|ENOTFOUND|ETIMEDOUT|timeout/i.test(s);
}
/** 提问 / 操作卡倒计时：返回 interval id；没有截止时间返回 0。 */
function askStartCountdown(timerEl, expiresAt, onExpire, urgent) {
  if (!(expiresAt > 0)) return 0;
  const tick = () => {
    const left = expiresAt - Date.now();
    if (left <= 0) { onExpire(); return; }
    const s = Math.ceil(left / 1000);
    if (timerEl) {
      timerEl.textContent = '剩 ' + Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
      if (urgent) timerEl.classList.toggle('urgent', left <= 60000);
    }
  };
  tick();
  return setInterval(tick, 1000);
}
/** 提问卡 / 操作卡提交或让 AI 决定：统一加载态、慢请求提示、失败恢复与超时切换。
    返回 'ok' | 'fail' | 'finished'（卡片已失效 / 已收尾）。 */
async function askRunRequest(card, opts) {
  const controls = opts.controls();
  const prevDisabled = controls.map((el) => el.disabled);
  const slowTimer = setTimeout(() => { askCardSetWait(card, opts.slowText, 'busy'); }, 8000);
  opts.setSubmitting(true);
  card.classList.add('is-submitting');
  card.setAttribute('aria-busy', 'true');
  controls.forEach((el) => { el.disabled = true; });
  if (opts.onStart) opts.onStart();
  askCardSetWait(card, opts.busyText, 'busy');
  try {
    await opts.call();
  } catch (e) {
    clearTimeout(slowTimer);
    opts.setSubmitting(false);
    card.classList.remove('is-submitting');
    card.removeAttribute('aria-busy');
    if (opts.isFinished()) return 'finished';
    controls.forEach((el, i) => { el.disabled = prevDisabled[i]; });
    if (opts.onRestore) opts.onRestore();
    if (/超时|取消/.test(String(e.message || ''))) opts.onExpired();
    else {
      const net = askNetFailure(e);
      askCardSetWait(card, net ? opts.netFail : opts.failText, 'error');
      toast((net ? '网络异常，' : '') + opts.toastFail + '：' + (e.message || e), 'error');
    }
    return 'fail';
  }
  clearTimeout(slowTimer);
  opts.setSubmitting(false);
  card.classList.remove('is-submitting');
  card.removeAttribute('aria-busy');
  return opts.isFinished() ? 'finished' : 'ok';
}
/* 「等待用户操作」卡：这一步只能由用户在本机亲手完成（登录 / 扫码 / 装依赖 /
   点系统弹窗 / 插设备）。卡片只给「我已完成」「无法完成」两个出口，
   agent 在后台阻塞等待提交结果，点完再继续往下做。 */
function buildActionCard(list, qid, meta) {
  const card = document.createElement('div');
  card.className = 'ask-card card-base act-card';
  card._askQid = qid ? String(qid) : '';
  const head = (txt) => '<div class="ask-head"><span class="ask-q">' + icon('check-square') + ' ' + txt + '</span></div>';
  const summary = (arr) => '<div class="ask-chosen-list">' + arr.map((q, i) =>
    '<div class="ask-chosen-item"><div class="ask-chosen-q">' + escapeHtml(q.question) + '</div>' +
    '<div class="ask-chosen-a">' + escapeHtml(arr[i].answer == null ? '（未回答）' : arr[i].answer) + '</div></div>'
  ).join('') + '</div>';
  const body = list.map((q) => {
    let h = '<div class="act-item"><div class="act-title">' + escapeHtml(q.question) + '</div>';
    if (q.detail) h += '<div class="act-detail">' + escapeHtml(q.detail) + '</div>';
    if (q.items.length) {
      h += '<ol class="act-steps">' + q.items.map((s) => '<li>' + escapeHtml(s) + '</li>').join('') + '</ol>';
    }
    return h + '</div>';
  }).join('');
  const historical = !!(meta && meta.historical);
  if (list.length && list.every((q) => q.answer != null)) {   // 历史回显：只读
    card.classList.add('done');
    card.innerHTML = head('需要你操作') + summary(list);
    return card;
  }
  if (historical) {
    // 历史里没完成的「等我操作」：后端早已不再等待，只读展示，
    // 避免刷新后留下一个假的「正在等待」卡片
    card.classList.add('done', 'ask-historical');
    card.innerHTML = head('需要你操作') + summary(list.map((q) => (
      q.answer == null ? Object.assign({}, q, { answer: '（未完成 · 已失效）' }) : q
    )));
    return card;
  }
  card.innerHTML = head('需要你操作') + body +
    '<div class="act-actions"><button type="button" class="act-done primary">我已完成，继续</button><button type="button" class="act-fail">无法完成</button></div>' +
    '<div class="ask-wait-row"><span class="ask-wait">等待你在本机完成这一步</span><span class="ask-wait-hint">完成后点「我已完成，继续」</span><span class="ask-timer"></span></div>';
  const timerEl = card.querySelector('.ask-timer');
  const expiresAt = Number((meta && meta.expiresAt) || 0);
  let timer = 0;
  let submitting = false;
  const stopTimer = () => { if (timer) { clearInterval(timer); timer = 0; } };
  const markExpired = (reason) => {
    if (card.dataset.done) return;
    releaseAskCard(qid);
    card.dataset.done = '1';
    stopTimer();
    card.classList.add('timed-out');
    releaseInteractionFocus(card);
    card.querySelectorAll('.act-actions button').forEach((b) => { b.disabled = true; });
    askCardSetWait(card, reason || '已超时：AI 已按「未完成」继续，可以重新向它提问。', 'expired');
    askCardEmit(card, 'gm-ask-expired', { qid: qid || '' });
  };
  // 本轮结束 / 服务端不再等待时由外部统一失效
  card._expireAsk = markExpired;
  const submit = async (answer) => {
    if (card.dataset.done || submitting) return;
    const arr = list.map((q) => ({ question: q.question, answer: answer }));
    if (qid) {
      // 超时 / qid 失效：切成「已超时」；其它错误恢复可点，允许重试
      const res = await askRunRequest(card, {
        controls: () => Array.from(card.querySelectorAll('.act-actions button')),
        slowText: '网络较慢，仍在提交你的操作…', busyText: '正在提交你的操作…',
        call: () => api('/api/agent/answer', { qid: qid, answers: arr.map((x) => x.answer) }),
        isFinished: () => !!card.dataset.done, setSubmitting: (v) => { submitting = v; },
        onExpired: markExpired,
        netFail: '网络异常，操作尚未送达，请检查连接后重试', failText: '操作尚未送达，请重试', toastFail: '提交失败',
      });
      if (res !== 'ok') return;
    }
    card.dataset.done = '1';
    releaseAskCard(qid);
    stopTimer();
    card.classList.add('done');
    releaseInteractionFocus(card);
    card.innerHTML = head('需要你操作') + summary(arr) + '<div class="ask-done-note">已提交，模型正在继续…</div>';
    askCardEmit(card, 'gm-ask-answered', { qid: qid || '', kind: 'answer' });
    scrollToBottom(true);
  };
  if (qid) timer = askStartCountdown(timerEl, expiresAt, markExpired, false);
  card.querySelector('.act-done').onclick = () => submit('已完成');
  card.querySelector('.act-fail').onclick = () => submit('无法完成');
  return card;
}
/* 提问卡：一组问题（可翻页预览、自由来回、最后统一提交）
   qs : [{question, options[{label,desc,recommended}|string], multiple, answer?}]
        answer 非空 = 已作答（历史回显）
   qid: 后端提问 id（历史回显时为 null，此时不提交）
   meta: { expiresAt } 等待截止时间（毫秒）；没有则不显示倒计时 */
function buildAskGroup(qs, qid, meta) {
  meta = meta || {};
  const list = (qs || []).map((q) => ({
    question: String((q && q.question) || ''),
    options: ((q && q.options) || []).map(askOption).filter((o) => o.label.trim()), multiple: !!(q && q.multiple),
    answer: (q && q.answer != null) ? String(q.answer) : null, action: !!(q && q.action),
    detail: (q && q.detail != null) ? String(q.detail) : '',
    items: ((q && q.items) || []).map((x) => String(x)).filter((x) => x.trim()),
  }));
  // 整组都是「等我操作」就换成操作卡（它不是选择题，没有选项与翻页）
  if (list.length && list.every((q) => q.action)) return buildActionCard(list, qid, meta);
  const multi = list.length > 1;
  // Solo 模式：底部按钮逐题推进（下一个问题），到最后一题才变回「提交全部」。
  // 其他模式保持原来的「随时提交全部」。
  const solo = (typeof state !== 'undefined' && state.uiMode === 'solo');
  const card = document.createElement('div');
  card.className = 'ask-card card-base';
  card._askQid = qid ? String(qid) : '';
  // 已作答：只读展示「问题 → 回答」；刚提交时补一条“模型正在继续”的完成态说明
  const doneHtml = (arr, note) =>
    '<div class="ask-q">' + icon('question') + ' 提问' + (multi ? '（' + arr.length + ' 个）' : '') + '</div>' +
    '<div class="ask-chosen-list">' + arr.map((q) =>
      '<div class="ask-chosen-item"><div class="ask-chosen-q">' + askRich(q.question) + '</div>' +
      '<div class="ask-chosen-a">' + escapeHtml(q.answer == null ? '（未回答）' : q.answer) + '</div></div>').join('') +
    '</div>' + (note ? '<div class="ask-done-note">' + escapeHtml(note) + '</div>' : '');
  // 超时 / 未回答的历史卡：给一个「重新提问」出口（只填进输入框，不自动发送）
  function addRetryLink() {
    if (card.querySelector('.ask-retry')) return;
    const pending = list.filter((q) => q.answer == null || q.answer === '（未回答）' || q.answer === '（由 AI 自行决定）');
    if (!pending.length) return;
    const link = document.createElement('button');
    link.type = 'button';
    link.className = 'ask-link ask-retry';
    link.textContent = '重新提问';
    link.onclick = () => {
      const text = '刚才这些问题没有回答，请重新用提问卡问我：\n'
        + pending.map((q, i) => (i + 1) + '. ' + q.question).join('\n');
      const input = $('#input');
      if (!input) return;
      input.value = text;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      if (typeof autoGrow === 'function') autoGrow();
      expandComposerIfCollapsed();
      input.focus();
      toast('已填入输入框，确认后发送');
    };
    card.appendChild(link);
  }
  if (list.length && list.every((q) => q.answer != null)) {
    card.classList.add('done');
    card.innerHTML = doneHtml(list);
    addRetryLink();
    return card;
  }
  if (meta.historical) {
    // 历史回显且未全部作答：后端不会再接收回答，只读展示，别留一张还能点的卡片
    card.classList.add('done', 'ask-historical');
    card.innerHTML = doneHtml(list.map((q) => (q.answer == null ? Object.assign({}, q, { answer: '（未回答 · 已失效）' }) : q
    )));
    addRetryLink();
    return card;
  }
  const uid = ++askComposerSeq;
  card.innerHTML =
    '<div class="ask-head"><span class="ask-q">' + icon('question') + ' 提问' + (multi ? '（' + list.length + ' 个）' : '') + '</span>' +
      '<span class="ask-head-right"><span class="ask-timer"></span><span class="ask-pager"><button type="button" class="ask-nav ask-prev" title="上一个">‹</button>' +
          '<span class="ask-idx">1 / ' + (list.length || 1) + '</span>' +
          '<button type="button" class="ask-nav ask-next" title="下一个">›</button></span></span></div><div class="ask-q-text"></div><div class="ask-opts"></div><div class="ask-composer">' +
      '<div class="ask-atts hidden"></div>' + '<textarea id="ask-input-' + uid + '" class="ask-input" rows="3" ' +
        'placeholder="也可以自己输入回答…"></textarea><div class="ask-composer-bar"><div class="ask-composer-tools"><button type="button" class="icon ask-attach" title="添加附件：图片 / 文档（也可直接粘贴或拖入）">' +
            icon('attach') + '</button>' + '<button type="button" class="icon ask-mic" id="ask-mic-' + uid + '" ' +
            'title="语音输入：点一下开始，边说边出字；再点一下停止">' + icon('mic') + '</button>' +
        '</div><button type="button" class="ask-send primary">提交</button></div><div class="attach-menu ask-attach-menu hidden">' +
        '<button type="button" data-ask-attach="image">' + icon('image') + '上传图片</button>' +
        '<button type="button" data-ask-attach="doc">' + icon('attach') + '上传文档</button>' +
      '</div><input type="file" class="ask-file-img hidden" accept="image/*" multiple><input type="file" class="ask-file-doc hidden" multiple></div>' +
    '<div class="ask-wait-row"><span class="ask-wait">等待你的回答</span>' +
      '<span class="ask-wait-hint">可直接在卡片里回答，也支持附件 / 语音 / 粘贴</span>' +
      (qid ? '<button type="button" class="ask-link ask-dismiss" title="不等了，让 AI 按最稳妥的方案继续">让 AI 自己决定</button>' : '') +
    '</div><div class="ask-foot"><button type="button" class="ask-prev-step" disabled>上一个问题</button><span class="ask-progress"></span>' +
      '<button type="button" class="ask-submit primary">提交全部</button></div>';
  bindAskInputSync(card);        // 单向同步：底部输入框内容（含语音识别结果）会填进卡片
  const qText = card.querySelector('.ask-q-text');
  const optsBox = card.querySelector('.ask-opts');
  const input = card.querySelector('.ask-input');
  const send = card.querySelector('.ask-send');
  const prev = card.querySelector('.ask-prev');
  const next = card.querySelector('.ask-next');
  const idxEl = card.querySelector('.ask-idx');
  const progress = card.querySelector('.ask-progress');
  const submitAll = card.querySelector('.ask-submit');
  const prevStep = card.querySelector('.ask-prev-step');
  const timerEl = card.querySelector('.ask-timer');
  if (!multi) {                                   // 单问：隐藏翻页与「提交全部」，回到原来的轻量样式
    card.querySelector('.ask-pager').style.display = 'none';
    card.querySelector('.ask-foot').style.display = 'none';
  } else {
    send.textContent = '记录';
    // 只给 Solo 加「上一个问题」；其他模式保留原来的翻页按钮
    if (!solo) prevStep.style.display = 'none';
  }
  // 选项答案与手写答案分开存：选选项不再把文字塞进输入框，
  // 翻到下一题时输入框只显示该题自己的手写内容，不会残留上一题的选项。
  // chosen 统一用数组：多选存多个，单选最多一个。刷新后从 localStorage 恢复。
  const restored = askDraftLoad(qid, list.length);
  const drafts = restored ? restored.drafts : list.map(() => '');
  const chosen = restored ? restored.chosen : list.map(() => []);
  let cur = restored ? restored.cur : 0;
  let expired = false;
  let submitting = false;
  let timer = 0;
  // ---- 附件 / 语音 / 粘贴 / 拖入：卡片自带输入区 ----
  const composer = card.querySelector('.ask-composer');
  const attBox = card.querySelector('.ask-atts');
  const attachBtn = card.querySelector('.ask-attach');
  const attachMenu = card.querySelector('.ask-attach-menu');
  const fileImg = card.querySelector('.ask-file-img');
  const fileDoc = card.querySelector('.ask-file-doc');
  const micBtn = card.querySelector('.ask-mic');
  const atts = [];
  const growAsk = () => {
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 180) + 'px';
  };
  const renderAtts = () => {
    attBox.classList.toggle('hidden', !atts.length);
    attBox.innerHTML = '';
    atts.forEach((a, i) => {
      const chip = document.createElement('span');
      chip.className = 'ask-att' + (a.kind === 'image' ? ' ask-att-img' : '');
      chip.title = a.name;
      chip.innerHTML = (a.kind === 'image' && a.url
        ? '<img class="ask-att-thumb" alt="" loading="lazy" decoding="async" src="' + a.url + '">'
        : icon('attach')) + '<span class="ask-att-name">' + escapeHtml(a.name) + '</span>';
      const x = document.createElement('button');
      x.type = 'button';
      x.className = 'ask-att-x';
      x.title = '移除附件';
      x.textContent = '✕';
      x.onclick = (e) => { e.stopPropagation(); atts.splice(i, 1); renderAtts(); };
      chip.appendChild(x);
      attBox.appendChild(chip);
    });
    growAsk();
  };
  const addFiles = (files) => {
    if (card.dataset.done || expired) return;
    Array.from(files || []).forEach((f) => {
      const kind = /^image\//.test(f.type || '') ? 'image' : 'doc';
      askReadAttach(f, kind, (item) => {
        if (!item) { toast('附件读取失败', 'error'); return; }
        if (card.dataset.done || expired) return;
        atts.push(item);
        renderAtts();
      });
    });
  };
  const attPayload = () => ({
    images: atts.filter((a) => a.kind === 'image' && a.b64).map((a) => ({ name: a.name, mime: a.mime, data: a.b64 })),
    docs: atts.filter((a) => a.kind === 'doc' && a.b64).map((a) => ({ name: a.name, mime: a.mime, data: a.b64 })),
  });
  // 只在菜单打开期间监听 document，避免每张提问卡都永久挂一个闭包
  let docClickOff = null;
  const closeAttachMenu = (e) => {
    if (e && composer.contains(e.target)) return;
    attachMenu.classList.add('hidden');
    if (docClickOff) { docClickOff(); docClickOff = null; }
  };
  const openAttachMenu = () => {
    attachMenu.classList.remove('hidden');
    if (docClickOff) return;
    document.addEventListener('click', closeAttachMenu);
    docClickOff = () => document.removeEventListener('click', closeAttachMenu);
  };
  attachBtn.onclick = (e) => {
    e.stopPropagation();
    if (card.dataset.done || expired) return;
    if (attachMenu.classList.contains('hidden')) openAttachMenu();
    else closeAttachMenu();
  };
  attachMenu.querySelectorAll('[data-ask-attach]').forEach((b) => {
    b.onclick = () => {
      closeAttachMenu();
      (b.dataset.askAttach === 'image' ? fileImg : fileDoc).click();
    };
  });
  fileImg.onchange = () => { addFiles(fileImg.files); fileImg.value = ''; };
  fileDoc.onchange = () => { addFiles(fileDoc.files); fileDoc.value = ''; };
  micBtn.onclick = () => {
    if (card.dataset.done || expired) return;
    if (typeof toggleMic === 'function') toggleMic(input.id, micBtn.id);
  };
  input.addEventListener('paste', (e) => {
    const files = askClipboardFiles(e.clipboardData || window.clipboardData);
    if (!files.length) return;
    // 必须阻断冒泡：document 上还有「粘贴文件 → 主输入框附件」的全局监听，
    // 不拦的话同一份文件会同时进提问卡和主输入框（提交后主输入框残留待发送附件）。
    e.preventDefault();
    e.stopPropagation();
    addFiles(files);
  });
  const dragFiles = (e) => {
    const dt = e.dataTransfer;
    if (!dt) return false;
    if (askClipboardFiles(dt).length) return true;
    return Array.prototype.indexOf.call(dt.types || [], 'Files') >= 0;
  };
  composer.addEventListener('dragenter', (e) => {
    if (!dragFiles(e)) return;
    e.preventDefault(); e.stopPropagation();
    composer.classList.add('drag-over');
  });
  composer.addEventListener('dragover', (e) => {
    if (!dragFiles(e)) return;
    e.preventDefault(); e.stopPropagation();
    composer.classList.add('drag-over');
  });
  composer.addEventListener('dragleave', (e) => {
    if (e.relatedTarget && composer.contains(e.relatedTarget)) return;
    composer.classList.remove('drag-over');
  });
  composer.addEventListener('drop', (e) => {
    const files = askClipboardFiles(e.dataTransfer);
    if (!files.length) return;
    e.preventDefault(); e.stopPropagation();
    composer.classList.remove('drag-over');
    addFiles(files);
  });
  // 卡片提交 / 超时后释放全局监听并停掉本卡录音
  const teardown = () => {
    document.removeEventListener('click', closeAttachMenu);
    if (typeof micStopIf === 'function') micStopIf(input.id);
  };
  const persist = () => askDraftSave(qid, drafts, chosen, cur);
  const stopTimer = () => { if (timer) { clearInterval(timer); timer = 0; } };
  // 选项与手写内容可以并存：两边都有时一起提交（「选项A、选项B；手写补充」）。
  const answerOf = (i) => {
    const picked = chosen[i].join('、');
    const typed = (drafts[i] || '').trim();
    if (picked && typed) return picked + '；' + typed;
    return picked || typed;
  };
  const answered = () => list.filter((_q, i) => !!answerOf(i)).length;
  function render() {
    const q = list[cur] || { question: '', options: [] };
    qText.innerHTML = askRich(q.question);
    optsBox.innerHTML = '';
    const picked = chosen[cur];
    q.options.forEach((o) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'ask-opt' + (picked.indexOf(o.label) >= 0 ? ' sel' : '')
        + (o.desc ? ' with-desc' : '') + (o.recommended ? ' rec' : '');
      b.innerHTML = '<span class="ask-opt-label">' + askRich(o.label) + '</span>' +
        (o.recommended ? '<span class="ask-opt-badge">推荐</span>' : '') +
        (o.desc ? '<span class="ask-opt-desc">' + askRich(o.desc) + '</span>' : '');
      b.title = o.label;
      b.onclick = () => {
        if (card.dataset.done || expired) return;
        // 保留手写内容：选中气泡与输入框文字可以并存，提交时一起带上。
        const arr = chosen[cur];
        if (q.multiple) {
          // 多选：点气泡只切换选中，选完由「提交」统一定稿
          const at = arr.indexOf(o.label);
          if (at >= 0) arr.splice(at, 1);
          else arr.push(o.label);
          persist();
          render();
          return;
        }
        // 单选也支持「再点一次取消」：不再点一下就直接提交，
        // 统一由「提交」按钮 / Enter 定稿，否则没有第二次点击的机会。
        const at = chosen[cur].indexOf(o.label);
        chosen[cur] = at >= 0 ? [] : [o.label];
        persist();
        render();
      };
      optsBox.appendChild(b);
    });
    input.value = drafts[cur] || '';
    input.placeholder = q.multiple
      ? '可多选；再点已选项可取消，选好后点「提交」'
      : '点选项选中 / 再点取消，也可以自己输入，最后点「提交」';
    idxEl.textContent = (cur + 1) + ' / ' + list.length;
    prev.disabled = cur <= 0;
    next.disabled = cur >= list.length - 1;
    if (prevStep) prevStep.disabled = cur <= 0;
    progress.textContent = '已答 ' + answered() + '/' + list.length;
    if (multi && solo) submitAll.textContent = cur >= list.length - 1 ? '提交全部' : '下一个问题';
    growAsk();
  }
  // 后端已经不等了：把卡片锁成「已超时」，别再让用户以为还能提交
  function markExpired(reason) {
    if (expired) return;
    expired = true;
    releaseAskCard(qid);
    stopTimer();
    card.dataset.done = '1';
    card.classList.add('timed-out');
    releaseInteractionFocus(card);
    [prev, next, send, submitAll, input].forEach((el) => { if (el) el.disabled = true; });
    attachBtn.disabled = true;
    micBtn.disabled = true;
    attachMenu.classList.add('hidden');
    teardown();
    if (prevStep) prevStep.disabled = true;
    optsBox.querySelectorAll('button').forEach((b) => { b.disabled = true; });
    const dismiss = card.querySelector('.ask-dismiss');
    if (dismiss) dismiss.remove();
    askCardSetWait(card, reason || '已超时：AI 已按「未回答」继续。需要的话可以让它重新提问。', 'expired');
    if (timerEl) { timerEl.textContent = '已超时'; timerEl.classList.add('urgent'); }
    addRetryLink();
    askDraftDrop(qid);
    askCardEmit(card, 'gm-ask-expired', { qid: qid || '' });
  }
  // 本轮结束 / 服务端不再等待时由外部统一失效
  card._expireAsk = markExpired;
  async function submit(answers) {
    if (card.dataset.done || submitting) return;
    if (expired) { toast('这条提问已超时，请让 AI 重新提问', 'error'); return; }
    const answers2 = list.map((q, i) => ({ question: q.question, answer: ((answers[i] || '').trim() || '（未回答）') }));
    if (qid) {
      // 提交期间锁住卡片控件并给出加载态；失败/超时恢复可操作，避免重复提交
      const sendPrev = send.textContent;
      const submitAllPrev = submitAll.textContent;
      const res = await askRunRequest(card, {
        controls: () => Array.from(card.querySelectorAll('button, textarea, input')),
        slowText: '网络较慢，仍在提交你的回答…', busyText: '正在提交你的回答…',
        // 先提交再改 UI：失败时卡片保持可操作，允许重试
        call: async () => {
          const att = attPayload();
          const body = { qid: qid, answers: answers };
          if (att.images.length) body.images = att.images;
          if (att.docs.length) body.docs = att.docs;
          await api('/api/agent/answer', body);
        },
        isFinished: () => !!card.dataset.done || expired, setSubmitting: (v) => { submitting = v; },
        onStart: () => { if (multi) submitAll.textContent = '提交中…'; else send.textContent = '提交中…'; },
        onRestore: () => { send.textContent = sendPrev; submitAll.textContent = submitAllPrev; },
        onExpired: markExpired,
        netFail: '网络异常，回答尚未送达，请检查连接后重试', failText: '回答尚未送达，请重试', toastFail: '回答提交失败',
      });
      if (res !== 'ok') return;
    }
    card.dataset.done = '1';
    releaseAskCard(qid);
    stopTimer();
    teardown();
    askDraftDrop(qid);
    card.classList.add('done');
    releaseInteractionFocus(card);
    card.innerHTML = doneHtml(answers2, '已提交回答，模型正在继续…');          // 换成只读汇总
    askCardEmit(card, 'gm-ask-answered', { qid: qid || '', kind: 'answer' });
    // 提问期间底部输入框可能被同步填过内容 → 提交后清掉，避免残留
    const mainInput = $('#input');
    if (mainInput && mainInput.value) { mainInput.value = ''; autoGrow(); hideSttChip(); }
    scrollToBottom(true);
  }
  const saveDraft = () => {
    drafts[cur] = input.value.trim();   // 手写内容与已选项并存，不再互相清除
    persist();
  };
  const resetSync = () => { if (typeof card._askSyncReset === 'function') card._askSyncReset(); };
  const step = (d) => {
    saveDraft();
    if (typeof micStopIf === 'function') micStopIf(input.id);   // 换题时别把语音写进新一题
    cur = Math.max(0, Math.min(list.length - 1, cur + d));
    persist();
    render();
    resetSync();
    scrollToBottom();
  };
  // 「让 AI 自己决定」：唤醒后端等待线程，按最稳妥的方案继续
  const dismissBtn = card.querySelector('.ask-dismiss');
  if (dismissBtn) {
    dismissBtn.onclick = async () => {
      if (card.dataset.done || expired || submitting) return;
      const res = await askRunRequest(card, {
        controls: () => Array.from(card.querySelectorAll('button, textarea, input')),
        slowText: '网络较慢，仍在提交你的选择…', busyText: '正在交给 AI 决定…',
        call: () => api('/api/agent/ask/dismiss', { qid: qid }),
        isFinished: () => !!card.dataset.done || expired, setSubmitting: (v) => { submitting = v; },
        onExpired: markExpired,
        netFail: '网络异常，选择尚未送达，请检查连接后重试', failText: '操作尚未送达，请重试', toastFail: '操作失败',
      });
      if (res !== 'ok') return;
      const arr = list.map((q) => ({ question: q.question, answer: '（由 AI 自行决定）' }));
      card.dataset.done = '1';
      releaseAskCard(qid);
      stopTimer();
      teardown();
      askDraftDrop(qid);
      card.classList.add('done');
      releaseInteractionFocus(card);
      card.innerHTML = doneHtml(arr, '已交给 AI 自行决定，模型正在继续…');
      askCardEmit(card, 'gm-ask-answered', { qid: qid || '', kind: 'dismiss' });
      toast('已交给 AI 决定', 'success');
      scrollToBottom(true);
    };
  }
  prev.onclick = () => step(-1);
  next.onclick = () => step(1);
  if (prevStep) prevStep.onclick = () => step(-1);
  send.onclick = () => {
    if (!multi) {
      // 单问：手写内容与所选选项都带上
      submit([answerOf(0)]);
      return;
    }
    saveDraft();
    if (cur < list.length - 1) {
      if (typeof micStopIf === 'function') micStopIf(input.id);
      cur += 1; persist(); render(); resetSync(); scrollToBottom();
    }
  };
  input.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.shiftKey || isImeComposing(e)) return;   // Shift+Enter 换行
    e.preventDefault();
    send.onclick();
  });
  input.addEventListener('input', () => {
    // 手写内容与已选气泡并存；drafts 在所有模式下都要记录，
    // 否则单问多选点气泡触发 render() 时会把刚输入的文字回填丢掉。
    drafts[cur] = input.value.trim();
    persist();
    growAsk();
    if (!multi) return;
    progress.textContent = '已答 ' + answered() + '/' + list.length;
  });
  submitAll.onclick = () => {
    saveDraft();
    if (solo && multi && cur < list.length - 1) {   // Solo：先逐题往下走
      if (typeof micStopIf === 'function') micStopIf(input.id);
      cur += 1;
      persist();
      render();
      resetSync();
      scrollToBottom();
      return;
    }
    submit(list.map((_q, i) => answerOf(i)));
  };
  // 等待倒计时：只在「后端还在等回答」的卡片上出现
  const expiresAt = Number(meta.expiresAt || 0);
  if (qid) timer = askStartCountdown(timerEl, expiresAt, markExpired, true);
  render();
  return card;
}
/* 本轮结束 / 服务端不再等待时，把界面上还开着的「等待中」提问卡锁成失效。
   keepQids 里的（服务端仍在等的）保持可操作；否则卡片会永远显示“正在等待”，
   点按钮也唤不醒已经结束的任务。 */
function expirePendingAskCards(reason, keepQids) {
  const keep = keepQids ? new Set(keepQids) : null;
  const seen = new Set();
  const cards = [];
  ASK_CARD_REG.forEach((card, qid) => cards.push([qid, card]));
  document.querySelectorAll('#chat .ask-card[data-pending-ask]').forEach((card) => {
    cards.push([String(card.dataset.pendingAsk || ''), card]);
  });
  cards.forEach(([qid, card]) => {
    if (!card || seen.has(card)) return;
    seen.add(card);
    if (!card.isConnected) { if (qid) ASK_CARD_REG.delete(qid); return; }
    if (card.dataset.done) return;
    if (keep && qid && keep.has(qid)) return;
    if (typeof card._expireAsk === 'function') card._expireAsk(reason);
    else {
      card.dataset.done = '1';
      card.classList.add('timed-out');
      card.querySelectorAll('button').forEach((b) => { b.disabled = true; });
    }
    if (qid) ASK_CARD_REG.delete(qid);
  });
}
/* 提问卡 ← 底部主输入框：单向同步
   目的：提问期间可以直接用主输入框把话写进来（尤其「语音输入」），再点卡片上的「提交」。
   用轮询而不是只听 input 事件：语音识别 / 预设回填都是直接给 value 赋值，
   监听事件会全部漏掉。
   只做「主输入框 → 卡片」单方向：卡片里打字不再反向写回底部输入框。此前是双向同步，
   两个框内容会互相复制（看起来像"镜像"），且提交后底部输入框残留同步过来的文字。 */
function bindAskInputSync(card) {
  const ai = card.querySelector('.ask-input');
  const main = $('#input');
  if (!ai || !main) return;
  let last = main.value;
  // 翻题时把基线对齐到主输入框当前内容，避免上一题残留的文字被同步进新题
  card._askSyncReset = () => { last = main.value; };
  const pull = () => {
    // 已提交（卡片被替换）→ 停止同步
    if (ai.disabled || !document.body.contains(ai)) { clearInterval(timer); return; }
    if (main.value !== last) {
      last = main.value;
      ai.value = main.value;
      ai.dispatchEvent(new Event('input', { bubbles: true }));
    }
  };
  const timer = setInterval(pull, 350);
}
// 历史回显：把 assistant 消息里保存的工具记录渲染出来
/* ---------------- archify 图卡（对话内嵌可交互 HTML） ----------------
   非 Agent 模式也能画图：后端把产物写到 data/archify/<sid>/，经 /archify/ 路由
   以 iframe 内嵌（免 X-Auth-Token，仅本机可访问）；高度由注入脚本 postMessage 上报。 */
const DIAGRAM_TITLES = {
  architecture: '架构图', workflow: '流程图', sequence: '时序图', dataflow: '数据流',
  lifecycle: '状态图', erd: 'ERD', tree: '树状图', class: '类图', timeline: '时间线', waterfall: '瀑布图', explainer: '一页式解释',
};
function buildDiagramCard(item) {
  const box = document.createElement('div');
  box.className = 'diagram-card';
  box.innerHTML = '<div class="diagram-head"><span class="diagram-title"></span><span class="diagram-sub">可交互</span><button type="button" class="diagram-open">新窗口打开</button></div>'
    + '<div class="diagram-body"><iframe class="diagram-frame" loading="lazy" sandbox="allow-scripts allow-popups allow-forms"></iframe></div>';
  const kind = String((item && item.type) || '');
  box.querySelector('.diagram-title').textContent = DIAGRAM_TITLES[kind] || '图';
  const frame = box.querySelector('.diagram-frame');
  frame.title = (DIAGRAM_TITLES[kind] || '图') + '预览';
  if (item && item.url) frame.src = item.url;
  box.querySelector('.diagram-open').onclick = () => {
    if (item && item.url) window.open(item.url, '_blank');
  };
  return box;
}
/* 历史回显：把 tool_log 里带 diagram 的步骤还原成图卡 */
function appendDiagramCards(wrap, tools) {
  if (!wrap) return;
  (tools || []).forEach((t) => {
    const d = t && t.diagram;
    if (!d || !d.url) return;
    let dup = false;
    wrap.querySelectorAll('.diagram-card').forEach((n) => {
      if (n.dataset.url === d.url) dup = true;
    });
    if (dup) return;
    const card = buildDiagramCard(d);
    card.dataset.url = d.url;
    wrap.appendChild(card);
  });
}
// 子页面（我们自己的 /archify/ 路由）上报自身高度 → 调整 iframe 高度
window.addEventListener('message', (e) => {
  const d = e.data;
  if (!d || d.__gmDiagram !== 1) return;
  const h = Math.max(240, Math.min(1400, Number(d.height) || 0));
  document.querySelectorAll('.diagram-frame').forEach((f) => {
    try {
      if (f.contentWindow === e.source) f.style.height = h + 'px';
    } catch (err) { /* 拿不到 contentWindow：忽略 */ }
  });
});
/* ---------------- 后台探索批次（explore background=true） ----------------
   后台线程在回合结束后仍会继续跑，但那时 SSE 已经关闭，事件到不了前端；
   这里按批次号轮询 /api/explore/status，把「跑没跑、跑到哪、结论是什么」
   显示成一张常驻卡片，不放进「过程」折叠里。 */
const EXPLORE_POLLS = {};      // batch -> setTimeout id
function isBgExploreTool(t) {
  return !!(t && t.tool === 'explore' && t.args && t.args.background && t.args.batch);
}
function exploreCardEls(batch) {
  return Array.prototype.slice.call(document.querySelectorAll('.explore-batch-card[data-batch="' + batch + '"]'));
}
function exploreRoleLabel(role) {
  return ({ searcher: '侦察', reader: '阅读', finder: '定位', worker: '执行', critic: '反证者', researcher: '资料调研员', reviewer: '代码审查员',
    'fidelity-reviewer': '还原复核员', implementer: '实现者', planner: '规划师' })[role] || (role || '子代理');
}
function appendExploreBatchCards(wrap, tools) {
  if (!wrap) return;
  (tools || []).forEach((t) => {
    if (!isBgExploreTool(t)) return;
    const batch = String(t.args.batch);
    if (wrap.querySelector('.explore-batch-card[data-batch="' + batch + '"]')) return;
    wrap.appendChild(buildExploreBatchCard(batch, t.args));
  });
}
function buildExploreBatchCard(batch, args) {
  const card = document.createElement('div');
  card.className = 'explore-batch-card card-base';
  card.dataset.batch = batch;
  const goal = String((args && args.goal) || '').trim();
  const n = Number((args && args.questions) || 0) || 0;
  card.innerHTML = '<div class="explore-batch-head"><span class="explore-batch-dot"></span>' +
      '<span class="explore-batch-title">后台探索' + (n ? ' · ' + n + ' 个问题' : '') + '</span>' +
      '<span class="explore-batch-sum">启动中…</span><button type="button" class="ghost explore-batch-cancel">取消</button></div>' +
    (goal ? '<div class="explore-batch-goal"></div>' : '') +
    '<div class="explore-batch-rows"></div><details class="explore-batch-result" hidden><summary>查看结论</summary>' +
      '<div class="explore-batch-text"></div></details>';
  if (goal) card.querySelector('.explore-batch-goal').textContent = goal;
  const cancel = card.querySelector('.explore-batch-cancel');
  cancel.onclick = async () => {
    cancel.disabled = true;
    try { await api('/api/explore/cancel', { batch }); }
    catch (e) { toast(e.message, 'err'); }
    cancel.disabled = false;
  };
  startExplorePoll(batch);
  return card;
}
function applyExploreStatus(batch, r) {
  const cards = exploreCardEls(batch);
  if (!cards.length) {          // 卡片已经随消息重绘消失：停表
    if (EXPLORE_POLLS[batch]) { clearTimeout(EXPLORE_POLLS[batch]); delete EXPLORE_POLLS[batch]; }
    return;
  }
  const ok = !!(r && r.ok);
  const st = ok ? (r.status || 'running') : 'unknown';
  const total = ok ? (Number(r.total) || 0) : 0;
  const done = ok ? (Number(r.done) || 0) : 0;
  const ms = ok ? (Number(r.ms) || 0) : 0;
  const stText = ({ running: '运行中', done: '已完成', failed: '失败', cancelled: '已取消' })[st] || st;
  cards.forEach((card) => {
    const sum = card.querySelector('.explore-batch-sum');
    if (sum) {
      sum.textContent = ok
        ? (st === 'running'
            ? ('运行中 ' + done + '/' + total + ' · ' + (ms / 1000).toFixed(0) + 's')
            : (stText + (ms ? ' · ' + (ms / 1000).toFixed(1) + 's' : '')))
        : ('状态不可用' + ((r && r.error) ? ('：' + r.error) : ''));
    }
    const dot = card.querySelector('.explore-batch-dot');
    if (dot) {
      dot.className = 'explore-batch-dot ' +
        (st === 'running' ? 'running' : st === 'done' ? 'done' : st === 'failed' ? 'fail' : 'muted');
    }
    const cancel = card.querySelector('.explore-batch-cancel');
    if (cancel) cancel.classList.toggle('hidden', st !== 'running');
    const rows = card.querySelector('.explore-batch-rows');
    if (!rows || !ok) return;
    const items = (r.partial || []).slice(-10);
    rows.innerHTML = items.map((x) => '<div class="explore-batch-row ' + (x.ok ? 'done' : 'fail') + '">' +
        '<span class="explore-batch-role">' + escapeHtml(exploreRoleLabel(x.role)) + '</span>' +
        '<span class="explore-batch-preview">' +
          escapeHtml(String(x.text || '').replace(/\s+/g, ' ').slice(0, 100)) + '</span>' + '</div>').join('') +
      (st === 'running'
        ? '<div class="explore-batch-row running">' + '<span class="explore-batch-role">等待</span>' +
            '<span class="explore-batch-preview">还有 ' + Math.max(0, total - done) + ' 个问题未回传</span></div>'
        : '');
  });
}
async function loadExploreResult(batch) {
  let r = null;
  try { r = await api('/api/explore/result', { batch }); }
  catch (e) { return; }
  if (!r || !r.ok || !r.text) return;
  exploreCardEls(batch).forEach((card) => {
    const box = card.querySelector('.explore-batch-result');
    const text = card.querySelector('.explore-batch-text');
    if (!box || !text) return;
    text.textContent = r.text;
    box.hidden = false;
  });
}
function startExplorePoll(batch) {
  if (EXPLORE_POLLS[batch]) return;
  const step = async () => {
    delete EXPLORE_POLLS[batch];
    let r = null;
    try { r = await api('/api/explore/status', { batch }); }
    catch (e) { r = { ok: false, error: e.message }; }
    applyExploreStatus(batch, r);
    if (r && r.ok && r.status === 'running' && exploreCardEls(batch).length) {
      EXPLORE_POLLS[batch] = setTimeout(step, 2500);
    } else if (r && r.ok) {
      loadExploreResult(batch);
    }
  };
  EXPLORE_POLLS[batch] = setTimeout(step, 800);
}
/* ---------- AI 头像：注意力 + 扫视 ----------
   参考成熟做法（Convai 的 Gaze & Attention 是「先选注视目标，再驱动眼 / 扫视 / 眨眼」两层；
   Rive 的头像范例是 idle 随机看一圈 + 关键帧眨眼）：
   ① 注意力层：光标在消息上停住一会儿才算被注意到，快速划过不理会；
   ② 注视层：人眼是「扫视（几十毫秒跳一次）+ 注视（保持）」，不是逐帧平滑贴住光标；
   ③ idle：停留时长与幅度都取偏态分布（多为小幅、偶尔侧瞥），以水平为主；
   ④ 生成中：视线缓慢下滑（像在看自己刚写出的字），写完回中并眨一次。
   三档由 config.avatar_motion 控制：lively（活泼）/ calm（克制，默认）/ off（关闭）。 */
const AVA_MODES = {
  // saccade：跟随光标时的单步时长；idle：随机张望的过渡区间（ms）。都留足过渡，避免「啪」地跳过去。
  lively: { dwell: [700, 2400], ampMax: 4.2, vy: .75, attend: 140, relax: 2600, saccade: 200, idle: [260, 480], blink: [2000, 3000] },
  calm:   { dwell: [1600, 4200], ampMax: 3.4, vy: .62, attend: 320, relax: 3600, saccade: 260, idle: [380, 700], blink: [3000, 5000] },
  focus:  { dwell: [4200, 8000], ampMax: 2.2, vy: .45, attend: 600, relax: 8000, saccade: 320, idle: [520, 900], blink: [7000, 9000] },
};
let _avaEyeBound = false;
// 只让「当前一个」头像持续运动：最后一条 AI 消息，或空态大图。
// 历史消息保留静态品牌星形，悬停时仍可短暂对视（由 pointer 逻辑单独驱动）。
let _avaActive = null;
let _avaState = 'resting';
let _avaStateTimer = 0;
let _avaAwayAt = 0;
function avaEyeReduced() {
  return !!(window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches);
}
/* 当前档位；系统「减少动态效果」时等同关闭 */
function avaMode() {
  if (avaEyeReduced()) return 'off';
  const m = (state.config || {}).avatar_motion;
  return m === 'lively' || m === 'off' || m === 'focus' ? m : 'calm';
}
// 星形没有瞳孔：最大偏移按头像尺寸缩放，再看一点倾斜，避免“平移太狠”像贴纸。
function avaEyeLook(av, x, y, ms, rot) {
  av.style.setProperty('--eye-x', x.toFixed(2) + 'px');
  av.style.setProperty('--eye-y', y.toFixed(2) + 'px');
  av.style.setProperty('--eye-rot', (Number(rot) || 0).toFixed(2) + 'deg');
  if (ms) av.style.setProperty('--eye-dur', ms + 'ms');
}
function avaBlinkNow(av) {
  if (!av.isConnected || avaMode() === 'off') return;
  av.classList.add('blink');
  setTimeout(() => av.classList.remove('blink'), 130);
}
/* 生成中的「最后一条 AI 消息」：视线落在自己刚写出的文字上（像在思考 / 检查） */
function avaIsThinking(av) {
  if (!state.streaming) return false;
  const row = av.closest ? av.closest('.msg.ai') : null;
  if (!row || !row.parentNode) return false;
  const rows = row.parentNode.querySelectorAll('.msg.ai');
  return rows.length > 0 && rows[rows.length - 1] === row;
}
function avaEyeIdle(av) {
  clearTimeout(av._eyeTimer);
  if (!av.isConnected) return;
  if (av !== _avaActive) {           // 历史消息只保持静态，不再各自跑计时器
    avaEyeLook(av, 0, 0, 0);
    return;
  }
  const mode = avaMode();
  if (mode === 'off') { avaEyeLook(av, 0, 0, 300); return; }
  const p = AVA_MODES[mode];
  // 非 resting / aware 的状态有自己的眼神方向（思考、工作、书写、担心…），
  // 这里不再随机张望，避免两套动作打架。
  const st = av.dataset.state || 'resting';
  if (st !== 'resting' && st !== 'aware') {
    av._eyeTimer = setTimeout(() => avaEyeIdle(av), 1200);
    return;
  }
  const dwell = p.dwell[0] + Math.random() * (p.dwell[1] - p.dwell[0]);
  // 方形图标没有眼白，位移太大会像“贴纸在滑”；按尺寸收一点幅度。
  const k = Math.max(.5, Math.min(1, (av.clientWidth || 30) / 56));
  av._eyeTimer = setTimeout(() => {
    if (!av.isConnected) return;
    if (document.hidden || av._eyeTrack) { avaEyeIdle(av); return; }
    const thinking = avaIsThinking(av);
    if (av._avaThinking && !thinking) {     // 刚写完：回中 + 眨一下（有表情一些）
      av._avaThinking = false;
      avaEyeLook(av, 0, 0, 340);
      avaBlinkNow(av);
      avaEyeIdle(av);
      return;
    }
    if (thinking) {
      // 看自己写出的字：小幅、缓慢地往右下方漂
      avaEyeLook(av, (1 + Math.random() * .8) * k, (1.8 + Math.random() * .8) * k, 900 + Math.random() * 500);
    } else {
      // 偏态：约 7 成小幅、2.5 成中幅、5% 一次稍大的侧瞥；以水平为主
      const roll = Math.random();
      const amp = roll < .7 ? .4 + Math.random() * 1.2
        : roll < .95 ? 1.6 + Math.random() * 1.2
          : 2.8 + Math.random() * (p.ampMax - 2.8);
      const dir = Math.random() < .5 ? -1 : 1;
      avaEyeLook(av, dir * amp * k, (Math.random() * 2 - 1) * p.vy * amp * k,
        p.idle[0] + Math.random() * (p.idle[1] - p.idle[0]));
    }
    av._avaThinking = thinking;
    avaEyeIdle(av);
  }, dwell);
}
function avaEyeBlink(av) {
  clearTimeout(av._blinkTimer);
  if (!av.isConnected || av !== _avaActive) return;
  const mode = avaMode();
  if (mode === 'off') return;
  const p = AVA_MODES[mode];
  // 书写时降低眨眼频率，别在用户读正文时反复抢注意力。
  const slow = av.dataset.state === 'writing' ? 1.6 : 1;
  av._blinkTimer = setTimeout(() => {
    if (!av.isConnected) return;
    if (!document.hidden) {
      avaBlinkNow(av);
      if (Math.random() < .2) {        // 偶尔连眨两下
        setTimeout(() => { if (av.isConnected) avaBlinkNow(av); }, 230);
      }
    }
    avaEyeBlink(av);
  }, (p.blink[0] + Math.random() * p.blink[1]) * slow);
}
/* 鼠标停在某条 AI 消息上：先过「注意力闸门」（停住才看），再用扫视步进跟随；
   光标久停不动就移开视线。指着头像本身 = 想对视，闸门更短。 */
function avaEyeBindPointer() {
  if (_avaEyeBound) return;
  const chat = document.getElementById('chat');
  if (!chat) return;
  _avaEyeBound = true;
  let raf = 0;
  let pending = null;       // 最近一次光标位置
  let tracked = null;       // 正在注视的头像
  let hoverTimer = 0;       // 注意力闸门
  let relaxTimer = 0;
  let anchor = null;        // 光标进入某条消息时的落点
  let lastMove = 0;         // 光标最后一次明显移动
  let lastStep = 0;
  let lastX = 0;
  let lastY = 0;
  const release = (center) => {
    clearTimeout(hoverTimer);
    clearTimeout(relaxTimer);
    if (!tracked) return;
    const av = tracked;
    tracked = null;
    av._eyeTrack = false;
    if (center) avaEyeLook(av, 0, 0, 340);
    avaEyeIdle(av);
  };
  const stepGaze = () => {
    if (!tracked || !pending) return;
    if (tracked._eyeLock) { release(true); return; }
    const p = AVA_MODES[avaMode()];
    if (!p) { release(true); return; }
    const b = tracked.getBoundingClientRect();
    const dx = pending.x - (b.left + b.width / 2);
    const dy = pending.y - (b.top + b.height / 2);
    const d = Math.hypot(dx, dy) || 1;
    const maxR = Math.max(1.2, Math.min(3.4, tracked.clientWidth * .05));
    const r = Math.min(maxR, d * .22);
    const x = (dx / d) * r;
    const y = (dy / d) * r;
    // 扫视：目标变化够大才跳一次（人眼是跳，不是逐帧插值）；间隔略小于过渡时长，
    // 连续跟随时是「接上」而不是每帧重来。
    if (Math.hypot(x - lastX, y - lastY) < .55) return;
    const now = performance.now();
    if (now - lastStep < 150) return;
    lastStep = now;
    lastX = x;
    lastY = y;
    avaEyeLook(tracked, x, y, p.saccade, maxR ? (x / maxR) * 7 : 0);
  };
  const watchRelax = () => {
    clearTimeout(relaxTimer);
    if (!tracked) return;
    const p = AVA_MODES[avaMode()];
    if (!p) { release(true); return; }
    relaxTimer = setTimeout(() => {
      if (!tracked) return;
      if (performance.now() - lastMove < p.relax) { watchRelax(); return; }
      release(false);              // 光标停着不动：看够了，视线移开，交回随机张望
    }, 600);
  };
  const engage = (av) => {
    if (!av || !av.isConnected || av._eyeLock || tracked === av) return;
    if (tracked) release(false);
    tracked = av;
    av._eyeTrack = true;
    clearTimeout(av._eyeTimer);
    lastX = 0;
    lastY = 0;
    lastStep = 0;
    if (pending && !raf) raf = requestAnimationFrame(() => { raf = 0; stepGaze(); });
    watchRelax();
  };
  chat.addEventListener('pointermove', (e) => {
    const mode = avaMode();
    if (mode === 'off') { if (tracked) { pending = null; release(true); } return; }
    const row = e.target && e.target.closest ? e.target.closest('.msg.ai') : null;
    const av = row ? row.querySelector('.avatar') : null;
    const now = performance.now();
    if (tracked && tracked !== av) { pending = null; release(false); }
    if (!av) { anchor = null; return; }
    const moved = !anchor || anchor.row !== row || Math.hypot(e.clientX - anchor.x, e.clientY - anchor.y) > 10;
    if (moved) {
      anchor = { row: row, x: e.clientX, y: e.clientY };
      lastMove = now;
      if (tracked !== av) {
        clearTimeout(hoverTimer);
        // 直接指着头像 = 想对视，闸门更短；指着消息其它地方要停住才看
        const delay = e.target.closest('.avatar') ? 120 : AVA_MODES[mode].attend;
        hoverTimer = setTimeout(() => engage(av), delay);
      }
    }
    pending = { x: e.clientX, y: e.clientY };
    if (tracked && !raf) raf = requestAnimationFrame(() => { raf = 0; stepGaze(); });
  }, { passive: true });
  chat.addEventListener('pointerleave', () => {
    pending = null;
    anchor = null;
    release(false);
  }, { passive: true });
  // 系统在运行中切到「减少动态效果」：立刻松开光标，把眼睛放回中间
  if (window.matchMedia) {
    const mq = matchMedia('(prefers-reduced-motion: reduce)');
    if (mq.addEventListener) {
      mq.addEventListener('change', () => {
        if (!mq.matches) return;
        pending = null;
        release(true);
      });
    }
  }
}
/* 设置里切换档位：立刻让现有头像按新档位重来（off = 归位并停掉计时器） */
function avaStopTimers(av) {
  clearTimeout(av._eyeTimer);
  clearTimeout(av._blinkTimer);
  av._eyeTimer = 0;
  av._blinkTimer = 0;
}
/* 只让一个头像持续运动：新行创建 / 切会话时把“活跃”交过去。 */
function avaSetActive(av) {
  if (!av || av === _avaActive) return;
  if (_avaActive) {
    avaStopTimers(_avaActive);
    _avaActive._eyeTrack = false;
    _avaActive._eyeLock = false;
    _avaActive.dataset.state = 'resting';
    _avaActive.classList.remove('blink');
    _avaActive.classList.remove('is-live');
    avaEyeLook(_avaActive, 0, 0, 0);
  }
  _avaActive = av;
  av.classList.add('is-live');       // 只有活跃头像呼吸，历史消息保持静态
  if (_avaStateTimer) { clearTimeout(_avaStateTimer); _avaStateTimer = 0; }
  _avaState = av.dataset.state || 'resting';
  if (avaMode() !== 'off') {
    avaEyeIdle(av);
    avaEyeBlink(av);
  }
}
function avaCurrent() {
  if (_avaActive && _avaActive.isConnected) return _avaActive;
  const hero = document.querySelector('#empty [data-nh-avatar] .avatar');
  if (hero) { avaSetActive(hero); return hero; }
  const chat = document.getElementById('chat');
  const rows = chat ? chat.querySelectorAll('.msg.ai .avatar') : [];
  const last = rows.length ? rows[rows.length - 1] : null;
  if (last) avaSetActive(last);
  return last;
}
/* 状态写入：只改 data-state，表情交给 CSS。
   pleased / welcome 到点自动回 resting，避免“开心”或“欢迎”一直挂着。 */
function gmAvatarState(name, opts) {
  const AS = window.AvatarState;
  if (AS && AS.isState && !AS.isState(name)) return;
  const next = (AS && AS.resolve) ? AS.resolve(_avaState, name, opts) : name;
  const av = (opts && opts.av) || avaCurrent();
  if (!av) return;
  if (next === _avaState && av.dataset.state === next) return;
  if (_avaStateTimer) { clearTimeout(_avaStateTimer); _avaStateTimer = 0; }
  _avaState = next;
  av.dataset.state = next;
  if (next === 'resting' || next === 'aware') {
    av._eyeLock = false;
  } else {
    // 任务态自己决定看哪里；清掉光标留下的偏移，避免两种方向叠加
    av._eyeLock = true;
    avaEyeLook(av, 0, 0, 180);
  }
  if (avaMode() === 'off') return;
  const wait = (AS && AS.transientFor) ? AS.transientFor(next) : 0;
  if (wait) {
    _avaStateTimer = setTimeout(() => {
      _avaStateTimer = 0;
      if (av.isConnected) gmAvatarState('resting', { av: av });
    }, wait);
  }
  if (next === 'pleased') avaBlinkNow(av);
}
window.gmAvatarState = gmAvatarState;
window.gmAvatarSync = avaCurrent;
window.gmAvatarSetActive = avaSetActive;
function avaMotionSync() {
  const mode = avaMode();
  document.documentElement.dataset.avatarMotion = mode;
  document.querySelectorAll('#chat .avatar, #empty .avatar').forEach((av) => {
    avaStopTimers(av);
    av._eyeTrack = false;
    av._eyeLock = false;
    av._avaThinking = false;
    av.classList.remove('blink');
    av.classList.remove('is-live');
    avaEyeLook(av, 0, 0, 0);
    if (mode === 'off') av.dataset.state = 'resting';
  });
  _avaActive = null;
  _avaState = 'resting';
  if (_avaStateTimer) { clearTimeout(_avaStateTimer); _avaStateTimer = 0; }
  const av = avaCurrent();
  if (av && mode !== 'off') {
    av.dataset.state = 'resting';
    avaEyeIdle(av);
    avaEyeBlink(av);
  }
  avaEyeBindPointer();
}
window.gmAvatarMotionSync = avaMotionSync;
function avaEyeStart(av) {
  avaEyeLook(av, 0, 0, 0);
  document.documentElement.dataset.avatarMotion = avaMode();
  avaEyeBindPointer();
}
/* 空态大图：静态 HTML 里的头像，首次绑定后成为“活跃头像”。 */
function avaAttachHero() {
  const el = document.querySelector('#empty [data-nh-avatar] .avatar');
  if (!el || el._avaBound) return;
  el._avaBound = true;
  if (!el.dataset.state) el.dataset.state = 'resting';
  avaEyeStart(el);
  if (!document.querySelector('#chat .msg.ai')) avaSetActive(el);
}
/* 开始输入 = 被听见：只切到 aware，不逐键做动画。 */
function avaBindComposer() {
  const input = document.getElementById('input');
  if (!input || input._avaBound) return;
  input._avaBound = true;
  let t = 0;
  input.addEventListener('input', () => {
    if (avaMode() === 'off') return;
    const av = avaCurrent();
    if (!av) return;
    const st = av.dataset.state || 'resting';
    // 正在思考 / 执行 / 书写时，输入不改写任务姿态；其余状态（含“担心”）
    // 都允许被“我在听”短暂覆盖，否则未配置密钥时用户永远看不到 aware。
    if (st === 'thinking' || st === 'working' || st === 'writing' || st === 'waiting') return;
    if (!av._avaResumeState) av._avaResumeState = st;
    gmAvatarState('aware', { av: av });
    clearTimeout(t);
    t = setTimeout(() => {
      if (!av.isConnected || av.dataset.state !== 'aware') return;
      const back = av._avaResumeState || 'resting';
      av._avaResumeState = null;
      gmAvatarState(back, { av: av });
    }, 3000);
  }, { passive: true });
  input.addEventListener('blur', () => {
    clearTimeout(t);
    const av = avaCurrent();
    if (!av || av.dataset.state !== 'aware') return;
    const back = av._avaResumeState || 'resting';
    av._avaResumeState = null;
    gmAvatarState(back, { av: av });
  });
}
/* 设置页 44px 预览：只挂静态星形，不启动眨眼 / 张望计时器；
   呼吸速度由 html[data-avatar-motion] 控制，保存档位后立即变化。 */
function avaAttachPreview() {
  const el = document.querySelector('[data-avatar-preview] .avatar');
  if (!el || el._avaBound) return;
  el._avaBound = true;
  el.dataset.state = 'resting';
  el.classList.add('is-live');       // 预览随档位呼吸，但不启动眨眼 / 张望计时器
  avaEyeStart(el);
}
function avaInit() {
  avaAttachHero();
  avaAttachPreview();
  avaBindComposer();
  gmAvatarState('resting');
  avaFirstVisitToday();
}
/* 每天第一次打开：给一次 welcome；同一天刷新不重复。
   不写聊天消息、不弹窗，只在头像上做一次 1.5s 的转向 / 光晕。 */
function avaFirstVisitToday() {
  try {
    const key = 'gm_avatar_last_day';
    const today = new Date().toDateString();
    if (localStorage.getItem(key) === today) return;
    localStorage.setItem(key, today);
    const av = avaCurrent();
    if (av) gmAvatarState('welcome', { av: av });
  } catch (e) { /* 隐私模式 / 存储不可用：跳过 */ }
}
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', avaInit);
} else {
  avaInit();
}
// 离开超过 10 分钟再回来：先看一眼输入区，再回到安静；不追问。
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { _avaAwayAt = Date.now(); return; }
  const away = _avaAwayAt ? Date.now() - _avaAwayAt : 0;
  _avaAwayAt = 0;
  if (away > 10 * 60 * 1000 && !state.streaming) gmAvatarState('welcome');
});
/* AI 头像：外观全部由 CSS 画（.avatar 眼白 + ::before 虹膜星 + ::after 高光），
   这里只给空壳并启动眼动；新行创建时接管“活跃头像”。 */
function aiAvatar() {
  const av = document.createElement('div');
  av.className = 'avatar';
  av.setAttribute('aria-hidden', 'true');
  av.dataset.state = 'resting';
  av.innerHTML = '<span class="ava-orbit" aria-hidden="true"></span><span class="ava-sp a" aria-hidden="true"></span><span class="ava-sp b" aria-hidden="true"></span><span class="ava-sp c" aria-hidden="true"></span>';
  avaEyeStart(av);
  return av;
}
/* AI 发言抬头（对齐原型 c-ai-head）：星形头像放第一行左侧，名称 + 完成时间在右侧；
   历史消息有 done_at 才显示时间，实时 / 旧数据没有就只显示名称。 */
function buildAiHead(doneAt) {
  const head = document.createElement('div');
  head.className = 'msg-ai-head';
  const name = document.createElement('b');
  name.textContent = 'Galgame Monster';
  head.appendChild(name);
  const ts = Number(doneAt || 0);
  if (Number.isFinite(ts) && ts > 0) {
    const d = new Date(ts * 1000);
    if (Number.isFinite(d.getTime())) {
      const p = (v) => String(v).padStart(2, '0');
      const time = document.createElement('span');
      time.className = 'msg-ai-time';
      time.textContent = p(d.getHours()) + ':' + p(d.getMinutes());
      if (typeof clockText === 'function') time.title = clockText(ts);
      head.appendChild(time);
    }
  }
  return head;
}
function buildAiRow(contentHtml, rawText, index, reasoning, sources, usage, memory, tools, plan, runMeta, doneAt) {
  const row = document.createElement('div');
  row.className = 'msg ai';
  if (typeof index === 'number') row.dataset.idx = index;
  const av = aiAvatar();
  const wrap = document.createElement('div');
  wrap.className = 'content-wrap';
  if (sources && sources.length) wrap.appendChild(buildSourcesBlock(sources, false));
  let planCard = null;
  if (plan && plan.steps && plan.steps.length) {
    planCard = buildPlanCard(plan, true);
    wrap.appendChild(planCard);
  }
  let c = null;
  let secs = [];
  // 旧消息没有 blocks：按「思考 → 工具 → 最终答案」补一份等价结构，
  // 走新时间线渲染，避免同一会话里新旧两种过程排版混排。
  const hasTools = Array.isArray(tools) && tools.some((t) => t && !isFinishTool(t.tool));
  if (hasTools) {
    const blocks = [];
    if (reasoning) blocks.push({ kind: 'reasoning', text: reasoning });
    tools.forEach((t, i) => { if (t) blocks.push({ kind: 'tool', i: i }); });
    if (rawText) blocks.push({ kind: 'text', text: rawText, role: 'answer' });
    const view = buildBlocksView(blocks, null, 'done', { tools: tools, open: false, askReadonly: true, history: true,
        foldKeyBase: typeof index === 'number' ? 'm' + index : '' });
    view.segments.forEach((n) => wrap.appendChild(n));
    view.parts.forEach((p) => {
      if (p.classList.contains('ask-card')) return;
      if (p.classList.contains('content')) enhanceToc(p);
      secs.push(p);
    });
    c = secs.length ? secs[secs.length - 1] : null;
    if (!c) {
      c = document.createElement('div');
      c.className = 'content';
      if (!rawText) c.innerHTML = contentHtml;
      wrap.appendChild(c);
      secs.push(c);
    }
    appendExploreBatchCards(view.lastFlow || wrap, tools);
    appendDiagramCards(wrap, tools);
    if (window.enhanceRichMedia) window.enhanceRichMedia(wrap);
  } else {
    if (reasoning) wrap.appendChild(buildThinkBlock(reasoning, false));
    c = document.createElement('div');
    c.className = 'content';
    c.innerHTML = contentHtml;
    enhanceToc(c);
    wrap.appendChild(c);
    secs.push(c);
  }
  demoteAnswerPreamble(c);
  if (window.enhanceRichMedia) window.enhanceRichMedia(wrap);
  row.appendChild(av);
  row.appendChild(buildAiHead(doneAt));
  row.appendChild(wrap);
  row._content = c;
  row._secs = secs;
  row._wrap = wrap;
  wrap._row = row;
  row._index = index;
  row._raw = rawText || '';
  row._tools = Array.isArray(tools) ? tools : [];
  row._memory = memory || null;
  row._runMeta = runMeta || null;
  // 历史行也要挂上：否则「继续输出 / 断线」时 planRender 找不到旧卡，会再建一张。
  row._planCard = planCard;
  row._plan = planCard ? plan : null;
  row._planSteps = planCard ? plan.steps : [];
  const ev = ensureRunEvidence(row);
  if (ev && sources && sources.length) {
    const sbox = wrap.querySelector(':scope > .search-box, :scope > .sources');
    if (sbox) ev.appendChild(sbox);
  }
  if (ev && memory) ev.appendChild(buildMemoryChip(memory, index));
  else if (memory) wrap.appendChild(buildMemoryChip(memory, index));
  if (rawText) wrap.appendChild(buildActions(row, () => row._raw, index, 'ai'));
  if (usage) {
    const u = ensureUsageEl(row) || document.createElement('div');
    row._usageEl = u;
    setUsage(u, usage);
  }
  window.gmCallHook('applyRunEnvelope', row, plan, runMeta || null);
  window.gmCallHook('renderAnswerTldr', row, runMeta || null, null);
  if (typeof placeRunEvidence === 'function') placeRunEvidence(row);
  return row;
}
/* 收尾工具：模型写完最终答案后用它声明完成。它本身不产生过程卡；
   别名与后端 groups.py 的归一化保持一致。 */
const FINISH_TOOL_NAMES = new Set(['finish', 'done', 'complete', 'finished', 'task_done', 'task_complete', 'finish_task',
                                   'agent_finish']);
function isFinishTool(name) {
  return FINISH_TOOL_NAMES.has(String(name || ''));
}
/* 把 block 时间戳插到节点头部的 caret 前面；旧数据没有 ts 就跳过。 */
function appendProcTime(head, ts) {
  if (!head || typeof procClock !== 'function') return;
  const text = procClock(ts);
  if (!text) return;
  const span = document.createElement('span');
  span.className = 'proc-ts';
  span.textContent = text;
  const tsNum = Number(ts);
  if (Number.isFinite(tsNum) && tsNum > 0) span.dataset.ts = String(tsNum);
  // 工具卡：时间收进 tool-main（桌面绝对定位到右上角，移动端落到副标题行）
  if (head.classList && head.classList.contains('tool-head')) {
    const main = head.querySelector('.tool-main');
    if (main) main.appendChild(span);
    else head.appendChild(span);
    return;
  }
  const caret = head.querySelector('.tool-caret, .think-caret, .skcard-caret, .process-fold-caret');
  const cancel = head.querySelector('.explore-batch-cancel');
  if (caret) head.insertBefore(span, caret);
  else if (cancel) head.insertBefore(span, cancel);
  else head.appendChild(span);
}
/* 文本块结构辅助：过程/答案归属兜底与元描述识别，规则与服务端 blockRoles 对齐。 */
const BLOCK_META_OPEN_RE = /^(?:#{1,3}\s*(?:完成|已完成|交付完成|收尾)\s*\n+)?(?:任务已(?:经)?(?:收尾|完成)|计划已(?:完整)?交付|决策建议已完整给出|报告已交付|交付完成|验收项已全部通过|本轮已完成并交付|所有交付都已完成|复核(?:结论(?:是|[:：])?|通过|未通过)|已(?:经)?在(?:回复)?正文(?:中)?(?:直接)?交付|已直接(?:在回复)?(?:正文)?交付)/;
function blockTextStructured(text) {
  const s = String(text || '').trim();
  if (!s) return false;
  const headings = (s.match(/(^|\n)\s{0,3}#{1,6}\s/g) || []).length;
  return headings >= 2 || /(^|\n)\s*\|.*\|\s*(\n|$)/.test(s)
    || /(^|\n)\s*```/.test(s);
}
function blockMetaOpen(text) {
  const s = String(text || '').trim();
  return !!s && BLOCK_META_OPEN_RE.test(s);
}
/* P2：服务端 role 规则版本 >= 7 时是唯一事实源；旧消息才回退前端位置规则。 */
const BLOCK_ROLE_TRUSTED_RV = 7;
function blockRoleTrusted(b) {
  if (!b || b.kind !== 'text' || !String(b.text || '').trim()) return false;
  if (!(Number(b.rv) >= BLOCK_ROLE_TRUSTED_RV)) return false;
  const role = String(b.role || '');
  return role === 'answer' || role === 'narration';
}
/** 判定文本块是否过程旁白（历史渲染 / 流式原地收尾共用）。 */
function blockIsNarration(list, i, allTools) {
  const b = list[i];
  if (!b || typeof b !== 'object' || b.kind !== 'text') return false;
  if (!String(b.text || '').trim()) return false;
  const role = String(b.role || '');
  if (typeof blockRoleTrusted === 'function' && blockRoleTrusted(b)) return role === 'narration';
  if (role === 'answer') return false;
  if (Number(b.rv) >= 2 && role === 'narration') return true;
  return typeof textIsNarration === 'function' && textIsNarration(list, i, allTools);
}
/* 过程旁白紧凑条目：默认两行摘要，点击 / 键盘展开完整内容；历史与流式收尾共用。 */
function renderProcNoteNode(node, text, ts, opts) {
  const o = opts || {};
  const el = node || document.createElement('div');
  el.className = 'content proc-text proc-note' + (o.conclusion ? ' is-conclusion' : '');
  if (o.meta) el.dataset.meta = '1'; else delete el.dataset.meta;
  el.classList.remove('open');
  el.innerHTML = '';
  const head = document.createElement('div');
  head.className = 'proc-note-head';
  head.setAttribute('role', 'button');
  head.setAttribute('tabindex', '0');
  head.setAttribute('aria-expanded', 'false');
  const sum = document.createElement('span');
  sum.className = 'proc-note-summary';
  sum.textContent = clipText(String(text || '').replace(/\s+/g, ' ').trim(), 120);
  head.appendChild(sum);
  const clock = o.clock != null ? o.clock : ((typeof procClock === 'function') ? procClock(ts) : '');
  if (clock) {
    const tsEl = document.createElement('span');
    tsEl.className = 'proc-ts';
    tsEl.textContent = clock;
    const tsNum = Number(ts);
    if (Number.isFinite(tsNum) && tsNum > 0) tsEl.dataset.ts = String(tsNum);
    head.appendChild(tsEl);
  }
  const caret = document.createElement('span');
  caret.className = 'proc-note-caret';
  caret.textContent = '▸';
  caret.setAttribute('aria-hidden', 'true');
  head.appendChild(caret);
  const noteBody = document.createElement('div');
  noteBody.className = 'proc-note-body';
  noteBody.innerHTML = safeRenderMarkdown(String(text || ''));
  const toggleNote = () => {
    const open = !el.classList.contains('open');
    el.classList.toggle('open', open);
    head.setAttribute('aria-expanded', open ? 'true' : 'false');
  };
  head.onclick = toggleNote;
  head.onkeydown = (ev) => {
    if (ev.key !== 'Enter' && ev.key !== ' ') return;
    ev.preventDefault();
    toggleNote();
  };
  el.appendChild(head);
  el.appendChild(noteBody);
  return el;
}
/* 把 blocks 还原成一条消息的结构（参考 DeepSeek Harness / Trae 的 part 流）：
   - `text` 按位置 / role 分成过程旁白与最终答案；
   - 整轮过程只生成一条连续时间线；思考 / 工具 / Skill / 子代理都是时间线节点；
   - 阶段按计划 / 工具语义分组为静态阶段头，全部工具直接建卡铺开；
   - 提问卡直接进正文流，收尾折叠后也能看到。
   返回 { segments, parts, asks, flows, lastFlow }。 */
function buildBlocksView(blocks, timing, endKind, opts) {
  const options = opts || {};
  const list = blocks || [];
  // 续写位置：服务端在续跑合并时记下「新内容从第几步开始」，这里插一条分隔，
  // 让用户看到「以上为前情」，而不是误以为又从开头重跑。
  const contMarks = Array.isArray(options.contMarks) ? options.contMarks : [];
  const contSteps = new Set(contMarks.map((x) => String(x && x.step)).filter(Boolean));
  const contSeen = new Set();
  const allTools = options.tools || [];
  // 先判定每段文本是不是旁白，并记录每个步骤最后一段旁白：
  // 服务端 role（rv>=7）是唯一事实源；旧消息才回退前端位置规则。
  const trustedRole = list.map((b) => blockRoleTrusted(b));
  const narrationFlags = list.map((_, i) => blockIsNarration(list, i, allTools));
  // 兜底（只处理旧消息 / 未带可信 role 的块，不覆盖服务端 rv>=7 结论）：
  // 1) 回答区缺少结构化长文时，把被误判成旁白的最完整长文提升为正文；
  // 2) 已有前一份正文时，后面的「任务已收尾 / 报告已交付 / 验收已通过」等元描述尾段降为旁白。
  (function reconcileAnswerRoles() {
    const textIds = [];
    for (let i = 0; i < list.length; i += 1) {
      const b = list[i];
      if (!b || b.kind !== 'text' || !String(b.text || '').trim() || trustedRole[i]) continue;
      textIds.push(i);
    }
    if (!textIds.length) return;
    const answerIdx = textIds.filter((i) => !narrationFlags[i]);
    const hasStrong = answerIdx.some((i) => blockTextStructured(list[i].text));
    if (!hasStrong) {
      let best = -1;
      let bestLen = 0;
      textIds.forEach((i) => {
        const b = list[i];
        if (!narrationFlags[i]) return;
        const text = String(b.text || '');
        if (text.trim().length < 600 || !blockTextStructured(text)) return;
        if (text.length > bestLen) { best = i; bestLen = text.length; }
      });
      if (best >= 0) {
        narrationFlags[best] = false;
        answerIdx.push(best);
        answerIdx.sort((a, b) => a - b);
      }
    }
    let seenAnswer = false;
    answerIdx.forEach((i) => {
      const b = list[i];
      const text = b && typeof b.text === 'string' ? b.text : '';
      if (!text.trim()) return;
      if (seenAnswer && blockMetaOpen(text)) {
        narrationFlags[i] = true;
        return;
      }
      seenAnswer = true;
    });
  })();
  const lastNarrationStep = Object.create(null);
  // 步骤内最后一个过程块（思考 / 工具）：只有排在它之后的旁白才算这一步的结论。
  // 步骤开头的引导旁白后面还有工具，不能因为「它是本步最后一段旁白」就被标成结论。
  const lastProcessStep = Object.create(null);
  for (let i = 0; i < list.length; i += 1) {
    const b = list[i];
    const key = b == null || b.step == null ? '' : String(b.step);
    if (b && (b.kind === 'reasoning' || b.kind === 'tool')) lastProcessStep[key] = i;
    if (!narrationFlags[i]) continue;
    lastNarrationStep[key] = i;
  }
  const segments = [];       // {type:'flow', body, toolCount, ms} | {type:'node', node}
  const parts = [];          // 正文段 + 提问卡，按顺序
  const asks = [];
  let seenMetaNarration = false;   // 收尾/复核类元旁白只留一条，避免过程折叠被复述稿撑成长瀑布
  let flowBody = null;
  let flowToolCount = 0;
  let flowMs = 0;
  // 折叠头统计 / 事件链按 blocks 预计算：整轮所有工具都直接建卡，
  // 「N 步」「失败了几个」「碰过哪些文件」以完整口径统计。
  let flowStats = null;      // { steps, failed }
  let flowBatches = null;    // 已统计过的后台批次，避免同一批次重复计步
  let flowActions = null;    // 动作链原始数据：{name,args,result,ok}，标题 / 事件链共用
  // 单条时间线：整轮所有过程事件进同一个 chat-flow；
  // 步骤边界只插一个「步骤 N」节点，不再另起折叠卡。
  const makeToolCard = (t, ts, step) => {
    const card = buildToolCard(t.tool, t.args);
    card.setAttribute('role', 'listitem');
    if (step != null && step !== '') card.dataset.step = String(step);
    finishToolCard(card, { name: t.tool, args: t.args, result: t.result, undo: t.undo,
                           write: t.write, ok: t.ok, ms: t.ms, lines: t.lines });
    appendProcTime(card.querySelector('.tool-head'), ts);
    return card;
  };
  const ensureFlow = () => {
    if (flowBody) return flowBody;
    flowBody = document.createElement('div');
    flowBody.className = 'chat-flow';
    flowToolCount = 0;
    flowMs = 0;
    flowStats = { steps: 0, failed: 0 };
    flowActions = [];
    flowBatches = new Set();
    return flowBody;
  };
  const closeFlow = () => {
    if (flowBody && flowBody.childNodes.length) {
      // 时间线按列表语义朗读
      flowBody.setAttribute('role', 'list');
      Array.from(flowBody.children).forEach((n) => n.setAttribute('role', 'listitem'));
      if (flowStats) flowStats.think = flowBody.querySelectorAll('.think').length;
      flowBody._procStats = flowStats;
      flowBody._procActions = flowActions || [];
      segments.push({ type: 'flow', body: flowBody, toolCount: flowToolCount, ms: flowMs,
                      stats: flowStats, actions: flowActions || [] });
    }
    flowBody = null;
    flowToolCount = 0;
    flowMs = 0;
    flowStats = null; flowActions = null;
    flowBatches = null;
  };
  const pushNode = (node, isAsk) => {
    segments.push({ type: 'node', node: node });
    parts.push(node);
    if (isAsk) asks.push(node);
  };
  // 过程旁白只进 segments（过程折叠外），不算回答正文段 parts。
  const pushNote = (node) => {
    segments.push({ type: 'node', node: node });
  };
  list.forEach((b, bi) => {
    if (!b || typeof b !== 'object') return;
    const bStepKey = b.step == null ? '' : String(b.step);
    if (bStepKey && contSteps.has(bStepKey) && !contSeen.has(bStepKey)) {
      contSeen.add(bStepKey);
      const mark = contMarks.find((x) => String(x && x.step) === bStepKey) || {};
      const dv = document.createElement('div');
      dv.className = 'cont-divider';
      const clock = typeof procClock === 'function' ? procClock(mark.at) : '';
      dv.textContent = '以上为前情 · 以下为本次续写' + (clock ? '（' + clock + '）' : '');
      // 只进 segments，不进 parts：分隔条不是正文段，不能被当成「最后一段答案」。
      segments.push({ type: 'node', node: dv });
    }
    if (b.kind === 'reasoning' && b.text) {
      const body = ensureFlow();
      const prev = body.lastElementChild;
      // 连续思考（中间没有工具 / 旁白 / 步骤边界）合并成一块：长任务里
      // 几十上百个独立「思考」节点会把时间线撑成瀑布；首段时间戳与顺序不变。
      if (!b.retry && prev && prev.classList.contains('think') && !prev.dataset.retry) {
        const n = (parseInt(prev.dataset.mergeCount, 10) || 1) + 1;
        prev.dataset.mergeCount = String(n);
        const tb = prev.querySelector('.think-body');
        if (tb) tb.appendChild(document.createTextNode('\n\n' + b.text));
        const head = thinkLineSummary(b.text, true);
        prev._label.textContent = '思考 · ' + n + ' 段' + (head ? ' · ' + head : '');
        return;
      }
      const box = buildThinkBlock(b.text, false);
      const head = thinkLineSummary(b.text, true);
      // 失败尝试的思考也保留：标成「上次尝试」而不是普通思考
      if (b.retry) box.dataset.retry = '1';
      box._label.textContent = (b.retry ? '上次尝试（上游中断）' : '思考')
        + (head ? ' · ' + head : '');
      body.appendChild(box);
      appendProcTime(box.querySelector('.think-head'), b.ts);
      return;
    }
    if (b.kind === 'tool') {
      const t = allTools[b.i];
      if (!t) return;
      // finish 只是完成声明，不产生过程卡
      if (isFinishTool(t.tool)) return;
      // 提问卡是正文流的一部分，不再藏进过程折叠
      if (t.tool === 'ask_user') {
        const asksArr = t.asks && t.asks.length
          ? t.asks : [{ question: t.question, options: t.options, answer: t.answer }];
        const askCard = buildAskGroup(asksArr, t.qid || null, { historical: !!options.askReadonly });
        // 只有「本轮仍在等用户回答」的卡才登记为待处理；历史 / 已结束的卡只读展示。
        if (!options.askReadonly && t.qid && !askCard.classList.contains('done')) mountAskCard(askCard, t.qid);
        // 提问卡作为正文流节点内联：排在提问发生前后的正文之间（不再置顶到消息顶部）
        pushNode(askCard, true);
        return;
      }
      if (isSkillTool(t.tool)) {
          const body = ensureFlow();
        flowStats.steps += 1;
        if (t.ok === false) flowStats.failed += 1;
        if (typeof buildSkillCard === 'function') {
          const sk = buildSkillCard(t.tool, t.args);
          finishSkillCard(sk, {
            result: t.result, ok: t.ok, ms: t.ms, resultChars: t.result_chars,
          });
          body.appendChild(sk);
          appendProcTime(sk.querySelector('.skcard-head'), b.ts);
          flowMs += parseInt(t.ms, 10) || 0;
        }
        return;
      }
      if (isBgExploreTool(t)) {
          const batch = String((t.args && t.args.batch) || '');
        const body = ensureFlow();
        if (batch && !body.querySelector('.explore-batch-card[data-batch="' + batch + '"]')) {
          const card = buildExploreBatchCard(batch, t.args);
          body.appendChild(card);
          appendProcTime(card.querySelector('.explore-batch-head'), b.ts);
          flowMs += parseInt(t.ms, 10) || 0;
          if (!flowBatches.has(batch)) {
            flowBatches.add(batch);
            flowStats.steps += 1;
            if (t.ok === false) flowStats.failed += 1;
          }
        }
        return;
      }
      const body = ensureFlow();
      flowStats.steps += 1;
      if (t.ok === false) flowStats.failed += 1;
      flowActions.push({
        name: String(t.tool || ''), args: t.args || {}, result: String(t.result || '').slice(0, 800), ok: t.ok !== false,
        write: !!t.write, ms: Number(t.ms) || 0,
      });
      flowToolCount += 1;
      flowMs += parseInt(t.ms, 10) || 0;
      body.appendChild(makeToolCard(t, b.ts, b.step));
      return;
    }
    if (b.kind === 'text') {
      const text = typeof b.text === 'string' ? b.text : '';
      if (!text.trim()) return;
      const d = document.createElement('div');
      // 服务端 role（rv>=7）是唯一事实源；旧消息没有时才回退到前端兜底规则。
      const trusted = trustedRole[bi] === true;
      const narration = narrationFlags[bi] === true;
      const metaNarration = blockMetaOpen(text);
      // 答案类文本始终渲染在过程折叠外的正文流；仅旧消息/metadata 才走前端兜底提升。
      const answerLike = trusted ? !narration
        : (!narration || (!metaNarration && (blockTextStructured(text) || text.trim().length >= 300)));
      if (answerLike) {
        d.className = 'content';
        if (narration) d.dataset.procNote = '1';
        // 仅答案块需要常规 Markdown 渲染；旁白走 renderProcNoteNode，避免同一段文本被解析两次
        d.innerHTML = safeRenderMarkdown(text);
        pushNode(d, false);
        return;
      }
      const key = b.step == null ? '' : String(b.step);
      // 只按结构判定：本步最后一段旁白，且后面不再有思考 / 工具，才算结论；
      // 不按字数猜，也不把步骤开头的引导旁白当成结论。
      const lastProc = lastProcessStep[key];
      const conclusion = narration && lastNarrationStep[key] === bi && (lastProc == null || lastProc < bi);
      if (metaNarration) {
        if (seenMetaNarration) return;
        seenMetaNarration = true;
      }
      renderProcNoteNode(d, text, b.ts, {
        conclusion, meta: metaNarration, clock: typeof procClock === 'function' ? procClock(b.ts) : '',
      });
      // 过程旁白也放在过程折叠外（紧凑两行摘要），筛选 / 折叠都不影响任何文本可见。
      pushNote(d);
    }
  });
  closeFlow();
  // Answer-first：单条过程折叠置顶，正文节点在其后按原顺序排列。
  // 过程筛选（思考 / 工具 / 异常）与折叠只作用于折叠内部，绝不影响正文显示。
  const flowSegs = segments.filter((s) => s.type === 'flow');
  const nodeSegs = segments.filter((s) => s.type === 'node');
  segments.length = 0;
  segments.push(...flowSegs, ...nodeSegs);
  // 过程组按顺序物化；有 step 元数据时每个步骤一组，否则整轮一组。
  // 每组尽量用自身工具耗时；没有时只有最后一组带整轮耗时。
  const nodes = [];
  const flows = [];
  let lastFlowIdx = -1;
  segments.forEach((s, i) => { if (s.type === 'flow') lastFlowIdx = i; });
  const flowCount = segments.reduce((n, s) => n + (s.type === 'flow' ? 1 : 0), 0);
  // 有 step 元数据时 flow 数量与流式阶段不同，按索引沿用旧 openMap 会错位；直接走默认收起。
  const hasStepMeta = list.some((b) => b && b.step != null);
  // 只有开合状态数量与重建后的过程组完全对得上才按索引沿用，避免错位。
  const openMap = (!hasStepMeta && Array.isArray(options.openMap) && options.openMap.length === flowCount)
    ? options.openMap : null;
  // 记忆键基座（消息序号）：同一会话内重渲染 / 切走再回来都能对上同一条消息
  const foldBase = (options.foldKeyBase === 0 || options.foldKeyBase)
    ? String(options.foldKeyBase) : '';
  let flowIdx = 0;
  segments.forEach((s, i) => {
    if (s.type === 'node') { nodes.push(s.node); return; }
    const isLast = i === lastFlowIdx;
    const memKey = foldBase ? foldMemKey(foldBase, flowIdx) : '';
    const remembered = memKey ? foldMemGet(memKey) : null;
    // 用户手动开合过 → 以记忆为准；否则沿用流式收尾的 openMap，再否则按默认规则。
    const wanted = remembered !== null
      ? remembered
      : (openMap
        ? (flowIdx < openMap.length ? !!openMap[flowIdx] : false)
        : (options.open === true && isLast ? true : undefined));
    // 单条时间线用整轮耗时；只有被正文/提问拆出的更早过程段才用工具耗时兜底
    const stepTiming = isLast ? timing : ((s.ms && s.ms > 0) ? { total_ms: s.ms } : null);
    const wrap = buildProcessFold(s.body, stepTiming, isLast ? (endKind || 'done') : 'done', wanted, !isLast, memKey);
    // 历史回显的过程折叠展开时限高滚动；流式仍用完整高度，避免收尾时整页跳动。
    if (options.history) wrap.classList.add('is-history');
    nodes.push(wrap);
    flows.push({ wrap: wrap, body: s.body, toolCount: s.toolCount, ms: s.ms });
    flowIdx += 1;
  });
  // 目录只插一次：多个正文段各自有 ≥3 个标题时不重复生成。
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (!p.classList.contains('content')) continue;
    enhanceToc(p);
    if (p.querySelector('.md-toc')) break;
  }
  return {
    segments: nodes, parts: parts, asks: asks, flows: flows, lastFlow: flows.length ? flows[flows.length - 1].body : null,
    fold: flows.length ? flows[0].wrap : null, flow: flows.length ? flows[flows.length - 1].body : null,
  };
}
/* 多步骤折叠之间补一条连接线：只连接直接相邻的 .process-fold，
   中间夹着正文 / 提问卡时不连，避免把不同段落误画成一条时间线。 */
function ensureStepConnectors(root) {
  if (!root) return;
  root.querySelectorAll('.step-connector').forEach((n) => n.remove());
  const folds = Array.from(root.children).filter((n) => n.classList && n.classList.contains('process-fold'));
  for (let i = 0; i < folds.length - 1; i += 1) {
    const next = folds[i + 1];
    if (folds[i].nextElementSibling !== next) continue;
    const c = document.createElement('div');
    c.className = 'step-connector';
    c.setAttribute('aria-hidden', 'true');
    next.parentNode.insertBefore(c, next);
  }
}
/* 历史回显（新消息）：按落库的 blocks 还原「过程折叠 + 正文分段 + 提问卡原位」。
   旧消息没有 blocks，继续走 buildAiRow，行为完全不变。 */
function buildAiRowFromBlocks(m, index) {
  const row = document.createElement('div');
  row.className = 'msg ai';
  if (typeof index === 'number') row.dataset.idx = index;
  const av = aiAvatar();
  const wrap = document.createElement('div');
  wrap.className = 'content-wrap';
  let searchBox = null;
  const trace = buildSearchTraceFromMessage(m);
  if (trace) {
    // 刷新 / 重进窗口：按落库的 sources 重建搜索 trace；L3 证据统一挂到答案尾部
    searchBox = trace;
  }
  let planCard = null;
  if (m.plan && m.plan.steps && m.plan.steps.length) {
    planCard = buildPlanCard(m.plan, true);
    wrap.appendChild(planCard);
  }
  const view = buildBlocksView(m.blocks, m.timing, m.end_reason && m.end_reason.kind,
                               { tools: m.tools, open: false, askReadonly: true, history: true, contMarks: m.cont_marks,
                                 foldKeyBase: typeof index === 'number' ? 'm' + index : '' });
  // 过程组与正文段按时间顺序内联，不再统一把过程堆在消息顶部
  view.segments.forEach((n) => wrap.appendChild(n));
  // 提问卡已经作为正文节点排在 view.segments 的原位，这里只登记引用
  const asks = [];
  view.parts.forEach((p) => {
    if (p.classList.contains('ask-card')) asks.push(p);
  });
  const secs = view.parts.filter((p) => !p.classList.contains('ask-card'));
  if (!secs.length) {
    // 正文全是过场旁白时，它们已经在过程折叠里了：答案区留空，别把全文再贴回来。
    // 只有真的没有任何正文块，才退回落库文本兜底。
    const hadText = (m.blocks || []).some((b) => b && b.kind === 'text' && String(b.text || '').trim());
    const d = document.createElement('div');
    d.className = 'content';
    if (!hadText) {
      d.innerHTML = safeRenderMarkdown(m.content || '');
      enhanceToc(d);
    }
    wrap.appendChild(d);
    secs.push(d);
  }
  appendExploreBatchCards(view.lastFlow || wrap, m.tools);   // 后台探索批次：在过程流里
  appendDiagramCards(wrap, m.tools);        // archify 图卡：内嵌可交互 HTML
  // 验收复核：时间线节点 + 答案尾部 L3 汇总卡
  const historyReviews = reviewReportList(m.acceptance_reviews);
  if (historyReviews.length && view.flow) {
    const recoveredFlags = reviewReportRecovered(historyReviews);
    historyReviews.forEach((rep, i) => {
      const node = buildReviewTimelineNode(rep, recoveredFlags[i]);
      if (node) view.flow.appendChild(node);
    });
  }
  if (window.enhanceRichMedia) window.enhanceRichMedia(wrap);
  if (searchBox) {
    secs.forEach((p) => {
      if (p.classList.contains('content')) decorateCitations(p, searchBox);
    });
    // 过程旁白里也可能带 [n] 引用，同样变成可点击来源
    wrap.querySelectorAll('.content.proc-text').forEach((p) => {
      decorateCitations(p, searchBox);
    });
  }
  const c = secs[secs.length - 1];
  demoteAnswerPreamble(c);
  ensureStepConnectors(wrap);
  row.appendChild(av);
  row.appendChild(buildAiHead(m.done_at));
  row.appendChild(wrap);
  row._content = c;
  row._secs = secs;
  row._asks = asks;
  row._wrap = wrap;
  wrap._row = row;
  row._index = index;
  row._raw = m.content || '';
  row._tools = m.tools || [];
  row._memory = m.memory || null;
  row._planCard = planCard;
  row._plan = planCard ? m.plan : null;
  row._planSteps = planCard ? m.plan.steps : [];
  row._acceptanceReports = historyReviews;
  window.gmAttachFlowRefs(row, view);
  row._runMeta = m.run_meta || null;
  window.gmCallHook('applyRunEnvelope', row, m.plan || null, m.run_meta || null);
  // L3 证据与产物：答案尾部固定聚合（复核汇总 + 改动文件 + 来源 + 记忆）
  const ev = ensureRunEvidence(row);
  if (searchBox) (ev || wrap).appendChild(searchBox);
  if (m.memory) (ev || wrap).appendChild(buildMemoryChip(m.memory, index));
  // 空内容也建操作条：中断 / 报错的轮次没有正文，但「继续输出 / 重新发言 /
  // 上下文压缩」仍要能操作（圆环只挂在 .msg-actions 上）。
  wrap.appendChild(buildActions(row, () => row._raw, index, 'ai'));
  if (m.usage || m.done_at) {
    const u = ensureUsageEl(row) || document.createElement('div');
    row._usageEl = u;
    setUsage(u, m.usage, m.done_at, usageCalls(m), m.timing, m.end_reason && m.end_reason.kind);
    if (!u.textContent) u.textContent = endLabel(m.end_reason && m.end_reason.kind) + '时间 ' + clockText(m.done_at);
  }
  if (typeof placeRunEvidence === 'function') placeRunEvidence(row);
  return row;
}
/* 按实时数据重建「正在生成的那条」。
   切会话 / 刷新后本地没有 live DOM 时用它，与历史行共用 buildBlocksView，
   所以外观和收尾后的正式消息完全一致，不会出现两种排版。 */
function buildLiveRow(sid, live) {
  const row = document.createElement('div');
  row.className = 'msg ai stream-live';
  const av = aiAvatar();
  const wrap = document.createElement('div');
  wrap.className = 'content-wrap';
  let planCard = null;
  if (live.plan && live.plan.steps && live.plan.steps.length) {
    planCard = buildPlanCard(live.plan, true);
    wrap.appendChild(planCard);
  }
  const view = buildBlocksView(live.blocks, live.timing, '', { tools: live.tools || [], open: false });
  view.segments.forEach((n) => wrap.appendChild(n));
  const secs = [];
  const asks = [];
  view.parts.forEach((p) => {
    if (p.classList.contains('ask-card')) asks.push(p);
    else secs.push(p);
  });
  if (window.enhanceRichMedia) window.enhanceRichMedia(wrap);
  row.appendChild(av);
  row.appendChild(buildAiHead(live.done_at || (live.timing && live.timing.done_at) || 0));
  row.appendChild(wrap);
  row._content = secs[secs.length - 1] || null;
  demoteAnswerPreamble(row._content);
  row._secs = secs;
  row._asks = asks;
  row._wrap = wrap;
  wrap._row = row;
  row._raw = live.text || '';
  row._tools = Array.isArray(live.tools) ? live.tools : [];
  row._memory = live.memory || null;
  row._planCard = planCard;
  row._plan = live.plan || null;
  row._planSteps = planCard ? live.plan.steps : [];
  window.gmAttachFlowRefs(row, view);
  row._runMeta = live.run_meta || null;
  // 实时快照行同样标成流式中：applyRunEnvelope 靠它避免给未成形的过程再建 plan-only 占位卡
  if (row.dataset) row.dataset.live = '1';
  // 实时快照行（刷新 / 重连时重建）同样先隐藏收尾区，避免显示半截状态
  if (row.dataset && row.dataset.live === '1') row._wrap.classList.add('rf-streaming');
  window.gmCallHook('renderAnswerTldr', row, live.run_meta || null, live.end_reason || null);
  window.gmCallHook('applyRunEnvelope', row, live.plan || null, live.run_meta || null);
  return row;
}
function appendAi(contentHtml, rawText, index, reasoning, sources, usage, memory, opts) {
  const row = buildAiRow(contentHtml, rawText, index, reasoning, sources, usage, memory);
  row.classList.add('enter');                    // 只有新消息播入场动画，历史重渲染不播
  $('#chat').appendChild(row);
  placeCtxRing();                               // 新行会插到圆环之后，重新挂回末尾
  if (window.enhanceRichMedia) window.enhanceRichMedia(row);
  // 提醒卡这类「非本轮内容」插入时不抢滚动：否则刚写完的正文会被顶出视口。
  // 同时冻结收尾阶段的自动贴底几拍（holdChatScroll），让读者停在答案末尾。
  if (opts && opts.keepScroll) {
    if (typeof window.holdChatScroll === 'function') window.holdChatScroll(4000);
  } else {
    scrollToBottom(true);
  }
  return row;
}
const RENDER_PAGE = 30;   // 每次「展开更早」续载多少条
const FIRST_PAGE = 12;    // 会话首次上屏只画最近多少条（往上翻由「滚到顶自动补载」续）
/* 旧版「本轮完成」把摘要、遗留、验收拼成一大段；这里拆成结构化字段再渲染。 */
function splitLegacyDone(text) {
  let t = String(text || '');
  const out = { summary: '', left: [], review: null };
  const mRev = t.match(/。?\s*验收：([^。]*)$/);
  if (mRev) {
    out.review = { passed: /^通过/.test(mRev[1].trim()) };
    t = t.slice(0, mRev.index);
  }
  const mLeft = t.match(/。?\s*遗留事项：([\s\S]*)$/);
  if (mLeft) {
    out.left = mLeft[1].split('；').map((x) => x.trim()).filter(Boolean);
    t = t.slice(0, mLeft.index);
  }
  out.summary = t.replace(/^本轮由模型声明完成[：:]?/, '').trim();
  return out;
}
/* 中断原因 / 完成声明：一行小字 + 可选动作（继续输出 / 重试）。
   kind 决定颜色：network / server 红，length / max_rounds / empty 黄，
   stopped / done / plan 灰；done 用结构化布局
   （标题 + 耗时/工具数 + 摘要 + 遗留 + 验收徽标 + 折叠的操作明细）。 */
function buildEndNote(reason, index, msg) {
  const kind = String((reason && reason.kind) || '');
  const note = document.createElement('div');
  const structured = kind === 'done'
    && (reason.title || reason.summary || (reason.left && reason.left.length) || reason.review);
  const legacy = (kind === 'done' && !structured) ? splitLegacyDone(reason.text) : null;
  const timing = (msg && msg.timing) || {};
  const data = structured
    ? { title: (reason.title && reason.title !== '本轮完成') ? reason.title : '任务完成', summary: reason.summary || '',
        left: Array.isArray(reason.left) ? reason.left : [], review: reason.review || null,
        details: String(reason.details || '').trim(), duration: Number(reason.duration_ms) || Number(timing.total_ms) || 0,
        tools: Number(reason.tool_calls) || (msg && Array.isArray(msg.tools) ? msg.tools.length : 0) }
    : (legacy ? { title: '任务完成', summary: legacy.summary, left: legacy.left, review: legacy.review, details: '',
                  duration: Number(timing.total_ms) || 0,
                  tools: msg && Array.isArray(msg.tools) ? msg.tools.length : 0 } : null);
  if (data) {
    note.className = 'end-note end-done';
    const head = document.createElement('div');
    head.className = 'end-head';
    const mark = document.createElement('span');
    mark.className = 'end-mark';
    mark.textContent = '✓';
    const title = document.createElement('span');
    title.className = 'end-title';
    title.textContent = data.title;
    head.appendChild(mark);
    head.appendChild(title);
    if (data.review) {
      const b = document.createElement('span');
      const ok = !!data.review.passed;
      const total = Number(data.review.total) || 0;
      const passedN = Number(data.review.ok) || 0;
      b.className = 'end-badge ' + (ok ? 'ok' : 'bad');
      b.textContent = ok
        ? (total ? '验收通过 ' + passedN + '/' + total : '验收通过')
        : (total ? '验收未通过 · ' + (total - passedN) + ' 项未过' : '验收未通过');
      head.appendChild(b);
    }
    note.appendChild(head);
    if (data.duration > 0 || data.tools > 0) {
      const meta = document.createElement('div');
      meta.className = 'end-meta';
      const bits = [];
      if (data.duration > 0 && typeof workDuration === 'function') bits.push('耗时 ' + workDuration(data.duration));
      if (data.tools > 0) bits.push(data.tools + ' 次工具调用');
      meta.textContent = bits.join(' · ');
      note.appendChild(meta);
    }
    if (data.summary) {
      const s = document.createElement('div');
      s.className = 'end-summary';
      s.textContent = data.summary;
      note.appendChild(s);
    }
    if (data.left && data.left.length) {
      const d = document.createElement('details');
      d.className = 'end-left';
      const sm = document.createElement('summary');
      sm.textContent = '遗留 ' + data.left.length + ' 项';
      d.appendChild(sm);
      const ul = document.createElement('ul');
      data.left.forEach((x) => {
        const li = document.createElement('li');
        li.textContent = String(x);
        ul.appendChild(li);
      });
      d.appendChild(ul);
      note.appendChild(d);
    }
    if (data.details) {
      // 操作日志 / 中间产物这类内部细节：默认折叠，避免挤占完成声明的主信息
      const d = document.createElement('details');
      d.className = 'end-details';
      const sm = document.createElement('summary');
      sm.textContent = '操作明细';
      d.appendChild(sm);
      const body = document.createElement('div');
      body.className = 'end-details-body';
      body.textContent = data.details;
      d.appendChild(body);
      note.appendChild(d);
    }
  } else {
    note.className = 'end-note'
      + (kind === 'network' || kind === 'server' || kind === 'billing' ? ' end-err'
         : (kind === 'stopped' || kind === 'plan' || kind === 'done') ? ' end-mute' : ' end-warn');
    const mark = document.createElement('span');
    mark.className = 'end-mark';
    mark.textContent = kind === 'plan' ? '◆' : (kind === 'done' ? '✓' : '⏹');
    const txt = document.createElement('span');
    txt.className = 'end-text';
    txt.textContent = (reason && reason.text) || '本轮中断';
    note.appendChild(mark);
    note.appendChild(txt);
  }
  const act = reason && reason.action;
  if (act === 'continue' && typeof index === 'number' && typeof continueReply === 'function') {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'end-act';
    b.textContent = '继续输出';
    b.onclick = () => continueReply(index);
    note.appendChild(b);
  } else if (act === 'resume' && typeof index === 'number' && typeof continueReply === 'function') {
    // 进程重启后留下的断点：后端会把「已完成步骤」一起回灌，避免重复写文件
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'end-act';
    b.textContent = '继续任务';
    b.onclick = () => continueReply(index, true);
    note.appendChild(b);
  } else if (act === 'retry' && typeof index === 'number' && typeof regenerateReply === 'function') {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'end-act';
    b.textContent = '重试';
    b.onclick = () => regenerateReply(index);
    note.appendChild(b);
  }
  return note;
}
// 为一条消息建 DOM 行（历史重渲染与增量展开共用）
function rowForMsg(msgs, idx) {
  const m = msgs[idx];
  if (m.role === 'user') return buildUserRow(m.content, idx, m);
  // 新消息有 blocks：按「过程在上、答案在下」回显
  const row = (m.blocks && m.blocks.length)
    ? buildAiRowFromBlocks(m, idx)
    : buildAiRow(safeRenderMarkdown(m.content), m.content, idx, m.reasoning,
                 m.sources, m.usage, m.memory, m.tools, m.plan, m.run_meta, m.done_at);
  // 答案首屏 TL;DR：优先 run_meta.tldr，其次结束原因摘要（旧消息没有就留空）
  window.gmCallHook('renderAnswerTldr', row, m.run_meta || null, m.end_reason || null);
  // 显式引用已经显示在用户气泡上，这里只保留自动检索的条目，避免重复
  const autoRefs = (m.references || []).filter((r) => r && r.auto);
  if (!Array.isArray(row._acceptanceReports) || !row._acceptanceReports.length) {
    row._acceptanceReports = reviewReportList(m.acceptance_reviews);
  }
  if (autoRefs.length) {
    row._refs = autoRefs;
    const ev = (typeof ensureRunEvidence === 'function') ? ensureRunEvidence(row) : null;
    (ev || row._wrap).appendChild(buildReferencesBlock(autoRefs));
  }
  // 旧路径（buildAiRow）拿不到 timing，统一在这里补「N 次调用累计」的口径。
  if (row._usageEl && m.usage) {
    setUsage(row._usageEl, m.usage, m.done_at, usageCalls(m), m.timing, m.end_reason && m.end_reason.kind);
  }
  if (m.end_reason) {
    try {
      if (typeof applyRunEndReason === 'function') applyRunEndReason(row, m.end_reason, idx, m);
      else row._wrap.appendChild(buildEndNote(m.end_reason, idx, m));
    } catch (e) {
      /* 提示渲染失败不能让整条消息消失 */
    }
  }
  // 文件改动卡：流式时由 tool_done 事件建在内存里，刷新 / 切会话后这里用落库的
  // tools 重建一份，否则回复末尾的「N 个文件已更改」会整个消失。
  // 只给「已完成的回合」重建：没有 done_at 的多半是进度快照（tools 是累计的），
  // 每条都建卡会把同一批文件重复几十次。
  if (m.done_at && row._wrap && typeof ideChangedHistoryAttach === 'function') {
    try {
      ideChangedHistoryAttach(row._wrap, m.tools);
    } catch (e) {
      /* 卡片失败不影响消息本身 */
    }
  }
  if (typeof placeRunEvidence === 'function') placeRunEvidence(row);
  return row;
}
/* 单条消息的渲染边界：一条坏消息不能让整个会话列表变空白 */
function fallbackRow(msgs, idx, err) {
  const m = msgs[idx] || {};
  const row = document.createElement('div');
  row.className = 'msg ' + (m.role === 'user' ? 'user' : 'ai');
  const body = document.createElement('div');
  body.className = 'content md-fallback';
  body.textContent = String(m.content == null ? '（这条消息无法渲染）' : m.content);
  row.appendChild(body);
  if (window.console && console.error) console.error('[chat] 消息渲染失败，已降级', idx, err);
  return row;
}
function rowForMsgSafe(msgs, idx) {
  try {
    return rowForMsg(msgs, idx);
  } catch (e) {
    return fallbackRow(msgs, idx, e);
  }
}
/* ---------------- 历史压缩分隔线 ---------------- */
/* 压缩标记的唯一键：一个压缩点（upto）只应有一条分隔线。
   at 来自服务器时钟，跨设备会漂移，不能当唯一键。 */
function compressMarkKey(mark) {
  const upto = Number(mark && mark.upto);
  if (Number.isFinite(upto) && upto > 0) return 'u' + upto;
  return 'a' + String((mark && mark.at) || '');
}
function compressMarkTitle(mark) {
  const bits = [];
  if (mark && mark.count) bits.push('本次压缩 ' + mark.count + ' 条较早消息');
  if (mark && mark.at) {
    try { bits.push(new Date(Number(mark.at)).toLocaleString()); } catch (e) { /* 时间格式化失败不影响提示 */ }
  }
  return bits.join(' · ');
}
function compressDividerEl(mark, opts) {
  const el = document.createElement('div');
  el.className = 'compress-divider' + (opts && opts.pending ? ' pending' : '');
  if (mark) el.dataset.key = compressMarkKey(mark);
  const label = document.createElement('span');
  label.textContent = (opts && opts.pending)
    ? '正在压缩较早的历史对话…'
    : '历史对话已被压缩';
  el.appendChild(label);
  if (mark && mark.at) el.dataset.at = String(mark.at);
  if (mark) el.title = compressMarkTitle(mark);
  return el;
}
function compressPlaceAtEnd(chat, el) {
  // 本轮助手回复还在流式渲染时，分隔线应该落在它前面（压缩发生在回复开始之前）
  const host = chat.querySelector('.stream-host');
  if (host && host.parentNode === chat) chat.insertBefore(el, host);
  else chat.appendChild(el);
}
/* 压缩线放在它真正的压缩位置：mark.index 那条消息之前。
   中途压缩完还会继续聊很多轮，分隔线必须留在原地；每次 context 同步都把它
   带回消息流底部（旧实现 compressPlaceAtEnd）就会「越聊越往下滑」。
   mark.index 超出已渲染范围（压缩点更早 / 已全被压缩）时退回底部。 */
function compressPlaceAtMark(chat, el, mark) {
  const idx = Number(mark && mark.index);
  if (Number.isFinite(idx) && idx >= 0) {
    const rows = chat.querySelectorAll('.msg[data-idx]');
    for (let i = 0; i < rows.length; i++) {
      // 只认 #chat 的直接子节点：流式行收尾后还留在 .stream-host 里，
      // 它同样带 data-idx；拿它当 insertBefore 的锚点会抛 NotFoundError
      // （The node before which the new node is to be inserted is not a child of this node）。
      if (rows[i].parentNode !== chat) continue;
      const n = Number(rows[i].dataset.idx);
      if (Number.isFinite(n) && n >= idx) {
        // 已在目标位置就不动它（避免每次同步都触发一次重排）
        if (el.parentNode !== chat || rows[i].previousElementSibling !== el) chat.insertBefore(el, rows[i]);
        return;
      }
    }
  }
  compressPlaceAtEnd(chat, el);
}
/* 从 context 同步压缩标记：全量对账（补 / 升级 / 删）。
   消息流里**只保留最近一条**压缩线：更早的压缩记录在进度条「详情」里看，
   否则编辑 / 反复压缩会让分隔线越堆越多（对齐 Trae 的「无感压缩」）。 */
function syncCompressMarks(ctx) {
  if (!ctx || !Array.isArray(ctx.compress_marks)) return;
  const chat = $('#chat');
  if (!chat) return;
  const marks = ctx.compress_marks.filter((m) => m && typeof m === 'object');
  const s = (state.sessions && Array.isArray(state.sessions.sessions)) ? curSession() : null;
  if (s) s.compress_marks = marks;
  const latest = marks.length ? marks[marks.length - 1] : null;
  const key = latest ? compressMarkKey(latest) : '';
  // 1) 删掉「已经不是最近一条」的历史分隔线（pending 留到下一步统一升级 / 清理）
  chat.querySelectorAll('.compress-divider:not(.pending)').forEach((el) => {
    if (!key || el.dataset.key !== key) {
      clearTimeout(el._timer);
      el.remove();
    }
  });
  const pending = chat.querySelector('.compress-divider.pending');
  if (!latest) {
    if (!pending) compressFlushQueue();      // 压缩失败 / 取消：别让排队消息一直等
    return;
  }
  let el = chat.querySelector('.compress-divider[data-key="' + key + '"]');
  const wasPending = !!(pending && !el);
  if (!el && pending) el = pending;          // 升级「正在压缩」为已完成
  if (wasPending) {
    // 压缩完成：清掉按会话记的 pending 标记与超时兜底
    const sid = String(state.sessions.current || '');
    if (state.compressingSids) delete state.compressingSids[sid];
    if (_compressTimers[sid]) { clearTimeout(_compressTimers[sid]); delete _compressTimers[sid]; }
  }
  if (!el) {
    el = compressDividerEl(latest);
    compressPlaceAtMark(chat, el, latest);
  } else {
    clearTimeout(el._timer);
    el.classList.remove('pending');
    el.classList.add('fresh');
    el.dataset.key = key;
    el.dataset.at = String(latest.at || '');
    el.title = compressMarkTitle(latest);
    const label = el.querySelector('span');
    if (label) label.textContent = '历史对话已被压缩';
    compressPlaceAtMark(chat, el, latest);     // 回到真正的压缩位置，不跟着流式回复跑到底部
  }
  compressFlushQueue();
}
/* 压缩完成后放行排队消息（队列本身在 stream.js） */
function compressFlushQueue() {
  if (typeof flushSendQueue !== 'function') return;
  setTimeout(flushSendQueue, 180);
}
// 每个会话的压缩超时兜底：状态按 sid 存在 state.compressingSids，
// 不能再只靠 #chat 里的 DOM 节点（切会话 / 重绘就丢）。
const _compressTimers = {};
function compressPending(sid) {
  const key = String(sid || state.sessions.current || '');
  if (!key) return null;
  if (!state.compressingSids) state.compressingSids = {};
  state.compressingSids[key] = true;
  if (_compressTimers[key]) clearTimeout(_compressTimers[key]);
  _compressTimers[key] = setTimeout(() => {
    delete _compressTimers[key];
    compressPendingClear(key);                           // 压缩失败时别留下假的「进行中」
  }, 120000);
  if (key !== String(state.sessions.current || '')) return null;
  return compressSyncPending();
}
/* 按当前会话的标记补齐 / 移除「正在压缩」分隔线。
   切会话、renderMessages 重绘、refreshStreamingUI 都会调用它。 */
function compressSyncPending() {
  const chat = $('#chat');
  if (!chat) return null;
  const key = String(state.sessions.current || '');
  const on = !!(key && state.compressingSids && state.compressingSids[key]);
  let el = chat.querySelector('.compress-divider.pending');
  if (!on) {
    if (el) { clearTimeout(el._timer); el.remove(); }
    return null;
  }
  if (el) return el;
  el = compressDividerEl(null, { pending: true });
  el.dataset.started = String(Math.floor(Date.now() / 1000));
  compressPlaceAtEnd(chat, el);
  el.scrollIntoView({ block: 'nearest' });
  return el;
}
function compressPendingClear(sid) {
  const key = String(sid || state.sessions.current || '');
  if (key && state.compressingSids) delete state.compressingSids[key];
  if (key && _compressTimers[key]) {
    clearTimeout(_compressTimers[key]);
    delete _compressTimers[key];
  }
  if (key === String(state.sessions.current || '')) {
    const chat = $('#chat');
    const el = chat && chat.querySelector('.compress-divider.pending');
    if (el) { clearTimeout(el._timer); el.remove(); }
  }
  compressFlushQueue();        // 压缩失败 / 取消：排队消息不能一直等
}
/* 该会话是否正在压缩较早历史（发送 / 修改要先排队） */
function compressIsPending() {
  const key = String(state.sessions.current || '');
  if (key && state.compressingSids && state.compressingSids[key]) return true;
  const chat = $('#chat');
  return !!(chat && chat.querySelector('.compress-divider.pending'));
}
function compressClearAll() {
  if (state.compressingSids) state.compressingSids = {};
  Object.keys(_compressTimers).forEach((k) => {
    clearTimeout(_compressTimers[k]);
    delete _compressTimers[k];
  });
  const chat = $('#chat');
  if (!chat) return;
  chat.querySelectorAll('.compress-divider').forEach((el) => {
    clearTimeout(el._timer);
    el.remove();
  });
  compressFlushQueue();
}
// 「显示后续」按钮：跳转窗口只画到 end，剩余消息按页追加，避免一次建上千行
function makeMoreDownBtn(end) {
  const s = curSession();
  const total = s ? ((s.messages || []).length) : 0;
  const rest = Math.max(0, total - end);
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'load-more-down';
  b.textContent = '↓ 显示后续 ' + Math.min(rest, RENDER_PAGE) + ' 条（还有 ' + rest + ' 条）';
  b.onclick = () => appendLaterMessages(end);
  return b;
}
/* 追加后续消息：窗口化跳转后按页向后补，不触发整窗重排；缺页先向后端补这一段 */
async function appendLaterMessages(from) {
  const chat = $('#chat');
  const s = curSession();
  if (!chat || !s) return;
  const msgs = s.messages || [];
  const total = msgs.length;
  const start = Math.max(0, Math.min(Number(from) || 0, total));
  if (start >= total) return;
  const end = Math.min(total, start + RENDER_PAGE);
  if (msgs.slice(start, end).some((m) => !m)) {
    const oldBtn = chat.querySelector('.load-more-down');
    if (oldBtn) { oldBtn.disabled = true; oldBtn.textContent = '正在加载…'; }
    chatProgress(true);
    try {
      await ensureMessageRange(s, start, end);
    } catch (e) {
      if (oldBtn) {
        oldBtn.disabled = false;
        oldBtn.textContent = '↓ 显示后续 ' + (end - start) + ' 条（还有 ' + (total - start) + ' 条）';
      }
      toast('加载后续消息失败：' + ((e && e.message) || e), 'error');
      return;
    } finally {
      chatProgress(false);
    }
  }
  const sigOf = (window.GM_RENDER && window.GM_RENDER.messageSig)
    ? window.GM_RENDER.messageSig : null;
  // 正在生成时，最后一条 assistant 由实时行承担，别再建一份
  const skipLast = (typeof isStreaming === 'function') && isStreaming()
    && total > 0 && msgs[total - 1] && msgs[total - 1].role === 'assistant';
  const frag = document.createDocumentFragment();
  for (let idx = start; idx < end; idx++) {
    if (!msgs[idx]) continue;
    if (skipLast && idx === total - 1) continue;
    if (chat._rowSigs && sigOf) chat._rowSigs[idx] = sigOf(msgs[idx]);
    frag.appendChild(rowForMsgSafe(msgs, idx));
  }
  const old = chat.querySelector('.load-more-down');
  const after = old ? old.nextSibling : null;   // 通常实时行在后面，新按钮要插在它前面
  if (old) chat.insertBefore(frag, old);
  else chat.appendChild(frag);
  if (old) old.remove();
  chat.dataset.end = String(end);
  chat._endTotal = total;
  if (end < total) {
    const btn = makeMoreDownBtn(end);
    if (after && after.parentNode === chat) chat.insertBefore(btn, after);
    else chat.appendChild(btn);
  }
  if (window.enhanceRichMedia) window.enhanceRichMedia(chat);
  if (typeof planSweepHistory === 'function') planSweepHistory(true);
  if (typeof turnDotsSync === 'function') turnDotsSync();
}
// 「展开更早」按钮：本地已有更早消息就在本地展开；否则向后端按需拉一页
function makeMoreBtn(start) {
  const more = document.createElement('button');
  more.className = 'load-more';
  const peekFrom = Math.max(0, start - RENDER_PAGE);
  const peekMsgs = (curSession() && curSession().messages) || [];
  let localReady = peekFrom < start;
  for (let i = peekFrom; i < start && localReady; i += 1) {
    if (!peekMsgs[i]) localReady = false;
  }
  more.textContent = localReady
    ? '↑ 展开更早的 ' + Math.min(RENDER_PAGE, start - peekFrom) + ' 条'
    : '↑ 加载更早的消息';
  more.onclick = async () => {
    if (more.disabled) return;
    const cur = curSession();
    if (!cur || !cur.id) return;
    const from = Math.max(0, start - RENDER_PAGE);
    if (from >= start) return;
    const msgs = cur.messages || [];
    let missing = false;
    for (let i = from; i < start; i += 1) {
      if (!msgs[i]) { missing = true; break; }
    }
    if (missing) {
      more.disabled = true;
      const oldText = more.textContent;
      more.textContent = '正在加载…';
      chatProgress(true);
      try {
        await ensureMessageRange(cur, from, start);
      } catch (e) {
        more.disabled = false;
        more.textContent = oldText;
        toastErr('加载更早消息', e);
        chatProgress(false);
        return;
      }
      chatProgress(false);
      more.disabled = false;
    }
    renderMessages(from, false);
    // 自动补载时位置原地不动、按钮消失，用户看不出发生了什么 —— 给一条短提示
    if (_autoMoreAt && Date.now() - _autoMoreAt < 3000) {
      _autoMoreAt = 0;
      chatLoadHint('已补载 ' + Math.min(RENDER_PAGE, start - from) + ' 条更早消息');
    }
  };
  return more;
}
/* 确保 [from, to) 的消息在本地：大纲跳转到很早的提问时只拉目标附近窗口，
   不再从底部一页页回补；跳转窗口之后的缺失页由「显示后续」按需再拉。 */
async function ensureMessageRange(s, from, to) {
  if (!s || !s.id) return false;
  if (!Array.isArray(s.messages)) s.messages = [];
  const total = Math.max(s.messages.length, Number(s.msg_total) || 0);
  const start = Math.max(0, Math.min(Number(from) || 0, total));
  const end = Math.max(start, Math.min(Number(to) || 0, total));
  if (start >= end) return true;
  let i = start;
  while (i < end) {
    while (i < end && s.messages[i]) i += 1;
    if (i >= end) break;
    const segStart = i;
    while (i < end && !s.messages[i]) i += 1;
    const segEnd = i;
    let cur = segStart;
    while (cur < segEnd) {
      const qEnd = Math.min(segEnd, cur + 200);
      const r = await api('/api/session/messages', { session_id: s.id, before: qEnd, limit: qEnd - cur });
      if (!r || !r.ok || !Array.isArray(r.messages)) {
        throw new Error((r && (r.error || r.message)) || '加载消息失败');
      }
      const gotFrom = Number(r.from) || 0;
      r.messages.forEach((m, j) => { s.messages[gotFrom + j] = m; });
      const covered = gotFrom + r.messages.length;
      if (covered <= cur) throw new Error('加载消息失败');
      cur = covered;
    }
  }
  const loadedFrom = Number(s.msg_loaded_start) || 0;
  if (!Number.isFinite(loadedFrom) || start < loadedFrom) s.msg_loaded_start = start;
  s.msg_total = Math.max(Number(s.msg_total) || 0, total);
  return true;
}
/* 按需拉一页更早的消息，填回全局下标后再增量插到顶部 */
async function loadOlderMessages(before, limit, silent) {
  const s = curSession();
  if (!s || !s.id) return false;
  const from = Number.isFinite(before) ? before : (Number(s.msg_loaded_start) || 0);
  if (from <= 0) return false;
  const btn = $('#chat .load-more');
  if (btn) { btn.disabled = true; btn.textContent = '正在加载…'; }
  chatProgress(true);
  try {
    const r = await api('/api/session/messages', {
      session_id: s.id, before: from, limit: limit || RENDER_PAGE,
    });
    if (!r || !r.ok || !Array.isArray(r.messages)) throw new Error((r && (r.error || r.message)) || '加载失败');
    const start = Number(r.from) || 0;
    r.messages.forEach((m, i) => { s.messages[start + i] = m; });
    s.msg_loaded_start = Math.min(Number(s.msg_loaded_start) || 0, start);
    s.msg_total = Number(r.total) || s.messages.length;
    if (!silent) renderMessages(start, false);   // 增量插到最前面，保持视觉位置
    if (_autoMoreAt && Date.now() - _autoMoreAt < 3000) {
      _autoMoreAt = 0;
      chatLoadHint('已补载 ' + r.messages.length + ' 条更早消息');
    }
    return true;
  } catch (e) {
    if (btn) { btn.disabled = false; btn.textContent = '↑ 加载更早的消息'; }
    toastErr('加载更早消息', e);
    return false;
  } finally {
    chatProgress(false);
  }
}
/* 滚到顶部自动续一页：以前要滚到最顶上点「加载更早」、再滚回来继续，反复操作。
   这里靠近顶部就代点那个按钮：本地还有更早消息 = 展开更早；需要后端 = 拉一页。
   700ms 冷却 + 按钮 disabled 双重防抖，一次滚动最多触发一页。 */
let _moreCool = 0;
let _autoMoreAt = 0;      // 最近一次「自动补载」的触发时间（给 toast 判定用）
function autoOlderTick() {
  const chat = $('#chat');
  if (!chat) return;
  const now = Date.now();
  if (now - _moreCool < 700) return;
  if (chat.scrollTop > 140) return;
  const btn = chat.querySelector('.load-more');
  if (!btn || btn.disabled) return;
  _moreCool = now;
  _autoMoreAt = now;
  if (typeof btn.onclick === 'function') btn.onclick();
}
/* 内容不满一屏（没有滚动条）时也补一页，否则永远滚不到顶部触发。 */
function maybeAutoOlder() {
  const chat = $('#chat');
  if (!chat) return;
  if (chat.scrollHeight > chat.clientHeight + 40) return;
  autoOlderTick();
}
function bindAutoOlderLoader() {
  const chat = $('#chat');
  if (!chat || chat._autoOlderBound) return;
  chat._autoOlderBound = true;
  chat.addEventListener('scroll', autoOlderTick, { passive: true });
}
bindAutoOlderLoader();
/* 答案开头的纯元描述（如「已修复并验证完成，以下是汇报。」）会抢走首屏焦点：
   渲染后把它隐藏，让答案直接以结论/正文结构开始；raw 仍保留，复制与重试不丢原句。 */
function isAnswerPreambleText(raw) {
  const t = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!t || t.length > 80) return false;
  const core = t.replace(/[，,。.；;：:！!？?\s]/g, '');
  if (!core) return false;
  if (/^(已|任务|本轮|这次|以上|复核|工作)/.test(core) && /(汇报|总结|说明|报告|执行结果|结果|结论)$/.test(core)
      && /(完成|收尾|修复|处理|结束|复核)/.test(core)) return true;
  if (/^(任务|本轮|这次)?(已)?(完成|收尾|结束|处理完成|修复完成)(了)?$/.test(core)) return true;
  if (/^(已|任务|本轮|这次).{0,12}(完成|收尾|结束)$/.test(core)) return true;
  if (/^复核结论(是|为|如下)?$/.test(core)) return true;
  return false;
}
function demoteAnswerPreamble(root) {
  if (!root || !root.children) return;
  let checked = 0;
  const kids = Array.from(root.children);
  for (const el of kids) {
    if (!el || !el.tagName) continue;
    if (el.classList && el.classList.contains('md-toc')) continue;
    const tag = String(el.tagName).toLowerCase();
    if (tag === 'details' && el.classList && el.classList.contains('md-toc')) continue;
    if (tag !== 'p' && tag !== 'div') break;
    const text = String(el.textContent || '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    checked += 1;
    if (checked > 2) break;
    if (isAnswerPreambleText(text)) {
      el.classList.add('answer-preamble');
      el.hidden = true;
      continue;
    }
    break;
  }
}
/* TL;DR：答案开头的结论摘要。内容保留原始 Markdown（公式 / 代码块 / 列表），
   使用与正文一致的 Markdown+KaTeX 渲染器；不再在前端删字符、分句或硬截断。
   优先服务端 run_meta.tldr，其次结束原因摘要，旧数据没有就返回空（可选块）。 */
function tldrItemsFor(meta, endReason) {
  const metaTldr = meta && Array.isArray(meta.tldr)
    ? meta.tldr.map((x) => String(x || '').trim()).filter(Boolean)
    : [];
  if (metaTldr.length) return metaTldr;
  // 正常完成才用结束原因兜底 TL;DR；失败 / 中断原因交给收尾区 B 区展示，
  // 不在答案开头再挂一条「摘要：网络连接中断」与结果区重复。
  if (endReason && typeof endReason === 'object' && (!endReason.kind || endReason.kind === 'done')) {
    const raw = String(endReason.summary || endReason.text || '')
      .replace(/^本轮由模型声明完成[:：]\s*/, '').trim();
    if (raw) return [raw];
  }
  return [];
}
function takePendingTldr(row, meta) {
  const wait = state._pendingTldr;
  if (!wait) return meta;
  const sid = String((state.sessions && state.sessions.current) || '');
  const idx = row && row.dataset && row.dataset.idx != null ? Number(row.dataset.idx) : NaN;
  if (!sid || !Number.isFinite(idx)) return meta;
  const key = sid + ':' + idx;
  const list = wait[key];
  if (!Array.isArray(list) || !list.length) return meta;
  delete wait[key];
  return Object.assign({}, meta && typeof meta === 'object' ? meta : {}, {
    tldr: list.slice(), tldr_source: 'ai',
  });
}
/* 后台 AI 摘要完成后由 /api/events 的 tldr 事件触发：更新内存消息并就地刷新摘要块 */
function applyTldrUpdate(sid, index, tldr) {
  const list = Array.isArray(tldr)
    ? tldr.map((x) => String(x || '').trim()).filter(Boolean) : [];
  const key = String(sid || '');
  const idx = Number(index);
  if (!key || !Number.isFinite(idx) || !list.length) return;
  const sessions = (state.sessions && state.sessions.sessions) || [];
  const s = sessions.find((x) => x && x.id === key);
  if (s && Array.isArray(s.messages) && s.messages[idx] && typeof s.messages[idx] === 'object') {
    s.messages[idx].run_meta = Object.assign({}, s.messages[idx].run_meta || {}, {
      tldr: list.slice(), tldr_source: 'ai',
    });
  }
  const cache = state.msgCache && state.msgCache[key];
  if (cache && Array.isArray(cache.messages) && cache.messages[idx] && typeof cache.messages[idx] === 'object') {
    cache.messages[idx].run_meta = Object.assign({}, cache.messages[idx].run_meta || {}, {
      tldr: list.slice(), tldr_source: 'ai',
    });
  }
  if (!state.sessions || String(state.sessions.current || '') !== key) return;
  const row = document.querySelector('#chat .msg.ai[data-idx="' + idx + '"]');
  if (row && row._content && typeof renderAnswerTldr === 'function') {
    window.gmCallHook('renderAnswerTldr', row, { tldr: list.slice(), tldr_source: 'ai' }, null);
    return;
  }
  state._pendingTldr = state._pendingTldr || {};
  state._pendingTldr[key + ':' + idx] = list.slice();
}
function renderAnswerTldr(row, meta, endReason) {
  const c = row && row._content;
  if (!c || !c.querySelector) return;
  meta = takePendingTldr(row, meta);
  const old = c.querySelector(':scope > .answer-tldr');
  if (old) old.remove();
  const items = tldrItemsFor(meta, endReason);
  if (!items.length) return;
  const box = document.createElement('section');
  box.className = 'answer-tldr';
  box.setAttribute('aria-label', '结论摘要');
  const eyebrow = document.createElement('div');
  eyebrow.className = 'answer-tldr-eyebrow';
  eyebrow.textContent = '摘要 · TL;DR';
  const body = document.createElement('div');
  body.className = 'answer-tldr-body';
  const md = items.join('\n\n');
  body.innerHTML = (typeof safeRenderMarkdown === 'function')
    ? safeRenderMarkdown(md)
    : escapeHtml(md).replace(/\n/g, '<br>');
  box.appendChild(eyebrow);
  box.appendChild(body);
  const toc = c.querySelector(':scope > .md-toc');
  if (toc && toc.nextSibling) c.insertBefore(box, toc.nextSibling);
  else if (toc) c.appendChild(box);
  else c.insertBefore(box, c.firstChild);
}
// 长回答的目录：h2/h3 ≥ 3 个（或 h1–h4 至少 2 个且正文较长）时，在正文最上方插一个可折叠目录。
// 只做「跳转」，不改 Markdown 渲染结果；历史消息与流式收尾共用。
let _tocSeq = 0;
function enhanceToc(root) {
  if (!root || root.querySelector('.md-toc')) return;
  const hs = Array.from(root.querySelectorAll('h1, h2, h3, h4'));
  if (hs.length < 2) return;
  if (hs.length < 3 && String(root.textContent || '').length < 2500) return;
  const box = document.createElement('details');
  box.className = 'md-toc';
  const sum = document.createElement('summary');
  sum.innerHTML = '<span class="md-toc-ico" aria-hidden="true">' + icon('list') + '</span><span class="md-toc-title">目录</span>'
    + '<span class="md-toc-count">' + hs.length + ' 节</span>'
    + '<span class="md-toc-caret" aria-hidden="true">' + icon('chevron') + '</span>';
  box.appendChild(sum);
  const list = document.createElement('div');
  list.className = 'md-toc-list';
  const inner = document.createElement('div');
  inner.className = 'md-toc-inner';
  hs.forEach((h) => {
    if (!h.id) h.id = 'mdh-' + (++_tocSeq);
    const a = document.createElement('a');
    const lvl = Number(String(h.tagName || '').slice(1)) || 2;
    a.className = 'md-toc-item lvl' + lvl;
    a.href = '#' + h.id;
    const dot = document.createElement('span');
    dot.className = 'md-toc-dot';
    dot.setAttribute('aria-hidden', 'true');
    const txt = document.createElement('span');
    txt.className = 'md-toc-text';
    txt.textContent = (h.textContent || '').trim();
    a.appendChild(dot);
    a.appendChild(txt);
    a.onclick = (e) => {
      e.preventDefault();
      try { h.scrollIntoView({ block: 'start', behavior: GM_SMOOTH }); } catch (err) { h.scrollIntoView(); }
      setTocOpen(box, false);
    };
    inner.appendChild(a);
  });
  list.appendChild(inner);
  box.appendChild(list);
  // 原生 details 是瞬时开合（关闭时内容直接 display:none），这里自己接管
  sum.addEventListener('click', (e) => {
    e.preventDefault();
    setTocOpen(box, !box.classList.contains('is-open'));
  });
  root.insertBefore(box, root.firstChild);
}
/* 目录展开 / 收起：
   展开时先置 open 让内容参与布局，下一帧再加 is-open，让高度从 0fr 过渡到 1fr；
   收起时先退掉 is-open，等过渡结束再真正去掉 open（否则内容会瞬间消失）。
   420ms 兜底：系统「减少动效」把过渡时长压到 0 时，transitionend 可能不触发。 */
function setTocOpen(box, open) {
  if (!box) return;
  const isOpen = box.classList.contains('is-open');
  if (open === isOpen) return;
  const list = box.querySelector('.md-toc-list');
  if (open) {
    box.open = true;
    requestAnimationFrame(() => box.classList.add('is-open'));
    return;
  }
  box.classList.remove('is-open');
  const finish = () => {
    if (list) list.removeEventListener('transitionend', onEnd);
    if (!box.classList.contains('is-open')) box.open = false;
  };
  const onEnd = (ev) => {
    if (ev && ev.target !== list) return;
    finish();
  };
  if (list) list.addEventListener('transitionend', onEnd);
  setTimeout(finish, 420);
}
function renderMessages(fromIndex, forceWindow, opts) {
  if (typeof closeRunSheets === 'function') closeRunSheets();
  const chat = $('#chat');
  const expanding = typeof fromIndex === 'number';
  const keepScroll = !!(opts && opts.keepScroll);   // 后台事件刷新：保持用户当前阅读位置
  const oldHeight = chat.scrollHeight;
  const oldTop = chat.scrollTop;
  const s = curSession();
  planSyncFromSession(s);                      // 任务面板跟着当前会话走
  if (!s || !(s.messages || []).length) {
    findState.hits = [];                       // 整块重排后，之前的高亮节点已经不存在了
    findState.idx = -1;
    chat.dataset.start = '';
    chat.dataset.end = '';
    chat._rowSigs = null;                      // 空会话没有可复用的单行签名
    chat._rowKey = '';
    chat._endTotal = 0;
    chat._msgSid = '';                         // 空会话不再沿用窗口起点
    if (window.disposeRichMedia) window.disposeRichMedia();   // 清掉旧图表 / iframe 引用
    chat.innerHTML = EMPTY_HTML;
    // 首屏不参与贴底：从别的会话切到空会话时要解除上一轮的跟随，
    // 否则首页内容长高（输入区展开 / 最近会话加载）会被 follow() 滚到底部。
    if (CHAT_FOLLOW) CHAT_FOLLOW.setPinned(false, 'empty');
    _followBottom = false;
    chat.scrollTop = 0;                        // 新会话首屏从顶部开始（手机上内容会超出视口）
    const bottomBtn = $('#btn-bottom');
    if (bottomBtn) bottomBtn.classList.add('off');
    bindChips();
    placeCtxRing();
    if (typeof turnDotsSync === 'function') turnDotsSync();
    if (typeof ideReviewTipRefresh === 'function') ideReviewTipRefresh();
    if (typeof compressSyncPending === 'function') compressSyncPending();
    if (!keepScroll && typeof replayEnter === 'function') replayEnter(chat, 'chat-fade');
    return;
  }
  const msgs = s.messages;
  const total = msgs.length;
  // 服务端只回了最近一段：loadedFrom 之前的位置是 null，需要时再向后端拉
  const loadedFrom = Number(s.msg_loaded_start) || 0;
  const marks = Array.isArray(s.compress_marks) ? s.compress_marks : [];
  const marksAt = {};
  // 只画最近一条：历史的压缩记录在「进度条 → 详情」里查，消息流不堆叠
  const latestMark = marks.length ? marks[marks.length - 1] : null;
  if (latestMark && typeof latestMark === 'object') {
    let idx = Number(latestMark.index);
    if (!Number.isFinite(idx)) idx = total;
    idx = Math.max(0, Math.min(idx, total));
    marksAt[idx] = [latestMark];
  }
  const addMarks = (frag, idx) => {
    (marksAt[idx] || []).forEach((m) => frag.appendChild(compressDividerEl(m)));
  };
  // 增量展开：已有内容仍然有效，只把新增的更早消息插到最前面，避免整块重排（长会话关键优化）
  // forceWindow=true 时跳过增量，直接把 fromIndex 当首行重排（对话记录跳转用：避免整段插入后图片
  // 异步加载把滚动位置顶跑）
  if (expanding && !forceWindow && chat.querySelector('.msg')) {
    const prevStart = Number(chat.dataset.start);
    if (Number.isFinite(prevStart) && fromIndex < prevStart && fromIndex >= loadedFrom) {
      findState.hits = [];
      findState.idx = -1;
      const frag = document.createDocumentFragment();
      for (let idx = fromIndex; idx < prevStart; idx++) {
        if (!msgs[idx]) continue;           // 跳转窗口与旧尾之间可能有空洞，缺页不画空行
        addMarks(frag, idx);
        frag.appendChild(rowForMsgSafe(msgs, idx));
      }
      // 锚点必须是 #chat 的直接子节点：`querySelector` 会命中 .stream-host 里的实时行，
      // 拿它当 insertBefore 的参照会抛 NotFoundError。
      const anchor = Array.prototype.find.call(chat.children, (n) =>
        n.classList && (n.classList.contains('msg') || n.classList.contains('compress-divider')));
      chat.insertBefore(frag, anchor || chat.firstChild);
      chat.dataset.start = String(fromIndex);
      const more = chat.querySelector('.load-more');
      if (fromIndex > 0) {
        if (more) more.replaceWith(makeMoreBtn(fromIndex));
        else chat.insertBefore(makeMoreBtn(fromIndex), chat.firstChild);
      } else if (more) {
        more.remove();
      }
      chat.scrollTop = oldTop + (chat.scrollHeight - oldHeight);   // 保持视觉位置不动
      placeCtxRing();
      if (typeof turnDotsSync === 'function') turnDotsSync();
      return;
    }
  }
  // 要展开 / 跳转的位置还没加载：先拉那一页，再整体重画
  if (expanding && fromIndex < loadedFrom) {
    loadOlderMessages(fromIndex + 1, RENDER_PAGE, true).then((ok) => { if (ok) renderMessages(fromIndex, true); });
    return;
  }
  const _sid = String(state.sessions.current || '');
  // 窗口起点：展开更早 = 指定位置；同一会话的后续重绘沿用当前起点（刷新时窗口不收缩，
  // 避免用户眼前的内容突然被抽走）；会话首次上屏只画最近 FIRST_PAGE 条。
  const _prevStart = chat.dataset.start === '' ? NaN : Number(chat.dataset.start);
  let start;
  if (expanding) {
    // 越界的 fromIndex 会渲染出空窗口（整段对话消失）；钳到最后一页兜底
    start = Math.max(loadedFrom, Math.min(fromIndex, Math.max(0, total - 1)));
  } else if (chat._msgSid === _sid && Number.isFinite(_prevStart) && chat.querySelector('.msg')) {
    start = Math.max(loadedFrom, Math.min(_prevStart, Math.max(0, total - 1)));
  } else {
    start = Math.max(loadedFrom, total - FIRST_PAGE);
  }
  // 窗口结束位置：跳转到很早的消息时先只画目标附近一页（从目标一路画到最新，
  // 在 2185 条会话里会一次建上千行 DOM）；之后的重绘沿用已经展开到的 end。
  const _prevEndRaw = chat.dataset.end;
  const _prevEnd = (_prevEndRaw === undefined || _prevEndRaw === '') ? NaN : Number(_prevEndRaw);
  const _prevTotal = Number.isFinite(Number(chat._endTotal)) ? Number(chat._endTotal) : NaN;
  const _sameSid = chat._msgSid === _sid;
  const _endOpts = {
    expanding, forceWindow: !!forceWindow, start, total, page: RENDER_PAGE,
    prevEnd: _prevEnd, prevTotal: _prevTotal, sameSid: _sameSid,
  };
  const end = (window.GM_RENDER && GM_RENDER.windowEnd)
    ? GM_RENDER.windowEnd(_endOpts)
    : (expanding && forceWindow && total - start > RENDER_PAGE * 2
      ? Math.min(total, start + RENDER_PAGE) : total);
  // 正在生成的这一条由实时数据承担：历史只画到它之前，末尾再挂 live 投影。
  // 这是「一条回答只有一条投影」的唯一判定点——切会话、刷新、重连都走这里，
  // 不再需要在每条路径上单独删除「进度快照行」。
  const _st = (typeof streamOf === 'function') ? streamOf(_sid) : null;
  const _live = (typeof liveOf === 'function') ? liveOf(_sid, true) : null;
  const _liveData = !!(_live && _live.blocks && _live.blocks.length);
  const _lastMsg = msgs[total - 1];
  // 实时行承担的是「哪一条」：有 data-idx 就精确跳过它；新行（还没有 idx）只在
  // 它确实对应本轮快照时跳过最后一条 assistant（`_progress`，或该条还没进过 DOM）。
  // 不能无条件跳过最后一条 assistant：断流时本地可能还没拿到本轮用户消息，最后一条
  // assistant 是上一轮回答，跳过会把它吞掉。
  let _skipIdx = -1;
  const _liveRow = (_st && _st.row) ? _st.row : null;
  const _lastIsNew = !!(chat._rowSigs && total > 0 && chat._rowSigs[total - 1] === undefined);
  const _liveTakesLast = !!(_lastMsg && _lastMsg.role === 'assistant' && (_lastMsg._progress || _lastIsNew));
  if (_liveRow) {
    const _ridx = (_liveRow.dataset && _liveRow.dataset.idx !== undefined && _liveRow.dataset.idx !== '')
      ? Number(_liveRow.dataset.idx) : NaN;
    _skipIdx = Number.isFinite(_ridx) ? _ridx : (_liveTakesLast ? total - 1 : -1);
  } else if (_liveData) {
    _skipIdx = _liveTakesLast ? total - 1 : -1;
  }
  // 窗口与内容都没变（例如后台事件只改了别的字段）：保留现有 DOM 与滚动位置。
  // 指纹必须带会话 id：两个会话窗口内容恰好相同时，不能因此跳过渲染（否则切过去
  // 看到的还是上一个会话的 DOM）。
  const _sig = ((window.GM_RENDER && GM_RENDER.messagesSignature)
    ? GM_RENDER.messagesSignature(msgs, start, end) : '') + '@' + _sid;
  const _sigOf = (window.GM_RENDER && window.GM_RENDER.messageSig)
    ? window.GM_RENDER.messageSig : null;
  // 定向替换的窗口指纹：会话、区间、消息总数、被实时行承担的那条、压缩点。
  // 任一项变化都说明 DOM 与数据不再一一对应，必须整窗重建。
  const _rowKey = [_sid, start, end, total, _skipIdx, latestMark ? compressMarkKey(latestMark) : ''].join('#');
  if (!expanding && !forceWindow && _sig && chat._renderSig === _sig
      && !(_liveData && !_liveRow) && chat.querySelector('.msg')) {
    return;
  }
  // 定向替换：窗口没变、只有个别消息的内容变了（后台回填 / 记忆撤销等），
  // 只重建这几条行并只增强它们，避免整窗重建把历史里的图表全部销毁重画。
  if (!expanding && !forceWindow && !_liveData && !_liveRow && !(_st && _st.host)
      && _sigOf && chat._rowSigs && chat._rowKey === _rowKey && !findState.hits.length && !_searchPanelBox) {
    const changed = [];
    let tooMany = false;
    for (let idx = start; idx < end; idx++) {
      if (!msgs[idx] || idx === _skipIdx) continue;
      if (chat._rowSigs[idx] === _sigOf(msgs[idx])) continue;
      changed.push(idx);
      if (changed.length > 4) { tooMany = true; break; }   // 变太多就不值得逐条换
    }
    // 先确认每条旧行都在、且行内没有图表实例：disposeRichMedia 是全局的，
    // 单独摘掉一条行里的图表实例会泄漏，这种情况退回整窗重建。
    const ok = !tooMany && changed.length > 0 && changed.every((idx) => {
      const old = chat.querySelector('.msg[data-idx="' + idx + '"]');
      return !!old && !old.querySelector('.rich-media[data-rich="chart"], .rich-media[data-rich="mermaid"]');
    });
    if (ok) {
      const chatTop = chat.getBoundingClientRect().top;
      const atBottom = typeof nearBottom === 'function' && nearBottom();
      let aboveDelta = 0;
      changed.forEach((idx) => {
        const old = chat.querySelector('.msg[data-idx="' + idx + '"]');
        const before = old.getBoundingClientRect();
        const above = before.bottom <= chatTop + 1;   // 变化在视野上方：保持阅读位置
        const next = rowForMsgSafe(msgs, idx);
        old.replaceWith(next);
        if (above) aboveDelta += next.getBoundingClientRect().height - before.height;
        if (window.enhanceRichMedia) window.enhanceRichMedia(next);
      });
      changed.forEach((idx) => { chat._rowSigs[idx] = _sigOf(msgs[idx]); });
      chat._renderSig = _sig;
      if (typeof planSweepHistory === 'function') planSweepHistory(true);
      if (aboveDelta) chat.scrollTop += aboveDelta;
      else if (atBottom) chat.scrollTop = chat.scrollHeight;
      requestAnimationFrame(() => {
        placeCtxRing();
        if (typeof turnDotsSync === 'function') turnDotsSync();
        if (typeof ideReviewTipRefresh === 'function') ideReviewTipRefresh();
      });
      if (typeof window.notesScheduleCaptures === 'function') window.notesScheduleCaptures();
      return;
    }
  }
  // 实时 host 先摘下来再放回：innerHTML 会连它一起清掉，重挂时内容会闪一下
  const _keepHost = (_st && _st.host) || null;
  if (_keepHost && _keepHost.parentNode) _keepHost.parentNode.removeChild(_keepHost);
  // 同会话整窗重排时复用「签名没变」的行：只重建变化的行，避免白扔整个窗口的 DOM / 事件监听。
  // 含富媒体（图表 / iframe）或临时搜索高亮的行不复用，避免实例被 dispose 或高亮残留。
  const _reuseRows = new Map();
  if (_sameSid && _sigOf && chat._rowSigs && chat._msgSid === _sid) {
    for (const row of Array.from(chat.children)) {
      if (!row.classList || !row.classList.contains('msg') || row.dataset.idx == null) continue;
      // 实时/未落库行（data-live）不是历史消息的投影：即使它带着旧下标也不能拿来顶替正式消息
      if (row.dataset.live === '1' || row.classList.contains('stream-live')) continue;
      if (row.classList.contains('editing-target')) continue;
      if (row.querySelector('.rich-media')) continue;
      if (row.querySelector('mark')) continue;
      _reuseRows.set(Number(row.dataset.idx), row);
    }
    _reuseRows.forEach((row) => row.remove());
  }
  if (window.disposeRichMedia) window.disposeRichMedia();   // 清掉旧图表实例，避免内存泄漏
  // 整块重排会把搜索结果 trace 一起换掉：侧栏继续指着旧节点只会显示过期结果
  if (_searchPanelBox) closeSearchPanel();
  chat.innerHTML = '';
  findState.hits = [];
  findState.idx = -1;
  // 先在一个 fragment 里建好，再一次性插入 —— 只触发一次布局
  const frag = document.createDocumentFragment();
  if (start > 0) frag.appendChild(makeMoreBtn(start));
  const _sigs = {};
  for (let idx = start; idx < end; idx++) {
    if (!msgs[idx] || idx === _skipIdx) continue;   // 还没加载的旧消息 / 由实时行承担的那条
    if (_sigOf) {
      const nextSig = _sigOf(msgs[idx]);
      _sigs[idx] = nextSig;
      const oldRow = _reuseRows.get(idx);
      if (oldRow && chat._rowSigs[idx] === nextSig) {
        addMarks(frag, idx);
        frag.appendChild(oldRow);
        continue;
      }
    }
    addMarks(frag, idx);
    frag.appendChild(rowForMsgSafe(msgs, idx));
  }
  addMarks(frag, end);
  if (end < total) frag.appendChild(makeMoreDownBtn(end));
  chat.appendChild(frag);
  if (_keepHost) {
    chat.appendChild(_keepHost);       // 本地流还活着：复用它的 DOM，内容不闪
  } else if (_liveData) {
    chat.appendChild(buildLiveRow(_sid, _live));   // 只有数据没有 DOM：按数据重建
  }
  chat.dataset.start = String(start);
  chat.dataset.end = String(end);
  chat._endTotal = total;             // 记下本次窗口对应的消息总数，供下次判断窗口是否已到最新
  chat._msgSid = _sid;                // 下次同一会话重绘时沿用这个窗口起点
  // 记下这次整窗渲染的指纹与每行签名：下次只有个别消息变化时可定向替换
  chat._rowKey = _rowKey;
  chat._rowSigs = _sigs;
  // 压缩点落在本次渲染窗口之前（那段还没加载 / 已被折叠）时上面不会画到：
  // 兜底补一条，位置仍按真实压缩点算，不能因为没命中就丢掉或贴到底部。
  if (end === total && latestMark && typeof latestMark === 'object' && !chat.querySelector('.compress-divider')) {
    compressPlaceAtMark(chat, compressDividerEl(latestMark), latestMark);
  }
  if (window.enhanceRichMedia) window.enhanceRichMedia(chat);
  // 历史里可能有多张计划卡：只留最新一张展开，其余收成「已续至最新输出」。
  // 必须赶在定位之前、且不播动画：折叠会明显改变内容高度，
  // 先定位再折叠会把窗口留在「按旧高度算出的位置」，看起来就是停在对话中间。
  if (typeof planSweepHistory === 'function') planSweepHistory(true);
  // 展开更早时保持视觉位置不动，否则滚到底部；空态首屏固定从顶部开始，
  // 否则新增的大图与问候会被滚出视口（短窗口尤其明显）。
  const emptyHome = !!document.getElementById('empty');
  chat.scrollTop = expanding ? oldTop + (chat.scrollHeight - oldHeight)
                             : (emptyHome ? 0 : (keepScroll ? oldTop : chat.scrollHeight));
  // 这几位都会读布局（rect / ring 定位），放到下一帧再做：
  // 先让消息上屏，避免它们和首次布局挤在同一帧里（实测切换会话时多出 100ms+）。
  requestAnimationFrame(() => {
    placeCtxRing();
    if (typeof turnDotsSync === 'function') turnDotsSync();
    if (typeof ideReviewTipRefresh === 'function') ideReviewTipRefresh();
  });
  // 窗口化（还有后续没画）时不自动向上补载：否则会从跳转目标处把窗口继续拉大
  if (end === total && typeof maybeAutoOlder === 'function') maybeAutoOlder();
  // 切会话时整块换内容，给一帧淡入，避免「闪白 → 突然满屏文字」
  if (!expanding && !keepScroll && typeof replayEnter === 'function') replayEnter(chat, 'chat-fade');
  // 重排会把「排队中」的幽灵气泡冲掉：重建一次，保证它们始终在对话末尾
  if (typeof renderQueueGhosts === 'function') renderQueueGhosts();
  // 整块重绘会清掉「正在压缩」分隔线：按当前 sid 的标记补回来
  if (typeof compressSyncPending === 'function') compressSyncPending();
  // 只有真的重排了消息 DOM 才需要重新捕获笔记锚点；放在签名跳过之后，
  // 避免后台事件反复触发时每次都排一次 300ms 后的扫描。
  if (typeof window.notesScheduleCaptures === 'function') window.notesScheduleCaptures();
  // 切会话 / 重排之后，字体与富媒体还会迟到改高度；仍贴底就补几拍对齐。
  // 空态不贴底，否则会把顶部头像 / 问候拽出视口。
  if (!expanding && !emptyHome && typeof window.settleChatBottom === 'function') {
    window.settleChatBottom([0, 160, 500, 1200, 2600]);
  }
  // 切会话 / 重排之后：把“活跃头像”交给新窗口里的最后一条 AI 消息或空态大图
  if (typeof window.gmAvatarSync === 'function') window.gmAvatarSync();
  chat._renderSig = _sig;
}
function bindChips() {
  // 新会话首屏（#empty.nh）：问候 / 分段切换 / 最近会话 / 卡片微交互
  if (typeof window.gmHomeBind === 'function') window.gmHomeBind($('#empty'));
  // 空态内容较长时，后续的贴底逻辑可能把顶部（含头像）推出视口：绑定后补一次归顶。
  const chat = $('#chat');
  if (chat && $('#empty')) {
    requestAnimationFrame(() => {
      if ($('#empty')) chat.scrollTop = 0;
    });
  }
}
/* 审批卡键盘快捷方式：焦点不在输入框、没有弹窗时，
   Y 允许 / N 拒绝 / A 本轮都允许。长会话里审批很频繁，来回点鼠标太慢。 */
document.addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
  if (isImeComposing(e)) return;
  if (e.defaultPrevented) return;
  const t = e.target;
  if (isTypingTarget(t)) return;
  // 任一弹层 / 确认框 / 命令面板打开时，审批快捷键失效，避免误批准。
  if (typeof window.gmAnyDialogOpen === 'function'
    ? window.gmAnyDialogOpen()
    : document.querySelector('#modal:not(.hidden)')) return;
  let card = null;
  card = approvalShortcutTarget();
  if (!card) return;
  const k = String(e.key || '').toLowerCase();
  const sel = k === 'y' ? '.approve-ok'
    : (k === 'n' ? '.approve-no' : (k === 'a' ? '.approve-always' : ''));
  if (!sel) return;
  const btn = card.querySelector(sel);
  if (!btn || btn.disabled) return;
  e.preventDefault();
  btn.click();
});
