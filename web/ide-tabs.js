'use strict';
/* ============================================================
   IDE TabStrip / Split（P3）
   - 共享标签栏与左右分屏：预览标签固定、关闭重开、导航历史、拖拽排序
   - 跨分组拖拽移动标签；分屏比例记忆（工作区快照 v1）；窄屏自动合并
   - 标签栏支持 role=tab / aria-selected / 方向键与菜单键
   ============================================================ */
const IDE_SPLIT_MIN_W = 860;
let ideSplitRatio = 0.5;
let _ideSplitNarrowNotified = false;
try {
  const _sp = window.GMIDE && GMIDE.workspace ? GMIDE.workspace.get().split : null;
  if (_sp && Number(_sp.ratio) >= 0.2 && Number(_sp.ratio) <= 0.8) ideSplitRatio = Number(_sp.ratio);
} catch (e) { /* 使用默认 50% */ }
function ideSplitApplyRatio(ratio, save) {
  ideSplitRatio = Math.max(0.2, Math.min(0.8, Number(ratio) || 0.5));
  const paneL = document.querySelector('.ide-pane[data-pane="left"]');
  if (paneL && state.ideSplit) paneL.style.flex = '0 0 ' + (ideSplitRatio * 100).toFixed(2) + '%';
  ideLayoutEditors();
  if (save && window.GMIDE && GMIDE.workspace) GMIDE.workspace.touch();
}
function ideSplitRatioNow() { return ideSplitRatio; }

function ideSplitToggle(force) {
  const groups = ideGroupsInit();
  const on = (typeof force === 'boolean') ? force : !state.ideSplit;
  if (on === !!state.ideSplit) return state.ideSplit;
  const pane = document.querySelector('.ide-pane[data-pane="right"]');
  const resizer = $('#ide-split-resizer');
  if (!pane) return state.ideSplit;
  if (on && !state.ideMonaco) { toast('编辑器还在加载，稍后再分屏'); return false; }
  // 窄屏行为：窗口过窄时不允许手动分屏；已在分屏的由 resize 监听自动合并
  if (on && window.innerWidth < IDE_SPLIT_MIN_W) { toast('窗口较窄，暂时不能分屏'); return false; }
  state.ideSplit = !!on;
  pane.classList.toggle('hidden', !on);
  if (resizer) resizer.classList.toggle('hidden', !on);
  const gR = groups.right;
  if (on) {
    const ed = ideEnsureEditor(state.ideMonaco, 'right');
    ideSplitApplyRatio(ideSplitRatio, false);
    const rel = state.ideOpen;
    if (rel && !ideIsImage(rel)) {
      gR.tabs = [rel];
      gR.open = rel;
      gR.preview = '';
      gR.view = 'editor';
      const model = state.ideModels[rel];
      if (ed && model) ed.setModel(model);
    }
    ideSetActiveGroup('right');
    setTimeout(() => {
      if (ed) { try { ed.layout(); ed.focus(); } catch (e) { /* 忽略 */ } }
      renderIdeTabs();
    }, 30);
  } else {
    const gL = groups.left;
    // 右栏里的 PDF 阅读器会随分屏一起隐藏：先关掉，避免留下看不见的打开状态
    const rd = document.querySelector('.rd-root.rd-in-editor');
    if (rd && rd.closest('.ide-pane[data-pane="right"]') && window.Reader && typeof window.Reader.close === 'function') {
      try { window.Reader.close(); } catch (e) { /* 忽略 */ }
    }
    (gR.tabs || []).forEach((rel) => { if (!gL.tabs.includes(rel)) gL.tabs.push(rel); });
    if (window.GMIDE && GMIDE.preview && typeof GMIDE.preview.onSplitCollapse === 'function') {
      GMIDE.preview.onSplitCollapse();
    }
    // 右栏的视图状态带回左栏，下次在左栏打开同一文件时还能回到原位置
    if (gR.editor && gR.open) {
      const rm = gR.editor.getModel();
      if (rm && state.ideModels[gR.open] === rm) {
        try { gR.viewStates[gR.open] = gR.editor.saveViewState(); } catch (e) { /* 忽略 */ }
      }
    }
    Object.keys(gR.viewStates || {}).forEach((p) => {
      if (!gL.viewStates[p]) gL.viewStates[p] = gR.viewStates[p];
    });
    gR.viewStates = {};
    gR.tabs = []; gR.open = ''; gR.preview = ''; gR.view = 'editor';
    if (gR.editor && gR.editor.getModel()) {
      try { gR.editor.setModel(null); } catch (e) { /* 忽略 */ }
    }
    ideSetActiveGroup('left');
    ideApplyGroupView('left');
    if (gL.md && gL.mdActive) ideMdShowContent('left');
    renderIdeTabs();
    const paneL = document.querySelector('.ide-pane[data-pane="left"]');
    if (paneL) paneL.style.flex = '';
    setTimeout(() => { if (gL.editor) { try { gL.editor.layout(); } catch (e) { /* 忽略 */ } } }, 30);
  }
  if (window.GMIDE && GMIDE.workspace) GMIDE.workspace.touch();
  return state.ideSplit;
}
/* 在另一侧分组打开文件：左栏发起→右栏，右栏发起→左栏；未分屏时先分屏 */
async function ideOpenToSide(rel, fromGid) {
  const target = rel || state.ideOpen;
  if (!target) return;
  if (!state.ideMonaco) return toast('编辑器还在加载，稍后再试');
  const toRight = !state.ideSplit || fromGid !== 'right';
  const gid = toRight ? 'right' : 'left';
  if (gid === 'right' && !state.ideSplit) ideSplitToggle(true);
  ideSetActiveGroup(gid);
  await openIdeFile(target, { pin: true });
}
function ideLayoutEditors() {
  const groups = ideGroupsInit();
  ['left', 'right'].forEach((k) => {
    const ed = groups[k].editor;
    if (ed) { try { ed.layout(); } catch (e) { /* 忽略 */ } }
  });
}
/* 分屏拖拽条：4px 命中区，双击恢复 50% */
function ideSplitBind() {
  const close = $('#ide-split-close');
  if (close && close.dataset.bound !== '1') {
    close.dataset.bound = '1';
    close.onclick = () => ideSplitToggle(false);
  }
  const rz = $('#ide-split-resizer');
  if (!rz || rz.dataset.bound === '1') return;
  rz.dataset.bound = '1';
  const paneL = document.querySelector('.ide-pane[data-pane="left"]');
  rz.addEventListener('dblclick', () => {
    if (paneL) paneL.style.flex = '';
    ideSplitApplyRatio(0.5, true);
  });
  rz.addEventListener('mousedown', (e) => {
    if (e.button !== 0 || !paneL) return;
    const box = $('#ide-editors');
    if (!box) return;
    e.preventDefault();
    const total = box.getBoundingClientRect().width;
    const left0 = paneL.getBoundingClientRect().width;
    const startX = e.clientX;
    rz.classList.add('dragging');
    let raf = 0;
    const schedule = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => { raf = 0; ideLayoutEditors(); });
    };
    const move = (ev) => {
      const w = Math.max(160, Math.min(total - 160, left0 + (ev.clientX - startX)));
      paneL.style.flex = '0 0 ' + w + 'px';
      if (total > 0) ideSplitRatio = Math.max(0.2, Math.min(0.8, w / total));
      schedule();
    };
    const up = () => {
      rz.classList.remove('dragging');
      document.removeEventListener('mousemove', move);
      document.removeEventListener('mouseup', up);
      ideLayoutEditors();
      if (window.GMIDE && GMIDE.workspace) {
        GMIDE.workspace.patch({ split: { ratio: ideSplitRatio } });
      }
    };
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', up);
  });
}

