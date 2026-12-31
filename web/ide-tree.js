'use strict';
/* ============================================================
   IDE TreeView 组件（P3）
   - 懒加载 / 多选 / 拖拽移动 / 剪贴板 / 右键菜单 / watcher 增量刷
   - 完整键盘语义（Home End ←→ Enter F2 Delete Shift 多选 菜单键）
   - 空态 / 读取失败重试 / Git 装饰；展开状态与工作区快照同步
   ============================================================ */

/* 工作区行：折叠 / 展开整棵文件树，状态记入工作区快照 v1 */
function ideBindWorkspace() {
  const ws = $('#ide-workspace');
  const tree = $('#ide-tree');
  if (!ws || !tree) return;
  const apply = (collapsed, animate) => {
    ws.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    if (animate && typeof foldTransition === 'function') {
      foldTransition(ws, tree, !collapsed, { cls: 'collapsed' });
    } else {
      ws.classList.toggle('collapsed', collapsed);
    }
  };
  let collapsed = false;
  try {
    collapsed = !!(window.GMIDE && GMIDE.workspace && GMIDE.workspace.get().explorer.workspaceCollapsed);
  } catch (e) { collapsed = false; }
  apply(collapsed, false);
  ws.onclick = () => {
    const collapsedNow = !foldIsOpen(ws, 'collapsed');
    const next = !collapsedNow;              // next = 目标折叠态
    apply(next, true);
    if (window.GMIDE && GMIDE.workspace) GMIDE.workspace.patch({ explorer: { workspaceCollapsed: next } });
  };
  ws.onkeydown = (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); ws.click(); }
  };
  // 拖到「工作区」这一行 = 移到沙箱根目录
  ws.addEventListener('dragover', (e) => {
    if (!ideDragHasSource(e)) return;
    e.preventDefault();
    ws.classList.add('drop-target');
  });
  ws.addEventListener('dragleave', () => ws.classList.remove('drop-target'));
  ws.addEventListener('drop', (e) => {
    e.preventDefault();
    ws.classList.remove('drop-target');
    const from = ideDropSource(e) || state.ideDrag;
    if (from) ideMoveEntry(from, '');
  });
}

function ideTreeFailHtml(msg) {
  return '<div class="ide-empty ide-tree-fail">' + escapeHtml(msg)
    + '<button type="button" class="ide-btn ide-tree-retry" data-tree-retry="1">重试</button></div>';
}
async function loadIdeTree() {
  const box = $('#ide-tree');
  if (!box) return;
  syncIdeRoot();
  const s = curSession();
  if (!s || !s.sandbox) {
    state.ideTree = null;
    state.ideTreeSid = '';
    state.ideTreeCache = new Map();
    state.ideTreeRev = 0;
    box.innerHTML = '<div class="ide-empty">尚未设置沙箱目录。<br>请先点输入框上方的「Agent」并选择目录。</div>';
    return;
  }
  const sid = state.sessions.current;
  // 换了会话：旧树先撤掉，避免在新结果回来前显示上一个会话的结构
  if (state.ideTreeSid && state.ideTreeSid !== sid) box.innerHTML = '<div class="ide-empty">正在读取目录…</div>';
  let r;
  try { r = await api('/api/sandbox/tree', { session_id: sid }); }
  catch (e) { box.innerHTML = ideTreeFailHtml('读取目录失败：' + String(e)); return; }
  if (state.sessions.current !== sid) return;     // 等待期间切了会话：结果作废
  if (!r || !r.ok) {
    box.innerHTML = ideTreeFailHtml((r && r.error) || '读取失败');
    return;
  }
  // 只取根目录的直接子项；展开某个目录时再按需请求它自己的子项
  const children = (r.tree && r.tree.children) || [];
  state.ideTreeCache = new Map();
  state.ideTreeCache.set('', children);
  state.ideTree = r.tree;
  state.ideTreeSid = sid;
  state.ideTreeRev = Number(r.rev) || 0;
  state.ideFileIndexCache = null;
  renderIdeTree(r.tree);
  ideRefreshGitMarks();                      // git 装饰与目录树并行拉取，不阻塞首屏
  // 进入 IDE / 切会话时后台预热 pyright；同一会话只发一次，失败静默（首请求再提示）。
  if (state.ideLspWarmSid !== sid && (!ideLspEnabled || ideLspEnabled())) {
    state.ideLspWarmSid = sid;
    fetch('/api/ide/lsp/status', {
      method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ session_id: sid }),
    }).catch(() => { /* 忽略 */ });
  }
}

/* ---------------- 文件树：多选 / 拖拽移动 / 外部改动监听 ---------------- */
function ideToggleSel(rel) {
  if (!state.ideSel) state.ideSel = [];
  state.ideSelAnchor = rel;
  const i = state.ideSel.indexOf(rel);
  if (i >= 0) state.ideSel.splice(i, 1);
  else state.ideSel.push(rel);
  ideSyncSel();
}
/* Shift+点击 / Shift+方向键：从锚点到目标，按可见行做范围选择（VS Code 语义）。 */
function ideSelectRange(rel) {
  const rows = ideVisibleRows();
  const paths = rows.map((r) => r.dataset.path).filter(Boolean);
  const b = paths.indexOf(rel);
  if (b < 0) return;
  let a = paths.indexOf(state.ideSelAnchor);
  if (a < 0) {
    const active = rows.find((r) => r.classList.contains('active'));
    a = active ? paths.indexOf(active.dataset.path) : b;
  }
  if (a < 0) a = b;
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  state.ideSel = paths.slice(lo, hi + 1);
  ideSyncSel();
  ideRowFocus(rows[b]);
}
function ideClearSel() {
  if (!(state.ideSel || []).length) return;
  state.ideSel = [];
  ideSyncSel();
}
function ideSyncSel() {
  const sel = state.ideSel || [];
  $$('#ide-tree .ide-row').forEach((r) => {
    r.classList.toggle('multi', sel.indexOf(r.dataset.path) >= 0);
  });
}

async function ideMoveEntry(from, toDir) {
  const name = String(from || '').split('/').pop();
  if (!from) return;
  let r = null;
  try {
    r = await api('/api/sandbox/move', {
      session_id: state.sessions.current, from: from, to: toDir || '',
    });
  } catch (e) { return toast('移动失败：' + e); }
  if (!r || !r.ok) return toast((r && r.error) || '移动失败');
  if (r.unchanged) return;
  const dest = r.path || (toDir ? (toDir + '/' + name) : name);
  ideRemapPrefix(from, dest);
  await loadIdeTree();
  renderIdeTabs();
  if (state.ideOpen === dest && state.ideMonaco) ideActivate(dest);
  toast('已移动到 ' + (toDir || '根目录'));
}

