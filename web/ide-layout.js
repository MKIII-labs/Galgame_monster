'use strict';
/* ============================================================
   IDE 通用 Grid 编辑组布局（Phase 4C，对齐 VS Code Editor Groups / Editor Layout）
   - split 树：leaf(gid) / branch(dir: row|col, children, sizes)，最多 4 个编辑组
   - 每组独立 pane（左组沿用原 DOM，右组沿用 #ide-tabs-right 等，g3/g4 动态生成）
   - 通用 Editor Group Header：拆分按钮（点击向右 / Alt+点击向下）、⋯ 组菜单、最大化、锁定
   - 预设布局：单组 / 两列 / 三列 / 两行 / 2×2 网格；分隔条拖拽；布局与分组状态进快照
   ============================================================ */
(function () {
  const MAX_GROUPS = 4;
  const MIN_RATIO = 0.12;
  let layoutBound = false;

  function leaf(gid) { return { type: 'leaf', gid: gid }; }
  function branch(dir, children, sizes) {
    return { type: 'branch', dir: dir, children: children, sizes: sizes || children.map(() => 1 / children.length) };
  }
  function ideLayoutTree() {
    if (!state.ideLayoutTree || !state.ideLayoutTree.type) state.ideLayoutTree = leaf('left');
    return state.ideLayoutTree;
  }
  function ideLayoutLeaves(node, out) {
    const list = out || [];
    if (!node) return list;
    if (node.type === 'leaf') { if (node.gid) list.push(node.gid); return list; }
    (node.children || []).forEach((c) => ideLayoutLeaves(c, list));
    return list;
  }
  function ideLayoutLeafIds() { return ideLayoutLeaves(ideLayoutTree()); }
  function ideLayoutHasGroup(gid) { return ideLayoutLeafIds().includes(gid); }
  function cloneTree(n) {
    if (!n) return leaf('left');
    if (n.type === 'leaf') return leaf(n.gid);
    return branch(n.dir, (n.children || []).map(cloneTree), (n.sizes || []).slice());
  }
  function ideLayoutSerialize() { return cloneTree(ideLayoutTree()); }
  function ideLayoutFlag() {
    const n = ideLayoutLeafIds().length;
    state.ideSplit = n > 1;
    if (state.ideMaxGroup && !ideLayoutLeafIds().includes(state.ideMaxGroup)) state.ideMaxGroup = '';
  }
  function ideLayoutGroupLabel(gid) {
    const ids = ideLayoutLeafIds();
    const i = ids.indexOf(gid);
    if (gid === 'left') return '左栏';
    if (gid === 'right') return '右栏';
    return '分组 ' + (i >= 0 ? i + 1 : '');
  }

  /* ---------------- DOM：pane / 通用 header ---------------- */
  const SVG_SPLIT = '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="4.5" width="17" height="15" rx="2.5" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M12 4.8v14.4" stroke="currentColor" stroke-width="1.6"/></svg>';
  const SVG_MORE = '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><circle cx="5" cy="12" r="1.5" fill="currentColor"/><circle cx="12" cy="12" r="1.5" fill="currentColor"/><circle cx="19" cy="12" r="1.5" fill="currentColor"/></svg>';
  const SVG_RUN = '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M8.5 5.5l10 6.5-10 6.5z" fill="currentColor"/></svg>';
  const SVG_OPEN_PREVIEW = '<svg class="ic" aria-hidden="true"><use href="#i-open-preview"/></svg>';
  const SVG_GLOBE = '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M3.5 12h17M12 3.5c2.6 2.6 2.6 14.4 0 17M12 3.5c-2.6 2.6-2.6 14.4 0 17" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>';
  const SVG_HISTORY = '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 12a8.5 8.5 0 108.5-8.5A8.5 8.5 0 005 7.2" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M3.4 3.6v3.9h3.9M12 8.2V12l2.8 1.7" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>';
  const SVG_SAVE = '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 3.5h11l3.5 3.5v13a1.5 1.5 0 01-1.5 1.5H5A1.5 1.5 0 013.5 20V5A1.5 1.5 0 015 3.5z" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M7.5 3.5v5h8v-5M7.5 20.5v-6h9v6" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>';
  const SVG_CARET = '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><use href="#i-chevron"/></svg>';
  const GA_ICON_LOCK = '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><rect x="5.5" y="10.5" width="13" height="9.5" rx="2" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M8.5 10.5V8a3.5 3.5 0 017 0v2.5" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>';
  const GA_SPLIT_ICONS = {
    right: SVG_SPLIT,
    down: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="4.5" width="17" height="15" rx="2.5" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M4.8 12h14.4" stroke="currentColor" stroke-width="1.6"/></svg>',
    left: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="4.5" width="17" height="15" rx="2.5" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M12 4.8v14.4M5.5 9.5L8 12l-2.5 2.5M18.5 9.5L16 12l2.5 2.5" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>',
    up: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="4.5" width="17" height="15" rx="2.5" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M4.8 12h14.4" stroke="currentColor" stroke-width="1.6"/></svg>',
  };
  const GA_MENU_ICON = {
    copy: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><use href="#i-copy"/></svg>',
    merge: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="4.5" width="7" height="15" rx="1.6" fill="none" stroke="currentColor" stroke-width="1.6"/><rect x="13.5" y="4.5" width="7" height="15" rx="1.6" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M10 12h4M12 10l2 2-2 2" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>',
    max: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 4.5H4.5V9M15 4.5h4.5V9M9 19.5H4.5V15M15 19.5h4.5V15" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>',
    lock: GA_ICON_LOCK,
    unlock: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><rect x="5.5" y="10.5" width="13" height="9.5" rx="2" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M8.5 10.5V8a3.5 3.5 0 016.7-1.3" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>',
    close: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><use href="#i-x"/></svg>',
    joinAll: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="4.5" width="7" height="15" rx="1.6" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M14 8.5h6M14 12h6M14 15.5h6" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>',
  };
  const GA_LAYOUT_ICON = {
    single: '<svg class="ic" viewBox="0 0 16 16" aria-hidden="true"><rect x="1.5" y="2.5" width="13" height="11" rx="1.6" fill="none" stroke="currentColor" stroke-width="1.3"/></svg>',
    'two-col': '<svg class="ic" viewBox="0 0 16 16" aria-hidden="true"><rect x="1.5" y="2.5" width="13" height="11" rx="1.6" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M8 2.8v10.4" stroke="currentColor" stroke-width="1.3"/></svg>',
    'three-col': '<svg class="ic" viewBox="0 0 16 16" aria-hidden="true"><rect x="1.5" y="2.5" width="13" height="11" rx="1.6" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M5.8 2.8v10.4M10.2 2.8v10.4" stroke="currentColor" stroke-width="1.3"/></svg>',
    'two-row': '<svg class="ic" viewBox="0 0 16 16" aria-hidden="true"><rect x="1.5" y="2.5" width="13" height="11" rx="1.6" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M1.8 8h12.4" stroke="currentColor" stroke-width="1.3"/></svg>',
    'grid-2x2': '<svg class="ic" viewBox="0 0 16 16" aria-hidden="true"><rect x="1.5" y="2.5" width="13" height="11" rx="1.6" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M8 2.8v10.4M1.8 8h12.4" stroke="currentColor" stroke-width="1.3"/></svg>',
  };
  const GA_LAYOUTS = [
    ['single', '单组'],
    ['two-col', '两列'],
    ['three-col', '三列'],
    ['two-row', '两行'],
    ['grid-2x2', '2×2 网格'],
  ];

  function ideLayoutPaneEl(gid) {
    const g = typeof ideGroup === 'function' ? ideGroup(gid) : null;
    if (g && g.paneEl) return g.paneEl;
    // data-pane 仅在已知分组上；用 querySelector 避免非法选择器注入
    const pane = Array.from(document.querySelectorAll('#ide-editors .ide-pane'))
      .find((el) => el.dataset && el.dataset.pane === gid);
    if (pane && g) g.paneEl = pane;
    return pane || null;
  }

  function ideLayoutEnsurePane(gid) {
    const groups = ideGroupsInit();
    if (!groups[gid]) ideCreateGroupState(gid);
    const g = groups[gid];
    let pane = ideLayoutPaneEl(gid);
    if (!pane) {
      pane = document.createElement('div');
      pane.className = 'ide-pane hidden';
      pane.dataset.pane = gid;
      const s = String(gid).replace(/[^a-zA-Z0-9_-]/g, '') || 'g';
      pane.innerHTML = '<div class="ide-tabsbar"><div id="ide-tabs-' + s + '" class="ide-tabs" role="tablist" aria-label="编辑器标签"></div></div>'
        + '<div class="ide-browser-bar hidden"></div>'
        + '<div id="ide-crumbs-' + s + '" class="ide-crumbs hidden"></div>'
        + '<div class="ide-editor-wrap" data-pane-wrap="' + s + '"><div id="ide-editor-' + s + '" class="ide-editor-area"></div></div>';
      const host = document.getElementById('ide-editors') || document.getElementById('ide-panel');
      if (host) host.appendChild(pane);
      g.paneEl = pane;
      g._wrapEl = null;
    }
    g.paneEl = pane;
    if (!ideLayoutEnsureHeader(gid, pane)) return pane;
    ideLayoutBindPane(gid, pane);
    if (typeof ideTabsBindGroup === 'function') {
      try { ideTabsBindGroup(g); } catch (e) { /* 绑定失败不阻塞布局 */ }
    }
    if (typeof ideTabsBindPane === 'function') {
      try { ideTabsBindPane(pane); } catch (e) { /* 忽略 */ }
    }
    return pane;
  }

  function ideLayoutEnsureHeader(gid, pane) {
    const bar = pane && pane.querySelector('.ide-tabsbar');
    if (!bar) return null;
    let box = bar.querySelector('.ide-group-actions');
    if (!box) {
      box = document.createElement('div');
      box.className = 'ide-group-actions';
      box.dataset.gid = gid;
      // 非左组：补齐该组的基础编辑器动作（左组沿用原 #ide-run-btn 等按钮）
      if (gid !== 'left') {
        box.innerHTML =
          '<button type="button" class="ico-btn ide-ga-run hidden" data-ga="run" title="运行 / 编译并运行（Ctrl+Alt+R）" aria-label="运行">' + SVG_RUN + '</button>'
          + '<button type="button" class="ico-btn ide-ga-md hidden" data-ga="md" title="在侧边打开预览（Alt+点击在当前分组打开）" aria-label="在侧边打开预览">' + SVG_OPEN_PREVIEW + '</button>'
          + '<button type="button" class="ico-btn ide-ga-preview hidden" data-ga="preview" title="网页预览" aria-label="网页预览">' + SVG_GLOBE + '</button>'
          + '<button type="button" class="ico-btn ide-ga-diff hidden" data-ga="diff" title="查看 AI 变更审阅" aria-label="查看变更审阅">' + SVG_HISTORY + '</button>'
          + '<button type="button" class="ico-btn ide-ga-save" data-ga="save" title="保存（Ctrl+S）" aria-label="保存">' + SVG_SAVE + '</button>'
          + '<span class="ide-ga-sep" aria-hidden="true"></span>';
      }
      const lockFlag = document.createElement('span');
      lockFlag.className = 'ide-group-lock hidden';
      lockFlag.title = '分组已锁定：新打开的文件会进入其他分组';
      lockFlag.setAttribute('aria-label', '分组已锁定');
      lockFlag.innerHTML = GA_ICON_LOCK;
      const restoreBtn = document.createElement('button');
      restoreBtn.type = 'button';
      restoreBtn.className = 'ide-btn ide-group-restore hidden';
      restoreBtn.setAttribute('data-group-act', 'restore');
      restoreBtn.title = '还原分组（退出最大化）';
      restoreBtn.setAttribute('aria-label', '还原分组');
      restoreBtn.textContent = '还原分组';
      const splitBtn = document.createElement('button');
      splitBtn.type = 'button';
      splitBtn.className = 'ico-btn ide-group-split';
      splitBtn.setAttribute('data-group-act', 'split');
      splitBtn.title = '向右拆分编辑器（Ctrl+\\；Alt+点击向下拆分）';
      splitBtn.setAttribute('aria-label', '拆分编辑器');
      splitBtn.innerHTML = SVG_SPLIT;
      const splitCaret = document.createElement('button');
      splitCaret.type = 'button';
      splitCaret.className = 'ico-btn ide-group-split-caret';
      splitCaret.setAttribute('data-group-act', 'split-menu');
      splitCaret.title = '选择拆分方向';
      splitCaret.setAttribute('aria-label', '选择拆分方向');
      splitCaret.setAttribute('aria-haspopup', 'menu');
      splitCaret.innerHTML = SVG_CARET;
      const tip = document.createElement('div');
      tip.className = 'ide-group-tip';
      tip.setAttribute('role', 'tooltip');
      tip.innerHTML = '<div>向右拆分编辑器 <kbd>Ctrl</kbd><kbd>\\</kbd></div><div>点击 <kbd>▾</kbd> 选择拆分方向</div><div><kbd>Alt</kbd> 点击：向下拆分</div>';
      const moreBtn = document.createElement('button');
      moreBtn.type = 'button';
      moreBtn.className = 'ico-btn ide-group-more';
      moreBtn.setAttribute('data-group-act', 'more');
      moreBtn.title = '更多编辑器组操作';
      moreBtn.setAttribute('aria-label', '更多编辑器组操作');
      moreBtn.setAttribute('aria-haspopup', 'menu');
      moreBtn.innerHTML = SVG_MORE;
      box.append(lockFlag, restoreBtn, splitBtn, splitCaret, tip, moreBtn);
      bar.appendChild(box);
      splitBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (splitBtn.disabled) return;
        ideLayoutSplit(gid, e.altKey ? 'down' : 'right');
      });
      splitCaret.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (splitCaret.disabled) return;
        ideLayoutSplitMenu(gid, splitCaret);
      });
      restoreBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        ideLayoutToggleMaximize(gid);
      });
      moreBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        ideLayoutGroupMenu(gid, moreBtn);
      });
      box.addEventListener('click', (e) => {
        const btn = e.target && e.target.closest ? e.target.closest('[data-ga]') : null;
        if (!btn || btn.disabled) return;
        e.preventDefault();
        e.stopPropagation();
        ideSetActiveGroup(gid);
        const act = btn.dataset.ga;
        const g = ideGroup(gid);
        if (act === 'run' && typeof ideRunCurrent === 'function') { ideRunCurrent(); return; }
        if (act === 'md' && typeof ideMdTitleAction === 'function') { ideMdTitleAction(gid, { alt: !!(e && e.altKey) }); return; }
        if (act === 'preview' && typeof idePreviewPreviewHtml === 'function') { void idePreviewPreviewHtml(); return; }
        if (act === 'diff' && typeof ideShowDiff === 'function' && g.open) { ideShowDiff(g.open); return; }
        if (act === 'save') {
          if (typeof GMIDE !== 'undefined' && GMIDE.commands && typeof GMIDE.commands.run === 'function') {
            if (GMIDE.commands.run('保存当前文件') === false && g.open) void saveIdeFileAt(g.open);
          } else if (g.open) void saveIdeFileAt(g.open);
        }
      });
    }
    return box;
  }

  function ideLayoutBindPane(gid, pane) {
    if (!pane || pane.dataset.layoutBound === '1') return;
    pane.dataset.layoutBound = '1';
    pane.addEventListener('mousedown', (e) => {
      if (state.ideActiveGroup !== gid) ideSetActiveGroup(gid);
      if (e.defaultPrevented) return;
    }, true);
    if (window.ResizeObserver) {
      try {
        const ro = new ResizeObserver(() => {
          requestAnimationFrame(() => {
            try { ideEditorActionsReflow(gid); } catch (e) { /* 忽略 */ }
          });
        });
        ro.observe(pane);
        pane._ideLayoutRO = ro;
      } catch (e) { /* 忽略 */ }
    }
  }

  /* ---------------- 空编辑组占位（布局预设新建的分组默认留空） ---------------- */
  function ideLayoutEmptyBox(gid, pane) {
    const wrap = pane && pane.querySelector('.ide-editor-wrap');
    if (!wrap) return null;
    let box = wrap.querySelector(':scope > .ide-empty-group');
    if (!box) {
      box = document.createElement('div');
      box.className = 'ide-empty-group hidden';
      box.dataset.gid = gid;
      box.innerHTML = '<div class="ide-empty-group-inner">'
        + '<div class="ide-empty-group-ico" aria-hidden="true">' + SVG_SPLIT + '</div>'
        + '<div class="ide-empty-group-title">空编辑组</div>'
        + '<div class="ide-empty-group-sub">把标签拖到这里，或打开一个文件</div>'
        + '<button type="button" class="ide-btn ide-empty-group-open">打开文件 <kbd>Ctrl</kbd><kbd>P</kbd></button>'
        + '</div>';
      const openBtn = box.querySelector('.ide-empty-group-open');
      if (openBtn) openBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        ideSetActiveGroup(gid);
        if (typeof idePaletteOpen === 'function') idePaletteOpen('file');
      });
      wrap.appendChild(box);
    }
    return box;
  }
  function ideLayoutSyncEmpty() {
    if (typeof ideGroupsInit !== 'function') return;
    const groups = ideGroupsInit();
    const ids = ideLayoutLeafIds();
    const multi = ids.length > 1;
    Object.keys(groups).forEach((gid) => {
      const pane = ideLayoutPaneEl(gid);
      if (!pane) return;
      const g = groups[gid];
      const box = ideLayoutEmptyBox(gid, pane);
      if (!box) return;
      const empty = !!(g && ids.includes(gid) && g.view === 'editor' && !g.open
        && !(g.tabs || []).length && !g.loadingRel && !(g.md && g.mdActive));
      box.classList.toggle('hidden', !(multi && empty));
    });
    if (multi) {
      const w = document.getElementById('ide-welcome');
      if (w) w.classList.add('hidden');
    }
  }

  /* ---------------- 每组编辑器动作注册表 + 窄宽溢出 ---------------- */
  const EDITOR_ACTION_META = [
    { id: 'save', priority: 100, label: '保存当前文件', sels: ['#ide-save', '.ide-ga-save'] },
    { id: 'md', priority: 90, label: 'Markdown 预览', sels: ['#ide-md-btn', '.ide-ga-md'] },
    { id: 'run', priority: 80, label: '运行 / 编译并运行', sels: ['#ide-run-btn', '.ide-ga-run'] },
    { id: 'diff', priority: 70, label: '查看 AI 变更审阅', sels: ['#ide-diff-btn', '.ide-ga-diff'] },
    { id: 'preview', priority: 60, label: '网页预览', sels: ['#ide-preview-btn', '.ide-ga-preview'] },
  ];
  function ideEditorActionEntries(gid, pane) {
    const out = [];
    EDITOR_ACTION_META.forEach((meta) => {
      let btn = null;
      for (const sel of meta.sels) {
        const hit = pane.querySelector(sel);
        if (hit) { btn = hit; break; }
      }
      if (btn) out.push({ meta, btn });
    });
    return out;
  }
  function ideEditorHeaderOverflowed(tb) {
    if (!tb) return false;
    const tr = tb.getBoundingClientRect();
    if (tr.width <= 0) return false;
    return Array.from(tb.children).some((c) => {
      if (!c || c.classList.contains('hidden')) return false;
      if (c.classList.contains('ide-tabs')) return false;
      let cs = null;
      try { cs = getComputedStyle(c); } catch (e) { cs = null; }
      if (cs && cs.display === 'none') return false;
      const r = c.getBoundingClientRect();
      return r.width > 0 && (r.right > tr.right + 1 || r.left < tr.left - 1);
    });
  }
  function ideEditorActionsReflow(gid) {
    const pane = typeof ideLayoutPaneEl === 'function' ? ideLayoutPaneEl(gid) : null;
    const g = typeof ideGroup === 'function' ? ideGroup(gid) : null;
    if (!pane || !g) return;
    const tb = pane.querySelector('.ide-tabsbar');
    if (!tb) return;
    const entries = ideEditorActionEntries(gid, pane);
    entries.forEach((e) => e.btn.classList.remove('ide-act-overflowed'));
    const split = pane.querySelector('.ide-group-actions .ide-group-split');
    const splitCaret = pane.querySelector('.ide-group-actions .ide-group-split-caret');
    if (split) split.classList.remove('ide-act-overflowed');
    if (splitCaret) splitCaret.classList.remove('ide-act-overflowed');
    const hidden = [];
    const visibleCandidates = () => entries
      .filter((e) => !e.btn.classList.contains('hidden') && !e.btn.classList.contains('ide-act-overflowed'))
      .sort((a, b) => a.meta.priority - b.meta.priority);
    let guard = 0;
    while (ideEditorHeaderOverflowed(tb) && guard++ < entries.length) {
      const next = visibleCandidates()[0];
      if (!next) break;
      next.btn.classList.add('ide-act-overflowed');
      hidden.push(next);
    }
    if (ideEditorHeaderOverflowed(tb)) {
      if (splitCaret) splitCaret.classList.add('ide-act-overflowed');
      if (split) split.classList.add('ide-act-overflowed');
    }
    g.overflowActions = hidden.map((x) => ({ id: x.meta.id, meta: x.meta, btn: x.btn }));
  }
  function ideEditorOverflowMenuItems(gid, g) {
    const list = (g && Array.isArray(g.overflowActions)) ? g.overflowActions : [];
    const out = [];
    list.forEach((a) => {
      const btn = a && a.btn;
      if (!btn || !btn.isConnected || !btn.classList.contains('ide-act-overflowed')) return;
      const rawTitle = String(btn.title || '').replace(/（[^）]*）\s*$/, '').trim();
      const label = btn.getAttribute('aria-label') || rawTitle || a.meta.label;
      const key = (btn.dataset && btn.dataset.hk && typeof ideHkText === 'function') ? ideHkText(btn.dataset.hk) : '';
      out.push({
        label: label,
        key: key,
        disabled: !!btn.disabled,
        run: () => {
          if (typeof ideSetActiveGroup === 'function') ideSetActiveGroup(gid);
          if (btn.disabled) return;
          try { btn.click(); } catch (e) { /* 忽略 */ }
        },
      });
    });
    return out;
  }

  /* 同步每组动作按钮可见性（非左组；左组仍由 ideUpdateActiveButtons 处理） */
  function ideLayoutSyncGroupActions() {
    if (typeof ideGroupsInit !== 'function') return;
    const groups = ideGroupsInit();
    const leaves = ideLayoutLeafIds();
    const atMax = leaves.length >= MAX_GROUPS;
    const narrow = typeof IDE_SPLIT_MIN_W === 'number' && window.innerWidth < IDE_SPLIT_MIN_W;
    const canSplit = !atMax && !narrow;
    const splitTip = atMax ? '已达到 ' + MAX_GROUPS + ' 个编辑组上限' : (narrow ? '窗口较窄，暂时不能拆分（可折叠 AI 对话扩大编辑区）' : '向右拆分编辑器（Ctrl+\\；Alt+点击向下拆分）');
    Object.keys(groups).forEach((gid) => {
      const g = groups[gid];
      const pane = g && (g.paneEl || ideLayoutPaneEl(gid));
      if (!pane) return;
      pane.classList.toggle('locked', !!g.locked);
      pane.classList.toggle('is-max', state.ideMaxGroup === gid);
      const lockFlag = pane.querySelector('.ide-group-lock');
      if (lockFlag) lockFlag.classList.toggle('hidden', !(g && g.locked));
      const restoreBtn = pane.querySelector('.ide-group-restore');
      if (restoreBtn) restoreBtn.classList.toggle('hidden', state.ideMaxGroup !== gid);
      const moreBtn0 = pane.querySelector('.ide-group-more');
      if (moreBtn0) {
        moreBtn0.title = g && g.locked ? '更多编辑器组操作（已锁定）' : '更多编辑器组操作';
        moreBtn0.classList.toggle('on', !!(g && g.locked));
      }
      const splitBtn0 = pane.querySelector('.ide-group-split');
      if (splitBtn0) {
        splitBtn0.disabled = !canSplit;
        splitBtn0.title = splitTip;
        splitBtn0.setAttribute('aria-label', '拆分编辑器：' + splitTip);
      }
      const splitCaret0 = pane.querySelector('.ide-group-split-caret');
      if (splitCaret0) {
        splitCaret0.disabled = !canSplit;
        splitCaret0.title = canSplit ? '选择拆分方向' : splitTip;
      }
      if (gid === 'left') { ideEditorActionsReflow(gid); return; }
      const rel = g ? g.open : '';
      const q = (sel) => pane.querySelector(sel);
      const setHidden = (sel, hidden) => { const b = q(sel); if (b) b.classList.toggle('hidden', hidden); };
      const runBtn = q('.ide-ga-run');
      if (runBtn) {
        const can = !!(rel && ((typeof ideTexEligible === 'function' && ideTexEligible(rel))
          || (typeof idePyEligible === 'function' && idePyEligible(rel))
          || (typeof ideCEligible === 'function' && ideCEligible(rel))));
        runBtn.classList.toggle('hidden', !can);
        if (can) runBtn.title = (typeof ideTexEligible === 'function' && ideTexEligible(rel)) ? '编译 LaTeX' : '运行 / 编译并运行（Ctrl+Alt+R）';
      }
      const mdBtn = q('.ide-ga-md');
      if (mdBtn) {
        if (typeof ideMdSyncActionBtn === 'function') ideMdSyncActionBtn(mdBtn, rel, !!(g && g.md && g.mdActive));
        else mdBtn.classList.toggle('hidden', !(rel && typeof ideMdEligible === 'function' && ideMdEligible(rel)));
      }
      const pvBtn = q('.ide-ga-preview');
      if (pvBtn) pvBtn.classList.toggle('hidden', !(rel && typeof idePreviewEligible === 'function' && idePreviewEligible(rel)));
      const diffBtn = q('.ide-ga-diff');
      if (diffBtn) {
        const canDiff = !!(rel && ((state.ideReview || []).some((it) => it && it.path === rel)
          || (state.ideReviewPending || []).some((it) => it && it.path === rel)));
        diffBtn.classList.toggle('hidden', !canDiff);
      }
      const saveBtn = q('.ide-ga-save');
      if (saveBtn) saveBtn.classList.toggle('hidden', !rel);
      ideEditorActionsReflow(gid);
    });
  }
  function ideLayoutSyncHeaders() {
    Object.keys(ideGroupsInit()).forEach((gid) => {
      const pane = ideLayoutPaneEl(gid);
      if (pane) ideLayoutEnsureHeader(gid, pane);
    });
    ideLayoutSyncGroupActions();
  }

  function ideLayoutPresetNow() {
    const t = ideLayoutTree();
    const leaves = ideLayoutLeafIds();
    if (leaves.length === 1) return 'single';
    if (!t || t.type !== 'branch' || !Array.isArray(t.children)) return '';
    const kids = t.children;
    const allLeaves = kids.every((c) => c && c.type === 'leaf');
    if (t.dir === 'row' && allLeaves && kids.length === 2) return 'two-col';
    if (t.dir === 'col' && allLeaves && kids.length === 2) return 'two-row';
    if (t.dir === 'row' && allLeaves && kids.length === 3) return 'three-col';
    if (t.dir === 'row' && kids.length === 2 && kids.every((c) =>
      c && c.type === 'branch' && c.dir === 'col' && Array.isArray(c.children) && c.children.length === 2)) return 'grid-2x2';
    return '';
  }

  function ideLayoutSplitMenu(gid, anchor) {
    const menu = document.getElementById('ide-ctxmenu');
    if (!menu || typeof ideMenuShow !== 'function') return;
    const r = anchor.getBoundingClientRect();
    const atMax = ideLayoutLeafIds().length >= MAX_GROUPS;
    const narrow = window.innerWidth < IDE_SPLIT_MIN_W;
    const disabled = atMax || narrow;
    const reason = atMax ? '已达到 ' + MAX_GROUPS + ' 个编辑组上限' : (narrow ? '窗口较窄，暂时不能拆分' : '');
    const item = (label, dir, icon, extra) => Object.assign({
      label: label, icon: icon, disabled: disabled, reason: disabled ? reason : '',
      run: () => ideLayoutSplit(gid, dir),
    }, extra || {});
    const items = [
      { header: '拆分方向' },
      item('向右拆分编辑器', 'right', GA_SPLIT_ICONS.right, { key: 'Ctrl+\\' }),
      item('向下拆分编辑器', 'down', GA_SPLIT_ICONS.down),
      item('向左拆分编辑器', 'left', GA_SPLIT_ICONS.left),
      item('向上拆分编辑器', 'up', GA_SPLIT_ICONS.up),
    ];
    if (typeof ideMenuReturnEl !== 'undefined') ideMenuReturnEl = anchor;
    ideMenuShow(menu, Math.max(4, r.right - 220), r.bottom + 2, items);
  }

  function ideLayoutGroupMenu(gid, anchor) {
    const g = ideGroup(gid);
    const ids = ideLayoutLeafIds();
    const r = anchor.getBoundingClientRect();
    const item = (label, run, extra) => Object.assign({ label: label, run: run }, extra || {});
    const mdActive = !!(g && g.md && g.mdActive);
    const hasActive = !!(g && (mdActive ? g.mdRel : ideActiveItemId(g)));
    const overflow = ideEditorOverflowMenuItems(gid, g);
    const maxed = state.ideMaxGroup === gid;
    const atMax = ids.length >= MAX_GROUPS;
    const narrow = window.innerWidth < IDE_SPLIT_MIN_W;
    const splitBlocked = atMax || narrow;
    const splitReason = atMax ? '已达到 ' + MAX_GROUPS + ' 个编辑组上限' : (narrow ? '窗口较窄，暂时不能拆分' : '');
    const preset = ideLayoutPresetNow();
    const items = [];
    items.push({ header: '编辑组' + (ids.length > 1 ? ' · ' + (typeof ideLayoutGroupLabel === 'function' ? ideLayoutGroupLabel(gid) : '') : '') + (g && g.locked ? ' · 已锁定' : '') });
    if (overflow.length) items.push(...overflow, { sep: true });
    items.push(
      item('向右拆分编辑器', () => ideLayoutSplit(gid, 'right'), { icon: GA_SPLIT_ICONS.right, key: 'Ctrl+\\', disabled: splitBlocked, reason: splitReason }),
      item('向下拆分编辑器', () => ideLayoutSplit(gid, 'down'), { icon: GA_SPLIT_ICONS.down, disabled: splitBlocked, reason: splitReason }),
      item('向左拆分编辑器', () => ideLayoutSplit(gid, 'left'), { icon: GA_SPLIT_ICONS.left, disabled: splitBlocked, reason: splitReason }),
      item('向上拆分编辑器', () => ideLayoutSplit(gid, 'up'), { icon: GA_SPLIT_ICONS.up, disabled: splitBlocked, reason: splitReason }),
      { sep: true },
      item(mdActive ? '在另一分栏打开预览' : '复制当前编辑器到下一分组', () => { void ideLayoutCopyToNeighbor(gid); }, { icon: GA_MENU_ICON.copy, disabled: !hasActive }),
      item('关闭 Markdown 预览', () => { ideSetActiveGroup(gid); if (typeof ideMdToggle === 'function') void ideMdToggle(false); }, { disabled: !(g && (g.md || g.mdActive)) }),
      { sep: true },
      item(maxed ? '还原分组大小' : '最大化分组', () => ideLayoutToggleMaximize(gid), { icon: GA_MENU_ICON.max }),
      item(g && g.locked ? '解锁分组' : '锁定分组', () => ideLayoutToggleLock(gid), { icon: g && g.locked ? GA_MENU_ICON.unlock : GA_MENU_ICON.lock, checked: !!(g && g.locked) }),
      item('合并到相邻分组', () => ideLayoutJoinGroup(gid), { icon: GA_MENU_ICON.merge, disabled: ids.length < 2 }),
      item('合并全部编辑组', () => ideLayoutJoinAll('left'), { icon: GA_MENU_ICON.joinAll, disabled: ids.length < 2 }),
      { sep: true },
      { header: '编辑器布局' },
      ...GA_LAYOUTS.map(([name, label]) => item(label, () => ideLayoutApplyPreset(name), {
        icon: GA_LAYOUT_ICON[name], checked: preset === name,
      })),
      { sep: true },
      item('关闭分组', () => ideLayoutCloseGroup(gid), { icon: GA_MENU_ICON.close, disabled: ids.length < 2 || gid === 'left', danger: true }),
    );
    const menu = document.getElementById('ide-ctxmenu');
    if (!menu) return;
    if (typeof ideMenuReturnEl !== 'undefined') ideMenuReturnEl = anchor;
    if (typeof ideMenuShow === 'function') ideMenuShow(menu, r.right, r.bottom, items);
  }

  /* ---------------- 布局渲染 / 分隔条 ---------------- */
  function makeSash(node, index) {
    const s = document.createElement('div');
    s.className = 'ide-split-resizer';
    s.dataset.dir = node.dir;
    s.title = '拖动调整分组大小（双击平分；方向键微调）';
    s.setAttribute('role', 'separator');
    s.setAttribute('aria-orientation', node.dir === 'row' ? 'vertical' : 'horizontal');
    s.tabIndex = 0;
    s.setAttribute('aria-label', '调整编辑组大小');
    const grip = document.createElement('span');
    grip.className = 'ide-sash-grip';
    grip.setAttribute('aria-hidden', 'true');
    s.appendChild(grip);
    const partsOf = () => {
      const box = s.parentElement;
      if (!box) return null;
      const kids = Array.from(box.children).filter((c) => !c.classList.contains('ide-split-resizer'));
      const a = kids[index], b = kids[index + 1];
      if (!a || !b) return null;
      return { box: box, a: a, b: b };
    };
    const clamp = (v) => Math.max(MIN_RATIO, Math.min(1 - MIN_RATIO, v));
    const sumSizes = () => (Number(node.sizes[index]) || 1) + (Number(node.sizes[index + 1]) || 1) || 2;
    const syncAria = () => {
      const total = sumSizes();
      const pct = Math.round(((Number(node.sizes[index]) || 1) / total) * 100);
      s.setAttribute('aria-valuemin', String(Math.round(MIN_RATIO * 100)));
      s.setAttribute('aria-valuemax', String(Math.round((1 - MIN_RATIO) * 100)));
      s.setAttribute('aria-valuenow', String(pct));
      s.setAttribute('aria-valuetext', '第一个分组占 ' + pct + '%');
    };
    syncAria();
    const applyRatio = (ratio) => {
      const p = partsOf();
      if (!p) return;
      const r = clamp(ratio);
      const sum = sumSizes();
      node.sizes[index] = r * sum;
      node.sizes[index + 1] = (1 - r) * sum;
      p.a.style.flex = node.sizes[index] + ' 1 0';
      p.b.style.flex = node.sizes[index + 1] + ' 1 0';
      updatePrimarySplitRatio(node);
      syncAria();
      if (typeof ideLayoutEditors === 'function') ideLayoutEditors();
    };
    s.addEventListener('dblclick', () => {
      const total = sumSizes();
      node.sizes[index] = total / 2;
      node.sizes[index + 1] = total / 2;
      ideLayoutRender();
      if (window.GMIDE && GMIDE.workspace) GMIDE.workspace.touch();
    });
    s.addEventListener('keydown', (e) => {
      const row = node.dir === 'row';
      const dec = row ? 'ArrowLeft' : 'ArrowUp';
      const inc = row ? 'ArrowRight' : 'ArrowDown';
      const total = sumSizes();
      const cur = (Number(node.sizes[index]) || 1) / total;
      const step = e.shiftKey ? 0.1 : 0.05;
      let next = null;
      if (e.key === dec) next = cur - step;
      else if (e.key === inc) next = cur + step;
      else if (e.key === 'Home') next = MIN_RATIO;
      else if (e.key === 'End') next = 1 - MIN_RATIO;
      else if (e.key === 'Enter' || e.key === ' ') next = 0.5;
      if (next === null) return;
      e.preventDefault();
      applyRatio(next);
      if (window.GMIDE && GMIDE.workspace) GMIDE.workspace.touch();
    });
    s.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const p = partsOf();
      if (!p) return;
      const row = node.dir === 'row';
      const box = p.box, a = p.a, b = p.b;
      const total = (row ? box.getBoundingClientRect().width : box.getBoundingClientRect().height)
        - (node.children.length - 1) * 4;
      if (total <= 0) return;
      const sa = row ? a.getBoundingClientRect().width : a.getBoundingClientRect().height;
      const sb = row ? b.getBoundingClientRect().width : b.getBoundingClientRect().height;
      const start = row ? e.clientX : e.clientY;
      const minPx = Math.min(total * MIN_RATIO, 160);
      const tip = document.createElement('div');
      tip.className = 'ide-sash-tip';
      tip.textContent = (s.getAttribute('aria-valuenow') || '50') + '%';
      document.body.appendChild(tip);
      const placeTip = (ev) => {
        tip.style.left = (ev.clientX + 12) + 'px';
        tip.style.top = (ev.clientY + 12) + 'px';
      };
      placeTip(e);
      s.classList.add('dragging');
      document.body.classList.add('ide-layout-resizing');
      document.body.dataset.layoutResizeDir = node.dir;
      const move = (ev) => {
        const delta = (row ? ev.clientX : ev.clientY) - start;
        const na = Math.max(minPx, Math.min(sa + sb - minPx, sa + delta));
        const ratioA = na / (sa + sb);
        const sum = sumSizes();
        node.sizes[index] = sum * ratioA;
        node.sizes[index + 1] = sum * (1 - ratioA);
        a.style.flex = node.sizes[index] + ' 1 0';
        b.style.flex = node.sizes[index + 1] + ' 1 0';
        updatePrimarySplitRatio(node);
        syncAria();
        tip.textContent = (s.getAttribute('aria-valuenow') || '50') + '%';
        placeTip(ev);
        if (typeof ideLayoutEditors === 'function') ideLayoutEditors();
      };
      const up = () => {
        s.classList.remove('dragging');
        document.body.classList.remove('ide-layout-resizing');
        delete document.body.dataset.layoutResizeDir;
        if (tip.parentNode) tip.parentNode.removeChild(tip);
        document.removeEventListener('mousemove', move);
        document.removeEventListener('mouseup', up);
        if (typeof ideLayoutEditors === 'function') ideLayoutEditors();
        if (window.GMIDE && GMIDE.workspace) GMIDE.workspace.touch();
      };
      document.addEventListener('mousemove', move);
      document.addEventListener('mouseup', up);
    });
    return s;
  }
  function updatePrimarySplitRatio(node) {
    // 兼容旧 ideSplitRatio：记录根/第一个横向 split 的左侧比例
    const root = ideLayoutTree();
    if (root && root.type === 'branch' && root.children && root.children.length >= 2) {
      const first = root.children[0];
      const total = root.sizes.reduce((n, x) => n + (Number(x) || 0), 0) || 1;
      let ratio = (Number(root.sizes[0]) || 0) / total;
      if (root.children[0] && root.children[0].type === 'branch' && root.children[0].children[0]
          && root.children[0].children[0].type === 'leaf' && root.children[0].children[0].gid === 'left') {
        ratio = (Number(root.sizes[0]) || 0) / total;
      }
      if (Number.isFinite(ratio)) ideSplitRatio = Math.max(0.1, Math.min(0.9, ratio));
    }
  }

  function ideLayoutRender() {
    const rootEl = document.getElementById('ide-editors');
    if (!rootEl) return;
    ideLayoutFlag();
    const groups = ideGroupsInit();
    const tree = ideLayoutTree();
    const leaves = ideLayoutLeafIds();
    // 先把现有 pane 引用记到分组状态，再脱离 DOM；随后重建树时复用同一批 pane（保留 Monaco / 富视图 DOM）
    Array.from(rootEl.querySelectorAll('.ide-pane')).forEach((p) => {
      if (p.dataset && p.dataset.pane && groups[p.dataset.pane]) groups[p.dataset.pane].paneEl = p;
      p.classList.add('hidden');
      p.style.flex = '';
      p.remove();
    });
    rootEl.replaceChildren();
    const maxGid = state.ideMaxGroup && leaves.includes(state.ideMaxGroup) ? state.ideMaxGroup : '';
    const visible = maxGid ? [maxGid] : leaves;
    const paneOf = (gid) => {
      const pane = ideLayoutEnsurePane(gid);
      pane.classList.remove('hidden');
      return pane;
    };
    function build(node) {
      if (node.type === 'leaf') {
        const pane = paneOf(node.gid);
        pane.dataset.layoutRole = 'leaf';
        return pane;
      }
      const el = document.createElement('div');
      el.className = 'ide-layout-branch';
      el.dataset.dir = node.dir;
      el.style.flex = '1 1 0';
      el.style.minWidth = '0';
      el.style.minHeight = '0';
      node.children.forEach((child, i) => {
        if (i > 0) el.appendChild(makeSash(node, i - 1));
        const childEl = build(child);
        const size = Number(node.sizes[i]) || 1;
        childEl.style.flex = size + ' 1 0';
        childEl.style.minWidth = '0';
        childEl.style.minHeight = '0';
        el.appendChild(childEl);
      });
      return el;
    }
    if (maxGid) {
      const pane = paneOf(maxGid);
      rootEl.appendChild(pane);
    } else if (tree.type === 'leaf') {
      rootEl.appendChild(paneOf(tree.gid));
    } else {
      rootEl.appendChild(build(tree));
    }
    // 不在当前树中的分组（如暂存的 right / 被关闭的空组）：收进隐藏池，保留 DOM 供恢复
    const pool = document.createElement('div');
    pool.id = 'ide-pane-pool';
    pool.className = 'hidden';
    Object.keys(groups).forEach((gid) => {
      if (visible.includes(gid)) return;
      const pane = ideLayoutPaneEl(gid);
      if (pane) {
        pane.classList.add('hidden');
        pane.style.flex = '';
        pane.dataset.layoutRole = 'hidden';
        pool.appendChild(pane);
      }
    });
    if (pool.children.length) rootEl.appendChild(pool);
    // 当前活动组若被隐藏（合并/关闭后），回到可见组
    if (!visible.includes(state.ideActiveGroup)) {
      state.ideActiveGroup = visible[0] || 'left';
    }
    Array.from(rootEl.querySelectorAll('.ide-pane')).forEach((p) => {
      p.classList.toggle('active', p.dataset.pane === state.ideActiveGroup);
    });
    rootEl.classList.toggle('is-split', leaves.length > 1);
    ideLayoutSyncGroupActions();
    if (typeof ideLayoutSyncEmpty === 'function') ideLayoutSyncEmpty();
    if (typeof ideLayoutEditors === 'function') ideLayoutEditors();
    if (typeof ideBrowserSyncBounds === 'function') { try { ideBrowserSyncBounds(); } catch (e) { /* 忽略 */ } }
  }

  /* ---------------- 组创建 / 元素分配 / 清空 ---------------- */
  function allocGroupId() {
    const groups = ideGroupsInit();
    const inTree = ideLayoutLeafIds();
    if (!inTree.includes('right') && !groups.right) return 'right';
    if (!inTree.includes('right') && groups.right && !(groups.right.tabs || []).length && !groups.right.open) return 'right';
    for (const cand of ['right', 'g3', 'g4']) {
      if (!inTree.includes(cand) && !(groups[cand] && ((groups[cand].tabs || []).length || groups[cand].open))) {
        if (cand === 'right') return 'right';
        if (!groups[cand]) return cand;
      }
    }
    for (const cand of ['g3', 'g4']) if (!inTree.includes(cand)) return cand;
    return '';
  }
  function clearGroupContent(gid) {
    const g = ideGroup(gid);
    if (!g) return;
    if (window.Reader && typeof window.Reader.isOpen === 'function' && window.Reader.isOpen(gid)) {
      try { window.Reader.close(gid); } catch (e) { /* 忽略 */ }
    }
    if (g.mdActive && typeof ideMdHideContent === 'function') { try { ideMdHideContent(gid); } catch (e) { /* 忽略 */ } }
    g.tabs = []; g.pinned = []; g.open = ''; g.activeItem = ''; g.preview = ''; g.view = 'editor';
    g.md = false; g.mdActive = false; g.mdRel = ''; g.mdEditMode = false;
    g.loadingRel = '';
    g.locked = false;
    try { if (g.editor) g.editor.setModel(null); } catch (e) { /* 忽略 */ }
  }
  function ideLayoutResetHiddenGroup(gid) {
    const g = ideGroup(gid);
    if (!g) return;
    clearGroupContent(gid);
    if (typeof GMIDE !== 'undefined' && GMIDE.preview && typeof GMIDE.preview.onGroupRemoved === 'function') {
      try { GMIDE.preview.onGroupRemoved(gid); } catch (e) { /* 忽略 */ }
    }
    if (typeof ideReviewRemoveGroup === 'function') { try { ideReviewRemoveGroup(gid); } catch (e) { /* 忽略 */ } }
  }

  /* 复制当前编辑器到相邻分组（只复制，不移动；MD 预览走原“在另一分栏打开预览”） */
  async function ideLayoutCopyToNeighbor(gid) {
    const g = ideGroup(gid);
    if (!g) return false;
    const active = (g.md && g.mdActive) ? (g.mdRel || ideActiveItemId(g)) : ideActiveItemId(g);
    if (!active) return false;
    if (g.md && g.mdActive && typeof ideMdOpenToSide === 'function') {
      ideSetActiveGroup(gid);
      ideMdOpenToSide();
      return true;
    }
    const ids = ideLayoutLeafIds();
    if (ids.length < 2) {
      const ng = await ideLayoutSplit(gid, 'right');
      return !!ng;
    }
    const i = ids.indexOf(gid);
    const target = ids[i + 1] || ids[i - 1] || '';
    if (!target) return false;
    const tg = ideGroup(target);
    if (!tg) return false;
    if (!(tg.tabs || []).includes(active)) tg.tabs.push(active);
    tg.open = active;
    tg.activeItem = active;
    tg.preview = '';
    ideCreateGroupState(target);
    if (state.ideMonaco) ideEnsureEditor(state.ideMonaco, target);
    ideLayoutEnsurePane(target);
    ideSetActiveGroup(target);
    renderIdeTabs();
    if (typeof ideIsPdf === 'function' && ideIsPdf(active)) {
      if (typeof openPdfItem === 'function') void openPdfItem(active);
    } else if (typeof ideActivateItem === 'function') {
      ideActivateItem(active, target);
    }
    if (window.GMIDE && GMIDE.workspace) GMIDE.workspace.touch();
    return true;
  }

  function ideFocusGroupByIndex(idx) {
    const ids = ideLayoutLeafIds();
    const n = Number(idx);
    if (!Number.isFinite(n) || n < 0 || n >= ids.length) return false;
    const gid = ids[n];
    ideSetActiveGroup(gid);
    const g = ideGroup(gid);
    const wrap = ideGroupWrap(gid);
    try {
      const focusFallback = (el) => {
        if (!el) return;
        if (!el.hasAttribute('tabindex')) el.setAttribute('tabindex', '-1');
        try { el.focus({ preventScroll: true }); } catch (e) { /* 忽略 */ }
      };
      if (g && g.md && g.mdActive) {
        const body = wrap && wrap.querySelector('.ide-md-body');
        focusFallback(body || wrap);
      } else if (g && g.view === 'preview') {
        const pv = wrap && wrap.querySelector('.ide-preview');
        focusFallback(pv || wrap);
      } else if (g && g.view === 'editor' && g.editor && typeof g.editor.focus === 'function') {
        g.editor.focus();
      } else {
        focusFallback(wrap);
      }
    } catch (e) { /* 忽略 */ }
    return true;
  }

  /* ---------------- 拆分 / 复制当前编辑器 ---------------- */
  function normalizeDir(dir) {
    if (dir === 'down' || dir === 'col') return { axis: 'col', after: true };
    if (dir === 'up') return { axis: 'col', after: false };
    if (dir === 'left') return { axis: 'row', after: false };
    return { axis: 'row', after: true };
  }
  function replaceLeaf(node, target, make) {
    if (!node) return null;
    if (node.type === 'leaf') return node.gid === target ? make(node) : node;
    node.children = (node.children || []).map((c) => replaceLeaf(c, target, make));
    return node;
  }
  async function ideLayoutDuplicateItem(srcGid, dstGid, item, srcGroup) {
    const g = ideGroup(dstGid);
    if (!g || !item) return;
    if (typeof ideIsBrowserItem === 'function' && ideIsBrowserItem(item)) {
      // 浏览器页签归属单一分组：复制拆分时在目标组开空预览（用户可在地址栏打开新页）
      return;
    }
    if (!(g.tabs || []).includes(item)) g.tabs = [item];
    else g.tabs = [item];
    g.open = item;
    g.activeItem = item;
    g.preview = '';
    g.view = 'editor';
    if (typeof ideIsPdf === 'function' && ideIsPdf(item)) {
      const ed = state.ideMonaco ? ideEnsureEditor(state.ideMonaco, dstGid) : null;
      if (ed) { try { ed.setModel(null); } catch (e) { /* 忽略 */ } }
      await openPdfItem(item);
      return;
    }
    if (srcGroup && srcGroup.md && srcGroup.mdRel === item && !srcGroup.mdEditMode) {
      const ed = state.ideMonaco ? ideEnsureEditor(state.ideMonaco, dstGid) : null;
      if (ed && state.ideModels[item]) { try { ed.setModel(state.ideModels[item]); } catch (e) { /* 忽略 */ } }
      if (typeof ideMdOpenTab === 'function') { try { await ideMdOpenTab(dstGid, item); } catch (e) { /* 忽略 */ } }
      return;
    }
    if (ideIsBrowserItem(item) === false) {
      // 复制标签：若已有 model 直接切到该 model；否则走正常打开（会落到当前活动组）
      if (state.ideModels[item]) {
        const prev = state.ideActiveGroup;
        if (prev !== dstGid) ideSetActiveGroup(dstGid);
        ideActivate(item);
      } else {
        await openIdeFile(item, { pin: true, group: dstGid });
      }
    }
  }
  async function ideLayoutSplit(gid, dir, opts) {
    const srcId = gid && ideGroup(gid) ? gid : state.ideActiveGroup;
    if (!srcId) return '';
    const o = opts || {};
    if (!state.ideMonaco) { toast('编辑器还在加载，稍后再分屏'); return ''; }
    if (ideLayoutLeafIds().length >= MAX_GROUPS) { toast('最多支持 ' + MAX_GROUPS + ' 个编辑组'); return ''; }
    if (!o.force && window.innerWidth < IDE_SPLIT_MIN_W) { toast('窗口较窄，暂时不能分屏'); return false; }
    if (state.ideMaxGroup) state.ideMaxGroup = '';
    const d = normalizeDir(dir);
    let newGid = allocGroupId();
    if (!newGid) { toast('没有可用的编辑组位置'); return ''; }
    if (newGid === 'right' && ideGroupsInit().right) {
      // 复用 idle 的 right 组状态（保留 tabsSel 等 selector）
      ideCreateGroupState('right');
    } else {
      ideCreateGroupState(newGid);
    }
    // 先确保新组干净
    clearGroupContent(newGid);
    ideLayoutEnsurePane(newGid);
    if (state.ideMonaco) ideEnsureEditor(state.ideMonaco, newGid);
    const makeNew = (srcLeaf) => branch(d.axis, d.after ? [srcLeaf, leaf(newGid)] : [leaf(newGid), srcLeaf], [0.5, 0.5]);
    state.ideLayoutTree = replaceLeaf(ideLayoutTree(), srcId, (n) => makeNew(n));
    ideLayoutFlag();
    ideLayoutRender();
    ideSetActiveGroup(newGid);
    const src = ideGroup(srcId);
    const active = ideActiveItemId(src);
    if (active && !o.noDuplicate) {
      try { await ideLayoutDuplicateItem(srcId, newGid, active, src); } catch (e) { /* 忽略 */ }
    }
    renderIdeTabs();
    ideApplyGroupView(newGid);
    setTimeout(() => {
      const ed = ideGroup(newGid).editor;
      if (ed) { try { ed.layout(); ed.focus(); } catch (e) { /* 忽略 */ } }
      if (typeof ideLayoutEditors === 'function') ideLayoutEditors();
    }, 30);
    if (window.GMIDE && GMIDE.workspace) GMIDE.workspace.touch();
    if (typeof ideUpdateStatus === 'function') ideUpdateStatus();
    return newGid;
  }

  /* 从树中移除叶子并收起空 branch */
  function removeLeaf(node, gid) {
    if (!node) return null;
    if (node.type === 'leaf') return node.gid === gid ? null : node;
    const kids = [];
    const sizes = [];
    node.children.forEach((c, i) => {
      const r = removeLeaf(c, gid);
      if (r) { kids.push(r); sizes.push(Number(node.sizes[i]) || 1); }
    });
    if (!kids.length) return null;
    if (kids.length === 1) return kids[0];
    const sum = sizes.reduce((n, x) => n + x, 0) || 1;
    return branch(node.dir, kids, sizes.map((x) => x / sum));
  }
  function siblingLeafForJoin(gid) {
    const ids = ideLayoutLeafIds();
    if (ids.length < 2) return '';
    const i = ids.indexOf(gid);
    if (i < 0) return ids[0];
    if (gid === 'left') return ids[1];
    if (i > 0) return ids[i - 1];
    return ids[i + 1] || '';
  }
  function ideLayoutJoinGroup(gid) {
    const srcId = gid && ideGroup(gid) ? gid : state.ideActiveGroup;
    const ids = ideLayoutLeafIds();
    if (ids.length < 2) return false;
    // 左组作为常驻根：点左组合并 = 把相邻组并入左组；其它组 = 合并到相邻（优先左侧）组
    let removeId = srcId, keepId = '';
    if (srcId === 'left') {
      removeId = ids[1]; keepId = 'left';
    } else {
      keepId = siblingLeafForJoin(srcId) || 'left';
    }
    if (!removeId || !keepId || removeId === keepId) return false;
    const src = ideGroup(removeId), dst = ideGroup(keepId);
    if (!src || !dst) return false;
    const srcActive = ideActiveItemId(src);
    const srcRdRel = (window.Reader && typeof window.Reader.isOpen === 'function' && window.Reader.isOpen(removeId)
      && typeof window.Reader.current === 'function') ? window.Reader.current(removeId) : '';
    const dstRdRel = (window.Reader && typeof window.Reader.isOpen === 'function' && window.Reader.isOpen(keepId)
      && typeof window.Reader.current === 'function') ? window.Reader.current(keepId) : '';
    // 视图状态先转移（MD / 浏览器预览跨组合栏）
    if (typeof GMIDE !== 'undefined' && GMIDE.preview && typeof GMIDE.preview.onGroupJoin === 'function') {
      try { GMIDE.preview.onGroupJoin(removeId, keepId); } catch (e) { /* 忽略 */ }
    }
    (src.tabs || []).forEach((rel) => { if (!(dst.tabs || []).includes(rel)) dst.tabs.push(rel); });
    if (!Array.isArray(dst.pinned)) dst.pinned = [];
    if (!Array.isArray(src.pinned)) src.pinned = [];
    const pinMerge = (dst.pinned || []).concat(src.pinned).filter((rel, i, arr) =>
      arr.indexOf(rel) === i && (dst.tabs || []).includes(rel));
    if (pinMerge.length) {
      dst.pinned = pinMerge;
      dst.tabs = pinMerge.concat((dst.tabs || []).filter((x) => !pinMerge.includes(x)));
    }
    Object.keys(src.viewStates || {}).forEach((p) => { if (!dst.viewStates[p]) dst.viewStates[p] = src.viewStates[p]; });
    if (srcActive && (dst.tabs || []).includes(srcActive)) {
      dst.activeItem = srcActive;
      dst.open = srcActive;
    }
    if (!srcRdRel && dstRdRel && (dst.tabs || []).includes(dstRdRel)) dst.activeItem = dstRdRel;
    if (src.open && !dst.open) dst.open = src.open;
    // 关闭源组阅读器并清理源组视图状态
    if (srcRdRel && window.Reader && typeof window.Reader.close === 'function') {
      try { window.Reader.close(removeId); } catch (e) { /* 忽略 */ }
    }
    clearGroupContent(removeId);
    if (typeof GMIDE !== 'undefined' && GMIDE.preview && typeof GMIDE.preview.onGroupRemoved === 'function') {
      try { GMIDE.preview.onGroupRemoved(removeId); } catch (e) { /* 忽略 */ }
    }
    if (typeof ideReviewRemoveGroup === 'function') { try { ideReviewRemoveGroup(removeId); } catch (e) { /* 忽略 */ } }
    state.ideLayoutTree = removeLeaf(ideLayoutTree(), removeId) || leaf('left');
    ideLayoutFlag();
    // 非 left/right 的临时组直接移除 state；right 保留空壳供下次首拆复用
    if (removeId !== 'right' && removeId !== 'left') {
      try { ideRemoveGroupState(removeId); } catch (e) { /* 忽略 */ }
    }
    ideLayoutRender();
    ideSetActiveGroup(keepId);
    renderIdeTabs();
    ideApplyGroupView(keepId);
    // 目标组接着显示源组正在读的 PDF / 源组激活的编辑器
    if (srcRdRel && (dst.tabs || []).includes(srcRdRel)) {
      setTimeout(() => {
        if (ideGroup().id !== keepId) ideSetActiveGroup(keepId);
        if (typeof openPdfItem === 'function') void openPdfItem(srcRdRel);
      }, 0);
    } else if (dst.activeItem && (dst.tabs || []).includes(dst.activeItem)
        && !(typeof ideIsPdf === 'function' && ideIsPdf(dst.activeItem))) {
      const act = dst.activeItem;
      if (dst.open !== act) dst.open = act;
      if (typeof ideActivateItem === 'function') {
        setTimeout(() => {
          try { ideActivateItem(act, keepId); } catch (e) { /* 忽略 */ }
        }, 0);
      }
    }
    if (typeof ideUpdateStatus === 'function') ideUpdateStatus();
    setTimeout(() => {
      if (typeof ideLayoutEditors === 'function') ideLayoutEditors();
    }, 30);
    if (window.GMIDE && GMIDE.workspace) GMIDE.workspace.touch();
    return true;
  }
  /** 移除已空分组：同步布局树、分组内容/状态与工作区快照。 */
  function ideLayoutDropGroupState(gid, forceActive) {
    state.ideLayoutTree = removeLeaf(ideLayoutTree(), gid) || leaf('left');
    ideLayoutFlag();
    if (gid !== 'right') { try { ideRemoveGroupState(gid); } catch (e) { /* 忽略 */ } }
    else clearGroupContent('right');
    ideLayoutRender();
    if (forceActive) ideSetActiveGroup(forceActive);
    else if (!ideLayoutLeafIds().includes(state.ideActiveGroup)) ideSetActiveGroup(ideLayoutLeafIds()[0] || 'left');
    renderIdeTabs();
    if (window.GMIDE && GMIDE.workspace) GMIDE.workspace.touch();
  }
  function ideLayoutRemoveEmptyGroup(gid) {
    if (!gid || gid === 'left' || !ideLayoutLeafIds().includes(gid)) return false;
    const g = ideGroup(gid);
    if (!g || (g.tabs || []).length || g.open) return false;
    if (typeof GMIDE !== 'undefined' && GMIDE.preview && typeof GMIDE.preview.onGroupRemoved === 'function') {
      try { GMIDE.preview.onGroupRemoved(gid); } catch (e) { /* 忽略 */ }
    }
    if (typeof ideReviewRemoveGroup === 'function') { try { ideReviewRemoveGroup(gid); } catch (e) { /* 忽略 */ } }
    ideLayoutDropGroupState(gid);
    return true;
  }
  function ideLayoutJoinAll(targetGid) {
    let guard = 0;
    const keep = targetGid || 'left';
    const hadSplit = ideLayoutLeafIds().length > 1;
    while (ideLayoutLeafIds().length > 1 && guard++ < 6) {
      const ids = ideLayoutLeafIds();
      let removeId = '';
      if (keep === 'left') removeId = ids.find((x) => x !== 'left') || '';
      else removeId = ids[ids.length - 1] !== keep ? ids[ids.length - 1] : (ids.find((x) => x !== keep) || '');
      if (!removeId || removeId === keep) break;
      if (!ideLayoutJoinGroup(removeId)) break;
    }
    if (typeof ideLayoutLeafIds === 'function') {
      state.ideLayoutTree = leaf('left');
      ideLayoutFlag();
      // 清空 idle right 组并回收到隐藏池
      if (ideGroup('right')) clearGroupContent('right');
      ideLayoutRender();
      ideSetActiveGroup('left');
      renderIdeTabs();
      ideApplyGroupView('left');
    }
    if (window.GMIDE && GMIDE.workspace) GMIDE.workspace.touch();
    if (hadSplit && typeof toast === 'function') toast('已合并全部编辑组');
    return true;
  }
  function ideLayoutCloseGroup(gid) {
    const ids = ideLayoutLeafIds();
    if (ids.length < 2 || gid === 'left') return false;
    const g = ideGroup(gid);
    if (!g) return false;
    const closeAll = () => {
      ideSetActiveGroup(gid);
      const list = (g.tabs || []).slice();
      for (const rel of list) {
        state.ideDirtyMap[rel] = false;
        if (typeof ideIsBrowserItem === 'function' && ideIsBrowserItem(rel)) {
          if (typeof ideCloseBrowserItem === 'function') ideCloseBrowserItem(rel);
        } else {
          try { ideCloseTabForce(rel); } catch (e) { /* 忽略 */ }
        }
      }
      if (ideLayoutLeafIds().includes(gid) && !(g.tabs || []).length) {
        if (typeof GMIDE !== 'undefined' && GMIDE.preview && typeof GMIDE.preview.onGroupRemoved === 'function') {
          try { GMIDE.preview.onGroupRemoved(gid); } catch (e) { /* 忽略 */ }
        }
        if (typeof ideReviewRemoveGroup === 'function') { try { ideReviewRemoveGroup(gid); } catch (e) { /* 忽略 */ } }
        ideLayoutDropGroupState(gid, 'left');
      }
    };
    const dirty = (g.tabs || []).some((rel) => !(typeof ideIsBrowserItem === 'function' && ideIsBrowserItem(rel)) && state.ideDirtyMap[rel]);
    if (dirty) {
      const n = (g.tabs || []).filter((rel) => state.ideDirtyMap[rel]).length;
      ideConfirm('关闭分组', '该分组有 ' + n + ' 个未保存的文件，仍要关闭整个分组吗？', '关闭分组', closeAll);
    } else closeAll();
    return true;
  }
  function ideLayoutToggleMaximize(gid) {
    const id = gid || state.ideActiveGroup;
    if (!ideLayoutLeafIds().includes(id)) return false;
    state.ideMaxGroup = state.ideMaxGroup === id ? '' : id;
    ideLayoutRender();
    ideSetActiveGroup(id);
    setTimeout(() => { if (typeof ideLayoutEditors === 'function') ideLayoutEditors(); }, 20);
    if (window.GMIDE && GMIDE.workspace) GMIDE.workspace.touch();
    return true;
  }
  function ideLayoutToggleLock(gid) {
    const g = ideGroup(gid || state.ideActiveGroup);
    if (!g) return false;
    g.locked = !g.locked;
    ideLayoutSyncGroupActions();
    toast(g.locked ? '已锁定分组：新打开的文件会进入其他分组' : '已解锁分组');
    if (window.GMIDE && GMIDE.workspace) GMIDE.workspace.touch();
    return g.locked;
  }
  function ideLayoutApplyRatio(ratio, save) {
    const r = Math.max(0.1, Math.min(0.9, Number(ratio) || 0.5));
    ideSplitRatio = r;
    const root = ideLayoutTree();
    if (root && root.type === 'branch' && root.children && root.children.length >= 2) {
      const total = root.sizes.reduce((n, x) => n + (Number(x) || 0), 0) || 1;
      root.sizes[0] = r * total;
      root.sizes[1] = (1 - r) * total;
      ideLayoutRender();
    }
    if (save && window.GMIDE && GMIDE.workspace) GMIDE.workspace.touch();
    return r;
  }

  /* ---------------- 预设布局 ---------------- */
  async function ideLayoutEnsureGroupCount(n) {
    let ids = ideLayoutLeafIds();
    while (ids.length < n) {
      const newGid = allocGroupId();
      if (!newGid) break;
      ideCreateGroupState(newGid);
      clearGroupContent(newGid);
      ideLayoutEnsurePane(newGid);
      if (state.ideMonaco) ideEnsureEditor(state.ideMonaco, newGid);
      // 放到当前树中（用于暂存的临时结构），随后由 preset 重建树
      state.ideLayoutTree = branch('row', [ideLayoutTree(), leaf(newGid)], [0.5, 0.5]);
      ideLayoutFlag();
      ideLayoutRender();
      ids = ideLayoutLeafIds();
    }
    return ids;
  }
  async function ideLayoutApplyPreset(name) {
    if (!state.ideMonaco) { toast('编辑器还在加载，稍后再试'); return false; }
    if (state.ideMaxGroup) state.ideMaxGroup = '';
    const p = String(name || 'single');
    const need = p === 'single' ? 1 : (p === 'two-col' || p === 'two-row' ? 2 : (p === 'three-col' ? 3 : 4));
    let ids = ideLayoutLeafIds();
    if (ids.length > need) {
      // 多出的组把标签并到第一个组并移除
      while (ideLayoutLeafIds().length > need) {
        const cur = ideLayoutLeafIds();
        const victim = cur[cur.length - 1];
        if (!victim || victim === 'left') break;
        if (!ideLayoutJoinGroup(victim)) break;
      }
      ids = ideLayoutLeafIds();
    }
    if (ids.length < need) ids = await ideLayoutEnsureGroupCount(need);
    if (p === 'single') {
      ideLayoutJoinAll('left');
      return true;
    }
    if (ids.length < need) { toast('无法创建足够的编辑组'); return false; }
    if (p === 'two-col') state.ideLayoutTree = branch('row', [leaf(ids[0]), leaf(ids[1])], [0.5, 0.5]);
    else if (p === 'two-row') state.ideLayoutTree = branch('col', [leaf(ids[0]), leaf(ids[1])], [0.5, 0.5]);
    else if (p === 'three-col') state.ideLayoutTree = branch('row', [leaf(ids[0]), leaf(ids[1]), leaf(ids[2])], [1 / 3, 1 / 3, 1 / 3]);
    else {
      state.ideLayoutTree = branch('row', [
        branch('col', [leaf(ids[0]), leaf(ids[2] || ids[0])], [0.5, 0.5]),
        branch('col', [leaf(ids[1] || ids[0]), leaf(ids[3] || ids[1] || ids[0])], [0.5, 0.5]),
      ], [0.5, 0.5]);
    }
    ideLayoutFlag();
    ideLayoutRender();
    if (!ideLayoutLeafIds().includes(state.ideActiveGroup)) state.ideActiveGroup = ids[0] || 'left';
    ideSetActiveGroup(state.ideActiveGroup);
    renderIdeTabs();
    ideApplyGroupView(state.ideActiveGroup);
    setTimeout(() => { if (typeof ideLayoutEditors === 'function') ideLayoutEditors(); }, 30);
    if (window.GMIDE && GMIDE.workspace) GMIDE.workspace.touch();
    return true;
  }

  /* ---------------- 初始化 / 绑定 ---------------- */
  function ideLayoutInit() {
    if (layoutBound) return;
    const panel = document.getElementById('ide-panel');
    if (!panel || panel.classList.contains('hidden') && !document.getElementById('ide-editors')) return;
    const rootEl = document.getElementById('ide-editors');
    if (!rootEl) return;
    layoutBound = true;
    // 初始：left 在树中，right 暂存隐藏池
    ideGroupsInit();
    ideLayoutEnsurePane('left');
    if (ideGroupsInit().right) ideLayoutEnsurePane('right');
    ideLayoutFlag();
    ideLayoutRender();
    document.addEventListener('mousedown', (e) => {
      const pane = e.target && e.target.closest ? e.target.closest('#ide-editors .ide-pane') : null;
      if (pane && pane.dataset.pane && state.ideActiveGroup !== pane.dataset.pane) {
        ideSetActiveGroup(pane.dataset.pane);
      }
    }, true);
    // 容器尺寸变化时重排各组 Monaco，并同步拆分按钮的可用状态
    window.addEventListener('resize', () => {
      if (state.uiMode !== 'ide') return;
      if (typeof ideLayoutSyncGroupActions === 'function') ideLayoutSyncGroupActions();
      if (typeof ideLayoutEditors === 'function') ideLayoutEditors();
    });
  }
  function ideLayoutEditors() {
    if (typeof ideGroupsInit !== 'function') return;
    const groups = ideGroupsInit();
    Object.keys(groups).forEach((k) => {
      const ed = groups[k] && groups[k].editor;
      if (ed) { try { ed.layout(); } catch (e) { /* 忽略 */ } }
    });
  }
  function ideLayoutBind() { ideLayoutInit(); }

  /* 恢复快照里的 layout 树（供工作区恢复） */
  function ideLayoutRestore(tree) {
    const clean = sanitizeTree(tree) || leaf('left');
    const ids = ideLayoutLeafIds(clean);
    ids.forEach((gid) => {
      ideCreateGroupState(gid);
      ideLayoutEnsurePane(gid);
      if (state.ideMonaco && gid !== 'left') ideEnsureEditor(state.ideMonaco, gid);
    });
    state.ideLayoutTree = clean;
    state.ideMaxGroup = '';
    ideLayoutFlag();
    ideLayoutRender();
  }
  function sanitizeTree(node, depth) {
    if (!node || typeof node !== 'object' || (depth || 0) > 10) return null;
    if (node.type === 'leaf') {
      const gid = String(node.gid || '').replace(/[^a-zA-Z0-9_-]/g, '');
      return gid ? leaf(gid) : null;
    }
    if (node.type === 'branch' && Array.isArray(node.children)) {
      const kids = node.children.map((c) => sanitizeTree(c, (depth || 0) + 1)).filter(Boolean);
      if (!kids.length) return null;
      if (kids.length === 1) return kids[0];
      const sizes = kids.map((_, i) => Math.max(0.05, Number((node.sizes || [])[i]) || 1));
      const sum = sizes.reduce((n, x) => n + x, 0) || 1;
      return branch(node.dir === 'col' ? 'col' : 'row', kids.slice(0, MAX_GROUPS), sizes.slice(0, MAX_GROUPS).map((x) => x / sum));
    }
    return null;
  }

  window.ideLayoutTree = ideLayoutTree;
  window.ideLayoutLeafIds = ideLayoutLeafIds;
  window.ideLayoutHasGroup = ideLayoutHasGroup;
  window.ideLayoutEnsurePane = ideLayoutEnsurePane;
  window.ideLayoutRender = ideLayoutRender;
  window.ideLayoutSplit = ideLayoutSplit;
  window.ideLayoutJoinGroup = ideLayoutJoinGroup;
  window.ideLayoutRemoveEmptyGroup = ideLayoutRemoveEmptyGroup;
  window.ideLayoutJoinAll = ideLayoutJoinAll;
  window.ideFocusGroupByIndex = ideFocusGroupByIndex;
  window.ideEditorActionsReflow = ideEditorActionsReflow;
  window.ideLayoutDuplicateItem = ideLayoutDuplicateItem;
  window.ideLayoutCloseGroup = ideLayoutCloseGroup;
  window.ideLayoutToggleMaximize = ideLayoutToggleMaximize;
  window.ideLayoutToggleLock = ideLayoutToggleLock;
  window.ideLayoutApplyPreset = ideLayoutApplyPreset;
  window.ideLayoutApplyRatio = ideLayoutApplyRatio;
  window.ideLayoutInit = ideLayoutInit;
  window.ideLayoutBind = ideLayoutBind;
  window.ideLayoutEditors = ideLayoutEditors;
  window.ideLayoutSyncGroupActions = ideLayoutSyncGroupActions;
  window.ideLayoutSyncHeaders = ideLayoutSyncHeaders;
  window.ideLayoutSyncEmpty = ideLayoutSyncEmpty;
  window.ideLayoutPresetNow = ideLayoutPresetNow;
  window.ideLayoutSplitMenu = ideLayoutSplitMenu;
  window.ideLayoutGroupLabel = ideLayoutGroupLabel;
  window.ideLayoutSerialize = ideLayoutSerialize;
  window.ideLayoutRestore = ideLayoutRestore;
  window.ideLayoutResetHiddenGroup = ideLayoutResetHiddenGroup;
})();