/* ---------------- 顶部标签页（对齐 VS Code 的行为） ----------------
   · 预览标签：资源树单击 = 斜体预览，再单击别的文件时原地替换；双击 / 开始编辑 /
     点击标签本身即固定。VS Code 的 tabs 默认就是这个模型。
   · 同名文件用「上级目录/文件名」消歧，仍重名再逐级加。
   · 关闭当前标签后优先激活右侧邻居。
   · 右键：关闭 / 关闭其他 / 关闭右侧 / 全部关闭 / 复制路径。
   · 快捷键：Ctrl+W 关闭，Ctrl+Tab / Ctrl+Shift+Tab / Ctrl+PgUp / Ctrl+PgDn 切换。
   ================================================================ */
function ideDropTab(rel) {
  ideAutosaveClear(rel);
  // 另一个分栏还开着同一个文件：model / 缓存 / 脏标记都要保留
  if (ideAnyGroupOpen(rel)) return;
  if (state.ideModels[rel]) { try { state.ideModels[rel].dispose(); } catch (e) { /* 忽略 */ } delete state.ideModels[rel]; }
  const cached = state.ideCache[rel];
  if (cached && cached.image && cached.url) { try { URL.revokeObjectURL(cached.url); } catch (e) { /* 忽略 */ } }
  delete state.ideCache[rel];
  delete state.ideDirtyMap[rel];
  if (typeof ideDraftClear === 'function') ideDraftClear(rel);
  const groups = ideGroupsInit();
  Object.keys(groups).forEach((k) => {
    delete groups[k].viewStates[rel];
    if (groups[k].preview === rel) groups[k].preview = '';
  });
}
function ideMarkTabKind(rel, preview) {
  if (preview) {
    const old = state.idePreviewTab;
    // 旧预览标签还没被改过 → 被新预览原地替换（这是 VS Code 预览标签的核心语义）
    if (old && old !== rel && !state.ideDirtyMap[old] && (state.ideTabList || []).includes(old)) {
      state.ideTabList.splice(state.ideTabList.indexOf(old), 1);
      ideDropTab(old);
    }
    state.idePreviewTab = rel;
  } else if (state.idePreviewTab === rel) {
    state.idePreviewTab = '';
  }
}
function idePinTab(rel) {
  if (!rel || state.idePreviewTab !== rel) return;
  state.idePreviewTab = '';
  renderIdeTabs();
}
/* VS Code 预览模式设置：workbench.editor.enablePreview（默认开）/ enablePreviewFromQuickOpen（默认关，1.52 起） */
const IDE_PREVIEW_KEY = 'gm.ide.previewEnabled';
const IDE_PREVIEW_QO_KEY = 'gm.ide.previewFromQuickOpen';
function idePreviewEnabled() {
  const st = window.GMIDE && window.GMIDE.storage;
  return !st || st.readString(IDE_PREVIEW_KEY, '1') !== '0';
}
function ideSetPreviewEnabled(on) {
  const st = window.GMIDE && window.GMIDE.storage;
  if (st) st.writeString(IDE_PREVIEW_KEY, on ? '1' : '0');
  if (!on) {
    const gs = ideGroupsInit();
    Object.keys(gs).forEach((k) => { if (gs[k].preview) gs[k].preview = ''; });
    renderIdeTabs();
  }
  if (typeof toast === 'function') toast(on ? '已恢复预览页签：资源管理器单击先进入预览' : '已保持编辑器打开：资源管理器单击直接固定页签');
  return !!on;
}
function idePreviewFromQuickOpenEnabled() {
  const st = window.GMIDE && window.GMIDE.storage;
  return !!(st && st.readString(IDE_PREVIEW_QO_KEY, '0') === '1');
}
function ideTogglePreviewFromQuickOpen() {
  const st = window.GMIDE && window.GMIDE.storage;
  const on = !idePreviewFromQuickOpenEnabled();
  if (st) st.writeString(IDE_PREVIEW_QO_KEY, on ? '1' : '0');
  if (typeof toast === 'function') toast(on ? 'Quick Open 已启用预览页签' : 'Quick Open 已关闭预览页签（VS Code 默认）');
  return on;
}
function ideTabLabel(rel, list) {
  const base = rel.split('/').pop();
  const dup = (list || state.ideTabList || []).filter((p) => p.split('/').pop() === base);
  if (dup.length < 2) return base;
  const parts = rel.split('/');
  for (let n = 2; n <= parts.length; n += 1) {
    const cand = parts.slice(-n).join('/');
    if (dup.filter((p) => p.split('/').slice(-n).join('/') === cand).length < 2) return cand;
  }
  return rel;
}
function ideCycleTab(dir) {
  const list = state.ideTabList || [];
  if (list.length < 2) return;
  const i = Math.max(0, list.indexOf(state.ideOpen));
  ideActivate(list[(i + dir + list.length) % list.length]);
}
/* 面包屑偏好：默认隐藏（顶部 chrome 2 层）；命令面板可开关，非 file 表面由 CSS 强制隐藏 */
const IDE_CRUMBS_KEY = 'gm.ide.crumbs';
function ideCrumbsShown() {
  const st = window.GMIDE && window.GMIDE.storage;
  return !!(st && st.readString(IDE_CRUMBS_KEY, '') === '1');
}
function ideSetCrumbs(on) {
  const st = window.GMIDE && window.GMIDE.storage;
  if (st) st.writeString(IDE_CRUMBS_KEY, on ? '1' : '0');
  ['left', 'right'].forEach((k) => { const g = ideGroup(k); if (g) ideRenderCrumbs(g.open, g.id); });
  return !!on;
}
function ideToggleCrumbs() {
  const on = ideSetCrumbs(!ideCrumbsShown());
  if (typeof toast === 'function') toast(on ? '已显示面包屑' : '已隐藏面包屑');
  return on;
}
/* 当前编辑区表面（file/browser/md/diff/pdf）：按可见节点推导，并把上下文动作（MD / 审阅条）挂到当前编辑组的 tabsbar */
function ideSyncSurface() {
  const p = $('#ide-panel'), w = p && (ideActiveWrap() || p.querySelector('.ide-editor-wrap'));
  const s = !w ? 'file' : w.querySelector('.rd-root.rd-in-editor:not(.hidden)') ? 'pdf' : w.querySelector('#ide-diff:not(.hidden)') ? 'diff' : w.querySelector('#ide-md:not(.hidden)') ? 'md' : w.querySelector('#ide-preview:not(.hidden)') ? 'browser' : 'file';
  if (p && p.dataset.surface !== s) p.dataset.surface = s;
  const tb = w && w.parentElement ? w.parentElement.querySelector('.ide-tabsbar') : null;
  const mdCtx = $('#ide-md-ctx');
  if (tb && mdCtx && mdCtx.parentElement !== tb) tb.appendChild(mdCtx);
  // Phase 2/3：统一 Editor Header —— 浏览器工具条常驻当前分组 tabsbar（仅 browser 表面显示），PDF 条按需并入
  const brCtx = $('#ide-browser-ctx');
  if (brCtx) {
    if (tb && brCtx.parentElement !== tb) tb.appendChild(brCtx);
    brCtx.classList.toggle('hidden', s !== 'browser');
  }
  const rdHost = $('#rd-root');
  if (rdHost) {
    const rdBar = rdHost.querySelector('.rd-bar') || document.querySelector('.ide-tabsbar .rd-bar.in-tabsbar');
    if (rdBar) {
      const inEditor = rdHost.classList.contains('rd-in-editor') && !rdHost.classList.contains('hidden');
      if (s === 'pdf' && inEditor && tb) {
        if (rdBar.parentElement !== tb) tb.appendChild(rdBar);
        rdBar.classList.add('in-tabsbar');
      } else if (rdBar.parentElement !== rdHost) {
        rdHost.insertBefore(rdBar, rdHost.firstChild);
        rdBar.classList.remove('in-tabsbar');
      }
    }
  }
  const center = $('#review-center'), bar = $('.review-bar');
  const ideDiff = $('#ide-diff'), inIde = !!(center && ideDiff && center.parentElement === ideDiff);
  if (bar && center) {
    if (s === 'diff' && inIde && tb) {
      if (bar.parentElement !== tb) tb.appendChild(bar);
      bar.classList.add('in-tabsbar');
    } else if (bar.parentElement !== center) {
      center.insertBefore(bar, center.firstChild);
      bar.classList.remove('in-tabsbar', 'more-open');
      const mb = $('#ide-review-more-btn'); if (mb) mb.setAttribute('aria-expanded', 'false');
    }
  }
  if (typeof ideMdCtxRefresh === 'function') ideMdCtxRefresh();
  return s;
}
function renderIdeTabs() {
  const groups = ideGroupsInit();
  renderIdeTabsGroup(groups.left);
  if (state.ideSplit) renderIdeTabsGroup(groups.right);
  else {
    const rightBox = $(groups.right.tabsSel);
    if (rightBox) rightBox.innerHTML = '';
  }
  if (window.GMIDE && GMIDE.workspace) GMIDE.workspace.touch(); ideSyncSurface();
}
/** R：只同步激活态/选中态，不重建整条标签栏（DOM 与分组标签一致时返回 true）。 */
function ideSyncTabsActive(g) {
  const box = $(g.tabsSel);
  if (!box || g.loadingRel) return false;
  const els = Array.from(box.querySelectorAll('.ide-tab'));
  const expected = (g.tabs || []).slice();
  if (g.md && g.mdRel) expected.push(g.mdRel);
  if (els.length !== expected.length) return false;
  for (let i = 0; i < els.length; i += 1) {
    if (!els[i].dataset || els[i].dataset.path !== expected[i]) return false;
    if (els[i].classList.contains('ide-tab-loading')) return false;
  }
  let activeEl = null;
  els.forEach((t) => {
    const isMd = t.dataset.mdprev === '1';
    const on = isMd ? !!g.mdActive : (!g.mdActive && t.dataset.path === g.open);
    t.classList.toggle('active', on);
    t.setAttribute('aria-selected', on ? 'true' : 'false');
    t.tabIndex = on ? 0 : -1;
    if (on) activeEl = t;
  });
  if (activeEl && box.scrollWidth > box.clientWidth) {
    try { activeEl.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch (e) { /* 忽略 */ }
  }
  return true;
}
function renderIdeTabsGroup(g) {
  const box = $(g.tabsSel);
  if (!box) return;
  box.setAttribute('role', 'tablist');
  box.setAttribute('aria-label', (g.id === 'right' ? '右侧' : '左侧') + '编辑器标签');
  box.innerHTML = '';
  let activeEl = null;
  const loadingRel = (g.loadingRel && !(g.tabs || []).includes(g.loadingRel)) ? g.loadingRel : '';
  (g.tabs || []).forEach((rel, idx) => {
    const isActive = rel === g.open && !g.mdActive && !loadingRel;
    const isPreview = g.preview === rel;
    const t = document.createElement('div');
    t.className = 'ide-tab' + (isActive ? ' active' : '') + (isPreview ? ' preview' : '');
    t.setAttribute('role', 'tab');
    t.setAttribute('aria-selected', isActive ? 'true' : 'false');
    t.tabIndex = isActive ? 0 : -1;
    t.title = rel + (isPreview ? '\n预览标签：双击或开始编辑后固定' : '');
    t.dataset.i = String(idx);
    t.dataset.path = rel;
    const nm = document.createElement('span');
    nm.className = 'ide-tab-name';
    nm.textContent = ideTabLabel(rel, g.tabs);
    t.appendChild(ideIcoEl(rel.split('/').pop(), false));
    t.appendChild(nm);
    if (state.ideDirtyMap[rel]) {
      const dot = document.createElement('span');
      dot.className = 'ide-tab-dot';
      dot.textContent = '●';
      t.appendChild(dot);
    }
    const st = ideChangeStatOf(rel);
    if (st) {
      const s = document.createElement('span');
      s.className = 'ide-tab-stat';
      s.innerHTML = '<b class="add">+' + st.adds + '</b> <b class="del">−' + st.dels + '</b>';
      s.title = '待审查：+' + st.adds + ' 行 / −' + st.dels + ' 行';
      t.appendChild(s);
    }
    const x = document.createElement('span');
    x.className = 'ide-tab-x';
    x.textContent = '✕';
    x.title = '关闭';
    x.onclick = (e) => { e.stopPropagation(); ideSetActiveGroup(g.id); ideCloseTab(rel); };
    t.appendChild(x);
    t.onclick = () => {
      ideSetActiveGroup(g.id);
      if (isPreview) idePinTab(rel);
      ideActivate(rel);
    };
    t.addEventListener('dblclick', (e) => { e.preventDefault(); ideSetActiveGroup(g.id); idePinTab(rel); });
    // 中键关闭（VS Code 的常规操作）
    t.addEventListener('auxclick', (e) => { if (e.button === 1) { e.preventDefault(); ideSetActiveGroup(g.id); ideCloseTab(rel); } });
    t.addEventListener('mousedown', (e) => { if (e.button === 1) e.preventDefault(); });
    // 拖拽排序（同一分组内）
    t.draggable = true;
    t.addEventListener('dragstart', (e) => {
      state.ideDragTab = rel;
      state.ideDragTabGroup = g.id;
      t.classList.add('dragging');
      if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
    });
    t.addEventListener('dragover', (e) => { e.preventDefault(); t.classList.add('drop-target'); });
    t.addEventListener('dragleave', () => t.classList.remove('drop-target'));
    t.addEventListener('drop', (e) => {
      e.preventDefault();
      t.classList.remove('drop-target');
      const from = state.ideDragTab;
      if (!from || from === rel) return;
      const fromG = state.ideDragTabGroup || g.id;
      if (fromG !== g.id) { ideMoveTabToGroup(from, fromG, g.id, rel); return; }
      const list = (g.tabs || []).slice();
      const i = list.indexOf(from), j = list.indexOf(rel);
      if (i < 0 || j < 0) return;
      list.splice(i, 1);
      list.splice(j, 0, from);
      g.tabs = list;
      renderIdeTabs();
    });
    t.addEventListener('dragend', () => {
      state.ideDragTab = '';
      state.ideDragTabGroup = '';
      $$('.ide-tabs .ide-tab').forEach((el) => el.classList.remove('dragging', 'drop-target'));
    });
    box.appendChild(t);
    if (isActive) activeEl = t;
  });
  // Markdown 预览标签：独立标签页，和源文件标签并列
  if (g.md && g.mdRel) {
    const rel = g.mdRel;
    const t = document.createElement('div');
    t.className = 'ide-tab ide-tab-mdprev' + (g.mdActive && !loadingRel ? ' active' : '');
    t.title = rel + '\nMarkdown 预览标签';
    t.dataset.path = rel;
    t.dataset.mdprev = '1';
    t.innerHTML = icon('book');
    const nm = document.createElement('span');
    nm.className = 'ide-tab-name';
    nm.textContent = ideMdTabLabel(rel);
    t.appendChild(nm);
    if (state.ideDirtyMap[rel]) {
      const dot = document.createElement('span');
      dot.className = 'ide-tab-dot';
      dot.textContent = '●';
      t.appendChild(dot);
    }
    const x = document.createElement('span');
    x.className = 'ide-tab-x';
    x.textContent = '✕';
    x.title = '关闭预览';
    x.onclick = (e) => { e.stopPropagation(); ideSetActiveGroup(g.id); ideMdCloseTab(g.id); };
    t.appendChild(x);
    t.onclick = () => { ideSetActiveGroup(g.id); ideMdOpenTab(g.id, rel); };
    t.addEventListener('auxclick', (e) => {
      if (e.button === 1) { e.preventDefault(); ideSetActiveGroup(g.id); ideMdCloseTab(g.id); }
    });
    t.addEventListener('mousedown', (e) => { if (e.button === 1) e.preventDefault(); });
    box.appendChild(t);
    if (g.mdActive) activeEl = t;
  }
  // 正在打开的文件：先出标签占位，不等接口返回（VS Code 的 optimistic tab）
  if (loadingRel) {
    const t = document.createElement('div');
    t.className = 'ide-tab ide-tab-loading active';
    t.title = '正在打开 ' + loadingRel;
    t.dataset.path = loadingRel;
    t.appendChild(ideIcoEl(String(loadingRel).split('/').pop(), false));
    const nm = document.createElement('span');
    nm.className = 'ide-tab-name';
    nm.textContent = ideTabLabel(loadingRel, g.tabs);
    t.appendChild(nm);
    const sp = document.createElement('span');
    sp.className = 'ide-tab-spin';
    t.appendChild(sp);
    box.appendChild(t);
    activeEl = t;
  }
  // 激活的标签必须可见：标签多到溢出时把它滚进视口（VS Code 同样行为）
  if (activeEl && box.scrollWidth > box.clientWidth) {
    try { activeEl.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch (e) { /* 忽略 */ }
  }
}
/* 关闭一批标签；有未保存改动时只弹一次确认。 */
function ideCloseTabs(pred, title) {
  const targets = (state.ideTabList || []).filter(pred);
  if (!targets.length) return;
  const closeAll = () => {
    ideRememberClosed(targets);
    targets.forEach((p) => {
      const i = (state.ideTabList || []).indexOf(p);
      if (i < 0) return;
      state.ideTabList.splice(i, 1);
      delete ideGroup().viewStates[p];
      ideDropTab(p);
    });
    if (title === '全部关闭' && ideGroup().md) ideMdDiscard(ideGroup().id);
    if ((state.ideTabList || []).includes(state.ideOpen)) { renderIdeTabs(); return; }
    const next = state.ideTabList[0] || '';
    if (next) ideActivate(next);
    else ideClearEditor();
  };
  const dirty = targets.filter((p) => state.ideDirtyMap[p]);
  if (dirty.length) {
    ideConfirm('未保存的修改', '有 ' + dirty.length + ' 个文件未保存，仍要' + title + '吗？', title, closeAll);
    return;
  }
  closeAll();
}
function ideClearEditor() {
  const g = ideGroup();
  if (g.mdActive) ideMdHideContent(g.id);
  g.open = '';
  if (g.preview) g.preview = '';
  if (g.editor && g.editor.getModel()) {
    try { g.editor.setModel(null); } catch (e) { /* 忽略 */ }
  }
  const t = $('#ide-text'); if (t) t.value = '';
  const img = $('#ide-image-img'); if (img) img.removeAttribute('src');
  ideShowView('editor');
  renderIdeTabs(); ideRenderCrumbs(''); ideSyncTreeActive(); ideUpdateStatus(); ideUpdateDiffBtn();
  // 右栏最后一个标签关掉后自动合回单栏
  if (g.id === 'right' && !(g.tabs || []).length) ideSplitToggle(false);
}
/* ---------------- 导航历史 / 重开关闭窗口 ---------------- */
function ideNavStack() {
  if (!state.ideNavHist) { state.ideNavHist = []; state.ideNavIdx = -1; }
  return state.ideNavHist;
}
function ideNavPush(rel) {
  if (!rel || state.ideNavSkip) return;
  const hist = ideNavStack();
  if (hist[state.ideNavIdx] === rel) return;
  hist.length = Math.max(0, state.ideNavIdx + 1);   // 新导航截断前进分支
  hist.push(rel);
  if (hist.length > 60) hist.shift();
  state.ideNavIdx = hist.length - 1;
}
async function ideNavGo(dir) {
  const hist = ideNavStack();
  const next = (state.ideNavIdx < 0 ? hist.length - 1 : state.ideNavIdx) + dir;
  if (next < 0 || next >= hist.length) return;
  state.ideNavIdx = next;
  state.ideNavSkip = true;
  try { await openIdeFile(hist[next], { pin: true }); }
  finally { state.ideNavSkip = false; }
}
function ideRememberClosed(list) {
  if (!Array.isArray(state.ideClosed)) state.ideClosed = [];
  (list || []).forEach((rel) => {
    if (!rel) return;
    state.ideClosed.push({ rel: rel, preview: state.idePreviewTab === rel });
    if (state.ideClosed.length > 20) state.ideClosed.shift();
  });
}
async function ideReopenClosed() {
  const stack = state.ideClosed || [];
  const item = stack.pop();
  if (!item) return toast('没有可重新打开的编辑器');
  await openIdeFile(item.rel, item.preview ? { preview: true } : { pin: true });
}
/* F8 / Shift+F8：按 Monaco markers 在问题之间跳。 */

function ideTabCtxOpen(x, y, rel, gid) {
  const el = document.getElementById('ide-ctxmenu');
  if (!el) return;
  const active = document.activeElement;
  let tabEl = (active && active.closest) ? active.closest('.ide-tab') : null;
  if (!tabEl) {
    for (const node of document.querySelectorAll('.ide-tab')) {
      if (node.dataset && node.dataset.path === rel) { tabEl = node; break; }
    }
  }
  if (tabEl) ideMenuReturnEl = tabEl;
  const g = ideGroup(gid);
  const list = g.tabs || [];
  const i = list.indexOf(rel);
  const isPrev = state.idePreviewTab === rel;
  const items = [{ label: '保持打开（Keep Open）', disabled: !isPrev, run: () => { ideSetActiveGroup(g.id); idePinTab(rel); } }, { sep: true },
    { label: '关闭', key: 'Ctrl+W', run: () => { ideSetActiveGroup(g.id); ideCloseTab(rel); } },
    { label: '关闭其他', disabled: list.length < 2, run: () => { ideSetActiveGroup(g.id); ideCloseTabs((p) => p !== rel, '关闭其他'); } },
    { label: '关闭右侧', disabled: i < 0 || i >= list.length - 1, run: () => { ideSetActiveGroup(g.id); ideCloseTabs((p) => list.indexOf(p) > i, '关闭右侧'); } },
    { label: '全部关闭', disabled: !list.length, run: () => { ideSetActiveGroup(g.id); ideCloseTabs(() => true, '全部关闭'); } },
    { sep: true }, { label: '在侧边打开', disabled: !state.ideMonaco || ideIsPdf(rel), run: () => ideOpenToSide(rel, g.id) },
    { label: '复制路径', run: () => ideCopyPath([rel]) }, { label: '在资源管理器中显示', run: () => ideRevealPath(rel) },
    { label: '在 VS Code 中打开', run: () => ideOpenPathInVsCode(rel) }, ];
  ideMenuShow(el, x, y, items);
}
function ideTabsBind() {
  const groups = ideGroupsInit();
  Object.keys(groups).forEach((k) => {
    const g = groups[k];
    const box = $(g.tabsSel);
    if (!box || box.dataset.bound === '1') return;
    box.dataset.bound = '1';
    // 溢出时滚轮/触控板直接横向滚（滚动条已隐藏）
    box.addEventListener('wheel', (e) => {
      if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
      box.scrollLeft += e.deltaY;
      e.preventDefault();
    }, { passive: false });
    box.addEventListener('contextmenu', (e) => {
      const t = e.target && e.target.closest ? e.target.closest('.ide-tab') : null;
      if (!t) return;
      e.preventDefault();
      const rel = (g.tabs || [])[Number(t.dataset.i)];
      if (!rel) return;
      ideSetActiveGroup(g.id);
      ideTabCtxOpen(e.clientX, e.clientY, rel, g.id);
    });
    // 跨分组拖拽：拖到另一分组的标签栏空白处 = 追加到末尾
    box.addEventListener('dragover', (e) => {
      if (!state.ideDragTab) return;
      if ((state.ideDragTabGroup || g.id) === g.id) return;
      e.preventDefault();
      box.classList.add('drop-target');
    });
    box.addEventListener('dragleave', () => box.classList.remove('drop-target'));
    box.addEventListener('drop', (e) => {
      if (!state.ideDragTab) return;
      if (e.target && e.target.closest && e.target.closest('.ide-tab')) return;
      e.preventDefault();
      box.classList.remove('drop-target');
      const from = state.ideDragTab;
      const fromG = state.ideDragTabGroup || g.id;
      if (from && fromG !== g.id) ideMoveTabToGroup(from, fromG, g.id, '');
    });
    // 标签栏键盘导航：←→ Home End 切换，Enter 激活，Delete 关闭，菜单键弹右键菜单
    box.addEventListener('keydown', (e) => {
      const tabs = Array.from(box.querySelectorAll('.ide-tab'));
      if (!tabs.length) return;
      const focused = document.activeElement && document.activeElement.closest
        ? document.activeElement.closest('.ide-tab') : null;
      let i = tabs.indexOf(focused);
      if (i < 0) return;
      const go = (ni) => {
        e.preventDefault();
        const n = tabs[Math.max(0, Math.min(tabs.length - 1, ni))];
        tabs.forEach((x) => { x.tabIndex = -1; });
        if (n) { n.tabIndex = 0; n.focus(); n.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }
      };
      if (e.key === 'ArrowRight') { go(i + 1); return; }
      if (e.key === 'ArrowLeft') { go(i - 1); return; }
      if (e.key === 'Home') { go(0); return; }
      if (e.key === 'End') { go(tabs.length - 1); return; }
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); tabs[i].click(); return; }
      if (e.key === 'Delete') {
        e.preventDefault();
        const rel = tabs[i].dataset.path;
        if (rel) { ideSetActiveGroup(g.id); ideCloseTab(rel); }
        return;
      }
      if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
        e.preventDefault();
        const rel = (g.tabs || [])[Number(tabs[i].dataset.i)] || tabs[i].dataset.path;
        if (!rel) return;
        const r = tabs[i].getBoundingClientRect();
        ideSetActiveGroup(g.id);
        ideTabCtxOpen(r.left + 12, r.bottom, rel, g.id);
      }
    });
  });
  // 拖到另一分组的编辑区 = 把标签移过去（仅分屏时）
  $$('.ide-pane[data-pane]').forEach((pane) => {
    if (pane.dataset.tabDrop === '1') return;
    pane.dataset.tabDrop = '1';
    pane.addEventListener('dragover', (e) => {
      if (!state.ideDragTab || !state.ideSplit) return;
      const gid = pane.dataset.pane;
      if ((state.ideDragTabGroup || gid) === gid) return;
      e.preventDefault();
      pane.classList.add('tab-drop-target');
    });
    pane.addEventListener('dragleave', () => pane.classList.remove('tab-drop-target'));
    pane.addEventListener('drop', (e) => {
      if (!state.ideDragTab || !state.ideSplit) return;
      const gid = pane.dataset.pane;
      const fromG = state.ideDragTabGroup || gid;
      e.preventDefault();
      pane.classList.remove('tab-drop-target');
      if (fromG !== gid) ideMoveTabToGroup(state.ideDragTab, fromG, gid, '');
    });
  });
  if (ideTabsBind._keys) return;
  ideTabsBind._keys = true;
  // 窄屏：分屏中窗口变窄时自动合并回单栏，避免两个编辑区互相挤压
  window.addEventListener('resize', () => {
    if (state.uiMode !== 'ide') return;
    if (window.innerWidth < IDE_SPLIT_MIN_W) {
      if (state.ideSplit) {
        ideSplitToggle(false);
        if (!_ideSplitNarrowNotified) {
          _ideSplitNarrowNotified = true;
          toast('窗口较窄，已合并分屏');
        }
      }
    } else {
      _ideSplitNarrowNotified = false;
    }
  });
  // 捕获阶段拦下，避免 Monaco / Electron 先吃掉这些键
  document.addEventListener('keydown', (e) => {
    if (state.uiMode !== 'ide') return;
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    const k = (e.key || '').toLowerCase();
    if (k === 'w' && state.ideOpen) {
      e.preventDefault(); e.stopPropagation();
      const g = ideGroup();
      // 当前选中的是预览标签：Ctrl+W 关闭预览，而不是它背后的源文件
      if (g.md && g.mdActive) ideMdCloseTab(g.id);
      else ideCloseTab(state.ideOpen);
    } else if (k === 'tab') {
      e.preventDefault(); e.stopPropagation();
      ideCycleTab(e.shiftKey ? -1 : 1);
    } else if (e.key === 'PageDown' || e.key === 'PageUp') {
      e.preventDefault(); e.stopPropagation();
      ideCycleTab(e.key === 'PageDown' ? 1 : -1);
    }
  }, true);
}