/* ---------------- 文件树：右键菜单 / 剪贴板 ----------------
   对齐 VS Code：右键任意文件或目录都能重命名 / 复制 / 剪切 / 粘贴 / 删除，
   并支持 F2 / Delete / Ctrl+C / Ctrl+X / Ctrl+V。 */
function ideParentOf(rel) {
  return rel.indexOf('/') >= 0 ? rel.slice(0, rel.lastIndexOf('/')) : '';
}
/** 右键 / 快捷键作用的对象：右键点在已多选的行上就用整个多选，否则只用这一行。 */
function ideTargetsOf(row) {
  const sel = (state.ideSel || []).slice();
  if (row && row.dataset && row.dataset.path) {
    if (sel.indexOf(row.dataset.path) >= 0) return sel;
    return [row.dataset.path];
  }
  return sel.length ? sel : (state.ideOpen ? [state.ideOpen] : []);
}
/** 粘贴目标目录：右键目录 = 它本身；右键文件 = 它的父目录；空白 = 根目录。 */
function ideCtxDirOf(row) {
  if (!row || !row.dataset || !row.dataset.path) return '';
  return row.dataset.dir === '1' ? row.dataset.path : ideParentOf(row.dataset.path);
}
function ideClipSet(mode, paths) {
  const list = (paths || []).filter(Boolean);
  if (!list.length) return;
  state.ideClip = { mode: mode, paths: list };
  toast((mode === 'cut' ? '已剪切 ' : '已复制 ') + list.length + ' 项');
  ideCtxClose();
}
async function idePaste(destDir) {
  const clip = state.ideClip;
  if (!clip || !clip.paths.length) return toast('剪贴板是空的');
  const to = destDir == null ? '' : String(destDir);
  let done = 0;
  const failed = [];
  const moves = [];
  let renamed = 0;
  for (const from of clip.paths) {
    try {
      if (clip.mode === 'cut') {
        const r = await api('/api/sandbox/move', {
          session_id: state.sessions.current, from: from, to: to,
        });
        if (!r || !r.ok) { failed.push((r && r.error) || from); continue; }
        done += 1;
        if (!r.unchanged && r.path && r.path !== from) moves.push([from, r.path]);
      } else {
        const r = await api('/api/sandbox/copy', {
          session_id: state.sessions.current, from: from, to: to,
        });
        if (!r || !r.ok) { failed.push((r && r.error) || from); continue; }
        done += 1;
        if (r.renamed) renamed += 1;
      }
    } catch (e) { failed.push(String(e)); }
  }
  if (clip.mode === 'cut') {
    moves.forEach(([a, b]) => ideRemapPrefix(a, b));
    if (done) { state.ideClip = null; ideClearSel(); }   // 剪切成功才清空，失败还能重试
  }
  await loadIdeTree();
  ideSyncSel();
  renderIdeTabs();
  if (state.ideOpen && state.ideMonaco) ideActivate(state.ideOpen);
  if (!done) return toast(failed[0] || '粘贴失败');
  toast(failed.length
    ? ('已粘贴 ' + done + ' 项，' + failed.length + ' 项失败')
    : ('已粘贴 ' + done + ' 项' + (renamed ? '（重名已自动改名）' : '')));
}
async function ideDuplicate(paths) {
  const list = (paths || []).filter(Boolean);
  if (!list.length) return;
  let done = 0;
  const failed = [];
  for (const from of list) {
    try {
      const r = await api('/api/sandbox/copy', {
        session_id: state.sessions.current, from: from, to: ideParentOf(from),
      });
      if (r && r.ok) done += 1;
      else failed.push((r && r.error) || from);
    } catch (e) { failed.push(String(e)); }
  }
  await loadIdeTree();
  if (!done) return toast(failed[0] || '创建副本失败');
  toast(failed.length
    ? ('已创建 ' + done + ' 个副本，' + failed.length + ' 项失败')
    : ('已创建 ' + done + ' 个副本'));
}
function ideCopyPath(paths) {
  const text = (paths || []).join('\n');
  if (!text) return;
  copyText(text).then((ok) => {
    if (ok) toast('已复制路径');
    else appPrompt('复制路径（手动复制下面内容）', text);
  });
}
async function ideRevealPath(rel) {
  try {
    const r = await api('/api/sandbox/reveal', { session_id: state.sessions.current, path: rel || '' });
    if (!r || !r.ok) toast((r && r.error) || '打开资源管理器失败');
  } catch (e) { toast('打开资源管理器失败：' + e); }
}
async function ideOpenPathInVsCode(rel) {
  try {
    const r = await api('/api/sandbox/open_vscode', { session_id: state.sessions.current, path: rel || '' });
    if (!r || !r.ok) toast((r && r.error) || '打开失败');
    else toast('已在 VS Code 中打开');
  } catch (e) { toast('打开失败：' + e); }
}
let ideMenuReturnEl = null;
function ideCtxClose(restoreFocus) {
  // UX-09：注销浮层句柄（避免再用 Esc 时重复关闭下层浮层）
  if (ideMenuShow._ov && !ideMenuShow._ov.isClosed()) {
    const h = ideMenuShow._ov;
    ideMenuShow._ov = null;
    h.onClose = null;
    h.close('api');
  }
  const el = document.getElementById('ide-ctxmenu');
  if (el) el.classList.add('hidden');
  if (restoreFocus !== false && ideMenuReturnEl && ideMenuReturnEl.isConnected) {
    try { ideMenuReturnEl.focus({ preventScroll: true }); } catch (e) { /* 忽略 */ }
  }
  ideMenuReturnEl = null;
}
function ideCtxOpen(x, y, row) {
  const el = document.getElementById('ide-ctxmenu');
  if (!el) return;
  // 右键未选中的行 = 只选中这一行（和 VS Code 一致）；右键已选中的行保留多选
  if (row && row.dataset.path && (state.ideSel || []).indexOf(row.dataset.path) < 0) {
    state.ideSel = [row.dataset.path];
    ideSyncSel();
  }
  ideMenuReturnEl = row || document.activeElement;
  // 键盘菜单键触发时没有鼠标坐标：贴在行下方弹出
  if ((x == null || y == null) && row && row.getBoundingClientRect) {
    const r = row.getBoundingClientRect();
    x = r.left + 12;
    y = r.bottom;
  }
  const paths = row ? ideTargetsOf(row) : [];
  const has = paths.length > 0;
  const hasClip = !!(state.ideClip && state.ideClip.paths.length);
  const dir = ideCtxDirOf(row);
  const items = [{ label: '新建文件', cmd: '新建文件', run: () => ideNew(false, dir) },
    { label: '新建文件夹', cmd: '新建文件夹', run: () => ideNew(true, dir) },
    { sep: true }, { label: '重命名', cmd: '重命名当前文件', key: 'F2', disabled: !has, run: () => ideRenameTarget(paths[0]) },
    { label: '删除', cmd: '删除当前文件', key: 'Delete', disabled: !has, danger: true, run: () => ideDeleteTargets(paths) }, { sep: true },
    { label: '复制', key: 'Ctrl+C', disabled: !has, run: () => ideClipSet('copy', paths) },
    { label: '剪切', key: 'Ctrl+X', disabled: !has, run: () => ideClipSet('cut', paths) },
    { label: '粘贴', key: 'Ctrl+V', disabled: !hasClip, run: () => idePaste(dir) },
    { label: '创建副本', disabled: !has, run: () => ideDuplicate(paths) }, { sep: true },
    { label: '复制路径', disabled: !has, run: () => ideCopyPath(paths) },
    { label: '在侧边打开', disabled: !has || paths.length !== 1 || !row || row.dataset.dir === '1', run: () => ideOpenToSide(paths[0]) },
    { label: '在资源管理器中显示', disabled: !has, run: () => ideRevealPath(paths[0]) },
    { label: '在 VS Code 中打开', disabled: !has, run: () => ideOpenPathInVsCode(paths[0]) }, { sep: true },
    { label: '刷新', cmd: '刷新目录树', run: () => loadIdeTree() }, ];
  ideMenuShow(el, x, y, items);
}
/* 通用右键菜单渲染：文件树与标签页共用同一个 #ide-ctxmenu 容器。
   item.cmd 存在时从命令注册表取 label / key / 禁用原因，点击也记入 MRU。 */
