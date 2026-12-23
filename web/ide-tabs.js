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
/* EditorItem 轻量模型：file/PDF 用路径；浏览器页面用 `browser:<bridgeTabId>` 虚拟 id。
   每个分组一条 tablist，activeItem 指向当前 item；g.open 仍保持文件路径供保存/状态栏等旧逻辑复用。 */
function ideIsBrowserItem(id) { return typeof id === 'string' && id.indexOf('browser:') === 0; }
function ideBrowserItemTabId(id) { return String(id || '').slice(8); }
function ideActiveItemId(g) { return (g && (g.activeItem || g.open)) || ''; }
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
      gR.activeItem = rel;
      gR.preview = '';
      gR.view = 'editor';
      const model = state.ideModels[rel];
      if (ed && model) ed.setModel(model);
    }
    ideSetActiveGroup('right');
    if (rel && ideIsPdf(rel)) void openPdfItem(rel);
    setTimeout(() => {
      if (ed) { try { ed.layout(); ed.focus(); } catch (e) { /* 忽略 */ } }
      renderIdeTabs();
    }, 30);
  } else {
    const gL = groups.left;
    const rActive = gR.activeItem || '';
    const rightRdRel = (window.Reader && typeof window.Reader.isOpen === 'function' && window.Reader.isOpen('right')
      && typeof window.Reader.current === 'function') ? window.Reader.current('right') : '';
    const leftRdRel = (window.Reader && typeof window.Reader.isOpen === 'function' && window.Reader.isOpen('left')
      && typeof window.Reader.current === 'function') ? window.Reader.current('left') : '';
    // 右栏里的 PDF 阅读器会随分屏一起隐藏：只关闭右侧实例，左组实例保留
    if (window.Reader && typeof window.Reader.close === 'function') {
      try { window.Reader.close('right'); } catch (e) { /* 忽略 */ }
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
    if (rActive && (gL.tabs || []).includes(rActive)) gL.activeItem = rActive;
    // 左组仍在显示自己的 PDF 时保持其激活项与阅读器一致；右组正在读的 PDF 合栏后由左组接着显示
    if (!rightRdRel && leftRdRel && (gL.tabs || []).includes(leftRdRel)) gL.activeItem = leftRdRel;
    gR.tabs = []; gR.open = ''; gR.activeItem = ''; gR.preview = ''; gR.view = 'editor';
    if (gR.editor && gR.editor.getModel()) {
      try { gR.editor.setModel(null); } catch (e) { /* 忽略 */ }
    }
    ideSetActiveGroup('left');
    ideApplyGroupView('left');
    if (gL.md && gL.mdActive) ideMdShowContent('left');
    renderIdeTabs();
    if (rightRdRel && (gL.tabs || []).includes(rightRdRel)) {
      setTimeout(() => { if (typeof openPdfItem === 'function') void openPdfItem(rightRdRel); }, 0);
    }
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
  const g = ideGroup();
  const list = (g && g.tabs) || [];
  if (list.length < 2) return;
  const i = Math.max(0, list.indexOf(ideActiveItemId(g)));
  ideActivateItem(list[(i + dir + list.length) % list.length], g.id);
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
/* 把 Electron 桥的浏览器页面同步成各分组的 editor tab（按 tab 所属分组存放，不跨组搬动单例宿主）。 */
let _ideBrowserSyncBusy = false;
function ideBrowserItemsSync() {
  if (_ideBrowserSyncBusy) return;
  const K = window.GMIDE && window.GMIDE.preview;
  if (!K || typeof K.browserTabs !== 'function') return;
  const tabs = K.browserTabs();
  if (!Array.isArray(tabs)) return;
  const groups = ideGroupsInit();
  const owners = (typeof K.browserOwners === 'function' ? (K.browserOwners() || {}) : {});
  const activeGroup = state.ideActiveGroup || 'left';
  let changed = false;
  _ideBrowserSyncBusy = true;
  try {
    const valid = {};
    const meta = {};
    const ownerOf = {};
    const closedActive = {};
    tabs.forEach((t) => {
      const sid = String(t.id);
      const id = 'browser:' + sid;
      valid[id] = true;
      meta[id] = t;
      let og = owners[sid] === 'right' ? 'right' : (owners[sid] === 'left' ? 'left' : '');
      if (!og && typeof K.browserTabId === 'function') {
        if (String(K.browserTabId('right') || '') === sid) og = 'right';
        else if (String(K.browserTabId('left') || '') === sid) og = 'left';
      }
      if (!og) {
        if ((groups.left.tabs || []).includes(id)) og = 'left';
        else if ((groups.right.tabs || []).includes(id)) og = 'right';
        else og = activeGroup;
      }
      ownerOf[id] = og;
    });
    state.ideBrowserMeta = meta;
    const sig = tabs.map((t) => [t.id, t.url, t.title, t.loading ? '1' : '0', t.active ? '1' : '0', t.rel || ''].join('\u0001')).join('\u0002');
    if (state.ideBrowserMetaSig !== sig) { state.ideBrowserMetaSig = sig; changed = true; }
    ['left', 'right'].forEach((gid) => {
      const g = groups[gid];
      if (!g) return;
      if (!Array.isArray(g.tabs)) g.tabs = [];
      const kept = [];
      (g.tabs || []).forEach((id) => {
        if (!ideIsBrowserItem(id)) { kept.push(id); return; }
        if (!valid[id] || ownerOf[id] !== gid) {
          changed = true;
          if (g.activeItem === id) {
            g.activeItem = '';
            if (!valid[id]) closedActive[gid] = true;
          }
        } else kept.push(id);
      });
      if (kept.length !== (g.tabs || []).length) { g.tabs = kept; changed = true; }
      tabs.forEach((t) => {
        const id = 'browser:' + String(t.id);
        if (ownerOf[id] === gid && !g.tabs.includes(id)) { g.tabs.push(id); changed = true; }
      });
    });
    const activeBridge = tabs.find((t) => t && t.active) || null;
    ['left', 'right'].forEach((gid) => {
      const g = groups[gid];
      if (!g) return;
      const box = document.getElementById(gid === 'right' ? 'ide-preview-right' : 'ide-preview');
      const wrap = ideGroupWrap(gid);
      const previewVisible = !!(g.view === 'preview' && box && !box.classList.contains('hidden')
        && wrap && box.parentElement === wrap);
      const vsTab = (typeof K.browserTabId === 'function') ? String(K.browserTabId(gid) || '') : '';
      let want = '';
      if (previewVisible) {
        if (vsTab && valid['browser:' + vsTab]) want = 'browser:' + vsTab;
        else if (gid === activeGroup && activeBridge) {
          const ai = 'browser:' + String(activeBridge.id);
          if (ownerOf[ai] === gid || !owners[String(activeBridge.id)]) want = ai;
        }
      }
      if (want && g.activeItem !== want) { g.activeItem = want; changed = true; }
      if (g.activeItem && ideIsBrowserItem(g.activeItem) && !(g.tabs || []).includes(g.activeItem)) {
        g.activeItem = g.open && g.tabs.includes(g.open) ? g.open : ((g.tabs || []).find((x) => !ideIsBrowserItem(x)) || '');
        changed = true;
      }
    });
    // 仅当某组正在显示的最后一个浏览器页签被关掉时收起该组预览；空标签状态（地址栏入口）保持打开
    if (!tabs.length) {
      ['left', 'right'].forEach((gid) => {
        if (!closedActive[gid]) return;
        const g = groups[gid];
        const box = document.getElementById(gid === 'right' ? 'ide-preview-right' : 'ide-preview');
        if (!g || g.view !== 'preview' || !box || box.classList.contains('hidden')) return;
        if (gid === activeGroup && typeof ideShowView === 'function') ideShowView('editor');
        else { g.view = 'editor'; box.classList.add('hidden'); if (typeof ideApplyGroupView === 'function') ideApplyGroupView(gid); }
        if (!g.activeItem) g.activeItem = g.open && g.tabs.includes(g.open) ? g.open : ((g.tabs || [])[0] || '');
        changed = true;
      });
    }
    if (changed) {
      let needRender = false;
      ['left', 'right'].forEach((gid) => {
        const g = groups[gid];
        if (g && (typeof ideSyncTabsActive !== 'function' || !ideSyncTabsActive(g))) needRender = true;
      });
      if (needRender) renderIdeTabs();
    }
  } finally { _ideBrowserSyncBusy = false; }
}
/* 当前编辑区表面（file/browser/md/diff/pdf）：按可见节点推导，并把上下文动作（MD / 审阅条）挂到当前编辑组的 tabsbar */
function ideSyncSurface() {
  const p = $('#ide-panel'), w = p && (ideActiveWrap() || p.querySelector('.ide-editor-wrap'));
  const s = !w ? 'file' : w.querySelector('.rd-root.rd-in-editor:not(.hidden)') ? 'pdf' : w.querySelector('.ide-diff:not(.hidden)') ? 'diff' : w.querySelector('.ide-md:not(.hidden)') ? 'md' : w.querySelector('.ide-preview:not(.hidden)') ? 'browser' : 'file';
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
  // Phase 4B2b：每个分组自己的阅读器顶栏并入本组 tabsbar（左右实例互不搬运）
  ['left', 'right'].forEach((gid) => {
    const rdHost = document.getElementById(gid === 'right' ? 'rd-root-right' : 'rd-root');
    if (!rdHost) return;
    const rdBar = rdHost.querySelector('.rd-bar') || rdHost._rdBar
      || document.querySelector('.rd-bar[data-rd-gid="' + gid + '"]');
    if (!rdBar) return;
    rdHost._rdBar = rdBar;
    const wrapG = (typeof ideGroupWrap === 'function') ? ideGroupWrap(gid) : null;
    const tbG = wrapG && wrapG.parentElement ? wrapG.parentElement.querySelector('.ide-tabsbar') : null;
    const inEditorG = rdHost.classList.contains('rd-in-editor') && !rdHost.classList.contains('hidden')
      && wrapG && rdHost.parentElement === wrapG;
    if (inEditorG && tbG) {
      if (rdBar.parentElement !== tbG) tbG.appendChild(rdBar);
      rdBar.classList.add('in-tabsbar');
    } else if (rdBar.parentElement !== rdHost) {
      rdHost.insertBefore(rdBar, rdHost.firstChild);
      rdBar.classList.remove('in-tabsbar');
    }
  });
  if (typeof ideSyncReviewBars === 'function') ideSyncReviewBars();
  if (typeof ideMdCtxRefresh === 'function') ideMdCtxRefresh();
  if (typeof ideBrowserItemsSync === 'function') ideBrowserItemsSync();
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
  if (els.length !== expected.length) return false;
  for (let i = 0; i < els.length; i += 1) {
    if (!els[i].dataset || els[i].dataset.path !== expected[i]) return false;
    if (els[i].classList.contains('ide-tab-loading')) return false;
  }
  let activeEl = null;
  const activeId = ideActiveItemId(g);
  els.forEach((t) => {
    const on = t.dataset.path === activeId;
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
  const activeId = ideActiveItemId(g);
  (g.tabs || []).forEach((rel, idx) => {
    const isBrowser = ideIsBrowserItem(rel);
    const isActive = rel === activeId && !loadingRel;
    const isPreview = !isBrowser && g.preview === rel;
    const meta = isBrowser ? ((state.ideBrowserMeta && state.ideBrowserMeta[rel]) || null) : null;
    const t = document.createElement('div');
    t.className = 'ide-tab' + (isActive ? ' active' : '') + (isPreview ? ' preview' : '')
      + (isBrowser ? ' ide-tab-browser' + (meta && meta.loading ? ' loading' : '') : '');
    t.setAttribute('role', 'tab');
    t.setAttribute('aria-selected', isActive ? 'true' : 'false');
    t.tabIndex = isActive ? 0 : -1;
    let label = ideTabLabel(rel, g.tabs);
    if (isBrowser) {
      let host = '';
      try { host = meta && meta.url ? new URL(meta.url).host : ''; } catch (e) { host = ''; }
      label = (meta && (meta.title || (meta.rel ? String(meta.rel).split('/').pop() : '') || host)) || '浏览器页面';
      t.title = meta && (meta.title || meta.url) ? ((meta.title ? meta.title + '\n' : '') + (meta.url || '')) : '浏览器页面';
      t.dataset.browser = ideBrowserItemTabId(rel);
      t.innerHTML = icon('globe');
    } else {
      t.title = rel + (isPreview ? '\n预览标签：双击或开始编辑后固定' : '');
      t.appendChild(ideIcoEl(rel.split('/').pop(), false));
    }
    t.dataset.i = String(idx);
    t.dataset.path = rel;
    const nm = document.createElement('span');
    nm.className = 'ide-tab-name';
    nm.textContent = label;
    t.appendChild(nm);
    if (!isBrowser && state.ideDirtyMap[rel]) {
      const dot = document.createElement('span');
      dot.className = 'ide-tab-dot';
      dot.textContent = '●';
      t.appendChild(dot);
    }
    if (!isBrowser) {
      const st = ideChangeStatOf(rel);
      if (st) {
        const s = document.createElement('span');
        s.className = 'ide-tab-stat';
        s.innerHTML = '<b class="add">+' + st.adds + '</b> <b class="del">−' + st.dels + '</b>';
        s.title = '待审查：+' + st.adds + ' 行 / −' + st.dels + ' 行';
        t.appendChild(s);
      }
    }
    const x = document.createElement('span');
    x.className = 'ide-tab-x';
    x.textContent = '✕';
    x.title = isBrowser ? '关闭页面' : '关闭';
    x.onclick = (e) => { e.stopPropagation(); ideSetActiveGroup(g.id); ideCloseTab(rel); };
    t.appendChild(x);
    t.onclick = () => {
      ideSetActiveGroup(g.id);
      if (isBrowser) { ideActivateItem(rel, g.id); return; }
      if (isPreview) idePinTab(rel);
      // Markdown 预览是同一 tab 的 viewMode：切回该文件时恢复预览，编辑模式则保持源码
      if (g.md && g.mdRel === rel && !g.mdEditMode) {
        if (g.open !== rel) ideActivate(rel);
        if (!g.mdActive && typeof ideMdShowContent === 'function') ideMdShowContent(g.id);
        return;
      }
      ideActivate(rel);
    };
    t.addEventListener('dblclick', (e) => { e.preventDefault(); ideSetActiveGroup(g.id); if (!isBrowser) idePinTab(rel); });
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
/* 统一关闭 item：浏览器页签走桥 closeTab，文件/PDF 走标签清理。 */
function ideActivateItem(itemId, gid) {
  if (!itemId) return;
  if (gid) ideSetActiveGroup(gid);
  if (ideIsBrowserItem(itemId)) {
    const K = window.GMIDE && window.GMIDE.preview;
    if (K && typeof K.browserOwners === 'function') {
      try {
        const owners = K.browserOwners();
        if (owners) owners[ideBrowserItemTabId(itemId)] = gid || state.ideActiveGroup || 'left';
      } catch (e) { /* 忽略 */ }
    }
    if (K && typeof K.activateBrowserItem === 'function') void K.activateBrowserItem(itemId);
    return;
  }
  ideActivate(itemId);
}
function ideCloseBrowserItem(itemId, opts) {
  const g = ideGroup();
  if (!g || !ideIsBrowserItem(itemId)) return;
  const o = opts || {};
  const i = (g.tabs || []).indexOf(itemId);
  if (i < 0) return;
  const wasActive = ideActiveItemId(g) === itemId;
  g.tabs.splice(i, 1);
  if (g.activeItem === itemId) g.activeItem = '';
  const K = window.GMIDE && window.GMIDE.preview;
  if (!o.keepBridge && K && typeof K.closeBrowserTab === 'function') {
    try { K.closeBrowserTab(ideBrowserItemTabId(itemId)); } catch (e) { /* 忽略 */ }
  }
  const hasBrowser = (g.tabs || []).some(ideIsBrowserItem);
  if (!hasBrowser && wasActive) {
    if (K && typeof K.hideBrowser === 'function') { try { K.hideBrowser(); } catch (e) { /* 忽略 */ } }
    const next = g.tabs[i] || g.tabs[i - 1] || g.open || g.tabs[0] || '';
    if (next) ideActivateItem(next, g.id);
    else ideClearEditor();
    return;
  }
  if (wasActive) {
    const next = g.tabs[i] || g.tabs[i - 1] || g.tabs[0] || '';
    g.activeItem = next;
    if (next) { ideActivateItem(next, g.id); return; }
  }
  if (typeof ideSyncTabsActive !== 'function' || !ideSyncTabsActive(g)) renderIdeTabs();
}
/* 关闭一批标签；有未保存改动时只弹一次确认。 */
function ideCloseTabs(pred, title) {
  const targets = (state.ideTabList || []).filter(pred);
  if (!targets.length) return;
  const browserTargets = targets.filter(ideIsBrowserItem);
  const fileTargets = targets.filter((p) => !ideIsBrowserItem(p));
  const closeAll = () => {
    ideRememberClosed(fileTargets);
    const g = ideGroup();
    const K = window.GMIDE && window.GMIDE.preview;
    browserTargets.forEach((p) => {
      const i = (g.tabs || []).indexOf(p);
      if (i >= 0) g.tabs.splice(i, 1);
      if (K && typeof K.closeBrowserTab === 'function') {
        try { K.closeBrowserTab(ideBrowserItemTabId(p)); } catch (e) { /* 忽略 */ }
      }
    });
    if (browserTargets.length && ideIsBrowserItem(g.activeItem) && !g.tabs.includes(g.activeItem)) g.activeItem = '';
    fileTargets.forEach((p) => {
      if (g.md && g.mdRel === p) ideMdDiscard(g.id);
      const i = (g.tabs || []).indexOf(p);
      if (i < 0) return;
      g.tabs.splice(i, 1);
      delete g.viewStates[p];
      ideDropTab(p);
    });
    if (browserTargets.length && !g.tabs.some(ideIsBrowserItem) && K && typeof K.hideBrowser === 'function') {
      try { K.hideBrowser(); } catch (e) { /* 忽略 */ }
    }
    if (title === '全部关闭' && g.md) ideMdDiscard(g.id);
    const activeId = ideActiveItemId(g);
    if (activeId && g.tabs.includes(activeId)) { renderIdeTabs(); return; }
    const next = g.tabs[0] || '';
    if (next) ideActivateItem(next, g.id);
    else ideClearEditor();
  };
  const dirty = fileTargets.filter((p) => state.ideDirtyMap[p]);
  if (dirty.length) {
    ideConfirm('未保存的修改', '有 ' + dirty.length + ' 个文件未保存，仍要' + title + '吗？', title, closeAll);
    return;
  }
  closeAll();
}
function ideClearEditor() {
  const g = ideGroup();
  const rdRoot = document.getElementById(g.id === 'right' ? 'rd-root-right' : 'rd-root');
  const rdWrap = ideGroupWrap(g.id);
  if (window.Reader && typeof window.Reader.close === 'function') {
    const rr = (typeof window.Reader.root === 'function' && window.Reader.root(g.id)) || rdRoot;
    if (rr && rdWrap && rr.parentElement === rdWrap && !rr.classList.contains('hidden')) {
      try { window.Reader.close(g.id); } catch (e) { /* 忽略 */ }
    }
  }
  if (g.mdActive) ideMdHideContent(g.id);
  if (g.md) ideMdDiscard(g.id);
  g.open = '';
  g.activeItem = '';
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
  if (ideIsBrowserItem(rel)) {
    const meta = (state.ideBrowserMeta && state.ideBrowserMeta[rel]) || {};
    const items = [
      { label: '关闭', key: 'Ctrl+W', run: () => { ideSetActiveGroup(g.id); ideCloseBrowserItem(rel); } },
      { label: '关闭其他', disabled: list.length < 2, run: () => { ideSetActiveGroup(g.id); ideCloseTabs((p) => p !== rel, '关闭其他'); } },
      { label: '关闭右侧', disabled: i < 0 || i >= list.length - 1, run: () => { ideSetActiveGroup(g.id); ideCloseTabs((p) => list.indexOf(p) > i, '关闭右侧'); } },
      { label: '全部关闭', disabled: !list.length, run: () => { ideSetActiveGroup(g.id); ideCloseTabs(() => true, '全部关闭'); } },
      { sep: true },
      { label: '复制网址', disabled: !meta.url, run: () => { if (meta.url && typeof copyText === 'function') copyText(meta.url); } },
    ];
    ideMenuShow(el, x, y, items);
    return;
  }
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
    const activeW = ideActiveItemId(ideGroup());
    if (k === 'w' && activeW) {
      e.preventDefault(); e.stopPropagation();
      ideCloseTab(activeW);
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
  if (ideIsBrowserItem(rel)) {
    if (gs.activeItem === rel) gs.activeItem = gs.open && gs.tabs.includes(gs.open) ? gs.open : '';
    if (fromGid === 'right' && !gs.tabs.length) {
      gt.activeItem = rel;
      ideSetActiveGroup('left');
      ideSplitToggle(false);
      ideActivateItem(rel, 'left');
      return true;
    }
    ideSetActiveGroup(toGid);
    gt.activeItem = rel;
    ideActivateItem(rel, toGid);
    renderIdeTabs();
    toast('已移动到' + (toGid === 'right' ? '右栏' : '左栏'));
    return true;
  }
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
    gR.tabs = []; gR.open = ''; gR.activeItem = ''; gR.preview = ''; gR.view = 'editor';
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

