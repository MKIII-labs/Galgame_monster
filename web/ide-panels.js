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
    explorer: { label: '资源管理器', el: '#ide-side-explorer' },
    search: {
      label: '沙箱内搜索', el: '#ide-side-search',
      onShow: () => { const i = document.querySelector('#ide-search-input'); if (i) i.focus(); },
    },
    git: {
      label: '源代码管理', el: '#ide-side-git',
      onShow: () => { if (typeof gitRefresh === 'function') gitRefresh(); },
    },
    debug: {
      label: '运行和调试', el: '#ide-side-debug',
      onShow: () => { if (typeof debugRenderBreakpoints === 'function') debugRenderBreakpoints(); },
    },
    annos: {
      label: '批注', el: '#ide-side-annos',
      onShow: () => { if (typeof ideAnnoLoad === 'function') ideAnnoLoad(state.ideOpen); },
    },
    tools: {
      label: '开发工具', el: '#ide-side-tools',
      onShow: () => { if (typeof ideToolsRefresh === 'function') ideToolsRefresh(); },
    },
  };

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
    const cfg = Object.assign({}, state.config || {}, { ide_side_collapsed: !!state.ideSideHidden });
    if (typeof api !== 'function') return;
    api('/api/config', cfg).then(() => { state.config = cfg; }).catch(() => {});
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
    let lastKind = K.storage.readString(PANEL_TAB_KEY, 'term') || 'term';
    function sync() {
      const termOn = isOpen(term);
      const intelOn = isOpen(intel);
      wrap.classList.toggle('hidden', !termOn && !intelOn);
      const curKind = termOn ? 'term' : (intelOn ? intelTab() : '');
      if (curKind) {
        lastKind = curKind;
        K.storage.writeString(PANEL_TAB_KEY, curKind);
      }
      tabs.forEach((b) => {
        const kind = b.dataset.btab;
        const on = (kind === 'term' && termOn) || (intelOn && kind === intelTab());
        b.classList.toggle('active', on);
        b.setAttribute('aria-selected', on ? 'true' : 'false');
      });
      const pc = document.querySelector('#ide-bottom-pcount');
      const oc = document.querySelector('#ide-bottom-ocount');
      const srcP = document.querySelector('#ide-intel-pcount');
      const srcO = document.querySelector('#ide-intel-ocount');
      if (pc) pc.textContent = srcP ? (srcP.textContent || '').trim() : '';
      if (oc) oc.textContent = srcO ? (srcO.textContent || '').trim() : '';
      const srcR = document.querySelector('#ide-intel .ide-intel-tab[data-intel-tab="results"]');
      const dstR = tabs.find((b) => b.dataset.btab === 'results');
      if (dstR) dstR.classList.toggle('hidden', !srcR || srcR.classList.contains('hidden'));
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
        setTimeout(sync, 0);
      };
    }
    // Ctrl+J：有面板就全部收起，否则回到上次看的页签
    function toggle() {
      if (isOpen(term) || isOpen(intel)) {
        if (isOpen(term) && typeof ideTermToggle === 'function') ideTermToggle(false);
        if (isOpen(intel) && typeof ideIntelToggle === 'function') ideIntelToggle(null, false);
        setTimeout(sync, 0);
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
      setTimeout(sync, 0);
    }
    if (head) {
      head.addEventListener('dblclick', (e) => {
        if (e.target.closest('button')) return;
        maxToggle();
      });
    }
    new MutationObserver(sync).observe(term, { attributes: true, attributeFilter: ['class'] });
    new MutationObserver(sync).observe(intel, {
      subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['class'],
    });
    sync();
    window.ideBottom = { sync, select, toggle, maxToggle };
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
    },
  };
})();