function ideMenuShow(el, x, y, items) {
  if (!ideMenuReturnEl) {
    ideMenuReturnEl = document.activeElement && document.activeElement !== document.body
      ? document.activeElement : null;
  }
  const reg = window.GMIDE && GMIDE.commands;
  const resolved = (items || []).map((it) => {
    if (it.sep || !it.cmd || !reg || typeof reg.get !== 'function') return it;
    const c = reg.get(it.cmd);
    if (!c) return it;
    const av = typeof reg.resolve === 'function' ? reg.resolve(c) : { enabled: true, reason: '' };
    const label = it.label || c.title;
    const key = it.key || (it.cmd ? '' : c.key);
    return Object.assign({}, it, {
      label: label,
      key: key,
      disabled: !!it.disabled || !av.enabled,
      reason: av.reason || '',
      cmdRun: c.run,
    });
  });
  el.innerHTML = resolved.map((it, i) => {
    if (it.sep) return '<div class="ide-ctx-sep" role="separator"></div>';
    if (it.header) return '<div class="ide-ctx-head" role="presentation">' + escapeHtml(it.header) + '</div>';
    const dis = it.disabled ? ' disabled' : '';
    const aria = it.disabled && it.reason ? ' aria-label="' + escapeHtml(it.label + '（不可用：' + it.reason + '）') + '"' : '';
    const title = it.disabled && it.reason ? ' title="' + escapeHtml(it.reason) + '"' : '';
    const role = (it.checked === true || it.checked === false) ? 'menuitemcheckbox' : 'menuitem';
    const checked = (it.checked === true || it.checked === false) ? ' aria-checked="' + (it.checked ? 'true' : 'false') + '"' : '';
    const ico = it.icon ? '<span class="ide-ctx-ico" aria-hidden="true">' + it.icon + '</span>' : '';
    const trail = it.checked
      ? '<span class="ide-ctx-check" aria-hidden="true">✓</span>'
      : (it.key ? '<span class="ide-ctx-key">' + escapeHtml(it.key) + '</span>' : '');
    return '<button type="button" role="' + role + '" tabindex="-1" class="ide-ctx-item' + dis
      + (it.danger ? ' danger' : '') + (it.checked ? ' checked' : '') + '" data-i="' + i + '"' + dis + aria + title + checked + '>'
      + ico
      + '<span class="ide-ctx-label">' + escapeHtml(it.label) + '</span>'
      + trail
      + '</button>';
  }).join('');
  el.querySelectorAll('.ide-ctx-item').forEach((b) => {
    b.onclick = () => {
      const it = resolved[Number(b.dataset.i)];
      ideCtxClose();
      if (!it || it.disabled) return;
      if (it.cmd && reg && typeof reg.noteMru === 'function') {
        try { reg.noteMru(it.cmd); } catch (e) { /* 忽略 */ }
      }
      (it.run || it.cmdRun || (() => {}))();
    };
  });
  el.classList.remove('hidden');
  // 先放左上角量尺寸，再按视口边缘翻转，避免菜单被截断
  el.style.left = '0px'; el.style.top = '0px';
  const w = el.offsetWidth || 200;
  const h = el.offsetHeight || 260;
  el.style.left = Math.max(4, Math.min(x, window.innerWidth - w - 4)) + 'px';
  el.style.top = Math.max(4, Math.min(y, window.innerHeight - h - 4)) + 'px';
  // 键盘导航：↑↓ / Home / End 移动，Enter 执行，Esc 关闭（VS Code 右键菜单的常规操作）
  const enabled = Array.from(el.querySelectorAll('.ide-ctx-item:not(.disabled)'));
  el.onkeydown = (e) => {
    if (!enabled.length) return;
    const cur = enabled.indexOf(document.activeElement);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const next = e.key === 'ArrowDown'
        ? (cur < 0 ? 0 : (cur + 1) % enabled.length)
        : (cur < 0 ? enabled.length - 1 : (cur - 1 + enabled.length) % enabled.length);
      enabled[next].focus();
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      enabled[e.key === 'Home' ? 0 : enabled.length - 1].focus();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      ideCtxClose();
    }
  };
  if (enabled[0]) enabled[0].focus();
  else el.focus();
  // UX-09：右键菜单接入统一浮层管理器（Esc 只关栈顶；不锁焦点）
  if (window.gmOverlay) {
    if (ideMenuShow._ov && !ideMenuShow._ov.isClosed()) {
      const old = ideMenuShow._ov;
      ideMenuShow._ov = null;
      old.onClose = null;
      old.close('reopen');
    }
    ideMenuShow._ov = window.gmOverlay.open({
      id: 'ide-ctxmenu', root: el, panel: el, initial: 'none',
      trap: false, inert: false, esc: true, restoreFocus: false,
      onClose: () => { ideMenuShow._ov = null; ideCtxClose(); },
    });
  }
}
function ideCtxBind() {
  const box = $('#ide-tree');
  if (!box) return;
  if (!document.getElementById('ide-ctxmenu')) {
    const el = document.createElement('div');
    el.id = 'ide-ctxmenu';
    el.className = 'ide-ctxmenu hidden';
    el.setAttribute('role', 'menu');
    el.tabIndex = -1;
    el.addEventListener('mousedown', (e) => e.stopPropagation());
    el.addEventListener('contextmenu', (e) => e.preventDefault());
    document.body.appendChild(el);
  }
  if (box.dataset.ctxBound === '1') return;
  box.dataset.ctxBound = '1';
  box.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    const row = e.target && e.target.closest ? e.target.closest('.ide-row') : null;
    ideCtxOpen(e.clientX, e.clientY, row);
  });
  // 点别处 / 滚动 / 窗口失焦都收起；Esc 见 ideTreeKeydown
  document.addEventListener('mousedown', (e) => {
    const el = document.getElementById('ide-ctxmenu');
    if (el && !el.classList.contains('hidden') && !el.contains(e.target)) ideCtxClose();
  }, true);
  box.addEventListener('scroll', ideCtxClose);
  window.addEventListener('blur', ideCtxClose);
}

