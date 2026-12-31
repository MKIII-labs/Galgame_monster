'use strict';
/* ============================================================
   笔记工作区（全屏）
   ------------------------------------------------------------
   左栏：树 / 置顶 / 最近 / 搜索       中栏：编辑 · 阅读 · 源码 · 图谱 · 分栏（左右各自选）
   右栏：大纲 / 反向链接 / 批注 / 图谱预览
   存储仍是 data/notes 下的 Markdown；本文件只负责界面与交互。
   ============================================================ */
(function () {
  const VIEWS = ['edit', 'source', 'reading'];
  const VIEW_LABELS = { edit: '编辑', source: '源码', reading: '阅读' };
  document.querySelectorAll('#nt-split-left, #nt-split-right').forEach((sel) => {
    sel.innerHTML = VIEWS.map((v) => '<option value="' + v + '">' + VIEW_LABELS[v] + '</option>').join('');
  });
  function normalizeView(v) {
    if (v === 'graph') return 'graph';
    if (v === 'block') return 'edit';
    if (v === 'preview') return 'reading';
    return VIEWS.indexOf(v) >= 0 ? v : 'edit';
  }
  const savedView = normalizeView(lsGet('gm.notes.view', 'edit'));
  const WS = {
    tree: [], graph: { nodes: [], edges: [] }, current: '', view: savedView,
    lastContentView: savedView === 'graph' ? 'edit' : savedView,
    graphInited: false, undockForGraph: false,
    split: !!lsGet('gm.notes.split', false), splitLeft: normalizeView(lsGet('gm.notes.splitLeft', 'edit')),
    splitRight: normalizeView(lsGet('gm.notes.splitRight', 'reading')), tab: 'outline', blocks: [],
    annos: [], openDirs: new Set(), dirty: false, sel: new Set(), lastSel: '', rows: [], info: {},
    dragPaths: [], expandTimer: 0, sort: 'name', saveTimer: 0, previewTimer: 0, srcTimer: 0, lintTimer: 0, searchTimer: 0,
    statTimer: 0, srcSyncTimer: 0, lastSavedAt: 0, graphNet: null, positions: {}, quickIndex: 0,
    rev: 0, savePromise: null, openSeq: 0, hits: [], hitIndex: 0, focusPath: '', loadTimer: 0, menuEl: null, outlineRaf: 0,
    md: '', baseRev: '', srcStale: false, conflict: null, bannerKind: '',
    verSel: '', verContent: '', tabId: 'nt_' + Math.random().toString(36).slice(2, 9),
  };
  window.notesWS = WS;
  let editor = null;
  let noteAnnoPop = null;
  let noteAnnoTip = null;
  let noteAnnoDraft = null;
  let noteSelRegistered = false;
  let lintItems = [];
  let lintCollapsed = false;
  /* 关闭笔记面板时留存页面状态（当前笔记 / 标签页 / 各栏滚动位置）。
     只放内存：刷新页面或关闭应用自然清空，符合「只有关闭应用才重置」。 */
  let notesViewMem = null;
  let _notesViewSeq = 0;
  const PIN_KEY = 'gm.notes.pin';
  const RECENT_KEY = 'gm.notes.recent';
  const LINT_KEY = 'gm.notes_lint';
  const OPEN_KEY = 'gm.notes.openDirs';
  const SORT_KEY = 'gm.notes.sort';
  const DOCK_KEY = 'gm.notes.dock';
  const DOCKW_KEY = 'gm.notes.dockW';
  const CAP_TARGET_KEY = 'gm.notes.capTarget';
  const SYNC_KEY = 'gm.notes.sync.v1';
  const DOCK_MIN = 340;
  WS.openDirs = loadOpenDirs();
  WS.sort = lsGet(SORT_KEY, 'name') === 'mtime' ? 'mtime' : 'name';
  WS.captures = {};
  function loadOpenDirs() {
    const v = lsGet(OPEN_KEY, []);
    return new Set(Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);
  }
  const $0 = (s, r) => (r || document).querySelector(s);
  const $$0 = (s, r) => Array.prototype.slice.call((r || document).querySelectorAll(s));
  let editorEl = null;
  let sourceEl = null;
  let srcHost = null;          // #nt-src-editor：Monaco 宿主（源码模式）
  let srcMonacoLib = null;     // monaco 命名空间
  let srcEditor = null;        // 源码编辑器实例
  let srcLoading = null;       // 加载中的 Promise（避免并发重复加载）
  let srcApplying = false;     // 程序写入期间屏蔽 change 回调
  let srcSelTimer = 0;         // 源码模式划词：选区变化后的防抖
  function edNode() {
    if (!editorEl) editorEl = document.getElementById('nb-editor');
    return editorEl;
  }
  function taNode() {
    if (!sourceEl) sourceEl = document.getElementById('nt-textarea');
    return sourceEl;
  }
  function srcHostEl() {
    if (!srcHost) srcHost = document.getElementById('nt-src-editor');
    return srcHost;
  }
  function srcValue() {
    if (srcEditor) return srcEditor.getValue();
    const ta = taNode();
    return ta ? ta.value : '';
  }
  function srcSetValue(md) {
    const v = String(md == null ? '' : md);
    if (srcEditor) {
      let model = null;
      try { model = srcEditor.getModel && srcEditor.getModel(); } catch (e) { model = null; }
      if (model && model.getValue() !== v) {
        let pos = null, scrollTop = 0;
        try {
          pos = srcEditor.getPosition && srcEditor.getPosition();
          scrollTop = srcEditor.getScrollTop ? srcEditor.getScrollTop() : 0;
        } catch (e) { /* 忽略 */ }
        srcApplying = true;
        try {
          if (typeof srcEditor.executeEdits === 'function') {
            srcEditor.executeEdits('notes-sync', [{ range: model.getFullModelRange(), text: v }]);
          } else {
            srcEditor.setValue(v);
          }
        } catch (e) {
          try { srcEditor.setValue(v); } catch (e2) { /* 忽略 */ }
        } finally { srcApplying = false; }
        // 保留 Monaco 光标与滚动位置，避免分栏同步时源码面板来回跳
        try {
          if (pos && srcEditor.setPosition) {
            const line = Math.max(1, Math.min(pos.lineNumber, model.getLineCount()));
            const col = Math.max(1, Math.min(pos.column, model.getLineMaxColumn(line)));
            srcEditor.setPosition({ lineNumber: line, column: col });
          }
        } catch (e) { /* 忽略 */ }
        try { if (srcEditor.setScrollTop) srcEditor.setScrollTop(scrollTop); } catch (e) { /* 忽略 */ }
      }
    }
    const ta = taNode();
    if (ta && ta.value !== v) ta.value = v;
  }
  /* ---------------- 小工具 ---------------- */
  function lsGet(key, fallback) { const v = window.prefsGet(key, fallback); return v == null ? fallback : v; }
  function lsSet(key, val) { window.prefsSet(key, val); }
  /* 旧版浏览器本机草稿已废弃：笔记改为实时保存到本地服务器（data/notes）。
     启动时顺手清掉历史遗留的 gm.notes.draft.v1:* 键，避免旧草稿继续占空间。 */
  const LEGACY_DRAFT_PREFIX = 'gm.notes.draft.v1:';
  function cleanupLegacyDrafts() {
    try {
      const keys = [];
      for (let i = 0; i < localStorage.length; i += 1) {
        const k = localStorage.key(i);
        if (k && k.indexOf(LEGACY_DRAFT_PREFIX) === 0) keys.push(k);
      }
      keys.forEach((k) => localStorage.removeItem(k));
    } catch (e) { /* 隐私模式 */ }
  }
  function flatten(tree, out) {
    const acc = out || [];
    (tree || []).forEach((n) => {
      if (n.type === 'file') acc.push(n);
      else flatten(n.children, acc);
    });
    return acc;
  }
  function noteTitleOf(path) {
    const base = String(path || '').split('/').pop() || '';
    return base.replace(/\.md$/i, '') || '未命名笔记';
  }
  function notesNameIndex() {
    const idx = {};
    flatten(WS.tree).forEach((f) => {
      const stem = f.path.replace(/\.md$/i, '');
      idx[stem.toLowerCase()] = f.path;
      idx[stem.split('/').pop().toLowerCase()] = f.path;
    });
    return idx;
  }
  function resolveNotePath(name) {
    const idx = notesNameIndex();
    const key = String(name || '').trim().toLowerCase();
    if (!key) return null;
    return idx[key] || idx[key.split('/').pop()] || null;
  }
  function noteTitle() {
    return noteTitleOf(WS.current);
  }
  function renderPath(path) {
    const el = $0('#nt-path');
    if (!el) return;
    if (!path) { el.textContent = '未打开笔记'; el.title = ''; return; }
    const parts = String(path).split('/');
    const file = parts.pop() || '';
    el.innerHTML = parts.map((p) => '<span class="nt-crumb">' + escapeHtml(p) + '</span>' +
      '<span class="nt-crumb-sep">/</span>').join('') +
      '<b class="nt-crumb-file">' + escapeHtml(file.replace(/\.md$/i, '')) + '</b>';
    el.title = path;
  }
  function pins() { return lsGet(PIN_KEY, []); }
  function recents() { return lsGet(RECENT_KEY, []); }
  function pushRecent(path) {
    if (!path) return;
    const list = recents().filter((x) => x !== path);
    list.unshift(path);
    lsSet(RECENT_KEY, list.slice(0, 8));
  }
  function setSaveState(kind) {
    const el = $0('#nt-save');
    if (!el) return;
    const at = (WS.lastSavedAt || Date.now() / 1000) * 1000;
    const tip = '点击立即保存（Ctrl+S）';
    if (typeof gmStatusSet !== 'function') { el.textContent = kind === 'saved' ? '已保存' : (kind || '—'); return; }
    if (kind === 'saved') gmStatusSet(el, 'saved', { at: at, title: tip });
    else if (kind === 'saving') gmStatusSet(el, 'saving', { title: '正在保存…' });
    else if (kind === 'dirty') gmStatusSet(el, 'dirty', { title: tip });
    else if (kind === 'offline') gmStatusSet(el, 'error', { text: '保存失败 · 点击重试', title: '保存失败，内容尚未写入本地；点击重试保存（Ctrl+S）' });
    else if (kind === 'error') gmStatusSet(el, 'error', { text: '保存失败 · 点击重试', title: '点击重试保存（Ctrl+S）' });
    else if (kind === 'conflict') gmStatusSet(el, 'conflict', { title: tip });
    else gmStatusSet(el, 'idle');
  }
  /* 顶部提示条：保存冲突 / 其它窗口已更新，共用一条，避免堆叠。 */
  function showNoteBanner(kind, text, actions) {
    const bar = $0('#nt-banner');
    const label = $0('#nt-banner-text');
    const acts = $0('#nt-banner-acts');
    if (!bar || !label || !acts) return;
    WS.bannerKind = kind || '';
    label.textContent = text;
    acts.innerHTML = '';
    (actions || []).forEach((item) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ghost';
      btn.textContent = item.label;
      btn.onclick = () => { if (item.onClick) item.onClick(); };
      acts.appendChild(btn);
    });
    bar.classList.remove('hidden');
  }
  function hideNoteBanner(kind) {
    if (kind && WS.bannerKind !== kind) return;
    WS.bannerKind = '';
    const bar = $0('#nt-banner');
    if (bar) bar.classList.add('hidden');
  }
  function setupNotesSync() {
    if (WS.syncBound) return;
    WS.syncBound = true;
    try {
      if ('BroadcastChannel' in window) {
        notesChannel = new BroadcastChannel('gm-notes');
        notesChannel.onmessage = (e) => handleExternalSave(e.data);
      }
    } catch (e) { notesChannel = null; }
    window.addEventListener('storage', (e) => {
      if (e.key !== SYNC_KEY || !e.newValue) return;
      try { handleExternalSave(JSON.parse(e.newValue)); } catch (err) { /* 忽略 */ }
    });
  }
  let notesChannel = null;
  function broadcastSaved(path, rev) {
    if (!path) return;
    const msg = { type: 'saved', path: path, rev: rev || '', ts: Date.now(), tab: WS.tabId };
    try { if (notesChannel) notesChannel.postMessage(msg); } catch (e) { /* 忽略 */ }
    try { localStorage.setItem(SYNC_KEY, JSON.stringify(msg)); } catch (e) { /* 忽略 */ }
  }
  function handleExternalSave(msg) {
    if (!msg || msg.type !== 'saved' || !WS.current) return;
    if (msg.path !== WS.current || msg.tab === WS.tabId) return;
    if (msg.rev && msg.rev === WS.baseRev) return;
    const when = new Date(Number(msg.ts) || Date.now()).toLocaleTimeString('zh-CN', { hour12: false });
    const dirty = WS.dirty || !!WS.savePromise;
    showNoteBanner('sync', '另一个窗口在 ' + when + ' 保存了这篇笔记。' + (dirty ? '你这边还有未保存的修改。' : ''), dirty
        ? [{ label: '保留我的修改', onClick: () => hideNoteBanner('sync') },
          { label: '重新载入（丢弃修改）', onClick: () => { hideNoteBanner('sync'); reloadCurrentNote(); } }, ]
        : [{ label: '重新载入', onClick: () => { hideNoteBanner('sync'); reloadCurrentNote(); } }, ]);
  }
  function readBoxes() {
    return $$0('#nt-edit-wrap .nt-read-box');
  }
  function readBoxOf(node) {
    const el = node && (node.nodeType === 1 ? node : node.parentElement);
    return el && el.closest ? el.closest('.nt-read-box') : null;
  }
  function sourceVisible() {
    const host = srcHostEl();
    if (srcEditor && host && !host.classList.contains('hidden')) {
      const pane = host.closest('.nt-pane');
      return !!pane && !pane.classList.contains('hidden');
    }
    const ta = taNode();
    if (!ta || ta.classList.contains('hidden')) return false;
    const pane = ta.closest('.nt-pane');
    return !!pane && !pane.classList.contains('hidden');
  }
  function currentMarkdown() {
    if (sourceVisible()) return srcValue();
    return editor ? editor.getMarkdown() : srcValue();
  }
  function setMarkdownBoth(md) {
    srcSetValue(md);
    if (editor) {
      editor.setMarkdown(md);
      WS.blocks = editor.getBlocks();
    }
  }
  function syncSourceIfVisible() {
    if (!sourceVisible() || !editor) return;
    // 编辑区有未回写源码的改动（180ms 同步在途 / 源码隐藏期间累积）：先把编辑区最新内容刷进源码，
    // 绝不能拿旧源码反过来覆盖编辑区。
    if (WS.srcSyncTimer) {
      clearTimeout(WS.srcSyncTimer); WS.srcSyncTimer = 0;
      srcSetValue(editor.getMarkdown());
      WS.srcStale = false;
      return;
    }
    if (WS.srcStale) {
      srcSetValue(editor.getMarkdown());
      WS.srcStale = false;
      return;
    }
    // 源码正在输入、尚未落入块编辑器（300ms 防抖在途）：先刷源码 → 编辑区
    if (WS.srcTimer) {
      clearTimeout(WS.srcTimer); WS.srcTimer = 0;
      const md = srcValue();
      if (md !== editor.getMarkdown()) {
        editor.setMarkdown(md, { keepHistory: true });
        WS.blocks = editor.getBlocks();
      }
      return;
    }
    const md = srcValue();
    if (md !== editor.getMarkdown()) {
      editor.setMarkdown(md, { keepHistory: true });
      WS.blocks = editor.getBlocks();
    }
  }
  function paneModes() {
    if (!WS.split) return [normalizeView(WS.view)];
    let l = normalizeView(WS.splitLeft);
    let r = normalizeView(WS.splitRight);
    if (l === r && (l === 'edit' || l === 'source')) r = 'reading';
    WS.splitLeft = l;
    WS.splitRight = r;
    return [l, r];
  }
  function saveViewPrefs() {
    lsSet('gm.notes.view', WS.view);
    lsSet('gm.notes.split', !!WS.split);
    lsSet('gm.notes.splitLeft', WS.splitLeft);
    lsSet('gm.notes.splitRight', WS.splitRight);
  }
  function saveOpenDirs() { lsSet(OPEN_KEY, Array.from(WS.openDirs)); }
  function parentOf(path) {
    const p = String(path || '');
    const i = p.lastIndexOf('/');
    return i >= 0 ? p.slice(0, i) : '';
  }
  function sortNodes(nodes) {
    const arr = (nodes || []).slice();
    const byName = (a, b) => String(a.name || '').localeCompare(
      String(b.name || ''), 'zh-Hans-CN', { numeric: true, sensitivity: 'base' });
    arr.sort((a, b) => {
      const ad = a.type === 'dir';
      const bd = b.type === 'dir';
      if (ad !== bd) return ad ? -1 : 1;
      if (!ad && WS.sort === 'mtime') {
        const d = (Number(b.mtime) || 0) - (Number(a.mtime) || 0);
        if (d) return d;
      }
      return byName(a, b);
    });
    return arr;
  }
  function remapPath(p, moved) {
    if (!p) return p;
    if (moved[p] != null) return moved[p];
    const keys = Object.keys(moved);
    for (let i = 0; i < keys.length; i += 1) {
      const from = keys[i];
      if (p.indexOf(from + '/') === 0) return moved[from] + p.slice(from.length);
    }
    return p;
  }
  function remapStored(moved) {
    WS.sel = new Set(Array.from(WS.sel).map((p) => remapPath(p, moved)));
    WS.lastSel = remapPath(WS.lastSel, moved);
    WS.dragPaths = WS.dragPaths.map((p) => remapPath(p, moved));
    WS.openDirs = new Set(Array.from(WS.openDirs).map((p) => remapPath(p, moved)));
    saveOpenDirs();
    lsSet(PIN_KEY, Array.from(new Set(pins().map((p) => remapPath(p, moved)))));
    lsSet(RECENT_KEY, Array.from(new Set(recents().map((p) => remapPath(p, moved)))));
    const cur = remapPath(WS.current, moved);
    if (cur !== WS.current) {
      WS.current = cur;
      state.noteCurrent = cur;
      renderPath(cur);
    }
  }
  function plainTextOf(md) {
    return String(md || '')
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/`[^`\n]*`/g, ' ')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g, '$1').replace(/^#{1,6}\s+/gm, '')
      .replace(/^\s*[-*+]\s+(\[[ xX]\]\s*)?/gm, '').replace(/^\s*\d+[.)]\s+/gm, '')
      .replace(/[*_~>]/g, '').replace(/\s/g, '');
  }
  function selectionInsideEditor() {
    try {
      const sel = document.getSelection();
      if (!sel || !sel.rangeCount) return '';
      const node = sel.anchorNode;
      const el = node && (node.nodeType === 1 ? node : node.parentElement);
      if (!el || !el.closest) return '';
      if (el.closest('#nb-editor') || el.closest('#nt-pane-left')) return sel.toString();
    } catch (e) { /* 忽略 */ }
    return '';
  }
  function updateStats() {
    const md = WS.md || '';
    const el = $0('#nt-stat-text');
    if (!el) return;
    const chars = plainTextOf(md).length;
    const lines = md ? md.split('\n').length : 0;
    let text = chars + ' 字 · ' + lines + ' 行';
    const sel = selectionInsideEditor();
    if (sel) text += ' · 选中 ' + plainTextOf(sel).length + ' 字';
    el.textContent = text;
    const minutes = chars > 0 ? Math.max(1, Math.round(chars / 400)) : 0;
    el.title = minutes
      ? '约 ' + minutes + ' 分钟阅读 · 字数为不含空白的统计'
      : '字数为不含空白的统计';
  }
  function updateHistoryButtons() {
    const tool = $0('#nb-toolbar');
    if (!tool || !editor) return;
    const info = editor.historyInfo ? editor.historyInfo() : { undo: 0, redo: 0 };
    const undoBtn = $0('[data-nbact="undo"]', tool);
    const redoBtn = $0('[data-nbact="redo"]', tool);
    if (undoBtn) {
      const on = editor.canUndo ? editor.canUndo() : info.undo > 0;
      undoBtn.disabled = !on;
      undoBtn.title = '撤销（Ctrl+Z）' + (info.undo ? ' · 可撤销 ' + info.undo + ' 步' : '');
    }
    if (redoBtn) {
      const on = editor.canRedo ? editor.canRedo() : info.redo > 0;
      redoBtn.disabled = !on;
      redoBtn.title = '重做（Ctrl+Shift+Z）' + (info.redo ? ' · 可重做 ' + info.redo + ' 步' : '');
    }
  }
  /* ---------------- 树 / 搜索 / 最近 / 置顶 ---------------- */
  async function loadNotes() {
    const r = await api('/api/notes/tree', {});
    if (!r || !r.ok) { toast('笔记库读取失败'); return; }
    WS.tree = r.tree || [];
    WS.graph = r.graph || { nodes: [], edges: [] };
    renderTree();
  }
  function fileRow(f, extraClass, depth) {
    const active = f.path === WS.current ? ' active' : '';
    const pin = pins().indexOf(f.path) >= 0;
    const sel = WS.sel.has(f.path) ? ' sel' : '';
    const deep = depth == null ? '' : ' style="--depth:' + depth + '"';
    return '<div class="nt-row nt-file' + active + sel + (extraClass ? ' ' + extraClass : '') +
      '" data-path="' + escapeHtml(f.path) + '" data-kind="file" draggable="true"' + deep +
      ' tabindex="-1" role="treeitem" aria-selected="' + (active ? 'true' : 'false') + '">' +
      '<span class="nt-caret"></span>' + '<span class="nt-ico">' + icon('note') + '</span>' +
      '<span class="nt-name">' + escapeHtml(f.name) + '</span>' + (pin ? '<span class="nt-pin" title="已置顶">★</span>' : '') +
      '</div>';
  }
  function dirRow(n, depth) {
    const open = WS.openDirs.has(n.path);
    const count = flatten(n.children || []).length;
    const sel = WS.sel.has(n.path) ? ' sel' : '';
    return '<div class="nt-row nt-dir' + sel + '" data-path="' + escapeHtml(n.path) +
      '" data-kind="dir" draggable="true" style="--depth:' + depth + '" tabindex="-1"' +
      ' role="treeitem" aria-expanded="' + (open ? 'true' : 'false') + '">' +
      '<span class="nt-caret">' + (open ? '▾' : '▸') + '</span>' + '<span class="nt-ico">' + icon('folder') + '</span>' +
      '<span class="nt-name">' + escapeHtml(n.name) + '</span>' + '<span class="nt-num">' + count + '</span>' +
      '<button type="button" class="nt-add" title="在此文件夹新建笔记">＋</button></div>';
  }
  function renderVaultMeta() {
    const el = $0('#nt-vault-meta');
    if (!el) return;
    const n = flatten(WS.tree).length;
    el.textContent = n ? n + ' 篇' : '';
  }
  function syncRovingRow(prefer) {
    const rows = $$0('#nt-tree .nt-row[data-path]');
    if (!rows.length) return null;
    let target = rows.filter((r) => r.dataset.path === (prefer || WS.focusPath))[0];
    if (!target && WS.current) target = rows.filter((r) => r.dataset.path === WS.current)[0];
    if (!target) target = rows[0];
    rows.forEach((r) => { r.tabIndex = r === target ? 0 : -1; });
    return target;
  }
  function focusTreePath(path) {
    const row = findRow(path);
    if (!row) return;
    WS.focusPath = path;
    $$0('#nt-tree .nt-row[data-path]').forEach((r) => { r.tabIndex = r === row ? 0 : -1; });
    try { row.focus({ preventScroll: true }); } catch (e) { row.focus(); }
    try { row.scrollIntoView({ block: 'nearest' }); } catch (e) { /* 忽略 */ }
  }
  function renderTree() {
    const box = $0('#nt-tree');
    if (!box) return;
    const active = document.activeElement;
    const keep = active && active.closest && active.closest('#nt-tree .nt-row[data-path]')
      ? active.dataset.path : '';
    const files = flatten(WS.tree);
    const byPath = {};
    files.forEach((f) => { byPath[f.path] = f; });
    const pinList = pins().filter((p) => byPath[p]).map((p) => byPath[p]);
    const recentList = recents().filter((p) => byPath[p] && pins().indexOf(p) < 0).map((p) => byPath[p]).slice(0, 5);
    WS.rows = [];
    WS.info = {};
    let html = '';
    const pushRow = (path, kind, parent, inRange) => {
      if (inRange !== false) WS.rows.push({ path: path, kind: kind });
      WS.info[path] = { kind: kind, parent: parent };
    };
    if (pinList.length) {
      html += '<div class="nt-group">置顶</div>';
      pinList.forEach((f) => {
        pushRow(f.path, 'file', parentOf(f.path), false);
        html += fileRow(f, 'nt-pinned');
      });
    }
    if (recentList.length) {
      html += '<div class="nt-group">最近</div>';
      recentList.forEach((f) => {
        if (!WS.info[f.path]) pushRow(f.path, 'file', parentOf(f.path), false);
        html += fileRow(f, 'nt-recent');
      });
    }
    html += '<div class="nt-group nt-root">全部笔记</div>';
    const walk = (nodes, depth, parent) => {
      sortNodes(nodes).forEach((n) => {
        const kind = n.type === 'dir' ? 'dir' : 'file';
        WS.info[n.path] = { kind: kind, parent: parent };
        WS.rows.push({ path: n.path, kind: kind });
        if (n.type === 'dir') {
          html += dirRow(n, depth);
          if (WS.openDirs.has(n.path)) walk(n.children || [], depth + 1, n.path);
        } else {
          html += fileRow(n, '', depth);
        }
      });
    };
    walk(WS.tree, 0, '');
    if (html) {
      box.innerHTML = html;
    } else if (typeof window.gmEmptyState === 'function') {
      box.innerHTML = '';
      box.appendChild(window.gmEmptyState({
        icon: 'note', title: '还没有笔记',
        desc: '新建一篇开始，或在对话消息上点「整段记入笔记」；也可以把 Markdown 文件拖进笔记库导入。',
        actions: [
          { label: '新建笔记', primary: true, onClick: () => newNote() },
        ],
        help: { label: '笔记使用帮助', term: '笔记 大纲 双链 批注 图谱' },
      }));
    } else {
      box.innerHTML = '<div class="hint nt-blank">还没有笔记。点上方「新建笔记」开始，或在对话消息上点「整段记入笔记」。</div>';
    }
    renderVaultMeta();
    renderDockFiles();
    paintSelection();
    syncRovingRow(keep);
    if (keep) {
      const row = findRow(keep);
      if (row) {
        try { row.focus({ preventScroll: true }); } catch (e) { /* 忽略 */ }
        try { row.scrollIntoView({ block: 'nearest' }); } catch (e) { /* 忽略 */ }
      }
    }
  }
  function findRows(path) {
    return $$0('#nt-tree .nt-row[data-path]').filter((r) => r.dataset.path === path);
  }
  function findRow(path) { return findRows(path)[0] || null; }
  function paintSelection() {
    $$0('#nt-tree .nt-row[data-path]').forEach((r) => {
      r.classList.toggle('sel', WS.sel.has(r.dataset.path));
    });
  }
  function selectOnly(path) {
    WS.sel = new Set(path ? [path] : []);
    WS.lastSel = path || '';
    paintSelection();
  }
  function toggleSel(path) {
    if (!path) return;
    if (WS.sel.has(path)) WS.sel.delete(path); else WS.sel.add(path);
    WS.lastSel = path;
    paintSelection();
  }
  function selectRange(path) {
    const idx = WS.rows.findIndex((r) => r.path === path);
    if (idx < 0) return;
    let anchor = WS.rows.findIndex((r) => r.path === WS.lastSel);
    if (anchor < 0) anchor = idx;
    const a = Math.min(idx, anchor);
    const b = Math.max(idx, anchor);
    const set = new Set();
    WS.rows.slice(a, b + 1).forEach((r) => set.add(r.path));
    WS.sel = set;
    paintSelection();
  }
  function clearSelection() { WS.sel = new Set(); WS.lastSel = ''; paintSelection(); }
  function kindOfPath(path) { return (WS.info[path] || {}).kind || ''; }
  function toggleDir(path) {
    if (WS.openDirs.has(path)) WS.openDirs.delete(path); else WS.openDirs.add(path);
    saveOpenDirs();
    renderTree();
  }
  function revealDir(path) {
    let p = String(path || '');
    while (p) {
      WS.openDirs.add(p);
      p = parentOf(p);
    }
    saveOpenDirs();
  }
  /* 右键菜单：定位在鼠标附近 */
  function ensureCtx() {
    let box = $0('#nt-ctx');
    if (box) return box;
    box = document.createElement('div');
    box.id = 'nt-ctx';
    box.className = 'nt-ctx hidden';
    ($0('#notes-modal') || document.body).appendChild(box);
    return box;
  }
  function closeCtx() { const b = $0('#nt-ctx'); if (b) b.classList.add('hidden'); }
  function allDirPaths(nodes, out) {
    const acc = out || [];
    (nodes || []).forEach((n) => {
      if (n.type === 'dir') { acc.push(n.path); allDirPaths(n.children, acc); }
    });
    return acc;
  }
  function showTreeMenu(e, target) {
    const box = ensureCtx();
    const paths = (target && target.paths) ? target.paths.slice()
      : target && target.dir ? [target.dir]
        : target && target.note ? [target.note] : [];
    let items = [];
    if (paths.length > 1) {
      items = [{ k: 'move', label: '移动 ' + paths.length + ' 项到…' },
        { k: 'delete', label: '删除 ' + paths.length + ' 项', danger: true }, { k: 'clear', label: '取消选择' }, ];
    } else if (paths.length === 1) {
      const path = paths[0];
      if (kindOfPath(path) === 'dir') {
        items = [{ k: 'new-note', label: '新建笔记' }, { k: 'new-dir', label: '新建子文件夹' }, { k: 'rename', label: '重命名' },
          { k: 'move', label: '移动到…' }, { k: 'delete', label: '删除文件夹', danger: true }, ];
      } else {
        items = [{ k: 'open', label: '打开' }, { k: 'pin', label: pins().indexOf(path) >= 0 ? '取消置顶' : '置顶' },
          { k: 'rename', label: '重命名' }, { k: 'move', label: '移动到…' }, { k: 'copy-link', label: '复制双链' },
          { k: 'delete', label: '删除', danger: true }, ];
      }
    } else {
      items = [{ k: 'new-note', label: '新建笔记' }, { k: 'new-dir', label: '新建文件夹' }, { k: 'expand-all', label: '展开全部' },
        { k: 'collapse-all', label: '全部折叠' }, { k: 'sort-name', label: '按名称排序' }, { k: 'sort-mtime', label: '按修改时间排序' }, ];
    }
    box.innerHTML = items.map((it) => '<button type="button" class="nt-ctx-item' + (it.danger ? ' danger' : '') +
      '" data-k="' + it.k + '">' + escapeHtml(it.label) + '</button>').join('');
    box.style.left = Math.min(e.clientX, window.innerWidth - 210) + 'px';
    box.style.top = Math.min(e.clientY, window.innerHeight - 10 - items.length * 32) + 'px';
    box.classList.remove('hidden');
    box.querySelectorAll('.nt-ctx-item').forEach((btn) => {
      btn.onclick = async () => {
        closeCtx();
        const k = btn.dataset.k;
        const path = paths[0] || '';
        if (k === 'move') { movePaths(paths); return; }
        if (k === 'delete') { deletePaths(paths); return; }
        if (k === 'clear') { clearSelection(); return; }
        if (k === 'new-note') { newNote('', path); return; }
        if (k === 'new-dir') { newFolder(path); return; }
        if (k === 'rename') { renamePath(path); return; }
        if (k === 'open') { openNote(path); return; }
        if (k === 'copy-link') {
          const link = '[[' + noteTitleOf(path) + ']]';
          copyText(link).then((ok) => toast(ok ? '已复制 ' + link : '复制失败', ok ? undefined : 'error'));
        } else if (k === 'pin') {
          const list = pins();
          const i = list.indexOf(path);
          if (i >= 0) list.splice(i, 1); else list.unshift(path);
          lsSet(PIN_KEY, list);
          renderTree();
        } else if (k === 'expand-all') {
          allDirPaths(WS.tree).forEach((p) => WS.openDirs.add(p));
          saveOpenDirs();
          renderTree();
        } else if (k === 'collapse-all') {
          WS.openDirs.clear();
          saveOpenDirs();
          renderTree();
        } else if (k === 'sort-name' || k === 'sort-mtime') {
          WS.sort = k === 'sort-name' ? 'name' : 'mtime';
          lsSet(SORT_KEY, WS.sort);
          renderTree();
        }
      };
    });
  }
  document.addEventListener('mousedown', (e) => {
    if (!e.target.closest('#nt-ctx')) closeCtx();
  }, true);
  /* ---------------- 文件树：多选 / 拖拽 / 内联重命名 ---------------- */
  function clearDropMarks() {
    $$0('#nt-tree .nt-row.drop-on').forEach((r) => r.classList.remove('drop-on'));
    const box = $0('#nt-tree');
    if (box) box.classList.remove('drop-root');
  }
  function markDrop(target) {
    clearDropMarks();
    if (target && target.classList) target.classList.add('drop-on');
    else {
      const box = $0('#nt-tree');
      if (box) box.classList.add('drop-root');
    }
  }
  function canDropTo(target, paths) {
    const list = paths || WS.dragPaths;
    return !list.some((p) => target === p || target.indexOf(p + '/') === 0);
  }
  function wireTreeEvents() {
    const tree = $0('#nt-tree');
    if (!tree || tree._wired) return;
    tree._wired = true;
    tree.addEventListener('click', (e) => {
      if (e.target.closest('.nt-rename-input')) return;
      const add = e.target.closest('.nt-add');
      if (add) {
        e.stopPropagation();
        const row = add.closest('.nt-row');
        if (row) newNote('', row.dataset.path);
        return;
      }
      const row = e.target.closest('.nt-row[data-path]');
      if (!row) { clearSelection(); return; }
      const path = row.dataset.path;
      if (e.ctrlKey || e.metaKey) { toggleSel(path); return; }
      if (e.shiftKey) { selectRange(path); return; }
      WS.focusPath = path;
      selectOnly(path);
      if (row.dataset.kind === 'dir') toggleDir(path);
      else openNote(path);
    });
    tree.addEventListener('dblclick', (e) => {
      const name = e.target.closest('.nt-name');
      const row = name && name.closest('.nt-row[data-path]');
      if (row) { e.preventDefault(); beginRename(row.dataset.path, row); }
    });
    tree.addEventListener('contextmenu', (e) => {
      const row = e.target.closest('.nt-row[data-path]');
      e.preventDefault();
      if (!row) { clearSelection(); showTreeMenu(e, { paths: [] }); return; }
      if (!WS.sel.has(row.dataset.path)) selectOnly(row.dataset.path);
      showTreeMenu(e, { paths: Array.from(WS.sel) });
    });
    tree.addEventListener('keydown', (e) => {
      if (e.target.closest('.nt-rename-input')) return;
      const row = e.target.closest('.nt-row[data-path]');
      if (!row) return;
      const path = row.dataset.path;
      const rows = $$0('#nt-tree .nt-row[data-path]');
      const i = rows.indexOf(row);
      if (e.key === 'F2') { e.preventDefault(); beginRename(path, row); }
      else if (e.key === 'Enter') {
        e.preventDefault();
        if (row.dataset.kind === 'dir') toggleDir(path); else openNote(path);
      } else if (e.key === 'Delete') {
        e.preventDefault();
        deletePaths(WS.sel.size ? Array.from(WS.sel) : [path]);
      } else if (e.key === 'Backspace') {
        e.preventDefault();
        const parent = parentOf(path);
        if (parent && kindOfPath(parent) === 'dir') focusTreePath(parent);
        else if (i > 0) focusTreePath(rows[i - 1].dataset.path);
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const next = rows[Math.max(0, Math.min(rows.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)))];
        if (next) focusTreePath(next.dataset.path);
      } else if (e.key === 'ArrowRight') {
        if (row.dataset.kind === 'dir') {
          e.preventDefault();
          if (!WS.openDirs.has(path)) toggleDir(path);
          else {
            const child = $$0('#nt-tree .nt-row[data-path]').filter((r) => parentOf(r.dataset.path) === path)[0];
            if (child) focusTreePath(child.dataset.path);
          }
        }
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        if (row.dataset.kind === 'dir' && WS.openDirs.has(path)) toggleDir(path);
        else {
          const parent = parentOf(path);
          if (parent) focusTreePath(parent);
        }
      } else if (e.key === 'Escape') {
        clearSelection();
      }
    });
    tree.addEventListener('dragstart', (e) => {
      const row = e.target.closest('.nt-row[data-path]');
      if (!row) return;
      if (!WS.sel.has(row.dataset.path)) selectOnly(row.dataset.path);
      WS.dragPaths = Array.from(WS.sel);
      try {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', WS.dragPaths.join('\n'));
      } catch (err) { /* 忽略 */ }
      tree.classList.add('dragging');
    });
    tree.addEventListener('dragend', () => {
      WS.dragPaths = [];
      clearTimeout(WS.expandTimer);
      clearDropMarks();
      tree.classList.remove('dragging');
    });
    tree.addEventListener('dragover', (e) => {
      if (!WS.dragPaths.length) return;
      const row = e.target.closest('.nt-row[data-path]');
      let target = '';
      if (row) target = row.dataset.kind === 'dir' ? row.dataset.path : parentOf(row.dataset.path);
      if (!canDropTo(target)) { e.dataTransfer.dropEffect = 'none'; clearDropMarks(); return; }
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      markDrop(row && row.dataset.kind === 'dir' && row.dataset.path === target
        ? row : (target ? findRow(target) : null));
      if (row && row.dataset.kind === 'dir' && !WS.openDirs.has(target)) {
        clearTimeout(WS.expandTimer);
        WS.expandTimer = setTimeout(() => {
          if (WS.openDirs.has(target)) return;
          WS.openDirs.add(target);
          saveOpenDirs();
          renderTree();
        }, 650);
      }
    });
    tree.addEventListener('dragleave', (e) => {
      if (!tree.contains(e.relatedTarget)) clearDropMarks();
    });
    tree.addEventListener('drop', (e) => {
      if (!WS.dragPaths.length) return;
      const row = e.target.closest('.nt-row[data-path]');
      const target = row
        ? (row.dataset.kind === 'dir' ? row.dataset.path : parentOf(row.dataset.path))
        : '';
      const paths = WS.dragPaths.slice();
      WS.dragPaths = [];
      clearTimeout(WS.expandTimer);
      clearDropMarks();
      tree.classList.remove('dragging');
      if (!canDropTo(target, paths)) return;
      e.preventDefault();
      movePathsTo(paths, target);
    });
  }
  let pickResolve = null;
  function ensurePicker() {
    let box = $0('#nt-pick');
    if (box) return box;
    box = document.createElement('div');
    box.id = 'nt-pick';
    box.className = 'nt-pick hidden';
    box.innerHTML = '<div class="nt-pick-card">' +
      '<div class="nt-pick-head"><b></b><button type="button" class="nt-pick-x" title="关闭">✕</button></div><input id="nt-pick-q" class="field-input" placeholder="筛选文件夹…">' +
      '<div id="nt-pick-list" class="nt-pick-list"></div></div>';
    ($0('#notes-modal') || document.body).appendChild(box);
    box.addEventListener('mousedown', (e) => { if (e.target === box) closePicker(null); });
    box.querySelector('.nt-pick-x').onclick = () => closePicker(null);
    box.querySelector('#nt-pick-q').addEventListener('input', (e) => renderPickList(e.target.value));
    return box;
  }
  function folderList() {
    const out = [{ path: '', name: '根目录', depth: 0 }];
    const walk = (nodes, depth) => {
      sortNodes(nodes).forEach((n) => {
        if (n.type !== 'dir') return;
        out.push({ path: n.path, name: n.name, depth: depth });
        walk(n.children || [], depth + 1);
      });
    };
    walk(WS.tree, 0);
    return out;
  }
  function renderPickList(q) {
    const box = $0('#nt-pick-list');
    if (!box) return;
    const low = String(q || '').trim().toLowerCase();
    const items = folderList().filter((it) => !low ||
      it.name.toLowerCase().indexOf(low) >= 0 || it.path.toLowerCase().indexOf(low) >= 0);
    box.innerHTML = items.length ? items.map((it) =>
      '<button type="button" class="nt-pick-row" data-dir="' + escapeHtml(it.path) + '" style="--depth:' + it.depth + '">' +
      '<span class="nt-pick-ico">' + icon('folder') + '</span>' +
      '<span class="nt-pick-name">' + escapeHtml(it.name) + '</span>' +
      (it.path ? '<span class="nt-pick-path">' + escapeHtml(it.path) + '</span>' : '') +
      '</button>').join('') : '<div class="hint">没有匹配的文件夹</div>';
    box.querySelectorAll('.nt-pick-row').forEach((btn) => {
      btn.onclick = () => closePicker(btn.dataset.dir);
    });
  }
  function pickFolder(title) {
    const box = ensurePicker();
    box.querySelector('.nt-pick-head b').textContent = title || '选择文件夹';
    const q = box.querySelector('#nt-pick-q');
    q.value = '';
    renderPickList('');
    box.classList.remove('hidden');
    setTimeout(() => q.focus(), 20);
    return new Promise((resolve) => { pickResolve = resolve; });
  }
  function closePicker(value) {
    const box = $0('#nt-pick');
    if (box) box.classList.add('hidden');
    const r = pickResolve;
    pickResolve = null;
    if (r) r(value);
  }
  function beginRename(path, row) {
    const r = row || findRow(path);
    if (!r) return;
    const nameEl = r.querySelector('.nt-name');
    if (!nameEl || r.querySelector('.nt-rename-input')) return;
    const old = nameEl.textContent;
    const input = document.createElement('input');
    input.className = 'nt-rename-input';
    input.value = old;
    input.dataset.old = old;
    nameEl.style.display = 'none';
    nameEl.after(input);
    input.focus();
    input.select();
    let done = false;
    const cancel = () => {
      if (done) return;
      done = true;
      input.remove();
      nameEl.style.display = '';
    };
    const commit = async () => {
      if (done) return;
      const val = input.value.trim();
      if (!val || val === old) { cancel(); return; }
      done = true;
      input.remove();
      nameEl.style.display = '';
      await applyRename(path, val);
    };
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') { e.preventDefault(); commit(); }
      else if (e.key === 'Escape') { e.preventDefault(); cancel(); }
    });
    input.addEventListener('blur', () => { if (!done) commit(); });
  }
  async function applyRename(path, name) {
    if (path === WS.current) await flushSave();
    const r = await api('/api/notes/rename', { path: path, name: name });
    if (!r || !r.ok) {
      toast('重命名失败：' + ((r && r.error) || ''));
      renderTree();
      return;
    }
    WS.tree = r.tree;
    WS.graph = r.graph;
    remapStored({ [path]: r.path });
    renderTree();
    refreshMainGraphIfActive();
    toast('已重命名');
  }
  function movePaths(paths) {
    const list = (paths || []).filter(Boolean);
    if (!list.length) return;
    const title = list.length > 1
      ? '移动 ' + list.length + ' 项到…'
      : '移动「' + noteTitleOf(list[0]) + '」到…';
    pickFolder(title).then((to) => {
      if (to == null) return;
      movePathsTo(list, to);
    });
  }
  async function movePathsTo(paths, to) {
    const list = (paths || []).filter(Boolean);
    if (!list.length) return;
    const r = await api('/api/notes/move', { paths: list, to: to || '' });
    if (!r || !r.ok) { toast('移动失败：' + ((r && r.error) || '')); return; }
    const moved = {};
    (r.moved || []).forEach((m) => { moved[m.from] = m.to; });
    if (r.tree) WS.tree = r.tree;
    if (r.graph) WS.graph = r.graph;
    const failed = (r.errors || []).length;
    if (failed) {
      toast((r.moved || []).length + ' 项已移动，' + failed + ' 项失败：' + ((r.errors[0] || {}).error || ''), 'error');
    } else {
      toast('已移动 ' + (r.moved || []).length + ' 项');
    }
    if (Object.keys(moved).length) {
      remapStored(moved);
      revealDir(to || '');
    }
    if (r.tree) renderTree();
    clearSelection();
    refreshMainGraphIfActive();
  }
  async function deletePaths(paths) {
    let list = (paths || []).filter(Boolean);
    if (!list.length) return;
    list = list.filter((p) => !list.some((q) => q !== p && p.indexOf(q + '/') === 0));
    const isCurrent = !!WS.current && list.some((p) => p === WS.current || WS.current.indexOf(p + '/') === 0);
    const msg = list.length > 1
      ? '删除选中的 ' + list.length + ' 项？文件夹及其中笔记不可恢复'
      : (kindOfPath(list[0]) === 'dir'
        ? '删除文件夹「' + list[0] + '」及里面全部笔记？不可撤销'
        : '删除笔记「' + noteTitleOf(list[0]) + '」？该操作不可撤销');
    const ok = await appConfirm(msg, { danger: true, okText: '删除' });
    if (!ok) return;
    if (isCurrent) { clearTimeout(WS.saveTimer); WS.dirty = false; }
    let tree = WS.tree;
    let graph = WS.graph;
    let done = 0;
    let lastErr = '';
    for (const p of list) {
      const url = kindOfPath(p) === 'dir' ? '/api/notes/folder/delete' : '/api/notes/delete';
      const r = await api(url, { path: p });
      if (r && r.ok) {
        done += 1;
        if (r.tree) tree = r.tree;
        if (r.graph) graph = r.graph;
      } else {
        lastErr = (r && r.error) || '';
      }
    }
    WS.tree = tree;
    WS.graph = graph;
    WS.sel = new Set(Array.from(WS.sel).filter((p) => !list.some((q) => p === q || p.indexOf(q + '/') === 0)));
    renderTree();
    if (isCurrent) showNoNote();
    if (window.NoteGraph) window.NoteGraph.setCurrent(WS.current || '');
    refreshMainGraphIfActive();
    toast(done ? ('已删除 ' + done + ' 项' + (list.length > done ? '，' + (list.length - done) + ' 项失败' : ''))
      : ('删除失败：' + lastErr));
  }
  function paintHitActive() {
    const box = $0('#nt-hits');
    if (!box) return;
    const rows = $$0('.hit', box);
    rows.forEach((el, i) => el.classList.toggle('on', i === WS.hitIndex));
    const cur = rows[WS.hitIndex];
    if (cur) { try { cur.scrollIntoView({ block: 'nearest' }); } catch (e) { /* 忽略 */ } }
  }
  async function searchNotes(q) {
    const box = $0('#nt-hits');
    if (!box) return;
    if (!q) { WS.hits = []; box.classList.add('hidden'); box.innerHTML = ''; return; }
    const r = await api('/api/notes/search', { q: q });
    const hits = (r && r.hits) || [];
    WS.hits = hits;
    WS.hitIndex = 0;
    box.classList.remove('hidden');
    box.innerHTML = hits.length
      ? hits.map((h) => '<div class="hit" data-note="' + escapeHtml(h.path) + '">' + '<b>' + escapeHtml(h.name) + '</b>' +
          (h.snippet ? '<span>' + escapeHtml(h.snippet) + '</span>' : '') + '</div>').join('')
      : '<div class="hint">没有匹配的笔记。</div>';
    box.querySelectorAll('.hit').forEach((el, i) => {
      el.onclick = () => { openNote(el.dataset.note); box.classList.add('hidden'); };
      el.classList.toggle('on', i === 0);
    });
  }
  /* ---------------- 打开 / 保存 ---------------- */
  function beginLoading() {
    clearTimeout(WS.loadTimer);
    WS.loadTimer = setTimeout(() => {
      const el = $0('#nt-loading');
      if (el) el.classList.remove('hidden');
    }, 120);
  }
  function endLoading() {
    clearTimeout(WS.loadTimer);
    const el = $0('#nt-loading');
    if (el) el.classList.add('hidden');
  }
  async function openNote(path) {
    if (!path) return;
    const seq = ++WS.openSeq;
    if (WS.current) {
      // 保存失败时不要静默切走：提示未保存的修改会丢失，再让用户决定。
      const saved = await flushSave();
      if (!saved) {
        const leave = typeof appConfirm === 'function'
          ? await appConfirm('当前笔记保存失败，切换会丢失未保存的修改。仍要切换吗？', { okText: '丢弃并切换', danger: true })
          : false;
        if (!leave) return;
      }
    }
    if (seq !== WS.openSeq) return;
    beginLoading();
    let r = null;
    let ar = null;
    try {
      [r, ar] = await Promise.all([api('/api/notes/get', { path: path }), AnnoKit.list('note', { path: path }), ]);
    } catch (e) {
      // 网络 / 服务端异常也要收掉骨架，否则会一直停在加载态，且无法重试
      if (seq === WS.openSeq) {
        endLoading();
        toast('打开失败：' + (e && e.message ? e.message : e), 'error');
      }
      return;
    }
    if (seq !== WS.openSeq) return;
    endLoading();
    if (!r || !r.ok) { toast('打开失败：' + ((r && r.error) || '笔记不存在'), 'error'); return; }
    WS.current = path;
    WS.outlineAll = false;
    state.noteCurrent = path;                 // 兼容仍在读旧状态的外部代码
    WS.annos = (ar && ar.items) || [];
    WS.dirty = false;
    WS.baseRev = r.rev || '';
    WS.conflict = null;
    hideNoteBanner();
    applyContent(r.content || '');
    renderPath(path);
    $0('#nt-empty').classList.add('hidden');
    $0('#nt-edit-wrap').classList.remove('hidden');
    setSaveState('saved');
    renderBacklinks(r.backlinks || []);
    renderAnnos();
    renderOutline();
    renderTree();
    mountPanes();
    lintRun();
    pushRecent(path);
    setSaveState('saved');
    renderDockFiles();
    updateRefNoteBtn();
    if (WS.graphNet) highlightGraphNode(path);
    if (window.NoteGraph) window.NoteGraph.setCurrent(path);
  }
  function applyContent(md) {
    clearTimeout(WS.srcSyncTimer); WS.srcSyncTimer = 0;
    clearTimeout(WS.srcTimer); WS.srcTimer = 0;
    WS.md = String(md == null ? '' : md);
    srcSetValue(WS.md);
    WS.srcStale = false;
    if (editor) editor.setMarkdown(WS.md);
    WS.blocks = editor ? editor.getBlocks() : NoteBlocks.parse(WS.md);
    updateStats();
  }
  function scheduleSave() {
    WS.dirty = true;
    setSaveState('dirty');
    clearTimeout(WS.saveTimer);
    // 实时保存到本地服务器（data/notes）：250ms 防抖，不再依赖浏览器本机草稿
    WS.saveTimer = setTimeout(saveNoteNow, 250);
  }
  async function postNoteSave(path, content, force) {
    const res = await fetch('/api/notes/save', {
      method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify({
        path: path, content: content, base_rev: WS.baseRev, force: !!force,
      }),
    });
    let data = null;
    try { data = await res.json(); } catch (e) { data = null; }
    return { status: res.status, data: data || {} };
  }
  function showConflictBanner() {
    const when = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    showNoteBanner('conflict', '这篇笔记已在别处修改（' + when + ' 检测到）。你的修改还没有保存。', [
        { label: '重新载入', onClick: () => { reloadCurrentNote(); } },
        { label: '覆盖保存', onClick: () => { hideNoteBanner('conflict'); saveNoteNow(true); } }, ]);
  }
  async function reloadCurrentNote() {
    if (!WS.current) return;
    const path = WS.current;
    try {
      const r = await api('/api/notes/get', { path: path });
      if (!r || !r.ok) throw new Error((r && r.error) || '读取失败');
      if (WS.current !== path) return;
      WS.baseRev = r.rev || '';
      WS.conflict = null;
      WS.dirty = false;
      applyContent(r.content || '');
      hideNoteBanner('conflict');
      setSaveState('saved');
      toast('已重新载入服务器版本');
    } catch (e) {
      toast('重新载入失败：' + (e && e.message ? e.message : e));
    }
  }
  function scheduleSrcSync() {
    clearTimeout(WS.srcSyncTimer);
    WS.srcSyncTimer = setTimeout(() => {
      WS.srcSyncTimer = 0;
      if (!sourceVisible()) { WS.srcStale = true; return; }
      srcSetValue(WS.md);
      WS.srcStale = false;
    }, 180);
  }
  function saveNoteNow(force) {
    clearTimeout(WS.saveTimer);
    if (!WS.current) return Promise.resolve(true);
    if (WS.savePromise) { WS.dirty = true; return WS.savePromise; }
    if (!WS.dirty && !force) return Promise.resolve(true);
    // 已经处于冲突状态：先让用户选择覆盖 / 重新载入，避免每隔几秒重复失败。
    if (WS.conflict && !force) {
      setSaveState('conflict');
      showConflictBanner();
      return Promise.resolve(false);
    }
    const md = currentMarkdown();
    const rev = WS.rev;
    const path = WS.current;
    setSaveState('saving');
    WS.savePromise = postNoteSave(path, md, force).then(({ status, data: r }) => {
      WS.savePromise = null;
      if (status === 409 && r && r.error === 'conflict') {
        WS.conflict = r;
        WS.dirty = true;
        setSaveState('conflict');
        showConflictBanner();
        return false;
      }
      if (!r || !r.ok || status < 200 || status >= 300) {
        setSaveState('offline');
        toast('保存失败：' + ((r && (r.message || r.error)) || ('HTTP ' + status))
          + '；修改仍在编辑器，可点「保存失败」或 Ctrl+S 重试');
        return false;
      }
      const isCurrent = WS.current === path;
      if (isCurrent) {
        WS.baseRev = r.rev || WS.baseRev;
        WS.lastSavedAt = Number(r.saved_at) || (Date.now() / 1000);
        WS.conflict = null;
        hideNoteBanner('conflict');
      }
      if (isCurrent && WS.rev !== rev) {
        WS.dirty = true;
        setSaveState('dirty');
        clearTimeout(WS.saveTimer);
        WS.saveTimer = setTimeout(() => { saveNoteNow(); }, 250);
        return true;
      }
      if (isCurrent) {
        WS.dirty = false;
        setSaveState('saved');
        broadcastSaved(path, r.rev || WS.baseRev);
        if (r.backlinks) renderBacklinks(r.backlinks);
        if (WS.tab === 'outline') renderOutline();
      }
      if (r.graph) WS.graph = r.graph;
      return true;
    }, (err) => {
      WS.savePromise = null;
      setSaveState('offline');
      toast('保存失败：' + ((err && err.message) || '网络异常')
        + '；修改仍在编辑器，可点「保存失败」或 Ctrl+S 重试');
      return false;
    });
    return WS.savePromise;
  }
  async function flushSave() {
    for (let i = 0; i < 4; i += 1) {
      if (WS.savePromise) { await WS.savePromise; continue; }
      if (WS.dirty) {
        const ok = await saveNoteNow();
        if (ok === false) return false;
        continue;
      }
      return true;
    }
    return !WS.dirty && !WS.savePromise;
  }
  function onEditorChange(md, blocks) {
    WS.rev += 1;
    // 编辑区出现新改动：取消源码→编辑器的待同步，避免旧源码抖回来覆盖
    if (WS.srcTimer) { clearTimeout(WS.srcTimer); WS.srcTimer = 0; }
    if (typeof md === 'string') WS.md = md;
    if (Array.isArray(blocks)) WS.blocks = blocks;
    scheduleSave();
    updateHistoryButtons();
    // 源码编辑器正在输入时不要回写它（否则会打断输入 / 撤销栈）；
    // 源码不可见时也不必每次按键都重写隐藏的 Monaco，切到源码页时再同步。
    let srcFocused = false;
    try { srcFocused = !!(srcEditor && srcEditor.hasTextFocus && srcEditor.hasTextFocus()); } catch (e) { srcFocused = false; }
    if (sourceVisible() && !srcFocused) scheduleSrcSync();
    else WS.srcStale = true;
    clearTimeout(WS.previewTimer);
    WS.previewTimer = setTimeout(() => {
      if (readBoxes().length) renderPreview();
      renderOutline();
      updateStats();
      lintSchedule();
    }, 240);
  }
  /* 源码模式的输入处理：textarea 与 Monaco 共用同一套（自动保存 / 同步块编辑器 / 预览 / 纠错） */
  function onSourceInput() {
    WS.rev += 1;
    // 源码出现新改动：取消编辑区→源码的待同步，避免旧编辑区内容反过来覆盖源码
    if (WS.srcSyncTimer) { clearTimeout(WS.srcSyncTimer); WS.srcSyncTimer = 0; }
    WS.md = srcValue();
    WS.srcStale = false;
    scheduleSave();
    updateHistoryButtons();
    clearTimeout(WS.previewTimer);
    WS.previewTimer = setTimeout(() => {
      updateStats();
      renderPreview();
      renderOutline();
      lintSchedule();
    }, 240);
    lintSchedule();
    clearTimeout(WS.srcTimer);
    WS.srcTimer = setTimeout(() => {
      WS.srcTimer = 0;
      if (!editor) return;
      const md = srcValue();
      if (md !== editor.getMarkdown()) {
        editor.setMarkdown(md, { keepHistory: true });
        WS.blocks = editor.getBlocks();
      }
      renderOutline();
      updateStats();
      lintSchedule();
    }, 300);
  }
  /* ---------------- 视图切换 / 分栏 ---------------- */
  function paneEls() { return [$0('#nt-pane-left'), $0('#nt-pane-right')]; }
  function makeReadBox() {
    const box = document.createElement('div');
    box.className = 'notes-preview content nt-read-box';
    return box;
  }
  /* 源码模式用本地 Monaco（与 IDE 同一份）：懒加载，加载失败退回 <textarea>。
     宿主节点在 pane 之间移动即可，编辑器实例不销毁，避免每次切视图重建。 */
  function ensureSrcEditor() {
    if (srcEditor) return Promise.resolve(srcEditor);
    if (srcLoading) return srcLoading;
    if (typeof window.loadMonaco !== 'function') return Promise.resolve(null);
    srcLoading = window.loadMonaco().then((M) => {
      srcLoading = null;
      if (!M) return null;
      const host = srcHostEl();
      if (!host) return null;
      const theme = (typeof ideMonacoThemeName === 'function') ? ideMonacoThemeName() : 'vs';
      srcMonacoLib = M;
      try {
        srcEditor = M.editor.create(host, {
          value: '', language: 'markdown', theme: theme, ariaLabel: 'Markdown 源码', automaticLayout: true,
          minimap: { enabled: false }, lineNumbers: 'on', glyphMargin: false, folding: true, wordWrap: 'on', fontSize: 14,
          tabSize: 2, renderLineHighlight: 'line', scrollBeyondLastLine: false,
          scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10 }, padding: { top: 10, bottom: 60 },
          fixedOverflowWidgets: true,
        });
      } catch (e) {
        srcEditor = null;
        if (window.console) console.error('[notes] Monaco 创建失败，退回 textarea', e);
        return null;
      }
      const ed = srcEditor;
      ed.onDidChangeModelContent(() => {
        if (srcApplying) return;
        onSourceInput();
        lintApplyMarkers();
      });
      // 源码模式划词：Monaco 没有 DOM 选区，按编辑器选区自己算文字与矩形
      ed.onDidChangeCursorSelection(() => scheduleSourceSelection(ed));
      ed.onDidScrollChange(() => closeSourceSelection());
      ed.onDidBlurEditorText(() => {
        closeSourceSelection();
        if (sourceVisible() && WS.dirty) saveNoteNow();
      });
      // 用 textarea 里已有的当前内容初始化（openNote → applyContent 先写的是它）
      const seed = taNode() ? taNode().value : '';
      if (seed) {
        srcApplying = true;
        try { ed.setValue(seed); } finally { srcApplying = false; }
      }
      mountPanes();
      lintRun();
      if (WS.current && WS.view === 'source' && !WS.split) {
        setTimeout(() => { try { ed.focus(); } catch (e) { /* 忽略 */ } }, 30);
      }
      return ed;
    });
    return srcLoading;
  }
  // 主题切换时由 settings/theme.js → ideSyncMonacoTheme → 这里同步
  window.notesSourceSyncTheme = function () {
    if (!srcEditor || !srcMonacoLib) return;
    const theme = (typeof ideMonacoThemeName === 'function') ? ideMonacoThemeName() : 'vs';
    try { srcMonacoLib.editor.setTheme(theme); } catch (e) { /* 忽略 */ }
  };
  function mountPanes() {
    closeSourceSelection();       // 换视图 / 换笔记：旧的源码划词浮层不能留着
    const graphOn = !WS.split && normalizeView(WS.view) === 'graph';
    const gv = $0('#nt-graph-view');
    if (graphOn) {
      const wrap = $0('#nt-edit-wrap');
      if (wrap) wrap.classList.add('hidden');
      if (gv) gv.classList.remove('hidden');
      applyViewChrome();
      if (window.NoteGraph) window.NoteGraph.open();
      return;
    }
    if (gv) gv.classList.add('hidden');
    if (window.NoteGraph) window.NoteGraph.close();
    const editWrap = $0('#nt-edit-wrap');
    if (editWrap) editWrap.classList.remove('hidden');
    const panes = paneEls();
    const modes = paneModes();
    const tops = panes.map((p) => {
      const b = p && p.querySelector('.nt-read-box');
      return b ? b.scrollTop : 0;
    });
    const ed = edNode();
    const ta = taNode();
    const host = srcHostEl();
    if (host && host.parentNode) host.parentNode.removeChild(host);
    if (ed && ed.parentNode) ed.parentNode.removeChild(ed);
    if (ta && ta.parentNode) ta.parentNode.removeChild(ta);
    // 需要源码视图：懒加载 Monaco，加载完会重新 mount 一次
    if (modes.indexOf('source') >= 0 && !srcEditor && !srcLoading) ensureSrcEditor();
    // 源码页要出现时，把编辑区的最新内容补进 Monaco（平时输入不再逐键回写）。
    if (modes.indexOf('source') >= 0 && editor && WS.srcStale) {
      srcSetValue(editor.getMarkdown());
      WS.srcStale = false;
    }
    panes.forEach((p, i) => {
      if (!p) return;
      p.innerHTML = '';
      p.classList.toggle('hidden', i > 0 && !WS.split);
      const mode = modes[i];
      if (!mode) return;
      if (mode === 'edit' && ed) p.appendChild(ed);
      else if (mode === 'source') {
        if (srcEditor && host) p.appendChild(host);
        else if (ta) p.appendChild(ta);
      } else p.appendChild(makeReadBox());
    });
    if (ed) ed.classList.toggle('hidden', modes.indexOf('edit') < 0);
    if (host) host.classList.toggle('hidden', !srcEditor || modes.indexOf('source') < 0);
    if (ta) ta.classList.toggle('hidden', !!srcEditor || modes.indexOf('source') < 0);
    applyViewChrome();
    if (srcEditor) { try { srcEditor.layout(); } catch (e) { /* 忽略 */ } }
    if (readBoxes().length) renderPreview();
    readBoxes().forEach((box, i) => { box.scrollTop = tops[i] || 0; });
    updateStats();
    lintSchedule();
  }
  function applyViewChrome() {
    const modes = paneModes();
    const graphOn = !WS.split && normalizeView(WS.view) === 'graph';
    $$0('.nt-view-switch button').forEach((b) => {
      const m = b.id.replace('nt-view-', '');
      if (m === 'split') b.classList.toggle('active', !!WS.split);
      else if (m === 'graph') b.classList.toggle('active', graphOn);
      else b.classList.toggle('active', !WS.split && !graphOn && normalizeView(m) === normalizeView(WS.view));
    });
    const main = $0('#notes-modal .notes-main');
    if (main) main.classList.toggle('nt-graph-mode', graphOn);
    $0('#nt-split-bar').classList.toggle('hidden', !WS.split);
    const sl = $0('#nt-split-left');
    const sr = $0('#nt-split-right');
    if (sl) sl.value = normalizeView(WS.splitLeft);
    if (sr) sr.value = normalizeView(WS.splitRight);
    const tb = $0('#nb-toolbar');
    if (tb) tb.classList.toggle('hidden', graphOn || !WS.current || modes.indexOf('edit') < 0);
    $0('#nt-edit-wrap').classList.toggle('split', !!WS.split);
    state.noteMode = (!WS.split && modes[0] === 'reading') ? 'preview' : 'edit';
  }
  function setView(mode) {
    const next = normalizeView(mode);
    syncSourceIfVisible();
    WS.split = false;
    if (next !== 'graph') WS.lastContentView = next;
    WS.view = next;
    saveViewPrefs();
    if (next === 'graph') {
      // 停靠态里主区太窄：进入图谱时临时展开为全幅，回到编辑视图再恢复停靠
      if (!WS.undockForGraph && isDockedOpen()) {
        WS.undockForGraph = wantDock();
        applyDock(false);
        syncDockRoot();
      }
      mountPanes();
      return;
    }
    if (WS.undockForGraph) {
      WS.undockForGraph = false;
      if (wantDock()) { applyDock(true); syncDockRoot(); }
    }
    mountPanes();
    if (next === 'source') {
      srcSetValue(editor ? editor.getMarkdown() : srcValue());
      WS.srcStale = false;
      if (srcEditor) setTimeout(() => { try { srcEditor.focus(); } catch (e) { /* 忽略 */ } }, 20);
      else {
        const ta = taNode();
        if (ta) ta.focus();
      }
    } else if (next === 'edit' && editor && WS.current) {
      setTimeout(() => {
        const b = editor.blocks[0];
        if (b) editor.focusBlock(0, true);
      }, 30);
    }
  }
  function toggleSplit() {
    syncSourceIfVisible();
    WS.split = !WS.split;
    if (!WS.split) WS.view = normalizeView(WS.splitLeft);
    saveViewPrefs();
    mountPanes();
    if (WS.split) {
      const modes = paneModes();
      const idx = modes.indexOf('edit') >= 0 ? modes.indexOf('edit') : modes.indexOf('source');
      if (idx >= 0) {
        setTimeout(() => {
          if (modes[idx] === 'edit' && editor && editor.blocks[0]) editor.focusBlock(0, true);
          else if (modes[idx] === 'source') {
            if (srcEditor) { try { srcEditor.focus(); } catch (e) { /* 忽略 */ } }
            else { const ta = taNode(); if (ta) ta.focus(); }
          }
        }, 30);
      }
    }
  }
  function setSplitSide(side, mode) {
    syncSourceIfVisible();
    const next = normalizeView(mode);
    if (side === 'left') WS.splitLeft = next;
    else WS.splitRight = next;
    if (WS.splitLeft === WS.splitRight && (WS.splitLeft === 'edit' || WS.splitLeft === 'source')) {
      if (side === 'left') WS.splitRight = 'reading';
      else WS.splitLeft = 'reading';
    }
    saveViewPrefs();
    mountPanes();
  }
  function renderPreview() {
    const boxes = readBoxes();
    if (!boxes.length) return;
    hideAnnoTip();                       // 高亮会被重建，先把悬停提示收掉
    const md = currentMarkdown();
    boxes.forEach((box) => {
      const top = box.scrollTop;
      box.innerHTML = safeRenderMarkdown(md);
      box.querySelectorAll('a.wikilink').forEach((a) => {
        if (!resolveNotePath(a.dataset.note)) a.classList.add('missing');
      });
      applyAnnotations(box);
      if (window.enhanceRichMedia) window.enhanceRichMedia(box);
      box.scrollTop = top;
    });
    scheduleOutlineActive();
  }
  /* ---------------- 版本历史与对比 ---------------- */
  function fmtVerSize(n) {
    const size = Number(n) || 0;
    if (size >= 1024 * 1024) return (size / 1024 / 1024).toFixed(1) + ' MB';
    if (size >= 1024) return Math.round(size / 1024) + ' KB';
    return size + ' B';
  }
  function verTime(id) {
    const d = new Date(Number(id) || 0);
    if (isNaN(d.getTime())) return String(id || '');
    return d.toLocaleString('zh-CN', { hour12: false });
  }
  function closeVersions() {
    const modal = $0('#nt-ver-modal');
    if (modal) hideWithAnim(modal);
    WS.verSel = '';
    WS.verContent = '';
  }
  async function openVersions() {
    if (!WS.current) { toast('先打开一篇笔记'); return; }
    const title = $0('#nt-ver-title');
    if (title) title.textContent = '版本历史 · ' + noteTitle();
    const list = $0('#nt-ver-list');
    const diff = $0('#nt-ver-diff');
    const meta = $0('#nt-ver-meta');
    const restore = $0('#nt-ver-restore');
    if (list) list.innerHTML = '<div class="hint nt-ver-empty">正在读取版本…</div>';
    if (diff) diff.innerHTML = '';
    if (meta) meta.textContent = '';
    if (restore) restore.disabled = true;
    showWithAnim($0('#nt-ver-modal'));
    try {
      const r = await api('/api/notes/versions', { path: WS.current });
      if (!r || !r.ok) throw new Error((r && r.error) || '读取失败');
      renderVersionList(r.versions || []);
    } catch (e) {
      if (list) list.innerHTML = '<div class="hint nt-ver-empty">读取失败：' + escapeHtml(String(e.message || e)) + '</div>';
    }
  }
  function renderVersionList(versions) {
    const list = $0('#nt-ver-list');
    if (!list) return;
    if (!versions.length) {
      list.innerHTML = '<div class="hint nt-ver-empty">还没有历史版本。编辑后保存会自动留档，也可以点右上角「保存当前版本」。</div>';
      const diff = $0('#nt-ver-diff');
      if (diff) diff.innerHTML = '';
      const meta = $0('#nt-ver-meta');
      if (meta) meta.textContent = '';
      const restore = $0('#nt-ver-restore');
      if (restore) restore.disabled = true;
      return;
    }
    list.innerHTML = versions.map((v) => '<button type="button" class="nt-ver-item" data-id="'
      + escapeHtml(v.id) + '"><b>' + escapeHtml(verTime(v.id)) + '</b><span>'
      + fmtVerSize(v.size) + '</span></button>').join('');
    list.querySelectorAll('.nt-ver-item').forEach((btn) => {
      btn.onclick = () => selectVersion(btn.dataset.id);
    });
    selectVersion(versions[0].id);
  }
  async function selectVersion(id) {
    WS.verSel = id;
    $$0('#nt-ver-list .nt-ver-item').forEach((btn) => {
      btn.classList.toggle('on', btn.dataset.id === id);
    });
    const diff = $0('#nt-ver-diff');
    const meta = $0('#nt-ver-meta');
    const restore = $0('#nt-ver-restore');
    if (diff) diff.innerHTML = '<div class="hint nt-ver-empty">正在读取版本…</div>';
    if (restore) restore.disabled = true;
    try {
      const r = await api('/api/notes/version', { path: WS.current, id: id });
      if (!r || !r.ok) throw new Error((r && r.error) || '读取失败');
      WS.verContent = r.content || '';
      if (meta) meta.textContent = '对比：' + verTime(id) + ' → 当前';
      const diffRes = await api('/api/notes/version/diff', {
        path: WS.current, id: id, current: currentMarkdown(),
      });
      if (!diffRes || !diffRes.ok) throw new Error((diffRes && diffRes.error) || '对比失败');
      renderVersionDiff(diffRes.document || null);
      if (restore) restore.disabled = false;
    } catch (e) {
      if (diff) diff.innerHTML = '<div class="hint nt-ver-empty">读取失败：' + escapeHtml(String(e.message || e)) + '</div>';
    }
  }
  function renderVersionDiff(doc) {
    const box = $0('#nt-ver-diff');
    if (!box) return;
    const differ = window.NoteDiff;
    if (!differ || !doc) {
      box.innerHTML = '<div class="hint nt-ver-empty">差异数据不可用</div>';
      return;
    }
    const result = differ.rowsFromDoc(doc);
    const rows = result.rows || [];
    const segHtml = (text, segments) => {
      if (!Array.isArray(segments) || !segments.length) return escapeHtml(text || '');
      let out = '';
      segments.forEach((s) => {
        const t = escapeHtml(s.text || '');
        if (s.kind === 'del') out += '<span class="seg-del">' + t + '</span>';
        else if (s.kind === 'add') out += '<span class="seg-add">' + t + '</span>';
        else out += t;
      });
      return out || escapeHtml(text || '');
    };
    const html = rows.map((row) => {
      if (row.kind === 'gap') {
        return '<div class="nt-ver-row gap"><span class="nt-ver-ln"></span>'
          + '<span class="nt-ver-ln"></span><code>' + escapeHtml(row.text || '') + '</code></div>';
      }
      const left = row.oldNo != null ? String(row.oldNo) : '';
      const right = row.newNo != null ? String(row.newNo) : '';
      const body = segHtml(row.text, row.segments);
      return '<div class="nt-ver-row ' + row.kind + '">'
        + '<span class="nt-ver-ln">' + left + '</span>'
        + '<span class="nt-ver-ln">' + right + '</span>'
        + '<code>' + (body || '&nbsp;') + '</code></div>';
    }).join('');
    const warns = (doc.warnings || []).map((w) => '<p class="hint">' + escapeHtml(String(w)) + '</p>').join('');
    box.innerHTML = '<div class="nt-ver-legend"><span class="add">新增</span>'
      + '<span class="del">删除</span></div>' + html + warns;
  }
  async function restoreVersion() {
    if (!WS.current || !WS.verSel || WS.verContent == null) return;
    const time = verTime(WS.verSel);
    const ok = await appConfirm('恢复 ' + time + ' 的版本？当前内容会先保存为一个历史版本。', { okText: '恢复' });
    if (!ok) return;
    applyContent(WS.verContent);
    WS.dirty = true;
    setSaveState('dirty');
    closeVersions();
    const saved = await saveNoteNow();
    toast(saved ? '已恢复并保存' : '已恢复到编辑器，但保存未完成，请检查顶部提示');
  }
  async function snapshotVersionNow() {
    if (!WS.current) return;
    const saved = await flushSave();
    if (!saved) { toast('当前内容还未保存成功，暂时无法创建版本', 'error'); return; }
    try {
      const r = await api('/api/notes/version/create', { path: WS.current });
      if (!r || !r.ok) throw new Error((r && r.error) || '创建失败');
      toast('已保存当前版本');
      renderVersionList(r.versions || []);
    } catch (e) {
      toast('保存版本失败：' + (e && e.message ? e.message : e), 'error');
    }
  }
  function headingList() {
    const md = currentMarkdown();
    const out = [];
    md.split('\n').forEach((line, i) => {
      const m = /^(#{1,3})\s+(.+)$/.exec(line);
      if (m) out.push({ level: m[1].length, text: m[2].trim(), line: i });
    });
    return out;
  }
  function renderOutline() {
    const box = $0('#nt-outline');
    if (!box) return;
    const hs = headingList();
    // UX-19：大纲超过 80 条时先渲染前 80 条，其余按需展开，避免单篇长笔记一次建几百个按钮
    const OUT_CAP = 80;
    const shownCount = (!WS.outlineAll && hs.length > OUT_CAP) ? OUT_CAP : hs.length;
    box.innerHTML = hs.length
      ? hs.slice(0, shownCount).map((h, i) => '<button type="button" class="nt-out-item lv' + h.level +
          '" data-i="' + i + '">' + escapeHtml(h.text) + '</button>').join('')
        + (shownCount < hs.length
          ? '<button type="button" class="nt-out-item nt-out-more" data-more="1">显示全部 ' + hs.length + ' 个标题</button>'
          : (WS.outlineAll && hs.length > OUT_CAP
            ? '<button type="button" class="nt-out-item nt-out-more" data-more="1">收起（只看前 ' + OUT_CAP + ' 个）</button>'
            : ''))
      : '<div class="hint nt-pane-hint">还没有标题。用 H1 / H2 写小节，这里会生成大纲。</div>';
    box.querySelectorAll('.nt-out-item').forEach((btn) => {
      btn.onclick = () => {
        if (btn.dataset.more) { WS.outlineAll = !WS.outlineAll; renderOutline(); return; }
        jumpToHeading(hs[Number(btn.dataset.i)]);
      };
    });
    scheduleOutlineActive();
  }
  function updateOutlineActive() {
    const items = $$0('#nt-outline .nt-out-item');
    if (!items.length) return;
    const mode = paneModes()[0];
    const host = mode === 'edit' ? edNode() : readBoxes()[0];
    if (!host) return;
    const heads = mode === 'edit'
      ? $$0('#nb-editor .nb-h1, #nb-editor .nb-h2, #nb-editor .nb-h3')
      : $$0('h1, h2, h3', host);
    if (!heads.length) return;
    const line = host.getBoundingClientRect().top + 64;
    let active = 0;
    heads.forEach((el, i) => {
      if (el.getBoundingClientRect().top <= line) active = i;
    });
    items.forEach((el, i) => el.classList.toggle('active', i === active));
  }
  function scheduleOutlineActive() {
    if (WS.outlineRaf) return;
    WS.outlineRaf = requestAnimationFrame(() => {
      WS.outlineRaf = 0;
      updateOutlineActive();
    });
  }
  function jumpToHeading(h) {
    if (!h) return;
    const primary = paneModes()[0];
    if (primary === 'source' && sourceVisible()) {
      const line = Math.max(1, (h.line || 0) + 1);
      if (srcEditor) {
        const model = srcEditor.getModel();
        const len = model ? model.getLineContent(line).length : 0;
        srcEditor.revealLineInCenter(line);
        srcEditor.setSelection({
          startLineNumber: line, startColumn: 1, endLineNumber: line, endColumn: Math.max(2, len + 1),
        });
        srcEditor.focus();
        return;
      }
      const ta = taNode();
      if (!ta) return;
      const lines = ta.value.split('\n');
      let off = 0;
      for (let i = 0; i < h.line; i++) off += (lines[i] || '').length + 1;
      ta.focus();
      try { ta.setSelectionRange(off, off + (lines[h.line] || '').length); } catch (e) { /* 忽略 */ }
      const lh = parseFloat(getComputedStyle(ta).lineHeight) || 24;
      ta.scrollTop = Math.max(0, h.line * lh - ta.clientHeight / 2);
      return;
    }
    if (primary === 'edit' && editor) {
      const idx = editor.getBlocks().findIndex((b) => /^h[1-3]$/.test(b.type) && String(b.text || '').trim() === h.text);
      if (idx >= 0) { editor.scrollToBlock(idx); return; }
    }
    const box = readBoxes()[0];
    if (!box) return;
    const target = $$0('h1,h2,h3', box).find((el) => (el.textContent || '').trim() === h.text);
    if (target) target.scrollIntoView({ block: 'center', behavior: GM_SMOOTH });
  }
  /* ---------------- 右栏 ---------------- */
  function switchTab(name) {
    WS.tab = name;
    $$0('#notes-modal .ntab').forEach((t) => t.classList.toggle('active', t.dataset.ntab === name));
    ['outline', 'backlinks', 'annos', 'graph'].forEach((k) => {
      const el = $0('#nt-' + (k === 'outline' ? 'outline' : k));
      if (el) el.classList.toggle('hidden', k !== name);
    });
    const gbar = $0('#nt-graph-bar');
    if (gbar) gbar.classList.toggle('hidden', name !== 'graph');
    if (name === 'outline') renderOutline();
    if (name === 'annos') renderAnnos();
    if (name === 'graph') drawGraph();
  }
  function renderBacklinks(list) {
    const box = $0('#nt-backlinks');
    if (!box) return;
    const items = list || [];
    box.innerHTML = items.length
      ? items.map((b) => '<div class="bl" data-note="' + escapeHtml(b.path) + '">' + '<b>' + escapeHtml(b.name) + '</b>' +
          (b.snippet ? '<div>' + escapeHtml(b.snippet) + '</div>' : '') + '</div>').join('')
      : '<div class="hint nt-pane-hint">还没有其它笔记链接到这一篇。在别的笔记里写 <code>[[' +
        escapeHtml(noteTitle()) + ']]</code> 就会出现在这里。</div>';
    box.querySelectorAll('.bl').forEach((el) => { el.onclick = () => openNote(el.dataset.note); });
  }
  /* ---------------- 批注 ---------------- */
  function textIndex(root) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
    const nodes = [];
    let text = '';
    let n;
    while ((n = walker.nextNode())) {
      nodes.push({ node: n, start: text.length });
      text += n.nodeValue || '';
    }
    return { nodes, text };
  }
  /* 只在文本节点内部切分，跨块时逐块高亮，避免拆坏列表 / 表格结构 */
  function applyAnnotations(root) {
    (WS.annos || []).forEach((a) => {
      const quote = a && a.quote;
      if (!quote) return;
      const { nodes, text } = textIndex(root);
      const want = Math.max(0, Number(a.nth) || 0);
      let idx = -1;
      let from = 0;
      for (let i = 0; i <= want; i++) {
        idx = text.indexOf(quote, from);
        if (idx < 0) break;
        from = idx + 1;
      }
      if (idx < 0) idx = text.indexOf(quote);
      if (idx < 0) return;
      const end = idx + quote.length;
      nodes.forEach((it) => {
        const node = it.node;
        const v = node.nodeValue || '';
        if (!v) return;
        const s = it.start;
        const e = s + v.length;
        if (e <= idx || s >= end) return;
        if (node.parentElement && node.parentElement.closest('.katex, .rich-media-src, script, style')) return;
        const a0 = Math.max(0, idx - s);
        const b0 = Math.min(v.length, end - s);
        let target = node;
        if (a0 > 0) target = target.splitText(a0);
        if (b0 - a0 < target.nodeValue.length) target.splitText(b0 - a0);
        const mark = document.createElement('mark');
        mark.className = 'nt-anno';
        mark.dataset.id = a.id;
        target.parentNode.replaceChild(mark, target);
        mark.appendChild(target);
      });
    });
  }
  function renderAnnos() {
    const box = $0('#nt-annos');
    const cnt = $0('#nt-anno-count');
    const items = WS.annos || [];
    if (cnt) cnt.textContent = items.length ? String(items.length) : '';
    if (!box) return;
    box.innerHTML = items.length
      ? items.map((a) => '<div class="nt-anno-item" data-id="' + escapeHtml(a.id) + '">' +
          '<div class="q">' + AnnoKit.quoteHtml(a.quote) + '</div>' +
          '<div class="c">' + AnnoKit.bodyHtml(a.comment || '') + '</div></div>').join('')
      : '<div class="hint nt-pane-hint">在阅读或分栏里选中一段文字，点「批注」写下想法。</div>';
    box.querySelectorAll('.nt-anno-item').forEach((el) => {
      el.onclick = () => {
        if (!readBoxes().length) setView('reading');
        const a = items.find((x) => x.id === el.dataset.id);
        let mark = null;
        readBoxes().some((b) => {
          mark = b.querySelector('mark.nt-anno[data-id="' + el.dataset.id + '"]');
          return !!mark;
        });
        if (mark) {
          mark.scrollIntoView({ block: 'center', behavior: GM_SMOOTH });
          mark.classList.add('flash');
          setTimeout(() => mark.classList.remove('flash'), 1000);
          if (a) showAnnoPop(a, mark.getBoundingClientRect());
        } else if (a) {
          showAnnoPop(a, { left: 200, top: 200, bottom: 220 });
        }
      };
    });
  }
  function draftFromRange(range, pv) {
    pv = pv || readBoxOf(range.commonAncestorContainer) || readBoxes()[0];
    if (!pv) return null;
    const { text } = textIndex(pv);
    const quote = range.toString();
    if (!quote) return null;
    const pre = document.createRange();
    pre.selectNodeContents(pv);
    try { pre.setEnd(range.startContainer, range.startOffset); } catch (e) { return null; }
    const start = pre.toString().length;
    let nth = 0;
    let from = 0;
    let hit;
    while ((hit = text.indexOf(quote, from)) >= 0 && hit < start) { nth++; from = hit + 1; }
    const copyText = (window.SelKit && typeof window.SelKit.plainText === 'function')
      ? window.SelKit.plainText(range) : quote;
    return {
      quote: quote.slice(0, 500), copy_text: copyText, prefix: text.slice(Math.max(0, start - 30), start),
      suffix: text.slice(start + quote.length, start + quote.length + 30),
      nth: nth, comment: '', rect: range.getBoundingClientRect(),
    };
  }
  /* ---------------- 编辑态 / 源码态的划词 ----------------
     编辑态是 contenteditable 块，选区在 DOM 里，按 DOM 取文本；
     源码态是 Monaco，选区不在 DOM 里，按编辑器 API 换算文字与矩形。 */
  function editDocText(root) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(n) {
        const p = n.parentElement;
        if (!p || !p.closest) return NodeFilter.FILTER_REJECT;
        // 行号槽 / 菜单这些不是正文，别让它们污染 nth 与 prefix
        if (p.closest('.nb-gutter, .nb-menu, .nb-slash, script, style')) return NodeFilter.FILTER_REJECT;
        return n.nodeValue ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
      },
    });
    const nodes = [];
    let text = '';
    let n;
    while ((n = walker.nextNode())) {
      nodes.push({ node: n, start: text.length });
      text += n.nodeValue || '';
    }
    return { nodes, text };
  }
  function editTextOffset(root, container, offset) {
    const { nodes } = editDocText(root);
    if (container && container.nodeType === 3) {
      const hit = nodes.find((x) => x.node === container);
      if (hit) return hit.start + Math.min(Number(offset) || 0, String(container.nodeValue || '').length);
    }
    try {
      const pre = document.createRange();
      pre.selectNodeContents(root);
      if (container) pre.setEnd(container, offset);
      return pre.toString().length;
    } catch (e) { return 0; }
  }
  /* 批注在阅读态按 quote + nth 定位；编辑态的可见文字与渲染文字基本一致 */
  function draftFromEditRange(range, root, text) {
    const quote = String(text || '').slice(0, 500);
    if (!quote) return null;
    const doc = editDocText(root).text;
    const start = editTextOffset(root, range.startContainer, range.startOffset);
    let nth = 0;
    let from = 0;
    let hit;
    while ((hit = doc.indexOf(quote, from)) >= 0 && hit < start) { nth++; from = hit + 1; }
    const copyText = (window.SelKit && typeof window.SelKit.plainText === 'function')
      ? window.SelKit.plainText(range) : quote;
    return {
      quote: quote, copy_text: copyText, prefix: doc.slice(Math.max(0, start - 30), start),
      suffix: doc.slice(start + quote.length, start + quote.length + 30),
      nth: nth, comment: '', rect: range.getBoundingClientRect(),
    };
  }
  function srcSelRect(ed, sel) {
    try {
      const dom = ed.getDomNode && ed.getDomNode();
      if (!dom) return null;
      const box = dom.getBoundingClientRect();
      const a = ed.getScrolledVisiblePosition({ lineNumber: sel.startLineNumber, column: sel.startColumn });
      const b = ed.getScrolledVisiblePosition({ lineNumber: sel.endLineNumber, column: sel.endColumn });
      if (!a || !b) return null;                 // 选区滚出视口：不弹
      const lh = Math.max(14, a.height || b.height || 18);
      const left = box.left + Math.min(a.left, b.left);
      let right = box.left + (sel.startLineNumber === sel.endLineNumber ? b.left : box.width - 24);
      if (right - left < 2) right = left + 2;
      const top = box.top + Math.min(a.top, b.top);
      const bottom = box.top + Math.max(a.top, b.top) + lh;
      return { left: left, top: top, width: right - left, height: bottom - top };
    } catch (e) { return null; }
  }
  function closeSourceSelection() {
    clearTimeout(srcSelTimer);
    const cur = window.SelKit && window.SelKit.current;
    if (cur && cur.adapter && cur.adapter.id === 'notes-source') window.SelKit.close();
  }
  function sourceDraft(full, start, text, rect) {
    const quote = String(text || '').slice(0, 1200);
    let nth = 0;
    let from = 0;
    let hit;
    while ((hit = full.indexOf(quote, from)) >= 0 && hit < start) { nth++; from = hit + 1; }
    return {
      quote: quote, copy_text: text, prefix: full.slice(Math.max(0, start - 30), start),
      suffix: full.slice(start + quote.length, start + quote.length + 30), nth: nth, comment: '', rect: rect,
    };
  }
  function showSourceSelection(ed) {
    if (!window.SelKit || !sourceVisible() || !WS.current) return;
    const model = ed.getModel && ed.getModel();
    const sel = ed.getSelection && ed.getSelection();
    if (!model || !sel || sel.isEmpty()) { closeSourceSelection(); return; }
    const raw = model.getValueInRange(sel);
    const text = String(raw || '').replace(/\r\n?/g, '\n').trim();
    if (!text || text.length > 1200) { closeSourceSelection(); return; }
    const rect = srcSelRect(ed, sel);
    if (!rect) return;
    const full = model.getValue();
    const startPos = sel.getStartPosition ? sel.getStartPosition()
      : { lineNumber: sel.startLineNumber, column: sel.startColumn };
    const draft = sourceDraft(full, model.getOffsetAt(startPos), raw, rect);
    window.SelKit.show('notes-source', {
      text: text, rect: rect, label: '笔记源码《' + noteTitle() + '》', raw: draft,
    });
  }
  function scheduleSourceSelection(ed) {
    clearTimeout(srcSelTimer);
    srcSelTimer = setTimeout(() => showSourceSelection(ed), 90);
  }
  /* Monaco 没加载出来时的 textarea 兜底：锚在编辑区上部，动作一致 */
  function showTextareaSelection(ta) {
    if (!window.SelKit || !sourceVisible() || !WS.current) return;
    const s = ta.selectionStart;
    const e = ta.selectionEnd;
    if (s == null || e == null || e <= s) { closeSourceSelection(); return; }
    const raw = String(ta.value || '').slice(s, e);
    const text = raw.replace(/\r\n?/g, '\n').trim();
    if (!text || text.length > 1200) { closeSourceSelection(); return; }
    const r = ta.getBoundingClientRect();
    const rect = { left: r.left + Math.min(240, r.width / 2), top: r.top + 48, width: 2, height: 18 };
    window.SelKit.show('notes-source', {
      text: text, rect: rect, label: '笔记源码《' + noteTitle() + '》', raw: sourceDraft(String(ta.value || ''), s, raw, rect),
    });
  }
  function registerNoteSelection() {
    if (noteSelRegistered || !window.SelKit) return;
    noteSelRegistered = true;
    window.SelKit.register({
      id: 'notes', roots: () => readBoxes(), maxText: 500, capture: (range) => {
        const pv = readBoxOf(range.commonAncestorContainer);
        if (!pv || !WS.current || !pv.contains(range.commonAncestorContainer)) return null;
        const raw = String(range.toString() || '').trim();
        if (!raw || raw.length > 500) return null;
        const draft = draftFromRange(range, pv);
        if (!draft || !String(draft.quote || '').trim()) return null;
        return { text: draft.quote, rect: draft.rect || range.getBoundingClientRect(),
                 label: '笔记《' + noteTitle() + '》', raw: draft };
      }, actions: [{ id: 'ask', label: '提问', icon: 'chat', primary: true, run: (ctx) => noteAskOpen(ctx.raw, ctx.rect) },
        { id: 'quote', label: '引用', icon: 'note', primary: true, run: (ctx) => quoteNoteDraft(ctx.raw) },
        { id: 'copy', label: '复制', icon: 'copy', primary: true, run: (ctx) => copyPlainText(ctx.raw.copy_text || ctx.raw.quote) },
        { id: 'anno', label: '批注', icon: 'pencil', run: (ctx) => showAnnoPop(ctx.raw, ctx.rect) }, ],
    });
    // 编辑态：块编辑器是 contenteditable，SelKit 需要 allowEditable 才接管
    window.SelKit.register({
      id: 'notes-edit', allowEditable: true, roots: () => {
        const root = edNode();
        return (root && WS.current && !root.classList.contains('hidden')) ? [root] : [];
      }, maxText: 500, capture: (range) => {
        const root = edNode();
        if (!root || !WS.current || !root.contains(range.commonAncestorContainer)) return null;
        if (root.classList.contains('hidden')) return null;
        const raw = String(range.toString() || '').trim();
        if (!raw || raw.length > 500) return null;
        const draft = draftFromEditRange(range, root, raw);
        if (!draft || !draft.quote) return null;
        return { text: draft.quote, rect: draft.rect || range.getBoundingClientRect(),
                 label: '笔记《' + noteTitle() + '》（编辑）', raw: draft };
      }, actions: [{ id: 'ask', label: '提问', icon: 'chat', primary: true, run: (ctx) => noteAskOpen(ctx.raw, ctx.rect) },
        { id: 'quote', label: '引用', icon: 'note', primary: true, run: (ctx) => quoteNoteDraft(ctx.raw) },
        { id: 'copy', label: '复制', icon: 'copy', primary: true, run: (ctx) => copyPlainText(ctx.raw.copy_text || ctx.raw.quote) },
        { id: 'anno', label: '批注', icon: 'pencil', run: (ctx) => showAnnoPop(ctx.raw, ctx.rect) }, ],
    });
    // 源码态：由 Monaco / textarea 主动调用 SelKit.show，不参与 DOM 选区匹配
    window.SelKit.register({
      id: 'notes-source', roots: () => [], maxText: 1200, capture: () => null, actions: [
        { id: 'ask', label: '提问', icon: 'chat', primary: true,
          run: (ctx) => noteAskOpen(ctx.raw, ctx.rect, { persist: false }) },
        { id: 'quote', label: '引用', icon: 'note', primary: true, run: (ctx) => quoteNoteDraft(ctx.raw) },
        { id: 'copy', label: '复制', icon: 'copy', primary: true, run: (ctx) => copyPlainText(ctx.raw.copy_text || ctx.raw.quote) },
      ],
    });
  }
  function copyPlainText(text) {
    const t = String(text || '');
    if (!t) return;
    copyText(t).then((ok) => toast(ok ? '已复制' : '复制失败', ok ? undefined : 'error'));
  }
  async function quoteNoteDraft(draft) {
    if (!draft || !draft.quote) return;
    noteAnnoDraft = draft;
    if (typeof addQuote !== 'function') { toast('当前界面不支持引用', 'error'); return; }
    addQuote(draft.quote, '笔记《' + noteTitle() + '》');
    if (!isDockedOpen()) {
      try { await closeNotesModal(); } catch (e) { /* 保存失败也让引用生效 */ }
    }
    const input = $0('#input');
    if (input) input.focus();
    toast(isDockedOpen() ? '已引用到对话（笔记保持打开）' : '已引用到对话，直接提问即可');
  }
  function noteAskOpen(draft, rect, opts) {
    if (!draft || !String(draft.quote || '').trim()) return;
    if (!window.AskKit) { toast('问答面板未加载，请刷新页面', 'error'); return; }
    const path = WS.current || '';
    if (!path) return;
    const o = opts || {};
    const ask = {
      scope: 'doc:notes:' + path, source: 'notes',
      selection: { kind: 'note', text: draft.quote, prefix: draft.prefix, suffix: draft.suffix,
                   nth: draft.nth, title: noteTitle(), path: path },
      anchor: 'note:' + path + ':' + draft.nth + '|' + String(draft.quote || '').slice(0, 40),
      label: '笔记《' + noteTitle() + '》', quote: draft.quote, title: '划词问答', rect: rect || draft.rect, onQuote: (text) => {
        if (typeof addQuote !== 'function') { toast('当前界面不支持引用', 'error'); return; }
        addQuote(text, '笔记问答《' + noteTitle() + '》');
        window.AskKit.close();
        if (isDockedOpen()) {
          const input = $0('#input');
          if (input) input.focus();
        } else {
          closeNotesModal().then(() => { const input = $0('#input'); if (input) input.focus(); });
        }
        toast('已引用到对话');
      },
    };
    // 源码是 Markdown 原文，批注锚点落在渲染文本上，所以源码划词不提供「存为批注」
    if (o.persist !== false) ask.persist = (qa) => saveAskAsAnno(draft, path, qa);
    window.AskKit.open(ask);
  }
  function saveAskAsAnno(draft, path, qa) {
    return AnnoKit.save('note', {
      path: path, id: '', quote: draft.quote, prefix: draft.prefix, suffix: draft.suffix,
      nth: draft.nth, question: (qa && qa.question) || '', answer: (qa && qa.answer) || '',
    }).then((r) => {
      if (!r || !r.ok) throw new Error((r && r.error) || '保存失败');
      WS.annos = r.items || [];
      renderAnnos();
      if (readBoxes().length) renderPreview();
      return true;
    });
  }
  function ensureAnnoPop() {
    if (noteAnnoPop) return noteAnnoPop;
    const el = document.createElement('div');
    el.id = 'nt-anno-pop';
    el.className = 'nt-anno-pop hidden';
    el.innerHTML = '<div class="nt-anno-quote"></div>' +
      '<textarea class="nt-anno-text" placeholder="写下你的批注…"></textarea><div class="nt-anno-acts"><button class="ghost nt-anno-del hidden">删除</button><span class="nt-anno-gap"></span>' +
        '<button class="ghost nt-anno-cancel">取消</button><button class="primary nt-anno-save">保存</button>' + '</div>';
    el.addEventListener('mousedown', (e) => e.stopPropagation());
    el.querySelector('.nt-anno-cancel').onclick = hideAnnoPop;
    el.querySelector('.nt-anno-save').onclick = saveAnnoPop;
    el.querySelector('.nt-anno-del').onclick = deleteAnnoPop;
    // 批注草稿（UX-11）：输入时按「笔记 + 锚点」保存，重开时询问恢复
    const ta = el.querySelector('.nt-anno-text');
    ta.addEventListener('input', () => {
      if (!window.gmDraftStore || !el.dataset.draftKey) return;
      clearTimeout(annoDraftTimer);
      annoDraftTimer = setTimeout(() => {
        const v = ta.value;
        if (!v.trim() || (noteAnnoDraft && v === (noteAnnoDraft.comment || ''))) {
          window.gmDraftStore.remove('anno', el.dataset.draftKey);
          return;
        }
        window.gmDraftStore.save('anno', el.dataset.draftKey, { text: v, quote: (noteAnnoDraft && noteAnnoDraft.quote) || '' });
      }, 500);
    });
    ($0('#notes-modal') || document.body).appendChild(el);
    noteAnnoPop = el;
    return el;
  }
  let annoDraftTimer = 0;
  function hideAnnoPop() {
    if (noteAnnoPop) noteAnnoPop.classList.add('hidden');
    noteAnnoDraft = null;
  }
  /* 批注悬停提示：按 Markdown 渲染，公式不再露出 $...$ 源码。
     原生 title 只能纯文本，所以换成自绘浮层（pointer-events: none，不挡点击）。 */
  function ensureAnnoTip() {
    if (noteAnnoTip) return noteAnnoTip;
    noteAnnoTip = document.createElement('div');
    noteAnnoTip.className = 'nt-anno-tip hidden';
    ($0('#notes-modal') || document.body).appendChild(noteAnnoTip);
    document.addEventListener('mouseover', (e) => {
      if (!(e.target && e.target.closest && e.target.closest('mark.nt-anno'))) hideAnnoTip();
    });
    document.addEventListener('scroll', hideAnnoTip, true);
    return noteAnnoTip;
  }
  function hideAnnoTip() {
    if (noteAnnoTip) noteAnnoTip.classList.add('hidden');
  }
  function showAnnoTip(a, anchor) {
    const tip = ensureAnnoTip();
    const src = String((a && a.comment) || '');
    tip.innerHTML = '<div class="nt-anno-tip-head">批注</div>' + '<div class="nt-anno-tip-body">' +
      ((typeof safeRenderMarkdown === 'function') ? safeRenderMarkdown(src) : escapeHtml(src)) + '</div>';
    tip.classList.remove('hidden');
    const w = tip.offsetWidth;
    const h = tip.offsetHeight;
    const r = anchor.getBoundingClientRect();
    const left = Math.max(8, Math.min(window.innerWidth - w - 8, r.left + r.width / 2 - w / 2));
    let top = r.top - h - 8;
    if (top < 8) top = Math.min(window.innerHeight - h - 8, r.bottom + 8);
    tip.style.left = left + 'px';
    tip.style.top = Math.max(8, top) + 'px';
  }
  function showAnnoPop(info, rect) {
    if (!info) return;
    hideAnnoTip();                       // 打开编辑弹层就收起悬停提示
    noteAnnoDraft = Object.assign({}, info);
    const pop = ensureAnnoPop();
    pop.querySelector('.nt-anno-quote').textContent = info.quote.length > 80 ? info.quote.slice(0, 80) + '…' : info.quote;
    pop.querySelector('.nt-anno-text').value = info.comment || '';
    pop.querySelector('.nt-anno-del').classList.toggle('hidden', !info.id);
    // 草稿 key：笔记路径 + 批注 id（新建时用锚点序号/引用片段兜底）
    const anchorKey = info.id || ('new-' + String(info.nth != null ? info.nth : info.quote || '').slice(0, 24));
    pop.dataset.draftKey = String(WS.current || '') + ':' + anchorKey;
    const restoreKey = pop.dataset.draftKey;
    if (window.gmDraftStore && window.gmDraftStore.load('anno', restoreKey)) {
      setTimeout(() => {
        if (!noteAnnoPop || noteAnnoPop.dataset.draftKey !== restoreKey) return;
        window.gmDraftStore.askRestore('anno', restoreKey, {
          title: '恢复未保存的批注草稿？',
          summary: (d) => '内容：' + String(d.text || '').slice(0, 60),
        }).then((data) => {
          if (!data || !noteAnnoPop || noteAnnoPop.dataset.draftKey !== restoreKey) return;
          noteAnnoPop.querySelector('.nt-anno-text').value = data.text || '';
          toast('已恢复批注草稿');
        }).catch(() => {});
      }, 30);
    }
    pop.classList.remove('hidden');
    const w = Math.min(360, window.innerWidth - 24);
    pop.style.width = w + 'px';
    const h = pop.offsetHeight || 150;
    const left = Math.max(8, Math.min(window.innerWidth - w - 8, rect.left));
    let top = rect.bottom + 8;
    if (top + h > window.innerHeight - 8) top = Math.max(8, rect.top - h - 8);
    pop.style.left = left + 'px';
    pop.style.top = top + 'px';
    setTimeout(() => pop.querySelector('.nt-anno-text').focus(), 0);
  }
  async function saveAnnoPop() {
    const pop = noteAnnoPop;
    if (!pop || !noteAnnoDraft || !WS.current) return;
    const comment = pop.querySelector('.nt-anno-text').value.trim();
    if (!comment) { toast('批注内容不能为空'); return; }
    const r = await AnnoKit.save('note', {
      path: WS.current, id: noteAnnoDraft.id || '', quote: noteAnnoDraft.quote, prefix: noteAnnoDraft.prefix,
      suffix: noteAnnoDraft.suffix, nth: noteAnnoDraft.nth, comment: comment,
    });
    if (!r || !r.ok) { toast('保存失败：' + ((r && r.error) || '')); return; }
    if (window.gmDraftStore && pop.dataset.draftKey) window.gmDraftStore.remove('anno', pop.dataset.draftKey);
    WS.annos = r.items || [];
    hideAnnoPop();
    if (readBoxes().length) renderPreview();
    renderAnnos();
    toast('批注已保存');
  }
  async function deleteAnnoPop() {
    if (!noteAnnoDraft || !noteAnnoDraft.id || !WS.current) return;
    if (!(await AnnoKit.confirmDelete())) return;
    const r = await AnnoKit.remove('note', { path: WS.current, id: noteAnnoDraft.id });
    if (!r || !r.ok) { toast('删除失败'); return; }
    if (window.gmDraftStore && noteAnnoPop && noteAnnoPop.dataset.draftKey) {
      window.gmDraftStore.remove('anno', noteAnnoPop.dataset.draftKey);
    }
    WS.annos = r.items || [];
    hideAnnoPop();
    if (readBoxes().length) renderPreview();
    renderAnnos();
    toast('批注已删除');
  }
  function wireAnnotations() {
    const wrap = $0('#nt-edit-wrap');
    if (!wrap) return;
    registerNoteSelection();
    wrap.addEventListener('mouseover', (e) => {
      const mark = e.target.closest && e.target.closest('mark.nt-anno');
      if (!mark) return;
      const a = (WS.annos || []).find((x) => x.id === mark.dataset.id);
      if (a) showAnnoTip(a, mark);
    });
    wrap.addEventListener('click', (e) => {
      const link = e.target.closest('a.wikilink');
      if (link && link.closest('.nt-read-box')) {
        e.preventDefault();
        const name = link.dataset.note || '';
        const path = resolveNotePath(name);
        if (path) { openNote(path); return; }
        const clean = name.replace(/[\\/:*?"<>|]/g, '').trim();
        if (clean) newNote(clean + '.md');
        return;
      }
      const mark = e.target.closest('mark.nt-anno');
      if (!mark) return;
      const a = (WS.annos || []).find((x) => x.id === mark.dataset.id);
      if (a) showAnnoPop(a, mark.getBoundingClientRect());
    });
    document.addEventListener('mousedown', (e) => {
      if (e.target.closest('.selbar') || e.target.closest('.selbar-more-menu') ||
          e.target.closest('#nt-anno-pop') || e.target.closest('.askkit')) return;
      if (noteAnnoPop) noteAnnoPop.classList.add('hidden');
    });
  }
  /* ---------------- 图谱 ---------------- */
  function drawGraph() {
    const el = $0('#nt-graph');
    if (!el || el.classList.contains('hidden')) return;
    const view = WS.graphNet ? (() => {
      try { return { pos: WS.graphNet.getViewPosition(), scale: WS.graphNet.getScale() }; }
      catch (e) { return null; }
    })() : null;
    if (WS.graphNet) { try { WS.graphNet.destroy(); } catch (e) { /* 忽略 */ } WS.graphNet = null; }
    const g = WS.graph || { nodes: [], edges: [] };
    if (!window.vis || !window.vis.Network || !window.vis.DataSet) {
      el.innerHTML = '<p class="hint nt-pane-hint">图谱库 vis-network 未加载。</p>';
      return;
    }
    el.innerHTML = '';
    if (!g.nodes.length) {
      el.innerHTML = '<p class="hint nt-pane-hint">还没有笔记。用 [[双链]] 互相关联后，这里会长出关系网络。</p>';
      return;
    }
    const th = graphTheme();
    const cur = WS.current;
    // UX-19 大图降级：超过上限只绘制连接最多的子图；减弱动效 / 低功耗设备减少物理迭代
    const gLimit = typeof gmGraphDegradeLimit === 'function'
      ? gmGraphDegradeLimit(g.nodes, g.edges, { maxNodes: 240, keep: [cur].filter(Boolean) })
      : { nodes: g.nodes, edges: g.edges, hiddenNodes: 0, hiddenEdges: 0, degraded: false };
    const drawNodes = gLimit.nodes;
    const drawEdges = gLimit.edges;
    const gReduce = (typeof gmGraphReduceMotion === 'function' && gmGraphReduceMotion())
      || (typeof gmGraphLowPower === 'function' && gmGraphLowPower());
    const activeColor = { background: th.accentSoft, border: th.accent,
                          highlight: { background: th.accentSoft, border: th.accent },
                          hover: { background: th.accentSoft, border: th.accent } };
    const nodes = drawNodes.map((n) => {
      const missing = !!n.missing;
      const active = n.id === cur;
      const o = {
        id: n.id, label: missing ? (n.label + ' ?') : n.label, shape: 'dot',
        size: active ? 22 : (missing ? 12 : 16), borderWidth: 2,
        font: { color: th.font, size: 13, strokeWidth: 3, strokeColor: th.labelBg }, color: missing
          ? { background: th.warnSoft, border: th.warn, highlight: { background: th.warnSoft, border: th.warn },
              hover: { background: th.warnSoft, border: th.warn } }
          : (active ? activeColor : graphNodeColor(null, th)),
      };
      if (missing) o.shapeProperties = { borderDashes: [4, 4] };
      const p = WS.positions[n.id];
      if (p && typeof p.x === 'number') { o.x = p.x; o.y = p.y; }
      return o;
    });
    const edges = drawEdges.map((e) => ({
      id: e.id, from: e.from, to: e.to, color: { color: th.edge, highlight: th.edge, hover: th.edge },
      arrows: { to: { enabled: true, scaleFactor: 0.6 } }, width: 1.5,
    }));
    const canStatic = (gLimit.degraded || gReduce)
      && nodes.length > 0 && nodes.every((n) => typeof n.x === 'number' && typeof n.y === 'number');
    try {
      const ds = { nodes: new vis.DataSet(nodes), edges: new vis.DataSet(edges) };
      WS.graphNet = new vis.Network(el, ds, {
        physics: canStatic ? { enabled: false }
          : { stabilization: { enabled: true, iterations: (gLimit.degraded || gReduce) ? 60 : 150 },
              barnesHut: { gravitationalConstant: -6000, springLength: 120 } },
        interaction: { hover: !gLimit.degraded }, locale: 'cn', locales: VIS_LOCALES,
      });
      WS.graphNet._ds = ds;
      if (typeof gmGraphMountSummary === 'function') {
        gmGraphMountSummary(el, g.nodes || [], g.edges || [], {
          title: '笔记关系图谱',
          note: gLimit.degraded
            ? ('节点 / 连线较多，已降级为只绘制连接最多的 ' + drawNodes.length + ' 个节点（原 ' + (g.nodes || []).length + ' 个）'
              + (gReduce ? '，并减少物理迭代' : '') + '。')
            : (gReduce ? '已按减弱动效 / 低功耗设备减少物理迭代。' : ''),
        });
      }
      WS.graphNet.on('stabilized', () => captureGraphPositions());
      WS.graphNet.on('dragEnd', (p) => captureGraphPositions(p.nodes));
      WS.graphNet.on('click', (p) => {
        if (!p.nodes || !p.nodes.length) return;
        const id = p.nodes[0];
        if (String(id).indexOf('missing:') === 0) {
          const nd = (WS.graph.nodes || []).find((x) => x.id === id);
          newNote(((nd ? nd.label : '') + '.md').replace(/[\\/:*?"<>|]/g, ''));
        } else openNote(id);
      });
      if (view) { try { WS.graphNet.moveTo({ position: view.pos, scale: view.scale }); } catch (e) { /* 忽略 */ } }
    } catch (err) {
      WS.graphNet = null;
      el.innerHTML = '<p class="hint nt-pane-hint">图谱渲染失败：' +
        escapeHtml(err && err.message ? err.message : String(err)) + '</p>';
    }
  }
  function captureGraphPositions(ids) {
    if (!WS.graphNet) return;
    let pos = {};
    try { pos = WS.graphNet.getPositions(ids || undefined); } catch (e) { return; }
    Object.keys(pos).forEach((k) => { WS.positions[k] = pos[k]; });
  }
  function highlightGraphNode(path) {
    if (!WS.graphNet || !WS.graphNet._ds) return;
    const th = graphTheme();
    const activeColor = { background: th.accentSoft, border: th.accent,
                          highlight: { background: th.accentSoft, border: th.accent },
                          hover: { background: th.accentSoft, border: th.accent } };
    (WS.graph.nodes || []).forEach((n) => {
      if (n.missing) return;
      try {
        WS.graphNet._ds.nodes.update({
          id: n.id, size: n.id === path ? 22 : 16, color: n.id === path ? activeColor : graphNodeColor(null, th),
        });
      } catch (e) { /* 忽略 */ }
    });
  }
  /* ---------------- Markdown 纠错（复用 mdlint） ---------------- */
  function lintEnabled() {
    try { return localStorage.getItem(LINT_KEY) !== '0'; } catch (e) { return true; }
  }
  function lintSchedule() {
    clearTimeout(WS.lintTimer);
    if (!lintEnabled() || !WS.current || !window.MDLint) {
      lintItems = [];
      renderLint();
      lintApplyMarkers();
      return;
    }
    WS.lintTimer = setTimeout(lintRun, 420);
  }
  function lintRun() {
    if (!lintEnabled() || !WS.current || !window.MDLint) {
      lintItems = [];
      renderLint();
      lintApplyMarkers();
      return;
    }
    try {
      lintItems = MDLint.lint(currentMarkdown(), { noteNames: Object.keys(notesNameIndex()) });
    } catch (e) {
      lintItems = [];
      if (window.console) console.error('[mdlint] 检查失败', e);
    }
    renderLint();
    lintApplyMarkers();
  }
  /* 把同一份诊断写进 Monaco：源码模式下的波浪线 + 悬停说明（与 IDE 一致） */
  function lintApplyMarkers() {
    if (!srcEditor || !srcMonacoLib) return;
    const model = srcEditor.getModel();
    if (!model) return;
    const on = lintEnabled();
    const markers = (on ? lintItems : []).map((it) => {
      const col = Math.max(1, it.col || 1);
      return {
        severity: it.severity === 'error' ? 8 : (it.severity === 'info' ? 1 : 4),
        message: it.message + (it.rule ? '  [' + it.rule + ']' : ''), source: 'markdown', code: it.rule || '',
        startLineNumber: it.line + 1, startColumn: col, endLineNumber: (it.endLine != null ? it.endLine : it.line) + 1,
        endColumn: Math.max(col + 1, it.endCol || (col + 1)),
      };
    });
    try { srcMonacoLib.editor.setModelMarkers(model, 'markdown', markers); } catch (e) { /* 忽略 */ }
  }
  function renderLint() {
    const btn = $0('#nt-lint');
    const on = lintEnabled();
    if (btn) {
      btn.classList.toggle('on', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
      btn.title = on ? 'Markdown 纠错：已开启（点击关闭）' : 'Markdown 纠错：已关闭（点击开启）';
    }
    const n = on ? lintItems.length : 0;
    const b = $0('#nt-lint-n');
    if (b) b.textContent = n ? String(n) : '';
    const box = $0('#nt-lint-box');
    if (!box) return;
    const editable = paneModes().some((m) => m === 'edit' || m === 'source');
    const show = on && !!WS.current && editable && lintItems.length > 0;
    box.classList.toggle('hidden', !show);
    if (!show) { box.innerHTML = ''; return; }
    const fixable = lintItems.filter((x) => x.fix).length;
    const head = '<div class="nt-lint-head"><b>⚠ ' + lintItems.length + '</b> 处问题' +
      (fixable ? '<button class="nt-lint-fix" data-lint-fix-all>全部修正（' + fixable + '）</button>' : '') +
      '<button class="nt-lint-collapse" data-lint-collapse>' + (lintCollapsed ? '展开' : '收起') + '</button></div>';
    if (lintCollapsed) { box.innerHTML = head; return; }
    box.innerHTML = head + '<div class="nt-lint-list">' + lintItems.map((it, i) => {
      const ico = it.severity === 'error' ? '✖' : (it.severity === 'warning' ? '⚠' : 'ⓘ');
      return '<div class="nt-lint-row ' + it.severity + '" data-lint-row="' + i + '">' +
        '<span class="nt-lint-ico">' + ico + '</span>' + '<span class="nt-lint-msg">' + escapeHtml(it.message) + '</span>' +
        '<span class="nt-lint-line">L' + (it.line + 1) + '</span>' +
        (it.fix ? '<button class="nt-lint-fix-one" data-lint-fix="' + i + '" title="只修正这一条">修复</button>' : '') + '</div>';
    }).join('') + '</div>';
  }
  function lintGoto(it) {
    if (!it) return;
    if (!sourceVisible()) setView('source');
    const line = Math.max(1, (it.line || 0) + 1);
    const col = Math.max(1, it.col || 1);
    if (srcEditor) {
      const endCol = Math.max(col + 1, it.endCol || (col + 1));
      srcEditor.revealLineInCenter(line);
      srcEditor.setSelection({
        startLineNumber: line, startColumn: col, endLineNumber: (it.endLine != null ? it.endLine : it.line) + 1,
        endColumn: endCol,
      });
      srcEditor.focus();
      return;
    }
    const ta = taNode();
    if (!ta) return;
    const lines = ta.value.split('\n');
    let off = 0;
    for (let i = 0; i < it.line; i++) off += (lines[i] || '').length + 1;
    const start = off + col - 1;
    const end = start + Math.max(1, (it.endCol || col + 1) - col);
    ta.focus();
    try { ta.setSelectionRange(start, Math.min(end, ta.value.length)); } catch (e) { /* 忽略 */ }
    const lh = parseFloat(getComputedStyle(ta).lineHeight) || 24;
    ta.scrollTop = Math.max(0, (it.line + 0.5) * lh - ta.clientHeight / 2);
  }
  function lintApply(items) {
    if (!window.MDLint) return;
    const r = MDLint.fixAll(currentMarkdown(), items || []);
    if (!r || r.fixed <= 0 || r.text === currentMarkdown()) { toast('没有可自动修正的问题'); return; }
    setMarkdownBoth(r.text);
    scheduleSave();
    lintRun();
    if (readBoxes().length) renderPreview();
    renderOutline();
    updateStats();
    toast('已修正 ' + r.fixed + ' 处');
  }
  /* ---------------- 新建 / 重命名 / 移动 / 删除 ---------------- */
  async function newNote(pathArg, dir) {
    let path = pathArg;
    // 未指定位置时跟随当前笔记所在目录，避免每次都落到根目录
    let baseDir = dir || '';
    if (!path) {
      if (!baseDir && WS.current) baseDir = WS.current.split('/').slice(0, -1).join('/');
      const tip = baseDir ? `（默认建在「${baseDir}/」）` : '';
      const name = await appPrompt('新笔记标题' + tip + '（可写 文件夹/子标题 建到子目录）');
      if (!name || !name.trim()) return;
      path = name.trim();
    }
    if (baseDir && path.indexOf('/') < 0) path = baseDir.replace(/\\/g, '/') + '/' + path;
    if (!/\.md$/i.test(path)) path += '.md';
    const r = await api('/api/notes/new', { path: path });
    if (!r || !r.ok) {
      if (r && r.path) { await loadNotes(); await openNote(r.path); toast('该笔记已存在，已为你打开'); return; }
      toast('新建失败：' + ((r && r.error) || ''));
      return;
    }
    WS.tree = r.tree;
    WS.graph = r.graph;
    if (baseDir) revealDir(baseDir);
    renderTree();
    refreshMainGraphIfActive();
    await openNote(r.path);
    if (paneModes().indexOf('edit') < 0) setView('edit');
    if (editor) editor.focusBlock(0, false);
  }
  async function newFolder(parent) {
    const name = await appPrompt('新文件夹名称（可写 一级/二级）');
    if (!name || !name.trim()) return;
    const path = parent ? parent + '/' + name.trim() : name.trim();
    const r = await api('/api/notes/folder/new', { path: path });
    if (!r || !r.ok) { toast('新建文件夹失败：' + ((r && r.error) || '')); return; }
    WS.tree = r.tree;
    WS.graph = r.graph;
    const clean = path.replace(/\\/g, '/');
    WS.openDirs.add(clean);
    if (parent) revealDir(parent);
    saveOpenDirs();
    renderTree();
    refreshMainGraphIfActive();
    toast('已创建文件夹');
  }
  async function renamePath(path) {
    if (!path) return;
    if (findRow(path)) { beginRename(path); return; }
    const cur = noteTitleOf(path);
    const name = await appPrompt('重命名为（会自动更新其它笔记里的 [[旧名]] 链接）', cur);
    if (!name || !name.trim() || name.trim() === cur) return;
    await applyRename(path, name.trim());
  }
  function moveNote(path) {
    movePaths([path]);
  }
  function deleteNote(path) {
    deletePaths([path]);
  }
  function exportNote() {
    if (!WS.current) { toast('先打开一篇笔记'); return; }
    const name = noteTitle() + '.md';
    downloadText(currentMarkdown(), name, 'text/markdown;charset=utf-8');
    toast('已导出 ' + name);
  }
  /* ---------------- 快速打开 ---------------- */
  function quickOpen() {
    const pop = $0('#nt-quick');
    const input = $0('#nt-quick-input');
    if (!pop || !input) return;
    pop.classList.remove('hidden');
    input.value = '';
    WS.quickIndex = 0;
    renderQuick('');
    setTimeout(() => input.focus(), 0);
  }
  function closeQuick() {
    const pop = $0('#nt-quick');
    if (pop) pop.classList.add('hidden');
  }
  function quickActions() {
    const has = !!WS.current;
    const pinned = has && pins().indexOf(WS.current) >= 0;
    return [{ kind: 'act', key: 'new', label: '新建笔记', hint: 'Ctrl+N' },
      { kind: 'act', key: 'new-folder', label: '新建文件夹', hint: '' },
      { kind: 'act', key: 'save', label: '立即保存', hint: 'Ctrl+S' },
      { kind: 'act', key: 'rename', label: '重命名当前笔记', hint: 'F2', disabled: !has },
      { kind: 'act', key: 'pin', label: pinned ? '取消置顶当前笔记' : '置顶当前笔记', hint: '', disabled: !has },
      { kind: 'act', key: 'view-edit', label: '切换到编辑视图', hint: '', disabled: !has },
      { kind: 'act', key: 'view-reading', label: '切换到阅读视图', hint: '', disabled: !has },
      { kind: 'act', key: 'view-source', label: '切换到源码视图', hint: 'Ctrl+E', disabled: !has },
      { kind: 'act', key: 'split', label: '切换分栏', hint: '', disabled: !has },
      { kind: 'act', key: 'side', label: '显示 / 隐藏侧栏', hint: '', disabled: !has },
      { kind: 'act', key: 'export', label: '导出当前笔记', hint: '', disabled: !has },
      { kind: 'act', key: 'delete', label: '删除当前笔记', hint: 'Delete', disabled: !has, danger: true }, ];
  }
  function quickMatches(q) {
    const low = String(q || '').toLowerCase();
    const onlyActs = low.charAt(0) === '>';
    const term = onlyActs ? low.slice(1) : low;
    const out = [];
    if (!onlyActs) {
      flatten(WS.tree).forEach((f) => {
        const name = f.name.toLowerCase();
        const path = f.path.toLowerCase();
        let score = -1;
        if (!term) score = 0;
        else if (name === term) score = 100;
        else if (name.indexOf(term) === 0) score = 80;
        else if (name.indexOf(term) >= 0) score = 60;
        else if (path.indexOf(term) >= 0) score = 40;
        if (score >= 0) out.push({ kind: 'note', f: f, score: score });
      });
      out.sort((a, b) => b.score - a.score || a.f.name.localeCompare(b.f.name));
    }
    if (onlyActs || term) {
      quickActions().forEach((a) => {
        if (a.disabled) return;
        if (term && a.label.toLowerCase().indexOf(term) < 0) return;
        out.push({ kind: 'act', key: a.key, label: a.label, hint: a.hint, danger: a.danger, score: 50 });
      });
    }
    return out.slice(0, 14);
  }
  function runQuickItem(it) {
    if (!it) return;
    closeQuick();
    if (it.kind === 'note') { openNote(it.f.path); return; }
    const k = it.key;
    if (k === 'new') newNote();
    else if (k === 'new-folder') newFolder('');
    else if (k === 'save') saveNoteNow();
    else if (k === 'rename') renamePath(WS.current);
    else if (k === 'pin') {
      const list = pins();
      const i = list.indexOf(WS.current);
      if (i >= 0) list.splice(i, 1); else list.unshift(WS.current);
      lsSet(PIN_KEY, list);
      renderTree();
    } else if (k === 'view-edit') setView('edit');
    else if (k === 'view-reading') setView('reading');
    else if (k === 'view-source') setView('source');
    else if (k === 'split') toggleSplit();
    else if (k === 'side') toggleDrawer('side');
    else if (k === 'export') exportNote();
    else if (k === 'delete') deleteNote(WS.current);
  }
  function renderQuick(q) {
    const box = $0('#nt-quick-list');
    if (!box) return;
    const list = quickMatches(q);
    if (!list.length) { box.innerHTML = '<div class="hint">没有匹配的笔记或操作。</div>'; return; }
    if (WS.quickIndex >= list.length) WS.quickIndex = 0;
    box.innerHTML = list.map((it, i) => {
      const on = i === WS.quickIndex ? ' on' : '';
      if (it.kind === 'note') {
        return '<div class="nt-quick-row' + on + '" data-i="' + i + '"><b>' +
          escapeHtml(it.f.name) + '</b><span>' + escapeHtml(it.f.path) + '</span></div>';
      }
      return '<div class="nt-quick-row nt-quick-act' + on + (it.danger ? ' danger' : '') +
        '" data-i="' + i + '"><b>' + escapeHtml(it.label) + '</b><span>' + escapeHtml(it.hint || '操作') + '</span></div>';
    }).join('');
    box.querySelectorAll('.nt-quick-row').forEach((row) => {
      row.onclick = () => runQuickItem(list[Number(row.dataset.i)]);
    });
  }
  /* ---------------- 分栏拖拽 ---------------- */
  function wireSplitter(id, side) {
    const el = $0('#' + id);
    const shell = $0('.notes-shell');
    if (!el || !shell) return;
    const varName = side === 'left' ? '--nt-left-w' : '--nt-right-w';
    const min = side === 'left' ? 200 : 240;
    const max = side === 'left' ? 360 : 420;
    const setW = (w) => {
      const val = Math.round(Math.max(min, Math.min(max, w)));
      shell.style.setProperty(varName, val + 'px');
      el.setAttribute('aria-valuenow', String(val));
      return val;
    };
    const curW = () => {
      const box = $0(side === 'left' ? '#nt-left' : '#nt-right');
      return box ? box.getBoundingClientRect().width : min;
    };
    el.setAttribute('role', 'separator');
    el.setAttribute('aria-orientation', 'vertical');
    el.setAttribute('aria-valuemin', String(min));
    el.setAttribute('aria-valuemax', String(max));
    el.tabIndex = 0;
    el.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const startX = e.clientX;
      const startW = curW();
      const move = (ev) => {
        const delta = ev.clientX - startX;
        setW(startW + (side === 'left' ? delta : -delta));
      };
      const up = () => {
        el.removeEventListener('pointermove', move);
        el.removeEventListener('pointerup', up);
        el.removeEventListener('pointercancel', up);
        try {
          localStorage.setItem('gm.notes.' + side + 'w', String(Math.round(curW())));
        } catch (err) { /* 隐私模式 */ }
      };
      el.setPointerCapture(e.pointerId);
      el.addEventListener('pointermove', move);
      el.addEventListener('pointerup', up);
      el.addEventListener('pointercancel', up);
    });
    el.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      const step = (e.key === 'ArrowLeft' ? -16 : 16) * (side === 'left' ? 1 : -1);
      const val = setW(curW() + step);
      try { localStorage.setItem('gm.notes.' + side + 'w', String(val)); } catch (err) { /* 忽略 */ }
    });
    el.addEventListener('dblclick', () => {
      shell.style.removeProperty(varName);
      try { localStorage.removeItem('gm.notes.' + side + 'w'); } catch (err) { /* 忽略 */ }
    });
    el.setAttribute('aria-valuenow', String(Math.round(curW())));
  }
  function restoreWidths() {
    const shell = $0('.notes-shell');
    if (!shell) return;
    try {
      const lw = Number(localStorage.getItem('gm.notes.leftw')) || 0;
      const rw = Number(localStorage.getItem('gm.notes.rightw')) || 0;
      if (lw) shell.style.setProperty('--nt-left-w', lw + 'px');
      if (rw) shell.style.setProperty('--nt-right-w', rw + 'px');
    } catch (e) { /* 忽略 */ }
  }
  /* ---------------- 打开 / 关闭工作区 ---------------- */
  function showNoNote() {
    WS.openSeq += 1;
    endLoading();
    WS.current = '';
    state.noteCurrent = '';
    WS.dirty = false;
    WS.baseRev = '';
    WS.conflict = null;
    hideNoteBanner();
    applyContent('');
    renderPath('');
    $0('#nt-empty').classList.remove('hidden');
    $0('#nt-loading').classList.add('hidden');
    const ed = edNode();
    const ta = taNode();
    const tb = $0('#nb-toolbar');
    if (ed) ed.classList.add('hidden');
    if (ta) ta.classList.add('hidden');
    if (tb) tb.classList.add('hidden');
    $0('#nt-edit-wrap').classList.add('hidden');
    $0('#nt-split-bar').classList.add('hidden');
    $0('#nt-lint-box').classList.add('hidden');
    setSaveState('');
    renderBacklinks([]);
    renderAnnos();
    renderOutline();
    renderDockFiles();
    updateRefNoteBtn();
  }
  /* ---------------- 停靠 / 全屏 ----------------
     默认停靠右侧：对话留在左边，笔记不挡路；全屏只作为「专注」。
     窄屏直接回退全屏，保证编辑区可用。 */
  function notesVisible() {
    const m = $0('#notes-modal');
    return !!m && !m.classList.contains('hidden');
  }
  function isDockedOpen() {
    const m = $0('#notes-modal');
    return !!m && !m.classList.contains('hidden') && m.classList.contains('notes-dock');
  }
  function dockCapable() {
    return !(window.matchMedia && window.matchMedia('(max-width: 900px)').matches);
  }
  function wantDock() {
    return dockCapable() && lsGet(DOCK_KEY, true) !== false;
  }
  function clampDockW(w) {
    const max = Math.max(DOCK_MIN, Math.min(760, window.innerWidth - 360));
    return Math.round(Math.max(DOCK_MIN, Math.min(Number(w) || 420, max)));
  }
  function applyDockWidth() {
    const w = clampDockW(lsGet(DOCKW_KEY, 420));
    document.documentElement.style.setProperty('--note-dock-w', w + 'px');
    return w;
  }
  function syncDockRoot() {
    const m = $0('#notes-modal');
    const on = !!m && !m.classList.contains('hidden') && m.classList.contains('notes-dock');
    document.documentElement.classList.toggle('notes-docked', on);
  }
  /* ---------------- 侧栏抽屉 / 格式菜单 ---------------- */
  function closeDrawers() {
    const body = $0('#notes-modal .notes-body');
    if (body) body.classList.remove('side-open', 'left-open');
    ['#nt-side-toggle', '#nt-dock-side', '#nt-left-toggle'].forEach((s) => {
      const b = $0(s);
      if (b) b.setAttribute('aria-expanded', 'false');
    });
  }
  function toggleDrawer(kind) {
    const body = $0('#notes-modal .notes-body');
    if (!body) return;
    const cls = kind === 'left' ? 'left-open' : 'side-open';
    const on = !body.classList.contains(cls);
    body.classList.remove('side-open', 'left-open');
    if (on) body.classList.add(cls);
    const side = on && kind !== 'left';
    const left = on && kind === 'left';
    ['#nt-side-toggle', '#nt-dock-side'].forEach((s) => {
      const b = $0(s);
      if (b) b.setAttribute('aria-expanded', side ? 'true' : 'false');
    });
    const lb = $0('#nt-left-toggle');
    if (lb) lb.setAttribute('aria-expanded', left ? 'true' : 'false');
  }
  const NB_MENUS = {
    heading: [{ type: 'h1', label: '标题 1', hint: '# ' }, { type: 'h2', label: '标题 2', hint: '## ' },
      { type: 'h3', label: '标题 3', hint: '### ' }, { type: 'p', label: '正文', hint: '无格式' }, ], list: [
      { type: 'ul', label: '无序列表', hint: '- ' }, { type: 'ol', label: '有序列表', hint: '1. ' },
      { type: 'task', label: '待办', hint: '- [ ] ' }, ], more: [{ type: 'quote', label: '引用', hint: '> ' },
      { type: 'code', label: '代码块', hint: '```' },
      { type: 'hr', label: '分割线', hint: '---' }, { cmd: 'wikilink', label: '插入双链', hint: '[[ ]]' }, ],
  };
  function closeNbMenu() {
    const el = WS.menuEl;
    if (!el) return;
    el.remove();
    WS.menuEl = null;
    if (el._outside) document.removeEventListener('pointerdown', el._outside, true);
    $$0('.nb-toolbar button[aria-haspopup]').forEach((b) => b.setAttribute('aria-expanded', 'false'));
  }
  function openNbMenu(anchor, kind) {
    if (!anchor || !editor) return;
    if (WS.menuEl && WS.menuEl._anchor === anchor) { closeNbMenu(); return; }
    closeNbMenu();
    const items = NB_MENUS[kind] || [];
    const el = document.createElement('div');
    el.className = 'nb-menu';
    el._anchor = anchor;
    el.innerHTML = items.map((it) => '<button type="button" data-nbtype="' +
      (it.type || '') + '" data-nbcmd="' + (it.cmd || '') + '"><b>' +
      escapeHtml(it.label) + '</b><span>' + escapeHtml(it.hint) + '</span></button>').join('');
    document.body.appendChild(el);
    el.addEventListener('mousedown', (e) => e.preventDefault());
    el.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      if (b.dataset.nbcmd) editor.applyInline(b.dataset.nbcmd);
      else if (b.dataset.nbtype) editor.setType(b.dataset.nbtype);
      closeNbMenu();
    });
    const r = anchor.getBoundingClientRect();
    const w = el.offsetWidth || 184;
    el.style.left = Math.max(8, Math.min(r.left, window.innerWidth - w - 8)) + 'px';
    el.style.top = Math.round(r.bottom + 6) + 'px';
    WS.menuEl = el;
    anchor.setAttribute('aria-expanded', 'true');
    el._outside = (ev) => { if (!el.contains(ev.target) && ev.target !== anchor) closeNbMenu(); };
    document.addEventListener('pointerdown', el._outside, true);
  }
  function renderDockFiles() {
    const btn = $0('#nt-dock-file-btn');
    const name = $0('#nt-dock-file-name');
    if (!btn || !name) return;
    name.textContent = WS.current ? noteTitleOf(WS.current) : '选择笔记';
    btn.title = WS.current || '切换笔记';
  }
  /* ---------------- 停靠态的紧凑切换菜单（置顶 / 最近 / 搜索全部 / 新建） ---------------- */
  let dockPickOutside = null;
  function closeDockPick() {
    const el = $0('#nt-dock-pick');
    if (el) el.classList.add('hidden');
    if (dockPickOutside) {
      document.removeEventListener('pointerdown', dockPickOutside, true);
      dockPickOutside = null;
    }
  }
  function dockPickRow(f) {
    const on = f.path === WS.current ? ' on' : '';
    return '<button type="button" class="nt-dock-row' + on + '" role="menuitem" data-path="'
      + escapeHtml(f.path) + '">' + icon('note') + '<span>' + escapeHtml(f.name) + '</span></button>';
  }
  function openDockPick() {
    const el = $0('#nt-dock-pick');
    const btn = $0('#nt-dock-file-btn');
    if (!el || !btn) return;
    if (!el.classList.contains('hidden')) { closeDockPick(); return; }
    const files = flatten(WS.tree);
    const byPath = {};
    files.forEach((f) => { byPath[f.path] = f; });
    const pinList = pins().filter((p) => byPath[p]).map((p) => byPath[p]);
    const recentList = recents().filter((p) => byPath[p] && pins().indexOf(p) < 0)
      .map((p) => byPath[p]).slice(0, 6);
    const rows = [];
    if (pinList.length) {
      rows.push('<div class="nt-dock-group">置顶</div>');
      pinList.forEach((f) => rows.push(dockPickRow(f)));
    }
    if (recentList.length) {
      rows.push('<div class="nt-dock-group">最近</div>');
      recentList.forEach((f) => rows.push(dockPickRow(f)));
    }
    if (!pinList.length && !recentList.length) files.slice(0, 6).forEach((f) => rows.push(dockPickRow(f)));
    if (files.length) rows.push('<div class="nt-dock-sep"></div>');
    rows.push('<button type="button" class="nt-dock-row" role="menuitem" data-act="all">'
      + icon('search') + '<span>搜索全部…</span></button>');
    rows.push('<button type="button" class="nt-dock-row" role="menuitem" data-act="new">'
      + icon('file-plus') + '<span>新建笔记</span></button>');
    el.innerHTML = rows.join('');
    const r = btn.getBoundingClientRect();
    el.style.left = Math.max(8, Math.min(r.left, window.innerWidth - 328)) + 'px';
    el.style.top = Math.round(r.bottom + 6) + 'px';
    el.classList.remove('hidden');
    el.querySelectorAll('[data-path]').forEach((b) => {
      b.onclick = () => { closeDockPick(); openNote(b.dataset.path); };
    });
    const all = el.querySelector('[data-act="all"]');
    if (all) all.onclick = () => { closeDockPick(); quickOpen(); };
    const mk = el.querySelector('[data-act="new"]');
    if (mk) mk.onclick = () => { closeDockPick(); newNote(); };
    // 点到菜单外 / 再次点「当前笔记」都收起
    dockPickOutside = (ev) => {
      if (el.contains(ev.target) || btn.contains(ev.target)) return;
      closeDockPick();
    };
    document.addEventListener('pointerdown', dockPickOutside, true);
  }
  function applyDock(docked) {
    const m = $0('#notes-modal');
    if (!m) return;
    const on = !!docked && dockCapable();
    m.classList.toggle('notes-dock', on);
    // 停靠态不是模态：否则 focusin 约束会把焦点从聊天输入框拉回笔记
    m.setAttribute('aria-modal', on ? 'false' : 'true');
    $0('#nt-dock-file-btn').classList.toggle('hidden', !on);
    $0('#nt-dock-side').classList.toggle('hidden', !on);
    const body = $0('#notes-modal .notes-body');
    if (body) body.classList.remove('side-open', 'left-open');
    if (!on) closeDockPick();
    const btn = $0('#nt-dock');
    if (btn) {
      btn.title = on ? '展开全屏' : '停靠到右侧';
      btn.setAttribute('aria-label', btn.title);
    }
    if (on) {
      // 右侧只留一个主面板：笔记停靠会盖住搜索侧栏 / 检查器，先收起来
      if (typeof closeSearchPanel === 'function') closeSearchPanel();
      if (window.uiShell && typeof window.uiShell.closeInspector === 'function') window.uiShell.closeInspector();
    }
    if (on) applyDockWidth();
    else document.documentElement.style.removeProperty('--note-dock-w');
    renderDockFiles();
    syncDockRoot();
  }
  function wireDockResize() {
    const h = $0('#nt-dock-resize');
    if (!h || h._wired) return;
    h._wired = true;
    h.addEventListener('pointerdown', (e) => {
      if (!dockCapable() || !$0('#notes-modal').classList.contains('notes-dock')) return;
      e.preventDefault();
      const move = (ev) => {
        const w = clampDockW(window.innerWidth - ev.clientX);
        document.documentElement.style.setProperty('--note-dock-w', w + 'px');
      };
      const up = () => {
        document.removeEventListener('pointermove', move);
        document.removeEventListener('pointerup', up);
        const cur = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--note-dock-w'), 10);
        if (cur) lsSet(DOCKW_KEY, cur);
      };
      document.addEventListener('pointermove', move);
      document.addEventListener('pointerup', up);
    });
    h.addEventListener('dblclick', () => {
      lsSet(DOCKW_KEY, 420);
      applyDockWidth();
    });
  }
  /** 记录笔记面板的阅读位置（关面板时调用）。 */
  function captureNotesView() {
    const top = (sel) => {
      const el = $0(sel);
      return el ? el.scrollTop : 0;
    };
    let src = 0;
    if (srcEditor) {
      try { src = srcEditor.getScrollTop(); } catch (e) { src = 0; }
    } else {
      const ta = taNode();
      src = ta ? ta.scrollTop : 0;
    }
    const ed = edNode();
    return {
      current: WS.current, tab: WS.tab, tree: top('#nt-tree'), hits: top('#nt-hits'), outline: top('#nt-outline'),
      backlinks: top('#nt-backlinks'), annos: top('#nt-annos'), edit: ed ? ed.scrollTop : 0,
      read: readBoxes().map((b) => b.scrollTop), src: src,
    };
  }
  /** 恢复笔记面板的阅读位置；当前笔记已变（用户主动打开别的笔记）时不恢复。 */
  function applyNotesView(mem) {
    if (!mem || !notesVisible() || mem.current !== WS.current) return false;
    const setTop = (sel, v) => {
      const el = $0(sel);
      if (el && typeof v === 'number') el.scrollTop = v;
    };
    setTop('#nt-tree', mem.tree);
    setTop('#nt-hits', mem.hits);
    setTop('#nt-outline', mem.outline);
    setTop('#nt-backlinks', mem.backlinks);
    setTop('#nt-annos', mem.annos);
    const ed = edNode();
    if (ed && typeof mem.edit === 'number') ed.scrollTop = mem.edit;
    const boxes = readBoxes();
    boxes.forEach((box, i) => { box.scrollTop = (mem.read && mem.read[i]) || 0; });
    if (srcEditor) {
      try { srcEditor.setScrollTop(mem.src || 0); } catch (e) { /* Monaco 未就绪 */ }
    } else {
      const ta = taNode();
      if (ta && typeof mem.src === 'number') ta.scrollTop = mem.src;
    }
    return true;
  }
  /** 打开后分几拍恢复：字体 / 图片 / Monaco 迟到会改变可滚动高度。 */
  function restoreNotesView(mem) {
    if (!mem) return;
    const seq = ++_notesViewSeq;
    const run = () => {
      if (seq !== _notesViewSeq) return;
      applyNotesView(mem);
    };
    run();
    [80, 240, 600].forEach((d) => setTimeout(run, d));
  }
  function initNoteGraph() {
    if (WS.graphInited || !window.NoteGraph) return;
    WS.graphInited = true;
    window.NoteGraph.init({
      root: () => $0('#nt-graph-view'),
      loadData: async () => {
        const r = await api('/api/notes/graph', { rich: true, text: true });
        if (!r || !r.ok) throw new Error((r && r.error) || '图谱加载失败');
        return r.graph || { nodes: [], edges: [] };
      },
      current: () => WS.current || '',
      openNote: async (path) => {
        const returnView = WS.lastContentView || 'edit';
        await openNote(path);
        if (WS.view === 'graph' && !WS.split) setView(returnView);
      },
      createNote: (label) => {
        const clean = String(label || '').replace(/[\\/:*?"<>|]/g, '').trim() || '新笔记';
        newNote(/\.md$/i.test(clean) ? clean : clean + '.md');
      },
      toast: (msg, kind) => toast(msg, kind),
      copyText: (text) => {
        if (typeof copyText === 'function') { copyText(String(text)); return; }
        try { navigator.clipboard.writeText(String(text)); } catch (e) { /* 忽略 */ }
      },
    });
  }
  function refreshMainGraphIfActive() {
    if (window.NoteGraph && window.NoteGraph.isActive()) window.NoteGraph.refresh();
  }
  async function openNotesModal() {
    // 笔记样式按需加载（首屏不解析 notes.css）；失败不阻塞打开，但必须提示原因并给重试
    await ensureNotesCss();
    initNoteGraph();
    if (!editor) {
      editor = window.NoteBlocks.mount(edNode(), {
        onChange: onEditorChange, onWikiLink: (name) => {
          const p = resolveNotePath(name);
          if (p) openNote(p);
          else {
            const clean = String(name || '').replace(/[\\/:*?"<>|]/g, '').trim();
            if (clean) newNote(clean + '.md');
          }
        }, onSaveNow: () => saveNoteNow(), askWikiLink: () => appPrompt('双链到哪篇笔记？（输入标题）'),
        askLink: () => appPrompt('链接地址（https://…）'),
        wikiSearch: (q) => {
          const low = String(q || '').toLowerCase();
          return flatten(WS.tree).map((f) => ({ name: noteTitleOf(f.path), path: f.path }))
            .filter((it) => !low || it.name.toLowerCase().indexOf(low) >= 0).slice(0, 8);
        },
      });
      window.notesBlockEditor = editor;
    }
    restoreWidths();
    if (WS.split && window.matchMedia && window.matchMedia('(max-width: 1200px)').matches) {
      WS.split = false;                 // 窄屏只保留单栏
      saveViewPrefs();
    }
    showWithAnim($0('#notes-modal'));
    // 弹窗从 display:none 恢复后 Monaco 需要一次 layout（automaticLayout 有时要等下一帧）
    if (srcEditor) setTimeout(() => { try { srcEditor.layout(); } catch (e) { /* 忽略 */ } }, 60);
    const startGraph = !WS.split && normalizeView(WS.view) === 'graph';
    if (startGraph) {
      WS.undockForGraph = wantDock();
      applyDock(false);
    } else {
      applyDock(wantDock());
    }
    syncDockRoot();
    const docked = $0('#notes-modal').classList.contains('notes-dock');
    if (!docked) {
      const shell = $0('#notes-modal .notes-shell');
      if (shell) {
        if (!shell.hasAttribute('tabindex')) shell.setAttribute('tabindex', '-1');
        try { shell.focus({ preventScroll: true }); } catch (e) { /* 忽略 */ }
      }
    }
    await loadNotes();
    if (!WS.current) renderDockFiles();
    switchTab(WS.tab || 'outline');
    const files = flatten(WS.tree);
    if (WS.current) await openNote(WS.current);
    else if (files.length) {
      // 重新打开时回到上次看过的那篇，而不是永远打开文件树第一篇
      const byPath = new Set(files.map((f) => f.path));
      const last = recents().find((p) => byPath.has(p)) || files[0].path;
      await openNote(last);
    } else {
      showNoNote();
      if (!WS.split && normalizeView(WS.view) === 'graph') mountPanes();
    }
    updateRefNoteBtn();
    if (notesViewMem) {
      if (notesViewMem.current === WS.current) restoreNotesView(notesViewMem);
      else notesViewMem = null;           // 主动打开了别的笔记：旧位置不再适用
    }
    if (!docked && paneModes().indexOf('edit') >= 0 && editor) setTimeout(() => editor.focusBlock(0, true), 60);
  }
  async function closeNotesModal() {
    // 先确认能落盘：保存失败时给一次明确选择，避免静默丢掉未保存的修改
    const saved = await flushSave();
    if (!saved) {
      const leave = typeof appConfirm === 'function'
        ? await appConfirm('当前笔记保存失败，关闭会丢失未保存的修改。仍要关闭吗？', { okText: '丢弃并关闭', danger: true })
        : false;
      if (!leave) return;
    }
    notesViewMem = captureNotesView();   // 先记位置，再保存 / 收起（避免收尾渲染把滚动重置）
    closeQuick();
    closeDockPick();
    closeCtx();
    closePicker(null);
    closeCapturePop();
    closeNbMenu();
    closeVersions();
    closeDrawers();
    closeSourceSelection();
    if (window.SelKit) window.SelKit.close();
    const sp = $0('#nt-sort-pop');
    if (sp) sp.classList.add('hidden');
    hideAnnoPop();
    document.documentElement.classList.remove('notes-docked');
    await flushSave();
    endLoading();
    const refBtn = $0('#btn-ref-note');
    if (refBtn) refBtn.classList.add('hidden');
    hideWithAnim($0('#notes-modal'), () => {
      if (WS.graphNet) { try { WS.graphNet.destroy(); } catch (e) { /* 忽略 */ } WS.graphNet = null; }
      if (window.NoteGraph) window.NoteGraph.destroy();
    });
  }
  /* 兼容旧调用：edit → 编辑，其它 → 阅读 */
  function setNoteMode(mode) {
    setView(mode === 'edit' ? 'edit' : 'reading');
  }
  /* ---------------- 对话 ⇄ 笔记：显式捕获 / 来源回链 ----------------
     只有用户点「记入笔记 / 参考整篇」才发生数据流动：
     对话内容被显式追加到笔记；笔记内容被显式加入本轮引用。
     两边都不是实时同步，删除任何一边也不会级联删除另一边。 */
  let capOutside = null;
  let capSyncTimer = 0;
  function closeCapturePop() {
    const el = document.getElementById('nt-cap-pop');
    if (el) el.remove();
    if (capOutside) {
      document.removeEventListener('pointerdown', capOutside, true);
      capOutside = null;
    }
  }
  const CAPTURE_MAX = 30000;
  /* 笔记样式是首屏按需加载的（见 feature-loader.js 的 notes-css 组）：
     没打开过笔记面板时 notes.css 还没下载，直接建浮层 / 挂「已记入笔记」标记会变成无样式的裸节点。 */
  function ensureNotesCss() {
    if (typeof window.gmLoadGroup !== 'function') return Promise.resolve();
    let p;
    try { p = window.gmLoadGroup('notes-css'); } catch (e) { p = Promise.reject(e); }
    return p.catch((e) => {
      if (typeof toast === 'function') {
        toast('笔记样式加载失败：' + ((e && e.message) || e), 'error', {
          action: {
            label: '重试',
            run: () => window.gmLoadGroup('notes-css')
              .then(() => { if (typeof toast === 'function') toast('笔记样式已就绪', 'ok'); })
              .catch((e2) => {
                if (typeof toast === 'function') toast('笔记样式仍加载失败：' + ((e2 && e2.message) || e2), 'error');
              }),
          },
        });
      }
    });
  }
  async function capturePop(text, meta) {
    text = String(text || '').trim();
    if (!text) return toast('先选中一段内容', 'error');
    await ensureNotesCss();
    meta = meta || {};
    let clipped = false;
    if (text.length > CAPTURE_MAX) {
      text = text.slice(0, CAPTURE_MAX);
      clipped = true;
    }
    const question = String(meta.question || '').trim();
    closeCapturePop();
    const el = document.createElement('div');
    el.id = 'nt-cap-pop';
    el.className = 'nt-cap';
    const current = WS.current;
    el.innerHTML = '<div class="nt-cap-head">' + icon('note') + '记入笔记</div>' +
      (question ? '<label class="nt-cap-pair"><input type="checkbox" class="nt-cap-with-q" checked>' +
        ' 连同上一条提问</label>' : '') +
      '<textarea class="nt-cap-thought" placeholder="我的想法（可选）"></textarea><div class="nt-cap-acts">' +
        (current ? '<button type="button" data-t="current">' + icon('note') +
          '当前笔记《' + escapeHtml(noteTitle()) + '》</button>' : '') +
        '<button type="button" data-t="inbox">' + icon('folder') + '今日学习收件箱</button>' +
        '<button type="button" data-t="new">' + icon('file-plus') + '新建笔记…</button>' +
      '</div><div class="nt-cap-new hidden"><input type="text" class="nt-cap-new-title" placeholder="新笔记标题"><select class="nt-cap-new-dir" aria-label="选择保存文件夹"></select><div class="nt-cap-new-acts">' +
          '<button type="button" class="nt-cap-new-ok">创建并记入</button><button type="button" class="nt-cap-new-cancel">返回</button></div></div><div class="nt-cap-hint">只在你点选后写入一次；笔记与对话各自独立。' +
        (clipped ? ' 内容较长，已截断到 3 万字。' : '') + '</div>';
    document.body.appendChild(el);
    const place = () => {
      const r = meta.rect;
      const w = el.offsetWidth || 300;
      const h = el.offsetHeight || 220;
      let left = r ? r.right - w : window.innerWidth - w - 20;
      let top = r ? r.bottom + 8 : window.innerHeight - h - 80;
      left = Math.max(8, Math.min(left, window.innerWidth - w - 8));
      top = Math.max(8, Math.min(top, window.innerHeight - h - 8));
      el.style.left = left + 'px';
      el.style.top = top + 'px';
    };
    place();
    // 默认落点：优先上次用过的；没有记录时停靠模式默认「当前笔记」，否则「今日收件箱」。
    // 按钮加「默认」标记并聚焦，回车即可写入，连续整理时不用每次重新选。
    const lastTarget = String(lsGet(CAP_TARGET_KEY, '') || '');
    let defTarget = lastTarget === 'current' && current ? 'current' : 'inbox';
    if (!lastTarget && current && isDockedOpen()) defTarget = 'current';
    const defBtn = el.querySelector('[data-t="' + defTarget + '"]');
    if (defBtn) {
      defBtn.classList.add('is-default');
      setTimeout(() => {
        try { defBtn.focus(); } catch (e) { /* 忽略 */ }
      }, 0);
    }
    el.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      closeCapturePop();
    });
    capOutside = (ev) => {
      if (el.contains(ev.target)) return;
      // 从旁注卡片点「记入笔记」打开的浮层：回到卡片里看回答时不要顺手关掉它
      if (ev.target.closest && ev.target.closest('.askkit')) return;
      closeCapturePop();
    };
    document.addEventListener('pointerdown', capOutside, true);
    const collectBody = () => {
      const thought = el.querySelector('.nt-cap-thought').value.trim();
      // 「连同上一条提问」：把问答拼成一段再写入；超长只截尾部，弹层里已提示
      const pairBox = el.querySelector('.nt-cap-with-q');
      const withQ = !!(pairBox && pairBox.checked && question);
      let body = withQ ? '问：' + question + '\n\n答：' + text : text;
      if (body.length > CAPTURE_MAX) body = body.slice(0, CAPTURE_MAX);
      return { body, thought, nextMeta: Object.assign({}, meta, { with_question: withQ }) };
    };
    const showNewForm = async () => {
      const actsEl = el.querySelector('.nt-cap-acts');
      const formEl = el.querySelector('.nt-cap-new');
      if (!actsEl || !formEl) return;
      actsEl.classList.add('hidden');
      formEl.classList.remove('hidden');
      place();
      const titleEl = formEl.querySelector('.nt-cap-new-title');
      const dirEl = formEl.querySelector('.nt-cap-new-dir');
      const okBtn = formEl.querySelector('.nt-cap-new-ok');
      const cancelBtn = formEl.querySelector('.nt-cap-new-cancel');
      // 取最新文件夹列表（不必先打开笔记面板）
      let tree = WS.tree || [];
      try {
        const r = await api('/api/notes/tree', {});
        if (r && r.ok && Array.isArray(r.tree)) {
          tree = r.tree;
          WS.tree = r.tree;
        }
      } catch (e) { /* 失败就用现有树 */ }
      const dirs = allDirPaths(tree).sort((a, b) => String(a).localeCompare(String(b), 'zh-Hans-CN',
          { numeric: true, sensitivity: 'base' }));
      dirEl.innerHTML = '<option value="">根目录（不分类）</option>'
        + dirs.map((d) => '<option value="' + escapeHtml(d) + '">' + escapeHtml(d)
          + '</option>').join('');
      const curDir = current ? parentOf(current) : '';
      if (curDir && dirs.indexOf(curDir) >= 0) dirEl.value = curDir;
      place();
      cancelBtn.onclick = () => {
        formEl.classList.add('hidden');
        actsEl.classList.remove('hidden');
        place();
      };
      okBtn.onclick = async () => {
        if (okBtn.disabled) return;
        const title = String(titleEl.value || '').trim();
        if (!title) {
          toast('请填写笔记标题', 'error');
          try { titleEl.focus(); } catch (e) { /* 忽略 */ }
          return;
        }
        const dir = String(dirEl.value || '').trim();
        const picked = collectBody();
        okBtn.disabled = true;
        const ok = await doCapture(picked.body, picked.nextMeta, 'new', '', title, picked.thought, dir);
        okBtn.disabled = false;
        if (!ok) {
          try { titleEl.focus(); } catch (e) { /* 忽略 */ }
        }
      };
      titleEl.onkeydown = (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          okBtn.click();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          cancelBtn.click();
        }
      };
      setTimeout(() => { try { titleEl.focus(); } catch (e) { /* 忽略 */ } }, 0);
    };
    el.querySelectorAll('[data-t]').forEach((b) => {
      b.onclick = () => {
        const target = b.dataset.t;
        if (target === 'new') {
          showNewForm();
          return;
        }
        const picked = collectBody();
        if (target === 'current' || target === 'inbox') lsSet(CAP_TARGET_KEY, target);
        doCapture(picked.body, picked.nextMeta, target, target === 'current' ? current : '', '', picked.thought, '');
      };
    });
  }
  async function doCapture(text, meta, target, path, title, thought, dir) {
    if (target === 'current' && WS.current) {
      const saved = await flushSave();
      if (!saved) return false;          // 保存失败就别再往文件里追加，免得覆盖未保存内容
    }
    const r = await api('/api/notes/capture', {
      target: target, path: path || '', title: title || '', dir: dir || '', text: text, note: thought || '',
      session_id: meta.session_id || '', session_title: meta.session_title || '',
      msg_index: meta.msg_index, role: meta.role || '', whole: !!meta.whole, with_question: !!meta.with_question,
    });
    if (!r || !r.ok) {
      toast('写入失败：' + ((r && r.error) || ''), 'error');
      return false;
    }
    closeCapturePop();
    if (notesVisible()) {
      await loadNotes();
      if (target === 'current' && WS.current === r.path) await openNote(r.path);
    }
    WS.captures = {};
    if (meta.session_id) syncCaptures(meta.session_id, true);
    toast(r.deduped ? '这条已经记过了'
      : (r.updated ? '已更新笔记里的这条摘录' : '已记入《' + (r.title || '笔记') + '》'));
    return true;
  }
  function paintCaptures(sid, items) {
    const chat = document.getElementById('chat');
    if (!chat) return;
    if (items && items.length) ensureNotesCss();
    chat.querySelectorAll('.msg-note-chip').forEach((x) => x.remove());
    const byMsg = {};
    (items || []).forEach((it) => {
      const i = Number(it.msg_index);
      if (!Number.isFinite(i)) return;
      (byMsg[i] = byMsg[i] || []).push(it);
    });
    Object.keys(byMsg).forEach((k) => {
      const row = chat.querySelector('.msg[data-idx="' + k + '"]');
      const acts = row && row.querySelector('.msg-actions');
      if (!acts) return;
      const list = byMsg[k];
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'msg-note-chip';
      chip.innerHTML = icon('note') + '<span>已记入笔记' + (list.length > 1 ? ' · ' + list.length : '') + '</span>';
      chip.title = list.map((x) => '《' + (x.note_title || x.note_path) + '》').join('\n');
      chip.onclick = () => {
        if (list[0] && window.notesOpen) window.notesOpen(list[0].note_path);
      };
      acts.insertBefore(chip, acts.firstChild);
    });
  }
  async function syncCaptures(sid, force) {
    sid = String(sid || '');
    if (!sid) return;
    const cached = WS.captures[sid];
    if (!force && cached && Date.now() - cached.at < 15000) {
      paintCaptures(sid, cached.items);
      return;
    }
    let r = null;
    try {
      r = await api('/api/notes/captures', { session_id: sid });
    } catch (e) {
      return;   // 服务端卡顿 / 超时：跳过本次标记同步，别冒成未捕获的异步异常
    }
    if (!r || !r.ok) return;
    WS.captures[sid] = { at: Date.now(), items: r.items || [] };
    const now = String((state.sessions && state.sessions.current) || '');
    if (now === sid) paintCaptures(sid, r.items || []);
  }
  function scheduleCaptureSync() {
    clearTimeout(capSyncTimer);
    capSyncTimer = setTimeout(() => {
      const sid = String((state.sessions && state.sessions.current) || '');
      if (sid) syncCaptures(sid);
    }, 300);
  }
  function updateRefNoteBtn() {
    const btn = $0('#btn-ref-note');
    if (!btn) return;
    const show = notesVisible() && !!WS.current;
    btn.classList.toggle('hidden', !show);
    if (show) btn.title = '把《' + noteTitle() + '》整篇作为参考，随下一条消息一起发送';
  }
  function quoteWholeNote() {
    if (!WS.current) return toast('还没有打开笔记', 'error');
    if (typeof addQuote !== 'function') return toast('当前界面不支持引用', 'error');
    const md = String(currentMarkdown() || '').trim();
    if (!md) return toast('当前笔记是空的', 'error');
    addQuote(md, '笔记《' + noteTitle() + '》');
    toast(md.length > 4000 ? '已加入整篇笔记（超出 4000 字的部分已截断）' : '已加入整篇笔记');
  }
  /* ---------------- 事件绑定 ---------------- */
  function bindNotesEvents() {
    if (bindNotesEvents._done) return;
    bindNotesEvents._done = true;
    cleanupLegacyDrafts();
    $0('#btn-notes').onclick = () => openNotesModal();
    $0('#btn-close-notes').onclick = () => closeNotesModal();
    // 用户主动滚动 / 点按 / 按键后，立即停止「恢复位置」的延迟校准
    ['wheel', 'touchstart', 'pointerdown', 'mousedown', 'keydown'].forEach((type) => {
      $0('#notes-modal').addEventListener(type, () => { _notesViewSeq += 1; },
        { capture: true, passive: type !== 'keydown' });
    });
    $0('#nt-new').onclick = () => newNote();
    $0('#nt-new-folder').onclick = () => newFolder('');
    $0('#nt-empty-new').onclick = () => newNote();
    const emptyHelp = $0('#nt-empty-help');
    if (emptyHelp) emptyHelp.onclick = () => {
      if (typeof window.gmOpenHelp === 'function') window.gmOpenHelp('笔记 大纲 双链 批注 图谱');
      else toast('可在「设置 → 帮助」查看笔记说明');
    };
    $0('#nt-quickbtn').onclick = () => quickOpen();
    $0('#nt-dock-file-btn').onclick = () => openDockPick();
    $0('#nt-dock-new').onclick = () => newNote();
    // 快速打开面板：点到面板外，或窗口失焦（切到别的应用），就自动收起，
    // 避免误点后一直挡在编辑区上方不知道怎么关掉
    document.addEventListener('pointerdown', (e) => {
      const pop = $0('#nt-quick');
      if (!pop || pop.classList.contains('hidden')) return;
      const t = e.target;
      if (!t || !t.closest) return;
      if (t.closest('#nt-quick') || t.closest('#nt-quickbtn') || t.closest('#nt-dock-file-btn')) return;
      closeQuick();
    }, true);
    window.addEventListener('blur', () => {
      const pop = $0('#nt-quick');
      if (pop && !pop.classList.contains('hidden')) closeQuick();
    });
    $0('#nt-more').onclick = (e) => {
      e.stopPropagation();
      showMoreMenu(e.currentTarget);
    };
    $0('#nt-dock').onclick = () => {
      const on = $0('#notes-modal').classList.contains('notes-dock');
      lsSet(DOCK_KEY, !on);
      applyDock(!on);
      syncDockRoot();
    };
    $0('#nt-dock-side').onclick = (e) => { e.stopPropagation(); toggleDrawer('side'); };
    $0('#nt-side-toggle').onclick = (e) => { e.stopPropagation(); toggleDrawer('side'); };
    $0('#nt-left-toggle').onclick = (e) => { e.stopPropagation(); toggleDrawer('left'); };
    $0('#nt-side-scrim').onclick = () => closeDrawers();
    wireDockResize();
    window.addEventListener('resize', () => {
      const m = $0('#notes-modal');
      if (!m || m.classList.contains('hidden')) return;
      if (!dockCapable()) applyDock(false);
      else if (m.classList.contains('notes-dock')) applyDockWidth();
      else if (wantDock()) applyDock(true);
      if (window.matchMedia('(min-width: 1201px)').matches) closeDrawers();
    });
    // 来源块回链：/__gm/chat?session=…&msg=… → 定位到对应对话消息
    $0('#notes-modal').addEventListener('click', (e) => {
      const a = e.target.closest && e.target.closest('a[href^="/__gm/chat"]');
      if (!a) return;
      e.preventDefault();
      e.stopPropagation();
      const u = new URL(a.getAttribute('href'), location.origin);
      window.openChatAtMessage(u.searchParams.get('session') || '', Number(u.searchParams.get('msg')));
    });
    const refBtn = $0('#btn-ref-note');
    if (refBtn) refBtn.onclick = () => quoteWholeNote();
    $$0('.nt-view-switch button').forEach((btn) => {
      btn.onclick = () => {
        const mode = btn.id.replace('nt-view-', '');
        if (mode === 'split') toggleSplit();
        else setView(mode);
      };
    });
    wireTreeEvents();
    $0('#nt-sort').onclick = (e) => {
      e.stopPropagation();
      $0('#nt-sort-pop').classList.toggle('hidden');
    };
    $0('#nt-sort-pop').onclick = (e) => {
      const b = e.target.closest('button[data-sort]');
      if (!b) return;
      WS.sort = b.dataset.sort === 'mtime' ? 'mtime' : 'name';
      lsSet(SORT_KEY, WS.sort);
      $0('#nt-sort-pop').classList.add('hidden');
      renderTree();
    };
    document.addEventListener('click', (e) => {
      if (!e.target.closest('#nt-sort') && !e.target.closest('#nt-sort-pop')) $0('#nt-sort-pop').classList.add('hidden');
    });
    $0('#nt-collapse-all').onclick = () => {
      WS.openDirs.clear();
      saveOpenDirs();
      renderTree();
    };
    const sl = $0('#nt-split-left');
    const sr = $0('#nt-split-right');
    if (sl) sl.onchange = () => setSplitSide('left', sl.value);
    if (sr) sr.onchange = () => setSplitSide('right', sr.value);
    $$0('#notes-modal .ntab').forEach((t) => { t.onclick = () => switchTab(t.dataset.ntab); });
    const gOpenBtn = $0('#nt-graph-open');
    if (gOpenBtn) gOpenBtn.onclick = () => setView('graph');
    $0('#nt-lint').onclick = () => {
      const next = !lintEnabled();
      try { localStorage.setItem(LINT_KEY, next ? '1' : '0'); } catch (e) { /* 忽略 */ }
      if (!next) lintItems = [];
      renderLint();
      if (next) lintSchedule();
      toast(next ? '已开启 Markdown 纠错' : '已关闭 Markdown 纠错');
    };
    $0('#nt-lint-box').addEventListener('click', (e) => {
      if (e.target.closest('[data-lint-collapse]')) {
        lintCollapsed = !lintCollapsed;
        renderLint();
        return;
      }
      if (e.target.closest('[data-lint-fix-all]')) {
        lintApply(lintItems.filter((x) => x.fix));
        return;
      }
      const one = e.target.closest('[data-lint-fix]');
      if (one) {
        e.stopPropagation();
        const it = lintItems[Number(one.dataset.lintFix)];
        if (it) lintApply([it]);
        return;
      }
      const row = e.target.closest('[data-lint-row]');
      if (row) lintGoto(lintItems[Number(row.dataset.lintRow)]);
    });
    $0('#nt-search').addEventListener('input', (e) => {
      clearTimeout(WS.searchTimer);
      const q = e.target.value.trim();
      WS.searchTimer = setTimeout(() => searchNotes(q), 250);
      const box = $0('#nt-tree');
      if (!q) { renderTree(); return; }
      // 本地标题过滤：命中项直接高亮，不等全文搜索
      const low = q.toLowerCase();
      $$0('[data-note]', box).forEach((row) => {
        const hit = (row.textContent || '').toLowerCase().indexOf(low) >= 0;
        row.classList.toggle('filtered', !hit);
      });
    });
    $0('#nt-search').addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        e.target.value = '';
        WS.hits = [];
        $0('#nt-hits').classList.add('hidden');
        renderTree();
        return;
      }
      const hits = $$0('#nt-hits .hit');
      if (!hits.length) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        WS.hitIndex = Math.max(0, Math.min(hits.length - 1, WS.hitIndex + (e.key === 'ArrowDown' ? 1 : -1)));
        paintHitActive();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        const hit = hits[WS.hitIndex];
        if (hit) { openNote(hit.dataset.note); $0('#nt-hits').classList.add('hidden'); }
      }
    });
    const ta = taNode();
    if (ta) {
      ta.addEventListener('input', onSourceInput);
      ta.addEventListener('blur', () => {
        closeSourceSelection();
        if (sourceVisible() && WS.dirty) saveNoteNow();
      });
      // Monaco 加载失败时的源码兜底：textarea 选区也给出同一套划词动作
      ta.addEventListener('select', () => showTextareaSelection(ta));
      ta.addEventListener('mouseup', () => setTimeout(() => showTextareaSelection(ta), 0));
      ta.addEventListener('keyup', (e) => {
        if (e.shiftKey || ((e.ctrlKey || e.metaKey) && (e.key === 'a' || e.key === 'A'))) showTextareaSelection(ta);
      });
    }
    const tool = $0('#nb-toolbar');
    if (tool) {
      tool.addEventListener('mousedown', (e) => e.preventDefault());  // 不抢编辑器焦点
      tool.addEventListener('click', (e) => {
        const btn = e.target.closest('button');
        if (!btn || !editor) return;
        if (btn.dataset.nbact === 'undo') { editor.undo(); updateHistoryButtons(); syncToolbarState(); return; }
        if (btn.dataset.nbact === 'redo') { editor.redo(); updateHistoryButtons(); syncToolbarState(); return; }
        if (btn.dataset.nbact === 'link') { editor.applyLink(); updateHistoryButtons(); syncToolbarState(); return; }
        if (btn.dataset.nbcmd) editor.applyInline(btn.dataset.nbcmd);
        else if (btn.dataset.nbtype) editor.setType(btn.dataset.nbtype);
        else if (btn.dataset.nbmenu) openNbMenu(btn, btn.dataset.nbmenu);
        updateHistoryButtons();
      });
    }
    const syncToolbarState = () => {
      const active = document.activeElement;
      const body = active && active.closest && active.closest('.nb-body');
      if (!body || !tool) return;
      const q = (cmd) => { try { return document.queryCommandState(cmd); } catch (e) { return false; } };
      const mark = (sel, on) => {
        const b = $0(sel, tool);
        if (b) b.classList.toggle('on', !!on);
      };
      mark('[data-nbcmd="bold"]', q('bold'));
      mark('[data-nbcmd="italic"]', q('italic'));
      mark('[data-nbcmd="strike"]', q('strikeThrough'));
      const block = body.closest('.nb-block');
      const type = (block && block.dataset.type) || 'p';
      mark('[data-nbmenu="heading"]', /^h[1-3]$/.test(type));
      mark('[data-nbmenu="list"]', type === 'ul' || type === 'ol' || type === 'task');
      updateHistoryButtons();
    };
    document.addEventListener('selectionchange', () => {
      const m = $0('#notes-modal');
      if (!m || m.classList.contains('hidden')) return;
      syncToolbarState();
    });
    $0('#nb-toolbar').addEventListener('focusin', syncToolbarState);
    $0('#nb-toolbar').addEventListener('click', syncToolbarState);
    // 大纲跟随滚动高亮
    $0('#nt-edit-wrap').addEventListener('scroll', scheduleOutlineActive, true);
    // 预览里的双链由 wireAnnotations 在 #nt-edit-wrap 上统一代理
    // 快速打开：输入 / 方向键 / 回车
    const qi = $0('#nt-quick-input');
    if (qi) {
      qi.addEventListener('input', () => { WS.quickIndex = 0; renderQuick(qi.value.trim()); });
      qi.addEventListener('keydown', (e) => {
        const list = quickMatches(qi.value.trim());
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          WS.quickIndex = Math.min(list.length - 1, WS.quickIndex + 1);
          renderQuick(qi.value.trim());
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          WS.quickIndex = Math.max(0, WS.quickIndex - 1);
          renderQuick(qi.value.trim());
        } else if (e.key === 'Enter') {
          e.preventDefault();
          if (list[WS.quickIndex]) runQuickItem(list[WS.quickIndex]);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          closeQuick();
        }
      });
    }
    $0('#nt-quick').addEventListener('mousedown', (e) => {
      if (e.target === $0('#nt-quick')) closeQuick();
    });
    wireSplitter('nt-splitter-left', 'left');
    wireSplitter('nt-splitter-right', 'right');
    wireAnnotations();
    // 版本历史弹窗
    const verBtn = $0('#nt-versions');
    if (verBtn) verBtn.addEventListener('click', openVersions);
    const verClose = $0('#nt-ver-close');
    if (verClose) verClose.addEventListener('click', closeVersions);
    const verSnapshot = $0('#nt-ver-snapshot');
    if (verSnapshot) verSnapshot.addEventListener('click', snapshotVersionNow);
    const verRestore = $0('#nt-ver-restore');
    if (verRestore) verRestore.addEventListener('click', restoreVersion);
    const verModal = $0('#nt-ver-modal');
    if (verModal) {
      verModal.addEventListener('mousedown', (e) => { if (e.target === verModal) closeVersions(); });
    }
    const saveStateEl = $0('#nt-save');
    if (saveStateEl) saveStateEl.addEventListener('click', () => { if (WS.current) saveNoteNow(); });
    // 多标签 / 多窗口保存通知；断网重试与切走前的即时落盘
    setupNotesSync();
    window.addEventListener('online', () => {
      if (WS.dirty && WS.current) saveNoteNow();
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden' && WS.current && WS.dirty) saveNoteNow();
    });
    // 快捷键：全屏时全局生效；停靠时只有焦点在笔记内（或笔记浮层内）才生效
    document.addEventListener('keydown', (e) => {
      const modal = $0('#notes-modal');
      if (!modal || modal.classList.contains('hidden')) return;
      const docked = modal.classList.contains('notes-dock');
      const inNotes = modal.contains(e.target);
      const inOverlay = !!(e.target.closest && e.target.closest(
        '#nt-quick, #nt-dock-pick, #nt-cap-pop, .nt-anno-pop, #nt-ctx, .nb-slash, .nb-wiki, #nt-pick, .nb-menu, .selbar'));
      const overlayOpen = !!(document.getElementById('nt-cap-pop') || WS.menuEl
        || ($0('#nt-quick') && !$0('#nt-quick').classList.contains('hidden'))
        || ($0('#nt-dock-pick') && !$0('#nt-dock-pick').classList.contains('hidden')));
      if (docked && !inNotes && !inOverlay && !(e.key === 'Escape' && overlayOpen)) return;
      const mod = (e.ctrlKey || e.metaKey) && !e.altKey;
      if (mod && !e.shiftKey && e.key.toLowerCase() === 'p') { e.preventDefault(); quickOpen(); return; }
      if (mod && !e.shiftKey && e.key.toLowerCase() === 's') { e.preventDefault(); saveNoteNow(); return; }
      if (mod && !e.shiftKey && e.key.toLowerCase() === 'n') { e.preventDefault(); newNote(); return; }
      if (mod && !e.shiftKey && e.key.toLowerCase() === 'e') {
        e.preventDefault();
        if (!WS.split && normalizeView(WS.view) === 'graph') setView(WS.lastContentView || 'edit');
        else setView(paneModes().indexOf('source') >= 0 ? 'edit' : 'source');
        return;
      }
      if (e.key === 'Escape' && e.defaultPrevented) return;
      if (e.key === 'Escape') {
        const ver = $0('#nt-ver-modal');
        if (ver && !ver.classList.contains('hidden')) { e.preventDefault(); closeVersions(); return; }
        if (document.getElementById('nt-cap-pop')) { e.preventDefault(); closeCapturePop(); return; }
        if (WS.menuEl) { e.preventDefault(); closeNbMenu(); return; }
        const dockPick = $0('#nt-dock-pick');
        if (dockPick && !dockPick.classList.contains('hidden')) { e.preventDefault(); closeDockPick(); return; }
        const pick = $0('#nt-pick');
        if (pick && !pick.classList.contains('hidden')) { closePicker(null); return; }
        const sortPop = $0('#nt-sort-pop');
        if (sortPop && !sortPop.classList.contains('hidden')) { sortPop.classList.add('hidden'); return; }
        const quick = $0('#nt-quick');
        if (quick && !quick.classList.contains('hidden')) { closeQuick(); return; }
        const ctx = $0('#nt-ctx');
        if (ctx && !ctx.classList.contains('hidden')) { closeCtx(); return; }
        if (noteAnnoPop && !noteAnnoPop.classList.contains('hidden')) { hideAnnoPop(); return; }
        const body = $0('#notes-modal .notes-body');
        if (body && (body.classList.contains('side-open') || body.classList.contains('left-open'))) {
          e.preventDefault(); closeDrawers(); return;
        }
        const sel = document.querySelector('.selbar');
        if (sel) return;
        closeNotesModal();
      }
    });
  }
  function showMoreMenu(anchor) {
    const box = ensureCtx();
    const has = !!WS.current;
    const items = [{ k: 'new-note', label: '新建笔记' }, { k: 'new-folder', label: '新建文件夹' },
      { k: 'rename', label: '重命名当前笔记', disabled: !has }, { k: 'move', label: '移动当前笔记…', disabled: !has },
      { k: 'versions', label: '版本历史与对比', disabled: !has }, { k: 'export', label: '导出 Markdown', disabled: !has },
      { k: 'delete', label: '删除当前笔记', danger: true, disabled: !has }, ];
    box.innerHTML = items.map((it) => '<button type="button" class="nt-ctx-item' + (it.danger ? ' danger' : '') +
      (it.disabled ? ' disabled' : '') + '" data-k="' + it.k + '">' + escapeHtml(it.label) + '</button>').join('');
    const r = anchor.getBoundingClientRect();
    box.style.left = Math.min(r.right - 190, window.innerWidth - 200) + 'px';
    box.style.top = Math.round(r.bottom + 6) + 'px';
    box.classList.remove('hidden');
    box.querySelectorAll('.nt-ctx-item').forEach((btn) => {
      btn.onclick = () => {
        closeCtx();
        const k = btn.dataset.k;
        if (k === 'new-note') newNote();
        else if (k === 'new-folder') newFolder('');
        else if (k === 'rename') renamePath(WS.current);
        else if (k === 'move') moveNote(WS.current);
        else if (k === 'versions') openVersions();
        else if (k === 'export') exportNote();
        else if (k === 'delete') deleteNote(WS.current);
      };
    });
  }
  /* ---------------- 对外接口（保持旧名字） ---------------- */
  window.notesOpen = async function (rel) {
    await openNotesModal();
    if (rel) await openNote(rel);
  };
  /* 阅读器里的「笔记」入口：优先停靠到右侧，与阅读区并排而不是盖住它。 */
  window.notesDockOpen = async function (rel) {
    await openNotesModal();
    const m = $0('#notes-modal');
    if (m && !m.classList.contains('notes-dock') && dockCapable()) {
      applyDock(true);
      syncDockRoot();
    }
    if (rel) await openNote(rel);
  };
  window.openNotesModal = openNotesModal;
  window.closeNotesModal = closeNotesModal;
  window.openNote = openNote;
  window.setNoteMode = setNoteMode;
  window.bindNotesEvents = bindNotesEvents;
  window.notesCapture = capturePop;
  window.notesScheduleCaptures = scheduleCaptureSync;
  /* 来源块回链：停靠时留在笔记里，全屏时先收起笔记再定位消息。 */
  window.openChatAtMessage = async function (sid, msgIndex) {
    if (!sid) return;
    if (!isDockedOpen()) {
      try { await closeNotesModal(); } catch (e) { /* 忽略 */ }
    }
    if (typeof window.selectSession === 'function') await window.selectSession(sid);
    const n = Number(msgIndex);
    if (Number.isFinite(n) && typeof window.ssFocusMessage === 'function') await window.ssFocusMessage(n, '');
  };
  window.notesToggleView = () => {
    const hasSource = paneModes().indexOf('source') >= 0;
    setView(hasSource ? 'edit' : 'source');
    return WS.view;
  };
})();
