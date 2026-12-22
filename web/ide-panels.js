'use strict';
/* ============================================================
   IDE 工作台面板组件（M2.1）
   ------------------------------------------------------------
   1) GMIDE.panels.sides：活动栏 / 侧栏视图的声明式注册表
      （替代 ide-core 里分散的 IDE_SIDE_LABEL + map + if 分支）
   2) 底部面板（终端 / 问题 / 大纲 / 结果）：统一页签栏与显隐
   既有全局入口（ideSwitchSide / ideToggleSidebar / ideSetSideHidden /
   ideBottom / ideFreezeEditorLayout 等）全部保留，调用方无需修改。
   ============================================================ */
(function () {
  const K = window.GMIDE;
  if (!K) return;

  /* ---------------- 侧栏面板注册表 ---------------- */
  const SIDES = {
    explorer: { label: '资源管理器', el: '#ide-side-explorer', hk: 'ide.viewExplorer' },
    search: {
      label: '沙箱内搜索', el: '#ide-side-search', hk: 'ide.viewSearch',
      onShow: () => { const i = document.querySelector('#ide-search-input'); if (i) i.focus(); },
    },
    git: {
      label: '源代码管理', el: '#ide-side-git', hk: 'ide.viewGit',
      onShow: () => { if (typeof gitRefresh === 'function') gitRefresh(); },
    },
    debug: {
      label: '运行和调试', el: '#ide-side-debug', hk: 'ide.viewDebug',
      onShow: () => { if (typeof debugRenderBreakpoints === 'function') debugRenderBreakpoints(); },
    },
    annos: {
      label: '批注', el: '#ide-side-annos',
      onShow: () => { if (typeof ideAnnoLoad === 'function') ideAnnoLoad(state.ideOpen); },
    },
    tools: {
      label: '开发工具', el: '#ide-side-tools', hk: 'ide.viewTools',
      onShow: () => { if (typeof ideToolsRefresh === 'function') ideToolsRefresh(); },
    },
  };
  /* ---------------- 底部面板注册表（PanelHost 统一管理） ---------------- */
  const BOTTOMS = {
    term: { label: '终端', el: '#ide-term', hk: 'ide.terminal' },
    problems: { label: '问题', el: '#ide-intel', hk: 'ed.problems' },
    outline: { label: '大纲', el: '#ide-intel', hk: 'ed.outline' },
    results: { label: '结果', el: '#ide-intel' },
  };
  /* 统一注册表：侧栏 + 底部面板（含调试）都用同一份描述符，供命令中心 / 恢复使用。 */
  const PANEL_REGISTRY = {};
  Object.keys(SIDES).forEach((k) => {
    PANEL_REGISTRY[k] = { id: k, kind: 'side', label: SIDES[k].label, el: SIDES[k].el, hk: SIDES[k].hk || '' };
  });
  Object.keys(BOTTOMS).forEach((k) => {
    PANEL_REGISTRY[k] = { id: k, kind: 'bottom', label: BOTTOMS[k].label, el: BOTTOMS[k].el, hk: BOTTOMS[k].hk || '' };
  });

  /* 侧栏做宽度过渡时冻结 Monaco 的 automaticLayout，过渡结束再恢复并 layout 一次。 */
  let _ideLayoutTimer = 0;
  function ideFreezeEditorLayout(ms) {
    const ed = state.ideEditor;
    if (!ed || typeof ed.updateOptions !== 'function') return;
    clearTimeout(_ideLayoutTimer);
    try { ed.updateOptions({ automaticLayout: false }); } catch (e) { return; }
    _ideLayoutTimer = setTimeout(() => {
      try {
        ed.updateOptions({ automaticLayout: true });
        ed.layout();
      } catch (e) { /* 编辑器已销毁：忽略 */ }
    }, Math.max(120, Number(ms) || 240));
  }

  function ideSyncSideUI(animate) {
    const hid = !!state.ideSideHidden;
    Object.keys(SIDES).forEach((k) => {
      const el = document.querySelector(SIDES[k].el);
      if (el) el.classList.toggle('hidden', state.ideSide !== k);
    });
    // 收起 / 展开只动容器：各视图保持挂载，展开时不会先白一下再渲染
    const sides = document.querySelector('#ide-sides');
    if (sides) {
      const changed = sides.classList.contains('collapsed') !== hid;
      sides.classList.toggle('collapsed', hid);
      if (changed && animate) ideFreezeEditorLayout(240);
    }
    const sr = document.querySelector('#ide-side-resizer');
    if (sr) sr.classList.toggle('hidden', hid);
    document.querySelectorAll('#ide-panel .act-btn[data-act]').forEach((b) => {
      const act = b.dataset.act;
      const active = !hid && act === state.ideSide;
      b.classList.toggle('active', active);
      const nm = (SIDES[act] && SIDES[act].label) || act;
      const tip = hid ? ('展开' + nm + '（Ctrl+B）')
        : (active ? ('收起' + nm + '（Ctrl+B）') : nm);
      b.title = tip;
      b.setAttribute('aria-label', tip);
      b.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
  }

  function idePersistSideHidden() {
    // P3：侧栏状态统一进工作区快照 v1（旧 config 键只在首次迁移时读取）
    if (window.GMIDE && GMIDE.workspace) {
      GMIDE.workspace.patch({ sidebar: { collapsed: !!state.ideSideHidden, active: state.ideSide || 'explorer' } });
    }
  }

  /* 只控制显隐（Ctrl+B / 收起按钮走这里）；persist=false 用于阅读器这类临时布局。 */
  function ideSetSideHidden(hidden, persist) {
    state.ideSideHidden = !!hidden;
    _ideAutoCollapsed = false;           // 手动操作后不再被自动收起覆盖
    ideSyncSideUI(true);
    if (persist !== false) idePersistSideHidden();
  }

  function ideToggleSidebar() { ideSetSideHidden(!state.ideSideHidden); }

  function ideSwitchSide(which) {
    state.ideSide = which;
    state.ideSideHidden = false;
    _ideAutoCollapsed = false;
    ideSyncSideUI(true);
    const def = SIDES[which];
    if (def && typeof def.onShow === 'function') def.onShow();
    idePersistSideHidden();
  }

  /* 窄屏自动收起：窗口 <1200px 时进入 IDE 自动收起资源管理器；手动操作后不再覆盖。 */
  const IDE_AUTO_COLLAPSE_W = 1200;
  let _ideAutoCollapsed = false;
  let _ideLastNarrow = false;
  let _ideResizeTimer = 0;
  function ideAutoCollapseOnEnter() {
    const narrow = window.innerWidth < IDE_AUTO_COLLAPSE_W;
    _ideLastNarrow = narrow;
    if (narrow && !state.ideSideHidden) {
      state.ideSideHidden = true;
      _ideAutoCollapsed = true;
      ideSyncSideUI(false);
    }
  }
  function ideAutoCollapseOnResize() {
    if (state.uiMode !== 'ide') return;
    const narrow = window.innerWidth < IDE_AUTO_COLLAPSE_W;
    if (narrow === _ideLastNarrow) return;
    _ideLastNarrow = narrow;
    if (narrow && !state.ideSideHidden) {
      state.ideSideHidden = true;
      _ideAutoCollapsed = true;
      ideSyncSideUI(true);
    } else if (!narrow && _ideAutoCollapsed && state.ideSideHidden) {
      state.ideSideHidden = false;
      _ideAutoCollapsed = false;
      ideSyncSideUI(true);
    }
  }
  function ideBindAutoCollapse() {
    window.addEventListener('resize', () => {
      if (state.uiMode !== 'ide') return;
      clearTimeout(_ideResizeTimer);
      _ideResizeTimer = setTimeout(ideAutoCollapseOnResize, 120);
    });
  }
  // 点活动栏图标：点「当前已激活」的那个 = 收起
  function ideToggleSide(which) {
    if (which === state.ideSide && !state.ideSideHidden) { ideSetSideHidden(true); return; }
    ideSwitchSide(which);
  }

  /* ---------------- 底部面板（终端 / 问题 / 大纲 / 结果） ---------------- */
  const PANEL_TAB_KEY = 'gm.ide.panelTab';
  function ideBottomBind() {
    const wrap = document.querySelector('#ide-bottom');
    const term = document.querySelector('#ide-term');
    const intel = document.querySelector('#ide-intel');
    if (!wrap || !term || !intel) return;
    if (wrap.dataset.ibound === '1') return;
    wrap.dataset.ibound = '1';
    const tabs = Array.from(document.querySelectorAll('#ide-bottom .ide-bottom-tab'));
    const closeBtn = document.querySelector('#ide-bottom-close');
    const head = document.querySelector('#ide-bottom .ide-bottom-head');
    const isOpen = (el) => !!el && !el.classList.contains('hidden');
    const intelTab = () => {
      const b = document.querySelector('#ide-intel .ide-intel-tab.active');
      return b ? b.dataset.intelTab : '';
    };
    let lastKind = 'term';
    try {
      const sp = window.GMIDE && GMIDE.workspace ? GMIDE.workspace.get() : null;
      if (sp && sp.bottom && /^(term|problems|outline|results)$/.test(sp.bottom.tab)) lastKind = sp.bottom.tab;
    } catch (e) { /* 回退旧本地键 */ }
    if (!K.storage.readString(PANEL_TAB_KEY, '') && !lastKind) lastKind = 'term';
    let syncReady = false;
    function sync() {
      const termOn = isOpen(term);
      const intelOn = isOpen(intel);
      wrap.classList.toggle('hidden', !termOn && !intelOn);
      const curKind = termOn ? 'term' : (intelOn ? intelTab() : '');
      if (curKind) lastKind = curKind;
      state.ideBottomTab = curKind || lastKind;
      tabs.forEach((b) => {
        const kind = b.dataset.btab;
        const on = (kind === 'term' && termOn) || (intelOn && kind === intelTab());
        b.classList.toggle('active', on);
        b.setAttribute('aria-selected', on ? 'true' : 'false');
        b.tabIndex = on ? 0 : -1;
      });
      const pc = document.querySelector('#ide-bottom-pcount');
      const oc = document.querySelector('#ide-bottom-ocount');
      const srcP = document.querySelector('#ide-intel-pcount');
      const srcO = document.querySelector('#ide-intel-ocount');
      if (pc) pc.textContent = srcP ? (srcP.textContent || '').trim() : '';
      if (oc) oc.textContent = srcO ? (srcO.textContent || '').trim() : '';
      const srcR = document.querySelector('#ide-intel .ide-intel-tab[data-intel-tab="results"]');
      const dstR = tabs.find((b) => b.dataset.btab === 'results');
      if (dstR) {
        const hid = !srcR || srcR.classList.contains('hidden');
        dstR.classList.toggle('hidden', hid);
        if (hid) dstR.tabIndex = -1;
      }
      if (syncReady && window.GMIDE && GMIDE.workspace) {
        GMIDE.workspace.patch({
          bottom: {
            open: !wrap.classList.contains('hidden'),
            tab: lastKind,
            maximized: wrap.classList.contains('max'),
          },
        });
      }
    }
    function focusAfterHide() {
      const ae = document.activeElement;
      const inside = !ae || ae === document.body || (wrap && wrap.contains(ae));
      if (!inside) return;
      if (typeof state !== 'undefined' && state.ideEditor && typeof state.ideEditor.focus === 'function') {
        try { state.ideEditor.focus({ preventScroll: true }); } catch (e) { /* 忽略 */ }
      }
    }
    function select(kind) {
      if (kind === 'term') {
        if (typeof ideTermToggle === 'function') ideTermToggle(true);
      } else if (typeof ideIntelToggle === 'function') {
        // 直接走 ideIntelToggle：它会切页签、打开 #ide-intel 并收起终端。
        ideIntelToggle(kind, true);
      }
      setTimeout(sync, 0);
    }
    tabs.forEach((b) => { b.onclick = () => select(b.dataset.btab); });
    if (closeBtn) {
      closeBtn.onclick = () => {
        if (isOpen(term) && typeof ideTermToggle === 'function') ideTermToggle(false);
        if (isOpen(intel) && typeof ideIntelToggle === 'function') ideIntelToggle(null, false);
        setTimeout(() => { sync(); focusAfterHide(); }, 0);
      };
    }
    // Ctrl+J：有面板就全部收起，否则回到上次看的页签
    function toggle() {
      if (isOpen(term) || isOpen(intel)) {
        if (isOpen(term) && typeof ideTermToggle === 'function') ideTermToggle(false);
        if (isOpen(intel) && typeof ideIntelToggle === 'function') ideIntelToggle(null, false);
        setTimeout(() => { sync(); focusAfterHide(); }, 0);
      } else {
        select(lastKind || 'term');
      }
    }
    // 双击面板标题栏 = 最大化 / 还原（VS Code 的 panel maximize）
    function maxToggle(force) {
      const max = (typeof force === 'boolean') ? force : !wrap.classList.contains('max');
      wrap.classList.toggle('max', max);
      const main = document.querySelector('.ide-main');
      if (main) main.classList.toggle('max-panel', max);
      if (typeof state !== 'undefined' && state.ideEditor) {
        try { state.ideEditor.layout(); } catch (err) { /* 忽略 */ }
      }
      if (window.GMIDE && GMIDE.workspace) {
        GMIDE.workspace.patch({ bottom: { maximized: max } });
      }
      setTimeout(sync, 0);
    }
    if (head) {
      head.addEventListener('dblclick', (e) => {
        if (e.target.closest('button')) return;
        maxToggle();
      });
      // 底部页签键盘可达：←→ Home End 移动焦点，Enter/Space 切换
      head.addEventListener('keydown', (e) => {
        const list = tabs.filter((b) => !b.classList.contains('hidden'));
        const cur = list.indexOf(document.activeElement);
        if (cur < 0) return;
        if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
          e.preventDefault();
          const n = list[(cur + (e.key === 'ArrowRight' ? 1 : -1) + list.length) % list.length];
          if (n) n.focus();
        } else if (e.key === 'Home' || e.key === 'End') {
          e.preventDefault();
          const n = list[e.key === 'Home' ? 0 : list.length - 1];
          if (n) n.focus();
        } else if (e.key === 'Enter' || e.key === ' ') {
          const b = document.activeElement;
          if (b && b.dataset && b.dataset.btab) { e.preventDefault(); b.click(); }
        }
      });
    }
    new MutationObserver(sync).observe(term, { attributes: true, attributeFilter: ['class'] });
    new MutationObserver(sync).observe(intel, {
      subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['class'],
    });
    function restore() {
      let sp = null;
      try { sp = window.GMIDE && GMIDE.workspace ? GMIDE.workspace.get().bottom : null; } catch (e) { sp = null; }
      syncReady = true;
      if (!sp) { sync(); return; }
      if (sp.maximized) maxToggle(true);
      if (sp.open && sp.tab) select(sp.tab);
      else sync();
    }
    sync();
    window.ideBottom = { sync, select, toggle, maxToggle, restore, registry: PANEL_REGISTRY };
    // 首次挂载后按工作区快照恢复底部面板（页签 / 高度由终端模块读取 / 最大化）
    if (!ideBottomBind._restored) {
      ideBottomBind._restored = true;
      setTimeout(() => { try { restore(); } catch (e) { /* 恢复失败保持默认 */ } }, 0);
    }
  }

  window.ideFreezeEditorLayout = ideFreezeEditorLayout;
  window.ideSyncSideUI = ideSyncSideUI;
  window.ideSetSideHidden = ideSetSideHidden;
  window.ideToggleSidebar = ideToggleSidebar;
  window.ideSwitchSide = ideSwitchSide;
  window.ideAutoCollapseOnEnter = ideAutoCollapseOnEnter;
  window.ideAutoCollapseOnResize = ideAutoCollapseOnResize;
  window.ideBindAutoCollapse = ideBindAutoCollapse;
  window.ideToggleSide = ideToggleSide;
  window.ideBottomBind = ideBottomBind;
  document.addEventListener('gm:panel-mounted', (e) => {
    if (e.detail && e.detail.id === 'ide-panel') ideBottomBind();
  });
  ideBottomBind();

  K.panels = {
    sides: SIDES,
    bottoms: BOTTOMS,
    registry: PANEL_REGISTRY,
    sideLabel: (id) => (SIDES[id] && SIDES[id].label) || id,
    syncSideUI: ideSyncSideUI,
    switchSide: ideSwitchSide,
    toggleSide: ideToggleSide,
    setSideHidden: ideSetSideHidden,
    toggleSidebar: ideToggleSidebar,
    autoCollapseOnEnter: ideAutoCollapseOnEnter,
    bindAutoCollapse: ideBindAutoCollapse,
    bottom: {
      bind: ideBottomBind,
      toggle: () => window.ideBottom && window.ideBottom.toggle && window.ideBottom.toggle(),
      restore: () => window.ideBottom && window.ideBottom.restore && window.ideBottom.restore(),
      maxToggle: (f) => window.ideBottom && window.ideBottom.maxToggle && window.ideBottom.maxToggle(f),
    },
  };
})();