/* ---------------- 文件树：拖出真实文件 ----------------
   Electron 壳里用系统级拖拽（webContents.startDrag），拖到桌面 / 资源管理器 / 其他应用
   拿到的是磁盘上的文件本体；纯浏览器受安全限制，只能给路径文本（保持原行为）。 */
/** 能不能拖出真实文件：需要 Electron 壳的 startDrag + 已设置的沙箱目录
    （树上只有相对路径，绝对路径由 ideAbsPath 拼出来）。 */
function ideCanDragOut() {
  if (!window.gmWin || typeof window.gmWin.startDrag !== 'function') return false;
  const s = (typeof curSession === 'function') ? curSession() : null;
  return !!(s && s.sandbox);
}
/* drop 事件里还原「被拖进目录的那一项」的沙箱相对路径。
   Electron 里拖拽已换成系统级真实文件：dragstart 被 preventDefault 取消，dataTransfer
   里不再有 text/plain，只剩 Files —— 用 webUtils（preload 的 pathForFile）取绝对路径，
   再按沙箱根目录换算回相对路径；落在沙箱外说明是从系统拖进来的，不处理。 */
function ideDropSource(e) {
  const dt = e && e.dataTransfer;
  if (!dt) return '';
  if (dt.files && dt.files.length && window.gmWin && typeof window.gmWin.pathForFile === 'function') {
    const abs = String(window.gmWin.pathForFile(dt.files[0]) || '');
    const s = (typeof curSession === 'function') ? curSession() : null;
    const root = String((s && s.sandbox) || '');
    if (abs && root) {
      const n = (p) => String(p).replace(/\\/g, '/').replace(/\/+$/, '');
      const a = n(abs), r = n(root);
      if (a !== r && a.indexOf(r + '/') === 0) return a.slice(r.length + 1);
      return '';
    }
  }
  try { return dt.getData('text/plain') || ''; } catch (err) { return ''; }
}
/** 拖拽源是否指向某个目录行（原生拖拽没有 text/plain，只能靠 state.ideDrag / Files）。 */
function ideDragHasSource(e) {
  if (state.ideDrag) return true;
  return !!(e && e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length);
}
/* 原生拖拽不会再有 dragend（dragstart 已被 preventDefault 取消），
   用鼠标移动 / 窗口重新聚焦 / 任意 drop 兜底清掉拖拽源：
   残留会让「从资源管理器拖文件到输入框」被误判成内部 # 引用。 */
let ideDragBound = false;
function ideDragBindGlobal() {
  if (ideDragBound) return;
  ideDragBound = true;
  const clear = () => {
    if (!state.ideDrag) return;
    state.ideDrag = '';
    $$('#ide-tree .ide-row.dragging').forEach((r) => r.classList.remove('dragging'));
  };
  window.addEventListener('mousemove', clear);
  window.addEventListener('focus', clear);
  document.addEventListener('drop', clear);
}

/* ---------------- 文件树的 Git 装饰（VS Code explorer 风格） ----------------
   文件名按 git 状态着色，行尾给 M / U / A / D / R 字母，文件夹行给一个小圆点。
   数据来自 /api/git/status（路径已经换算成「沙箱相对」，与树里的 rel 一致）。 */
const IDE_GIT_CH = { m: 'M', a: 'A', d: 'D', r: 'R', u: 'U', c: 'U' };
const IDE_GIT_TIP = {
  m: '已修改（未暂存/未提交）', a: '新增', d: '已删除', r: '重命名', u: '未跟踪', c: '冲突',
};
function ideGitMarkOf(f) {
  if (f && f.untracked) return { ch: 'U', cls: 'u' };
  const s = String((f && f.status) || 'M');
  if (s === 'A') return { ch: 'A', cls: 'a' };
  if (s === 'D') return { ch: 'D', cls: 'd' };
  if (s === 'R' || s === 'C') return { ch: s, cls: 'r' };
  if (s === 'U' || s === 'T') return { ch: 'U', cls: 'c' };
  return { ch: 'M', cls: 'm' };
}
/* 目录圆点的颜色取「子文件里最重的那一种状态」：冲突 > 删除 > 修改 > 新增 > 未跟踪 > 重命名。
   VS Code 也是用这个思路给文件夹装饰上色的。 */