/* ---------------- 跨分组移动标签（TabStrip 共享） ---------------- */
function ideMoveTabToGroup(rel, fromGid, toGid, beforeRel) {
  if (!rel || !fromGid || !toGid || fromGid === toGid) return false;
  if (!state.ideSplit) return false;
  const groups = ideGroupsInit();
  const gs = groups[fromGid];
  const gt = groups[toGid];
  if (!gs || !gt) return false;
  const i = (gs.tabs || []).indexOf(rel);
  if (i < 0) return false;
  gs.tabs.splice(i, 1);
  if (gs.preview === rel) gs.preview = '';
  const j = beforeRel ? (gt.tabs || []).indexOf(beforeRel) : -1;
  if (j >= 0) gt.tabs.splice(j, 0, rel);
  else if (!(gt.tabs || []).includes(rel)) gt.tabs.push(rel);
  if (gs.open === rel) gs.open = gs.tabs[0] || '';
  if (gs.editor) {
    if (gs.open && state.ideModels[gs.open]) {
      try {
        gs.editor.setModel(state.ideModels[gs.open]);
        if (gs.viewStates[gs.open]) gs.editor.restoreViewState(gs.viewStates[gs.open]);
        gs.editor.layout();
      } catch (e) { /* 忽略 */ }
    } else {
      try { gs.editor.setModel(null); } catch (e) { /* 忽略 */ }
    }
  }
  // 源分组只有右栏被拖空：直接合并回左栏
  if (fromGid === 'right' && !gs.tabs.length) {
    gt.open = rel;
    ideSetActiveGroup('left');
    ideSplitToggle(false);
    if ((state.ideTabList || []).includes(rel)) ideActivate(rel);
    return true;
  }
  ideSetActiveGroup(toGid);
  gt.open = rel;
  gt.preview = '';
  if (ideIsPdf(rel)) {
    openIdeFile(rel, { pin: true, group: toGid });
  } else if (state.ideModels[rel]) {
    ideActivate(rel);
  } else {
    openIdeFile(rel, { pin: true, group: toGid });
  }
  renderIdeTabs();
  toast('已移动到' + (toGid === 'right' ? '右栏' : '左栏'));
  return true;
}