const IDE_GIT_PRIORITY = ['c', 'd', 'm', 'a', 'u', 'r'];
function ideGitDirsOf(marks) {
  const dirs = {};
  Object.keys(marks || {}).forEach((p) => {
    const cls = marks[p] && marks[p].cls;
    if (!cls) return;
    const seg = String(p || '').split('/');
    for (let i = 1; i < seg.length; i++) {
      const d = seg.slice(0, i).join('/');
      const cur = dirs[d];
      if (!cur || IDE_GIT_PRIORITY.indexOf(cls) < IDE_GIT_PRIORITY.indexOf(cur)) dirs[d] = cls;
    }
  });
  return dirs;
}
/* 给单行套上装饰。新建行与增量刷新共用，先清掉旧的再按当前数据重建。 */
function ideApplyGitMark(row, rel, isDir) {
  if (!row) return;
  row.classList.remove('git-m', 'git-u', 'git-a', 'git-d', 'git-r', 'git-c');
  const old = row.querySelector('.ide-git-mark, .ide-git-dot');
  if (old) old.remove();
  if (isDir) {
    const cls = (state.ideGitDirs || {})[rel];
    if (!cls) return;
    const dot = document.createElement('span');
    dot.className = 'ide-git-dot ' + cls;
    dot.title = '目录内有改动' + (IDE_GIT_TIP[cls] ? '：' + IDE_GIT_TIP[cls] : '');
    row.appendChild(dot);
    return;
  }
  const mk = (state.ideGitMarks || {})[rel];
  if (!mk) return;
  row.classList.add('git-' + mk.cls);
  const b = document.createElement('span');
  b.className = 'ide-git-mark ' + mk.cls;
  b.textContent = mk.ch || IDE_GIT_CH[mk.cls] || 'M';
  b.title = IDE_GIT_TIP[mk.cls] || '';
  row.appendChild(b);
}
function ideApplyGitMarks() {
  $$('#ide-tree .ide-row').forEach((row) => {
    ideApplyGitMark(row, row.dataset.path || '', row.dataset.dir === '1');
  });
}
let _ideGitSeq = 0;
let _ideGitAt = 0;
/* 拉一次 git 状态。失败（非 git 仓库 / 未设置沙箱）就当没有装饰，不影响文件树。 */
async function ideRefreshGitMarks() {
  if (state.uiMode !== 'ide' || !state.sessions.current) return;
  const seq = ++_ideGitSeq;
  _ideGitAt = Date.now();
  let r;
  try { r = await api('/api/git/status', { session_id: state.sessions.current }); }
  catch (e) { return; }
  if (seq !== _ideGitSeq) return;             // 并发刷新：只认最后一次
  const marks = {};
  ((r && r.files) || []).forEach((f) => {
    const p = String((f && f.path) || '');
    if (p) marks[p] = ideGitMarkOf(f);
  });
  state.ideGitMarks = marks;
  state.ideGitDirs = ideGitDirsOf(marks);
  ideApplyGitMarks();
}
/* 窗口重新获得焦点时补拉一次（外部改了文件 / 切回窗口时状态可能已变）。
   1.5 秒内只拉一次，避免频繁切窗口打爆接口。 */
function ideWatchGitFocus() {
  if (ideWatchGitFocus.bound) return;
  ideWatchGitFocus.bound = true;
  window.addEventListener('focus', () => {
    if (state.uiMode !== 'ide') return;
    if (Date.now() - _ideGitAt < 1500) return;
    ideRefreshGitMarks();
  });
}

/* 资源树单击预览：已有未固定预览时短暂等待，给双击留出取消窗口（避免双击 B 先被单击顶掉预览 A）。 */
let ideTreePreviewTimer = 0;
/* 目录展开状态按相对路径记住：5 秒轮询重绘后恢复，避免外部产物一生成树就跳回顶部。 */
const ideExpanded = new Set();
try {
  const _ws = window.GMIDE && GMIDE.workspace ? GMIDE.workspace.get() : null;
  if (_ws && Array.isArray(_ws.explorer.expanded)) _ws.explorer.expanded.forEach((p) => ideExpanded.add(p));
} catch (e) { /* 快照不可用：从空展开态开始 */ }
function buildIdeNodes(items, prefix, depth) {
  const d = depth || 0;
  const wrap = document.createElement('div');
  wrap.setAttribute('role', d > 0 ? 'group' : 'presentation');
  (items || []).forEach((it) => {
    const rel = prefix ? (prefix + '/' + it.name) : it.name;
    const node = document.createElement('div');
    node.className = 'ide-node';
    node.setAttribute('role', 'none');
    const row = document.createElement('div');
    row.className = 'ide-row';
    row.setAttribute('role', 'treeitem');
    row.setAttribute('aria-level', String(d + 1));
    row.dataset.path = rel;
    row.dataset.dir = it.dir ? '1' : '0';
    row.tabIndex = -1;                       // 键盘导航用 roving tabindex（见 ideTreeKeydown）
    row.style.setProperty('--ide-depth', String(d));   // 缩进量交给 CSS，背景仍满宽
    if (state.ideOpen === rel) { row.classList.add('active'); row.setAttribute('aria-selected', 'true'); }
    if (state.ideChanged.has(rel)) row.classList.add('changed');
    const care = document.createElement('span');
    care.className = 'ide-caret';
    if (it.dir) {
      care.innerHTML = icon('chevron');
      row.setAttribute('aria-expanded', 'false');   // 箭头旋转由 CSS 按这个属性控制
    }
    const nm = document.createElement('span');
    nm.className = 'ide-name';
    nm.textContent = it.name;
    row.appendChild(care); row.appendChild(ideIcoEl(it.name, it.dir)); row.appendChild(nm);
    ideApplyGitMark(row, rel, !!it.dir);     // 先建行再补 git 装饰：刷新时只改这两个节点
    node.appendChild(row);
    if (it.dir) {
      row.dataset.depth = String(d);
      const kids = document.createElement('div');
      kids.className = 'ide-children';
      kids.setAttribute('role', 'group');
      const open = ideExpanded.has(rel);
      // 目录内容懒加载：展开时才向后端请求该目录的直接子项；重绘时只恢复展开过的目录
      if (open) {
        row.setAttribute('aria-expanded', 'true');
      } else {
        kids.classList.add('hidden');
        kids.dataset.built = '0';
      }
      node.appendChild(kids);
      if (open) ideEnsureDirKids(row, kids);
      // 拖拽：拖到目录行 = 移进这个目录；拖到目录行本身不展开，避免误触
      row.addEventListener('dragover', (e) => {
        if (!ideDragHasSource(e) || state.ideDrag === rel) return;
        e.preventDefault();
        row.classList.add('drop-target');
      });
      row.addEventListener('dragleave', () => row.classList.remove('drop-target'));
      row.addEventListener('drop', (e) => {
        e.preventDefault();
        row.classList.remove('drop-target');
        const from = ideDropSource(e) || state.ideDrag;
        if (from && from !== rel) ideMoveEntry(from, rel);
      });
      row.onclick = (e) => {
        if (e.shiftKey) { ideSelectRange(rel); return; }
        if (e.ctrlKey || e.metaKey) { ideToggleSel(rel); return; }
        state.ideSelAnchor = rel;
        ideClearSel();
        ideToggleDir(row, kids);
      };
    } else {
      row.onclick = (e) => {
        if (e.shiftKey) { ideSelectRange(rel); return; }
        if (e.ctrlKey || e.metaKey) { ideToggleSel(rel); return; }
        state.ideSelAnchor = rel;
        ideClearSel();
        clearTimeout(ideTreePreviewTimer); ideTreePreviewTimer = 0;
        // VS Code：单击 = 预览标签（再点别的文件会被替换）；关闭预览模式后单击 = 固定标签
        if (typeof idePreviewEnabled === 'function' && !idePreviewEnabled()) { openIdeFile(rel, { pin: true }); return; }
        // 已有未固定预览时延迟替换，保证双击 B 打开固定页签时不会先被第一次 click 吃掉预览 A
        if (state.idePreviewTab && state.idePreviewTab !== rel && !state.ideDirtyMap[state.idePreviewTab]) {
          ideTreePreviewTimer = setTimeout(() => { ideTreePreviewTimer = 0; openIdeFile(rel, { preview: true }); }, 220);
        } else {
          openIdeFile(rel, { preview: true });
        }
      };
      row.ondblclick = () => {
        clearTimeout(ideTreePreviewTimer); ideTreePreviewTimer = 0;
        openIdeFile(rel, { pin: true });
      };
    }
    // 文件与目录都能被拖走；拖动源由 state.ideDrag 记录（dataTransfer 在部分环境为空）
    row.draggable = true;
    row.addEventListener('dragstart', (e) => {
      state.ideDrag = rel;
      // Electron 壳：直接发起系统级拖拽，拖到桌面 / 资源管理器拿到的是真实文件本体。
      // startDrag 必须在 dragstart 里同步发起，且要 preventDefault：否则 Chromium 会
      // 再起一个 HTML5 拖拽，两个拖拽会话互相打架。
      if (ideCanDragOut()) {
        try { e.preventDefault(); } catch (err) { /* 忽略 */ }
        try { window.gmWin.startDrag({ file: ideAbsPath(rel) }); } catch (err) { /* 主进程记日志 */ }
        return;
      }
      try {
        e.dataTransfer.setData('text/plain', rel);
        e.dataTransfer.effectAllowed = 'move';
      } catch (err) { /* 忽略 */ }
      row.classList.add('dragging');
    });
    row.addEventListener('dragend', () => {
      state.ideDrag = '';
      row.classList.remove('dragging');
      $$('#ide-tree .ide-row.drop-target').forEach((r) => r.classList.remove('drop-target'));
    });
    wrap.appendChild(node);
  });
  return wrap;
}
/* 按目录懒加载：/api/sandbox/tree 只返回指定目录（path）的直接子项。 */
async function ideFetchDir(rel) {
  const s = curSession();
  if (!s || !s.sandbox) throw new Error('尚未设置沙箱目录');
  const sid = state.sessions.current;
  const r = await api('/api/sandbox/tree', { session_id: sid, path: rel });
  if (state.sessions.current !== sid) return null;
  if (!r || !r.ok) throw new Error((r && r.error) || '读取失败');
  const ch = (r.tree && r.tree.children) || [];
  if (state.ideTreeCache instanceof Map) state.ideTreeCache.set(rel, ch);
  if (typeof r.rev === 'number') state.ideTreeRev = r.rev;
  return ch;
}
/** 把一个目录的子节点建进 kids 容器：有缓存直接建，没有就异步加载并显示加载/失败态。 */
function ideEnsureDirKids(row, kids) {
  const rel = row.dataset.path || '';
  const d = Number(row.dataset.depth) || 0;
  const cached = state.ideTreeCache instanceof Map ? state.ideTreeCache.get(rel) : undefined;
  if (cached) {
    kids.innerHTML = '';
    kids.dataset.built = '1';
    if (cached.length) kids.appendChild(buildIdeNodes(cached, rel, d + 1));
    return Promise.resolve(true);
  }
  if (kids._loadPromise) return kids._loadPromise;
  kids.dataset.built = '0';
  kids.textContent = '';
  const loading = document.createElement('div');
  loading.className = 'ide-empty ide-dir-loading';
  loading.textContent = '正在读取目录…';
  kids.appendChild(loading);
  const p = ideFetchDir(rel).then((ch) => {
    kids._loadPromise = null;
    if (!ch || !kids.isConnected) return false;
    kids.innerHTML = '';
    kids.dataset.built = '1';
    if (ch.length) kids.appendChild(buildIdeNodes(ch, rel, d + 1));
    else {
      const empty = document.createElement('div');
      empty.className = 'ide-empty ide-dir-empty';
      empty.textContent = '空目录';
      kids.appendChild(empty);
    }
    return true;
  }, (e) => {
    kids._loadPromise = null;
    if (kids.isConnected) {
      kids.innerHTML = '<div class="ide-empty ide-tree-fail">读取失败：' + escapeHtml(String((e && e.message) || e))
        + '<button type="button" class="ide-btn ide-tree-retry" data-tree-retry-dir="' + escapeHtml(rel) + '">重试</button></div>';
    }
    return false;
  });
  kids._loadPromise = p;
  return p;
}
// 展开 / 收起一个目录（点击与键盘共用）；箭头方向由 CSS 按 aria-expanded 旋转
function ideToggleDir(row, kids) {
  if (!row || !kids) return;
  state.ideDir = row.dataset.path || '';
  const nowHidden = kids.classList.toggle('hidden');
  if (state.ideDir) {
    if (nowHidden) ideExpanded.delete(state.ideDir);
    else ideExpanded.add(state.ideDir);
  }
  row.setAttribute('aria-expanded', nowHidden ? 'false' : 'true');
  if (window.GMIDE && GMIDE.workspace) GMIDE.workspace.touch();
  // 展开时按需加载该目录的子项（未加载过或上次失败时）
  if (!nowHidden && kids.dataset.built !== '1') ideEnsureDirKids(row, kids);
}
function renderIdeTree(tree) {
  const box = $('#ide-tree');
  if (!box) return;
  box.setAttribute('role', 'tree');
  box.setAttribute('aria-label', '工作区文件树');
  box.innerHTML = '';
  const kids = (tree && tree.children) || [];
  if (!kids.length) {
    box.innerHTML = '<div class="ide-empty ide-tree-empty">（沙箱为空）<button type="button" class="ide-btn ide-tree-newfile" data-tree-newfile="1">新建文件</button></div>';
    return;
  }
  box.appendChild(buildIdeNodes(kids, ''));
  ideResetRoving();
  if (state.ideOpen) ideRevealInTree(state.ideOpen);
}
/* ---------- 服务端 watcher 推送：只刷新受影响的已加载目录 ---------- */
function ideRootKey(p) {
  return String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}