/* ---------------- 工作区恢复：标签 / 分屏 / 预览 / 导航历史 ---------------- */
async function ideRestoreWorkspaceTabs(force) {
  if (!window.GMIDE || !GMIDE.workspace) return;
  if (!state.ideMonaco) return;
  // 崩溃恢复挂起时先不自动恢复标签，等用户在恢复条里选择「恢复上次工作区」或「默认布局」
  if (!force && window.ideRecoveryHoldTabs) return;
  const startedAt = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  // 深拷贝：恢复过程是异步的，期间 touch 可能刷新内存快照，不能让它改掉本次要恢复的内容
  const snap = JSON.parse(JSON.stringify(GMIDE.workspace.get()));
  if (Array.isArray(snap.nav.hist) && snap.nav.hist.length) {
    state.ideNavHist = snap.nav.hist.slice();
    state.ideNavIdx = Number.isFinite(Number(snap.nav.idx)) ? Number(snap.nav.idx) : snap.nav.hist.length - 1;
  }
  if (Array.isArray(snap.closed) && snap.closed.length) state.ideClosed = snap.closed.slice(-20).map((x) => ({ rel: x.rel, preview: !!x.preview }));
  if ((state.ideTabList || []).length) return;       // 已有标签（非首次）：不覆盖用户现场
  const left = snap.split.left || { tabs: [], open: '', preview: '' };
  const right = snap.split.right || { tabs: [], open: '', preview: '' };
  const leftTabs = (left.tabs || []).slice(0, 20);
  const rightTabs = (right.tabs || []).slice(0, 20);
  if (!leftTabs.length && !rightTabs.length) return;
  for (const rel of leftTabs) {
    if (state.ideActiveGroup !== 'left') ideSetActiveGroup('left');
    await openIdeFile(rel, { pin: true });
    if ((state.ideTabList || []).includes(rel) && left.preview === rel) state.idePreviewTab = rel;
  }
  if (left.open && (state.ideTabList || []).includes(left.open)) {
    ideSetActiveGroup('left');
    ideActivate(left.open);
    if (left.preview !== left.open) idePinTab(left.open);
  }
  if (snap.split.on && rightTabs.length && window.innerWidth >= IDE_SPLIT_MIN_W) {
    try { ideSplitToggle(true); } catch (e) { /* 分屏失败保持单栏 */ }
    const gR = ideGroup('right');
    // 去掉 ideSplitToggle 自动复制到右栏的当前文件，再按快照重建右栏
    gR.tabs = []; gR.open = ''; gR.preview = ''; gR.view = 'editor';
    if (gR.editor) { try { gR.editor.setModel(null); } catch (e) { /* 忽略 */ } }
    for (const rel of rightTabs) {
      await openIdeFile(rel, { pin: true, group: 'right' });
      if ((gR.tabs || []).includes(rel) && right.preview === rel) gR.preview = rel;
    }
    if (right.open && (gR.tabs || []).includes(right.open)) {
      ideSetActiveGroup('right');
      ideActivate(right.open);
      if (right.preview !== right.open) idePinTab(right.open);
    }
    ideSplitApplyRatio(snap.split.ratio, false);
  }
  // Markdown 预览标签 / 激活态
  ['left', 'right'].forEach((gid) => {
    const md = snap.preview && snap.preview.md ? snap.preview.md[gid] : null;
    if (!md || !md.rel) return;
    if (gid === 'right' && !state.ideSplit) return;
    const g = ideGroup(gid);
    if (!g) return;
    if (md.active && typeof ideMdOpenTab === 'function') {
      ideSetActiveGroup(gid);
      try { ideMdOpenTab(gid, md.rel); } catch (e) { /* 忽略 */ }
    } else if (typeof ideMdEligible === 'function' && ideMdEligible(md.rel)) {
      g.md = true; g.mdRel = md.rel; g.mdActive = false;
    }
  });
  if (snap.split.on && rightTabs.length && state.ideSplit) {
    if (snap.activeGroup === 'right' && right.open) { ideSetActiveGroup('right'); ideActivate(right.open); }
    else if (snap.activeGroup === 'left' && left.open) { ideSetActiveGroup('left'); ideActivate(left.open); }
  }
  // 内置浏览器预览状态（仅桌面端桥接可用时恢复；无桥接的环境静默跳过）
  const br = snap.preview && snap.preview.browser;
  if (br && br.rel && window.gmBrowser && window.GMIDE && GMIDE.preview && typeof GMIDE.preview.openStaticFile === 'function') {
    try { Promise.resolve(GMIDE.preview.openStaticFile(br.rel)).catch(() => {}); } catch (e) { /* 忽略 */ }
  }
  renderIdeTabs();
  const endedAt = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  window.ideLastRestoreMs = Math.max(0, endedAt - startedAt);
  if (window.GMIDE && GMIDE.workspace) GMIDE.workspace.touch();
}

window.GMIDE = window.GMIDE || {};
GMIDE.tabs = {
  version: 'p3',
  bind: ideTabsBind,
  render: renderIdeTabs,
  restoreWorkspace: (force) => ideRestoreWorkspaceTabs(force),
  moveToGroup: ideMoveTabToGroup,
  splitToggle: ideSplitToggle,
  splitRatio: ideSplitRatioNow,
  pin: idePinTab,
  reopen: ideReopenClosed,
  navGo: ideNavGo,
};
window.ideSplitRatio = ideSplitRatioNow;