let ideTreeEvtTimer = 0;
let ideTreeEvtQueue = [];
/** /api/events 推送的 sandbox_tree 事件入口（auto.js 转发）。 */
function ideOnTreeChanged(ev) {
  if (!ev) return;
  const s = curSession();
  const root = s && s.sandbox;
  if (!root || ideRootKey(root) !== ideRootKey(ev.root)) return;
  if (state.uiMode !== 'ide') return;            // 不在 IDE 时忽略，下次进入会重新 loadIdeTree
  if (Number(ev.rev) && Number(ev.rev) <= (Number(state.ideTreeRev) || 0)) return;
  ideTreeEvtQueue.push(ev);
  if (ideTreeEvtTimer) return;
  ideTreeEvtTimer = setTimeout(() => {
    ideTreeEvtTimer = 0;
    const q = ideTreeEvtQueue.splice(0);
    if (!q.length) return;
    let maxRev = Number(state.ideTreeRev) || 0;
    const dirs = new Set();
    const changed = [];
    q.forEach((e) => {
      (e.dirs || []).forEach((d) => dirs.add(String(d)));
      (e.changed || []).forEach((c) => changed.push(String(c)));
      if (Number(e.rev) > maxRev) maxRev = Number(e.rev);
    });
    ideTreeApplyChanges(dirs, changed, maxRev);
  }, 80);
}
async function ideTreeApplyChanges(dirs, changed, rev) {
  if (state.uiMode !== 'ide' || !state.sessions.current) return;
  if (!(state.ideTreeCache instanceof Map)) return;
  const cache = state.ideTreeCache;
  const sid = state.sessions.current;
  state.ideTreeRev = rev;
  state.ideFileIndexCache = null;
  // 被改动路径自身及其子目录的缓存直接丢掉（目录被改名 / 删除时用得上）
  for (const k of [...cache.keys()]) {
    if (!k) continue;
    if (changed.some((c) => c && (k === c || k.startsWith(c + '/')))) cache.delete(k);
  }
  if (changed.some((c) => !c)) cache.clear();
  // 只有已经加载过的目录才需要重新拉取；没展开的目录等用户展开时再读
  const targets = [];
  dirs.forEach((d) => {
    if (d === '' || cache.has(d)) targets.push(d);
  });
  if (!targets.length) return;
  await Promise.all(targets.map(async (d) => {
    try { await ideFetchDir(d); } catch (e) { cache.delete(d); }
  }));
  if (state.sessions.current !== sid || state.uiMode !== 'ide') return;
  const rootKids = cache.get('');
  if (rootKids) {
    const treeData = { root: (state.ideTree && state.ideTree.root) || '', children: rootKids, truncated: false };
    state.ideTree = treeData;
    renderIdeTree(treeData);
    ideSyncTreeActive();
  } else {
    loadIdeTree();
  }
  ideRefreshGitMarks();
}
/* ---------- 文件树键盘导航（VS Code 的手感核心：手不离键盘） ----------
   可见行 = 没有被收起目录藏住的行；roving tabindex 只让其中一行进入 Tab 序。 */
function ideVisibleRows() {
  return $$('#ide-tree .ide-row').filter((el) => el.offsetParent !== null);
}
function ideResetRoving() {
  const rows = ideVisibleRows();
  rows.forEach((el) => { el.tabIndex = -1; });
  const target = rows.find((r) => r.classList.contains('active')) || rows[0];
  if (target) target.tabIndex = 0;
}
function ideRowFocus(row) {
  if (!row) return;
  ideVisibleRows().forEach((el) => { el.tabIndex = -1; });
  row.tabIndex = 0;
  row.focus();
  row.scrollIntoView({ block: 'nearest' });
}
function ideTreeKeydown(e) {
  const rows = ideVisibleRows();
  if (!rows.length) return;
  const curEl = document.activeElement && document.activeElement.closest
    ? document.activeElement.closest('.ide-row') : null;
  let i = rows.indexOf(curEl);
  if (i < 0) i = rows.findIndex((r) => r.classList.contains('active'));
  if (i < 0) i = 0;
  const row = rows[i];
  if (!row) return;
  const isDir = row.dataset.dir === '1';
  const kids = isDir ? row.parentElement.querySelector(':scope > .ide-children') : null;
  if (e.key === 'Escape') { ideCtxClose(); return; }
  // 菜单键 / Shift+F10：在当前行弹出右键菜单（键盘可达）
  if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
    e.preventDefault();
    ideCtxOpen(null, null, row);
    return;
  }
  if (e.ctrlKey || e.metaKey) {
    const k = (e.key || '').toLowerCase();
    if (k === 'c') { e.preventDefault(); ideClipSet('copy', ideTargetsOf(row)); return; }
    if (k === 'x') { e.preventDefault(); ideClipSet('cut', ideTargetsOf(row)); return; }
    if (k === 'v') { e.preventDefault(); idePaste(ideCtxDirOf(row)); return; }
    if (k === 'a') {
      e.preventDefault();
      state.ideSel = rows.map((r) => r.dataset.path).filter(Boolean);
      ideSyncSel();
      return;
    }
  }
  switch (e.key) {
    case 'ArrowDown': {
      e.preventDefault();
      const next = rows[Math.min(rows.length - 1, i + 1)];
      ideRowFocus(next);
      if (e.shiftKey && next && next.dataset.path) ideSelectRange(next.dataset.path);
      else if (next) state.ideSelAnchor = next.dataset.path;
      break;
    }
    case 'ArrowUp': {
      e.preventDefault();
      const prev = rows[Math.max(0, i - 1)];
      ideRowFocus(prev);
      if (e.shiftKey && prev && prev.dataset.path) ideSelectRange(prev.dataset.path);
      else if (prev) state.ideSelAnchor = prev.dataset.path;
      break;
    }
    case 'ArrowRight': e.preventDefault();
      if (!isDir) break;
      if (kids && kids.classList.contains('hidden')) ideToggleDir(row, kids);
      else {
        const next = rows[i + 1];
        if (next && next.dataset.path.indexOf(row.dataset.path + '/') === 0) ideRowFocus(next);
      }
      break;
    case 'ArrowLeft': e.preventDefault();
      if (isDir && kids && !kids.classList.contains('hidden')) ideToggleDir(row, kids);
      else {
        const parentKids = row.closest('.ide-children');
        const prow = parentKids && parentKids.parentElement
          ? parentKids.parentElement.querySelector(':scope > .ide-row') : null;
        if (prow) ideRowFocus(prow);
      }
      break;
    case 'Enter': e.preventDefault(); row.click(); break;
    case ' ': e.preventDefault(); row.click(); break;
    case 'F2': e.preventDefault();
      if (row.dataset.path) ideRenameTarget(row.dataset.path);
      break;
    case 'Delete': {
      e.preventDefault();
      const sel = (state.ideSel || []).slice();
      const list = sel.indexOf(row.dataset.path) >= 0 ? sel : [row.dataset.path];
      ideDeleteTargets(list);
      break;
    }
    case 'Home': e.preventDefault(); ideRowFocus(rows[0]); break;
    case 'End': e.preventDefault(); ideRowFocus(rows[rows.length - 1]); break;
    default: break;
  }
}
/* 找一行；若某个目录还在异步加载，就等加载完成后再找。 */
async function ideTreeWaitRow(box, rel) {
  const find = () => Array.from(box.querySelectorAll('.ide-row')).find((el) => el.dataset.path === rel) || null;
  let row = find();
  if (row) return row;
  for (let i = 0; i < 100; i += 1) {
    const pending = Array.from(box.querySelectorAll('.ide-children'))
      .map((el) => el._loadPromise).filter(Boolean);
    if (!pending.length) break;
    await Promise.race(pending);
    row = find();
    if (row) return row;
  }
  return find();
}
/* 在树里定位当前文件：逐级按需展开父目录并滚动到可见。
   懒加载后每一级可能要先请求子项，所以是异步的。 */
async function ideRevealInTree(rel) {
  const box = $('#ide-tree');
  if (!box || !rel) return;
  const parts = String(rel).split('/').filter(Boolean);
  for (let i = 1; i < parts.length; i += 1) {
    const dir = parts.slice(0, i).join('/');
    const drow = await ideTreeWaitRow(box, dir);
    if (!drow) break;
    const kids = drow.parentElement ? drow.parentElement.querySelector(':scope > .ide-children') : null;
    if (!kids) break;
    if (kids.classList.contains('hidden')) ideToggleDir(drow, kids);
    else if (kids.dataset.built !== '1' && !kids._loadPromise) ideEnsureDirKids(drow, kids);
    if (kids._loadPromise) await kids._loadPromise;
  }
  const row = await ideTreeWaitRow(box, rel);
  if (!row) return;
  let n = row.parentElement;
  while (n && n !== box) {
    if (n.classList && n.classList.contains('ide-children') && n.classList.contains('hidden')) {
      n.classList.remove('hidden');
      const prow = n.previousElementSibling;
      if (prow && prow.classList.contains('ide-row')) {
        prow.setAttribute('aria-expanded', 'true');
      }
    }
    n = n.parentElement;
  }
  row.scrollIntoView({ block: 'nearest' });
}

function ideSyncTreeActive() {
  $$('#ide-tree .ide-row').forEach((el) => {
    const on = el.dataset.path === state.ideOpen;
    el.classList.toggle('active', on);
    el.classList.toggle('changed', state.ideChanged.has(el.dataset.path));
    el.setAttribute('aria-selected', on ? 'true' : 'false');
  });
}

/* ---------------- TreeView 入口绑定（P3：键位 / 重试 / 菜单 / 拖拽） ---------------- */
function ideTreeBindUI() {
  ideCtxBind();
  const box = $('#ide-tree');
  if (!box) return;
  box.setAttribute('role', 'tree');
  box.setAttribute('aria-label', '工作区文件树');
  if (box.dataset.tvBound === '1') return;
  box.dataset.tvBound = '1';
  if (box.dataset.tvKey !== '1') {
    box.dataset.tvKey = '1';
    box.addEventListener('keydown', ideTreeKeydown);
  }
  box.addEventListener('click', (e) => {
    const t = e.target;
    if (!t || !t.closest) return;
    const retry = t.closest('[data-tree-retry]');
    if (retry) { e.preventDefault(); loadIdeTree(); return; }
    const dretry = t.closest('[data-tree-retry-dir]');
    if (dretry) {
      e.preventDefault();
      const rel = dretry.dataset.treeRetryDir || '';
      const row = Array.from(box.querySelectorAll('.ide-row')).find((r) => r.dataset.path === rel);
      const kids = row && row.parentElement ? row.parentElement.querySelector(':scope > .ide-children') : null;
      if (row && kids) { kids.dataset.built = '0'; ideEnsureDirKids(row, kids); }
      return;
    }
    const nf = t.closest('[data-tree-newfile]');
    if (nf) { e.preventDefault(); ideNew(false, ''); }
  });
  ideBindWorkspace();
  if (typeof ideDragBindGlobal === 'function') ideDragBindGlobal();
  if (typeof ideWatchGitFocus === 'function' && typeof state !== 'undefined' && !state.ideTreeUiBound) {
    state.ideTreeUiBound = true;
  }
}

window.GMIDE = window.GMIDE || {};
GMIDE.tree = {
  version: 'p3',
  bindUi: ideTreeBindUI,
  load: loadIdeTree,
  refresh: loadIdeTree,
  render: renderIdeTree,
  reveal: ideRevealInTree,
  onChanged: ideOnTreeChanged,
  applyChanges: ideTreeApplyChanges,
  selectRange: ideSelectRange,
  syncActive: ideSyncTreeActive,
  keydown: ideTreeKeydown,
  ctxOpen: ideCtxOpen,
  expanded: ideExpanded,
};

