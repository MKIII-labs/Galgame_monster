'use strict';
/* ============================================================
   IDE 统一预览宿主（P1）
   ------------------------------------------------------------
   一个宿主同时管理两类预览：
   - browser：Electron WebContentsView 内置浏览器（静态 HTML / dev 反代 / 外部网页）
   - markdown：Markdown 预览标签（当前分组 / 侧边分屏）与导出（HTML / PDF）
   共用：状态机（idle/starting/loading/ready/error/timeout）、统一提示卡（重试 / 默认应用 / 日志）、
   任务条（导出进度 / 成功位置 / 失败重试）、布局同步与清理入口。
   旧实现分散在 ide-core.js 的 3000–4300 行，这里重写后由 ide-core 通过兼容函数调用。
   ============================================================ */
(function () {
  const K = window.GMIDE = window.GMIDE || {};
  const MD_RE = /\.(md|markdown)$/i;
  const HTML_RE = /\.html?$/i;
  const DEFAULT_TIMEOUT_MS = 15000;
  const LARGE_MD_CHARS = 180000;
  const MAX_LOGS = 30;

  const S = {
    timeoutMs: DEFAULT_TIMEOUT_MS,
    bound: false,
    observer: null,
    boundApi: null,
    unsubBridge: [],
    listeners: { keydown: null, resize: null, click: null },
    browser: {
      state: { visible: false, active: '', tabs: [], picking: false, logs: [] },
      base: '',
      rel: '',
      urlRel: {},
      owners: {},
      logsByTab: {},
    },
    md: {
      timer: 0,
      seq: 0,
      status: 'idle',
      error: null,
      cacheKey: '',
      lastRel: '',
      lastLog: '',
    },
    exportTask: {
      seq: 0,
      timer: 0,
      current: null,
      last: null,
    },
  };

  /* Phase 4B2a：浏览器视图状态按分组拆分；桥接页签清单/静态服务/所有者仍是共享状态。
     通过 Proxy 让现有 active 组逻辑无痛读写当前组视图字段。 */
  const SB_VIEW_FIELDS = { shownRel: '', target: null, lastAttempt: null, status: 'idle', error: null, pick: false, seq: 0, loadTimer: 0, startedAt: 0, lastPanel: '', localLogs: [], tabId: '' };
  function sbNewView() {
    return { shownRel: '', target: null, lastAttempt: null, status: 'idle', error: null, pick: false, seq: 0, loadTimer: 0, startedAt: 0, lastPanel: '', localLogs: [], tabId: '' };
  }
  function browserGidOf(gid) {
    const groups = (typeof ideGroupsInit === 'function') ? ideGroupsInit() : null;
    if (gid && groups && groups[gid]) return gid;
    if (gid === 'left' || gid === 'right') return gid;
    const ag = (typeof state !== 'undefined' && state.ideActiveGroup) ? state.ideActiveGroup : 'left';
    return (!groups || groups[ag]) ? ag : 'left';
  }
  const sbRaw = S.browser;
  const sbViews = { left: sbNewView(), right: sbNewView() };
  function sbViewOf(id) {
    const gid = browserGidOf(id);
    if (!sbViews[gid]) sbViews[gid] = sbNewView();
    return sbViews[gid];
  }
  sbRaw.views = sbViews;
  S.browser = new Proxy(sbRaw, {
    get(t, p) {
      if (p in SB_VIEW_FIELDS) return sbViewOf(browserGidOf())[p];
      return t[p];
    },
    set(t, p, v) {
      if (p in SB_VIEW_FIELDS) { sbViewOf(browserGidOf())[p] = v; return true; }
      t[p] = v; return true;
    },
    has(t, p) { return p in SB_VIEW_FIELDS || p in t; },
    ownKeys(t) { return Array.from(new Set([...Object.keys(t), ...Object.keys(SB_VIEW_FIELDS)])); },
    getOwnPropertyDescriptor(t, p) { return { enumerable: true, configurable: true, value: this.get(t, p) }; },
  });
  function browserViewOf(gid) { return sbViewOf(browserGidOf(gid)); }
  function browserOwnersState() { return sbRaw.owners || {}; }
  function browserViewTabId(gid) { return browserViewOf(gid).tabId || ''; }
  function browserEnsureGroupDom(gid) { return browserBox(gid); }
  function applyStatusForView(vs, tab, gid) {
    if (!vs) return;
    if (!tab) { vs.status = 'idle'; vs.error = null; return; }
    if (tab.error) {
      const err = tab.error;
      const detail = `页面加载失败：${err.desc || err.code || '未知错误'}` + (err.url ? '（' + err.url + '）' : '');
      vs.status = 'error';
      vs.error = { title: '预览加载失败', detail: detail + '；可重试、用默认应用打开或查看日志。', log: detail + '\n目标：' + (tab.url || '') };
    } else if (tab.loading) {
      if (vs.status !== 'loading' && vs.status !== 'starting') vs.startedAt = Date.now();
      vs.status = 'loading';
      vs.error = null;
    } else {
      vs.status = 'ready';
      vs.error = null;
    }
  }

  /* ---------------- 基础工具 ---------------- */
  const $id = (id) => document.getElementById(id);
  const basename = (p) => String(p || '').split('/').pop() || '';
  function safeToast(msg, type, opts) {
    try { if (typeof toast === 'function') toast(msg, type || 'info', opts); } catch (e) { /* 忽略 */ }
  }
  function flash(msg) {
    try { if (typeof ideFlashStatus === 'function') ideFlashStatus(msg); } catch (e) { /* 忽略 */ }
  }
  function syncBoundsSoon() {
    requestAnimationFrame(() => { try { ideBrowserSyncBounds(); } catch (e) { /* 忽略 */ } });
  }

  /* ---------------- 共享提示卡 / 任务条 ---------------- */
  function pvActionBtn(label, action, opts) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'ide-btn' + (opts && opts.primary ? ' primary' : '') + (opts && opts.danger ? ' danger' : '');
    b.textContent = label;
    b.dataset.pvAction = action;
    b.title = (opts && opts.title) || label;
    return b;
  }
  /** 共用提示卡：loading（骨架 + 进度）/ error（说明 + 操作按钮 + 可展开日志） */
  function pvRenderCard(host, spec) {
    if (!host) return;
    const hadFocus = host.contains(document.activeElement);
    host.classList.toggle('hidden', !spec);
    host.classList.toggle('pv-loading', !!(spec && spec.kind === 'loading'));
    host.classList.toggle('pv-error', !!(spec && spec.kind === 'error'));
    host.textContent = '';
    if (!spec) {
      if (hadFocus) {
        const ed = typeof state !== 'undefined' ? state.ideEditor : null;
        let focused = false;
        if (ed && typeof ed.focus === 'function') {
          try {
            ed.focus({ preventScroll: true });
            focused = !!(ed.hasTextFocus && ed.hasTextFocus());
          } catch (e) { focused = false; }
        }
        if (!focused) {
          // 编辑器被当前视图遮住时，焦点回到所属预览/预览容器，避免落到 body
          const box = host.closest && host.closest('.ide-preview, .ide-md');
          if (box) {
            if (!box.hasAttribute('tabindex')) box.setAttribute('tabindex', '-1');
            try { box.focus({ preventScroll: true }); } catch (e) { /* 忽略 */ }
          }
        }
      }
      return;
    }
    const card = document.createElement('div');
    card.className = 'pv-state-card';
    card.setAttribute('role', spec.kind === 'error' ? 'alert' : 'status');
    if (spec.kind === 'loading') {
      const spin = document.createElement('span');
      spin.className = 'pv-spin';
      spin.setAttribute('aria-hidden', 'true');
      card.appendChild(spin);
    }
    const title = document.createElement('div');
    title.className = 'pv-state-title';
    title.textContent = spec.title || (spec.kind === 'loading' ? '正在加载…' : '操作失败');
    card.appendChild(title);
    if (spec.detail) {
      const detail = document.createElement('div');
      detail.className = 'pv-state-detail';
      detail.textContent = String(spec.detail);
      card.appendChild(detail);
    }
    if (spec.kind === 'loading') {
      const bar = document.createElement('div');
      bar.className = 'pv-progress';
      bar.innerHTML = '<i></i>';
      card.appendChild(bar);
    }
    if (spec.log) {
      const pre = document.createElement('pre');
      pre.className = 'pv-log hidden';
      pre.textContent = String(spec.log);
      card.appendChild(pre);
    }
    const acts = Array.isArray(spec.actions) ? spec.actions : [];
    if (acts.length) {
      const row = document.createElement('div');
      row.className = 'pv-state-actions';
      acts.forEach((a) => {
        if (!a || !a.label) return;
        row.appendChild(pvActionBtn(a.label, a.action, a));
      });
      card.appendChild(row);
    }
    host.appendChild(card);
    if (hadFocus) {
      const firstBtn = card.querySelector('[data-pv-action]');
      if (firstBtn) { try { firstBtn.focus({ preventScroll: true }); } catch (e) { /* 忽略 */ } }
      else {
        host.tabIndex = -1;
        try { host.focus({ preventScroll: true }); } catch (e) { /* 忽略 */ }
      }
    }
  }

  /* ---------------- 浏览器预览状态 ---------------- */
  function browserApi() {
    return (typeof window !== 'undefined' && window.gmBrowser) ? window.gmBrowser : null;
  }
  function browserTabs() {
    return Array.isArray(S.browser.state.tabs) ? S.browser.state.tabs : [];
  }
  function browserActiveTab(gid) {
    const id = browserGidOf(gid);
    const vs = browserViewOf(id);
    const g = (typeof ideGroup === 'function') ? ideGroup(id) : null;
    let tid = '';
    if (g && typeof ideIsBrowserItem === 'function' && ideIsBrowserItem(g.activeItem)) tid = ideBrowserItemTabId(g.activeItem);
    if (!tid && vs && vs.tabId) tid = String(vs.tabId);
    if (tid) {
      const hit = browserTabs().find((t) => t && String(t.id) === String(tid));
      if (hit) return hit;
    }
    if (id === browserGidOf()) {
      const active = browserTabs().find((t) => t && t.active) || browserTabs().find((t) => t.id === S.browser.state.active) || null;
      if (!active) return null;
      const owner = sbRaw.owners ? sbRaw.owners[String(active.id)] : '';
      return (!owner || owner === id) ? active : null;
    }
    const active = browserTabs().find((t) => t && t.active);
    if (active && (!sbRaw.owners || !sbRaw.owners[String(active.id)] || sbRaw.owners[String(active.id)] === id)) return active;
    return null;
  }
  const PV_CONTENT_IDS = new Set(['ide-preview-view', 'ide-preview-empty', 'ide-preview-state', 'ide-preview-console',
    'ide-preview-console-count', 'ide-preview-console-list', 'ide-preview-console-clear', 'ide-preview-console-send', 'ide-preview-console-close']);
  function pvBoxId(id) { return id === 'left' ? 'ide-preview' : 'ide-preview-' + String(id).replace(/[^a-zA-Z0-9_-]/g, ''); }
  function pvEnsureGroup(gid) {
    const id = browserGidOf(gid);
    if (id === 'left') return $id('ide-preview');
    const bid = pvBoxId(id);
    let box = $id(bid);
    if (box) return box;
    const left = $id('ide-preview');
    const wrap = (typeof ideGroupWrap === 'function') ? ideGroupWrap(id) : null;
    if (!left || !wrap) return null;
    box = left.cloneNode(true);
    box.id = bid;
    box.classList.add('hidden');
    box.removeAttribute('style');
    const stEl = box.querySelector('.pv-state');
    if (stEl) { stEl.setAttribute('data-pv', 'ide-preview-state'); stEl.classList.add('hidden'); stEl.replaceChildren(); }
    box.querySelectorAll('.ide-preview-console').forEach((el) => el.classList.add('hidden'));
    box.querySelectorAll('.ide-preview-console-list').forEach((el) => el.replaceChildren());
    box.querySelectorAll('[id]').forEach((el) => {
      if (!el.getAttribute('data-pv')) el.setAttribute('data-pv', el.id);
      el.removeAttribute('id');
    });
    wrap.appendChild(box);
    pvBindGroup(id);
    return box;
  }
  function pvBindGroup(gid) {
    const id = browserGidOf(gid);
    if (id === 'left') return;
    const box = $id(pvBoxId(id));
    if (!box || box.dataset.pvBound === '1') return;
    box.dataset.pvBound = '1';
    box.addEventListener('mousedown', () => {
      if (typeof state !== 'undefined' && state.ideActiveGroup !== id && typeof ideSetActiveGroup === 'function') ideSetActiveGroup(id);
    }, true);
    const bind = (rid, fn) => {
      const el = pvEl(rid, id);
      if (!el) return;
      el.onclick = () => {
        if (typeof state !== 'undefined' && state.ideActiveGroup !== id && typeof ideSetActiveGroup === 'function') ideSetActiveGroup(id);
        fn();
      };
    };
    bind('ide-preview-console-clear', () => idePreviewClearLogs());
    bind('ide-preview-console-send', () => idePreviewSendLogs());
    bind('ide-preview-console-close', () => idePreviewConsoleToggle(false));
  }
  function pvRemoveGroupDom(gid) {
    const id = browserGidOf(gid);
    if (id === 'left') return;
    const box = $id(pvBoxId(id));
    if (box && box.parentNode) box.parentNode.removeChild(box);
    if (sbViews[id]) sbViews[id] = sbNewView();
  }
  function browserBox(gid) {
    const id = browserGidOf(gid);
    return id === 'left' ? $id('ide-preview') : pvEnsureGroup(id);
  }
  function pvEl(id, gid) {
    const g = browserGidOf(gid);
    if (g !== 'left' && PV_CONTENT_IDS.has(id)) {
      const box = pvEnsureGroup(g);
      const el = box && box.querySelector('[data-pv="' + id + '"]');
      if (el) return el;
    }
    return $id(id);
  }
  function browserVisibleInDom(gid) {
    const box = browserBox(gid);
    return !!(box && !box.classList.contains('hidden') && state.uiMode === 'ide');
  }
  function ideBrowserBlocked(gid) {
    const sels = ['#modal', '#palette', '#session-search-modal', '#work-modal', '#review-modal', '#ide-info'];
    for (const sel of sels) {
      for (const el of document.querySelectorAll(sel)) {
        if (el.getClientRects().length) return true;
      }
    }
    // 阅读器按分组实例：只遮挡同一分组（或全屏/body）里的浏览器预览，左右分屏可同时开 PDF 与网页
    const wrap = (typeof ideGroupWrap === 'function') ? ideGroupWrap(browserGidOf(gid)) : null;
    for (const el of document.querySelectorAll('.rd-root')) {
      if (!el.getClientRects().length) continue;
      if (el.classList.contains('rd-fullscreen') || el.classList.contains('rd-in-body') || !wrap || el.parentElement === wrap) return true;
    }
    return false;
  }
  function browserSendPanel(api, payload, gid) {
    const targetApi = api || S.boundApi || browserApi();
    if (!targetApi) return;
    const id = browserGidOf(gid);
    const vs = browserViewOf(id);
    try {
      const key = JSON.stringify(payload);
      if (key === vs.lastPanel) return;
      vs.lastPanel = key;
      targetApi.setPanel(payload);
    } catch (e) { /* 页面切换中 */ }
  }
  function browserPanelFor(api, gid) {
    const id = browserGidOf(gid);
    const vs = browserViewOf(id);
    const g = (typeof ideGroup === 'function') ? ideGroup(id) : null;
    const wrap = (typeof ideGroupWrap === 'function') ? ideGroupWrap(id) : null;
    if (id !== 'left' && !$id(pvBoxId(id)) && !vs.lastPanel
        && !(g && (g.view === 'preview' || (g.tabs || []).some((x) => typeof ideIsBrowserItem === 'function' && ideIsBrowserItem(x))))) {
      return;
    }
    const box = browserBox(id);
    const view = pvEl('ide-preview-view', id);
    const blocked = !!(ideBrowserBlocked && ideBrowserBlocked(id));
    const shown = !!(g && g.view === 'preview' && box && !box.classList.contains('hidden')
      && wrap && box.parentElement === wrap && state.uiMode === 'ide' && !blocked && vs.status === 'ready');
    const tab = browserActiveTab(id);
    let payload = { visible: false, panelId: id };
    if (tab) payload.tabId = String(tab.id);
    if (shown && view) {
      const r = view.getBoundingClientRect();
      if (r.width >= 2 && r.height >= 2) {
        payload = { visible: true, panelId: id, tabId: tab ? String(tab.id) : undefined,
          x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) };
      }
    }
    // 隐藏也必须回报：主进程只按有效矩形显示原生视图（已移除 0×0 铺满全窗的兜底），
    // 不再跳过未显示过的分组；去重由 browserSendPanel 负责，不会造成 IPC 回环。
    browserSendPanel(api, payload, id);
  }
  function ideBrowserSyncBounds() {
    const api = S.boundApi || browserApi();
    if (!api) return;
    const ids = (typeof ideGroupsInit === 'function') ? Object.keys(ideGroupsInit()) : ['left', 'right'];
    ids.forEach((gid) => {
      try { browserPanelFor(api, gid); } catch (e) { /* 忽略 */ }
    });
  }
  function browserTargetHost(gid) {
    const vs = browserViewOf(gid);
    const id = browserGidOf(gid);
    const t = vs.target;
    if (t && t.rel) return basename(t.rel);
    const tab = browserActiveTab(id);
    const url = (t && t.url) || (tab && tab.url) || '';
    try { return new URL(url).host || url; } catch (e) { return url || '页面'; }
  }
  function browserTargetUrl(gid) {
    const id = browserGidOf(gid);
    const vs = browserViewOf(id);
    const t = vs && vs.target;
    if (t && t.url) return t.url;
    const tab = browserActiveTab(id);
    return (tab && tab.url) || '';
  }
  function browserLogList(gid) {
    const id = browserGidOf(gid);
    const vs = browserViewOf(id);
    const active = browserActiveTab(id);
    const tid = active && String(active.id);
    const byTab = tid && sbRaw.logsByTab ? sbRaw.logsByTab[tid] : null;
    const mainLogs = (byTab && byTab.length) ? byTab
      : ((active && Array.isArray(active.logs)) ? active.logs
        : (Array.isArray(sbRaw.state.logs) ? sbRaw.state.logs : []));
    return mainLogs.concat(vs.localLogs || []).slice(-MAX_LOGS);
  }
  function browserAddLocalLog(item) {
    S.browser.localLogs = (S.browser.localLogs || []).concat([Object.assign({ time: Date.now(), kind: 'error' }, item)]).slice(-MAX_LOGS);
  }
  function browserNoticeSpec(gid) {
    const id = browserGidOf(gid);
    const b = browserViewOf(id);
    if (b.status === 'starting') {
      const mainView = browserViewOf(id);
      return { kind: 'loading', title: '正在准备预览…', detail: (sbRaw.rel && id === browserGidOf()) ? ('正在准备 ' + basename(sbRaw.rel)) : (b.target && b.target.url ? String(b.target.url) : '') };
    }
    if (b.status === 'loading') {
      return { kind: 'loading', title: '正在加载 ' + browserTargetHost(id) + '…', detail: '等待页面首帧（超时将给出重试 / 打开方式 / 日志入口）' };
    }
    if (b.status === 'timeout' || b.status === 'error') {
      const err = b.error || {};
      const defaultActions = [
        { label: '重试', action: 'browser-retry', primary: true },
        { label: '用默认应用打开', action: 'browser-open-default' },
        { label: '查看日志', action: 'browser-view-logs' },
      ];
      return {
        kind: 'error',
        title: err.title || (b.status === 'timeout' ? '预览加载超时' : '预览失败'),
        detail: err.detail || '加载失败，可重试、用默认应用打开或查看日志。',
        log: err.log || (browserLogList(id).slice(-6).map((x) => '[' + (x.kind || 'error') + '] ' + (x.text || '')).join('\n') || ''),
        actions: (Array.isArray(err.actions) && err.actions.length) ? err.actions : defaultActions,
      };
    }
    return null;
  }
  function browserRenderStatus(gid) {
    const id = browserGidOf(gid);
    pvRenderCard(pvEl('ide-preview-state', id), browserNoticeSpec(id));
  }
  function browserRenderTabs() {
    const bar = $id('ide-preview-tabs');
    const tabs = browserTabs();
    const active = S.browser.state.active;
    if (bar) {
      bar.textContent = '';
      tabs.forEach((tab) => {
        const el = document.createElement('div');
        el.className = 'ide-preview-tab' + (tab.active ? ' active' : '') + (tab.loading ? ' loading' : '') + (tab.error ? ' failed' : '');
        el.title = (tab.error && tab.error.desc ? '加载失败：' + tab.error.desc : (tab.url || ''));
        el.setAttribute('role', 'option');
        el.setAttribute('aria-selected', tab.active ? 'true' : 'false');
        if (tab.loading) {
          const sp = document.createElement('span');
          sp.className = 'ide-preview-tab-spin';
          sp.setAttribute('aria-hidden', 'true');
          el.appendChild(sp);
        }
        const label = document.createElement('span');
        label.textContent = tab.title || (tab.url && tab.url !== 'about:blank' ? browserHostOf(tab.url) : '新标签页');
        el.appendChild(label);
        const close = document.createElement('button');
        close.type = 'button';
        close.textContent = '×';
        close.title = '关闭标签页';
        close.setAttribute('aria-label', '关闭标签页');
        close.addEventListener('click', (e) => {
          e.stopPropagation();
          const api = S.boundApi || browserApi();
          if (api && api.closeTab) api.closeTab(tab.id);
          closePops();
        });
        el.addEventListener('click', () => {
          const api = S.boundApi || browserApi();
          if (api && api.selectTab) api.selectTab(tab.id);
          closePops();
        });
        el.append(label, close);
        bar.appendChild(el);
      });
    }
    const cnt = $id('ide-preview-pages-count'), pagesBtn = $id('ide-preview-pages-btn'), menu = $id('ide-preview-pages-menu');
    if (cnt) cnt.textContent = tabs.length ? ' ' + tabs.length : '';
    if (pagesBtn) {
      const at = browserActiveTab();
      pagesBtn.title = at ? ('当前页面：' + (at.title || at.url || '') + '（点击切换页面）') : '切换浏览器页面';
      if (menu && !menu.classList.contains('hidden')) pagesBtn.setAttribute('aria-expanded', 'true');
    }
    const view = pvEl('ide-preview-view');
    if (view) view.classList.toggle('has-tab', tabs.length > 0);
    (typeof ideGroupsInit === 'function' ? Object.keys(ideGroupsInit()) : ['left', 'right']).forEach((gid) => {
      if (gid === 'left') return;
      if (!$id(pvBoxId(gid))) return;
      const rv = pvEl('ide-preview-view', gid);
      if (rv) rv.classList.toggle('has-tab', tabs.length > 0);
    });
    if (active) { /* 保持 active 引用，便于调试 */ }
    if (typeof ideBrowserItemsSync === 'function') {
      try { ideBrowserItemsSync(); } catch (e) { /* 忽略 */ }
    }
  }
  /* 供 TabStrip 同步的浏览器页签列表；无 Electron 桥时返回 null（不创建虚拟 tab） */
  function browserTabsState() {
    if (!(S.boundApi || browserApi())) return null;
    return browserTabs().map((t) => ({
      id: String(t.id), url: t.url || '', title: t.title || '',
      loading: !!t.loading, error: t.error || null, active: !!t.active,
      rel: (S.browser.urlRel && S.browser.urlRel[t.url]) || '',
    }));
  }
  function idePreviewCloseBrowserTab(tabId) {
    const api = S.boundApi || browserApi();
    if (api && typeof api.closeTab === 'function') {
      try { api.closeTab(String(tabId)); } catch (e) { /* 忽略 */ }
    }
  }
  async function ideBrowserActivateItem(itemId) {
    const tabId = String(itemId || '').replace(/^browser:/, '');
    if (!tabId) return;
    const g = ideGroup();
    if (!g) return;
    g.activeItem = itemId;
    const gidAct = browserGidOf(g.id);
    const vsAct = browserViewOf(gidAct);
    vsAct.tabId = tabId;
    sbRaw.owners[tabId] = gidAct;
    await browserEnsureShown();
    const api = S.boundApi || browserApi();
    if (api) {
      try {
        const st = await api.state();
        const target = ((st && st.tabs) || []).find((t) => String(t.id) === tabId);
        if (target && !target.active && typeof api.selectTab === 'function') api.selectTab(tabId);
        const st2 = await api.state();
        if (st2) browserApplyState(st2);
      } catch (e) { /* 忽略 */ }
    }
    g.activeItem = itemId;
    if (typeof renderIdeTabs === 'function') renderIdeTabs();
  }
  function browserHostOf(url) {
    try { return new URL(url).host; } catch (e) { return ''; }
  }
  function idePreviewSyncBtn(relIn) {
    const btn = $id('ide-preview-btn');
    if (!btn) return;
    const can = HTML_PREVIEW_RE(relIn == null ? state.ideOpen : relIn);
    const box = browserBox();
    btn.classList.toggle('hidden', !can);
    btn.classList.toggle('active', can && browserVisibleInDom());
    btn.title = can ? 'HTML 预览（会先保存当前文件；Ctrl+Alt+V）' : '网页预览';
  }
  function HTML_PREVIEW_RE(rel) { return HTML_RE.test(String(rel || '')); }
  function idePreviewEligible(rel) { return HTML_PREVIEW_RE(rel); }
  function idePreviewSyncControls() {
    const api = S.boundApi || browserApi();
    const tab = browserActiveTab();
    const hasTab = !!tab;
    const topBtn = $id('btn-browser');
    if (topBtn) topBtn.classList.toggle('active', browserVisibleInDom());
    const pick = $id('ide-preview-pick');
    if (pick) {
      pick.disabled = !api || !hasTab;
      pick.classList.toggle('active', !!S.browser.pick);
      pick.title = !api ? '内置浏览器只在桌面客户端可用'
        : (S.browser.pick ? '取消选择元素（Esc）' : '选择元素并发送到对话');
    }
    const con = $id('ide-preview-console-btn');
    if (con) {
      const n = browserLogList().length;
      con.disabled = !api;
      con.title = !api ? '内置浏览器只在桌面客户端可用' : ('控制台（' + n + ' 条）');
    }
    const badge = $id('ide-preview-console-badge');
    if (badge) {
      const n = browserLogList().length;
      badge.textContent = String(n > 99 ? '99+' : n);
      badge.classList.toggle('hidden', !n);
    }
    const count = pvEl('ide-preview-console-count');
    if (count) count.textContent = browserLogList().length + ' 条';
    const inp = $id('ide-preview-url');
    if (inp && document.activeElement !== inp && tab) {
      const u = tab.url && tab.url !== 'about:blank' ? tab.url : '';
      if (u) inp.value = u;
    }
  }

  /* ---------------- 浏览器日志 / 元素选择 ---------------- */
  function idePreviewLogText(item) {
    const kind = item.kind === 'warn' ? 'warn' : 'error';
    let when = '';
    if (item.time) {
      try { when = new Date(item.time).toLocaleTimeString('zh-CN', { hour12: false }); } catch (e) { when = ''; }
    }
    return '【预览控制台 · ' + kind + (when ? ' · ' + when : '') + '】\n'
      + (item.url ? '页面：' + item.url + '\n' : '') + String(item.text || '');
  }
  function idePreviewSendLog(item) {
    if (!addQuote(idePreviewLogText(item), '控制台 ' + (item.kind === 'warn' ? '警告' : '错误'))) return;
    safeToast('已把控制台信息加入对话引用', 'success');
    const inp = $id('input');
    if (inp) inp.focus();
  }
  function idePreviewSendLogs() {
    const logs = browserLogList();
    if (!logs.length) return safeToast('控制台没有可发送的内容');
    const parts = [];
    let used = 0;
    logs.forEach((item) => {
      const s = idePreviewLogText(item);
      if (used + s.length > 3600) return;
      parts.push(s);
      used += s.length + 2;
    });
    addQuote(parts.join('\n\n'), '控制台 ' + parts.length + ' 条');
    safeToast('已把控制台信息加入对话引用', 'success');
    const inp = $id('input');
    if (inp) inp.focus();
  }
  function idePreviewClearLogs() {
    const api = S.boundApi || browserApi();
    S.browser.localLogs = [];
    S.browser.state.logs = [];
    const tab = browserActiveTab();
    if (tab) { tab.logs = []; if (sbRaw.logsByTab) sbRaw.logsByTab[String(tab.id)] = []; }
    if (api && api.clearLogs) { try { api.clearLogs(); } catch (e) { /* 忽略 */ } }
    idePreviewRenderLogs();
  }
  function idePreviewRenderLogs() {
    idePreviewSyncControls();
    const box = pvEl('ide-preview-console-list');
    if (!box) return;
    box.textContent = '';
    const logs = browserLogList();
    if (!logs.length) {
      const empty = document.createElement('div');
      empty.className = 'ide-preview-empty';
      empty.textContent = (S.boundApi || browserApi()) ? '暂无错误或警告' : '内置浏览器只在桌面客户端可用';
      box.appendChild(empty);
      return;
    }
    logs.forEach((item) => {
      const row = document.createElement('div');
      row.className = 'ide-preview-log ' + (item.kind === 'warn' ? 'warn' : 'error');
      const kind = document.createElement('span');
      kind.className = 'ide-preview-log-kind';
      kind.textContent = item.kind === 'warn' ? 'warn' : 'error';
      const text = document.createElement('div');
      text.className = 'ide-preview-log-text';
      text.textContent = String(item.text || '');
      text.title = String(item.text || '');
      const send = document.createElement('button');
      send.type = 'button';
      send.className = 'ide-btn ide-preview-log-send';
      send.textContent = '发送';
      send.onclick = () => idePreviewSendLog(item);
      row.append(kind, text, send);
      box.appendChild(row);
    });
    box.scrollTop = box.scrollHeight;
  }
  function idePreviewConsoleToggle(force) {
    const box = pvEl('ide-preview-console');
    if (!box) return;
    const show = (typeof force === 'boolean') ? force : box.classList.contains('hidden');
    box.classList.toggle('hidden', !show);
    if (show) idePreviewRenderLogs();
  }
  function idePreviewTogglePick(force) {
    const api = S.boundApi || browserApi();
    if (!api) return safeToast('内置浏览器只在桌面客户端可用');
    if (!browserActiveTab()) return safeToast('先在地址栏打开一个页面，或让 AI 打开网页');
    const on = (typeof force === 'boolean') ? force : !S.browser.pick;
    S.browser.pick = on;
    S.browser.state.picking = on;
    idePreviewSyncControls();
    try { api.pick(on); } catch (e) { /* 忽略 */ }
  }
  function idePreviewElementToChat(d) {
    const lines = ['【预览元素】'];
    if (d.page) lines.push('页面：' + d.page);
    if (d.title) lines.push('标题：' + d.title);
    if (d.selector) lines.push('选择器：' + d.selector);
    const tag = '<' + (d.tag || '') + (d.id ? '#' + d.id : '')
      + (d.classes ? ' class="' + d.classes + '"' : '') + '>';
    lines.push('标签：' + tag);
    if (d.text) lines.push('文本：' + d.text);
    if (d.rect) lines.push('位置：x=' + d.rect.x + ', y=' + d.rect.y + ', ' + d.rect.w + '×' + d.rect.h);
    if (d.styles) lines.push('样式：' + d.styles);
    if (d.html) lines.push('HTML：\n' + d.html);
    if (!addQuote(lines.join('\n'), '预览元素')) return;
    safeToast('已把元素加入对话引用', 'success');
    const inp = $id('input');
    if (inp) inp.focus();
  }

  /* ---------------- 浏览器状态机 / 生命周期 ---------------- */
  function browserSetStatus(status, error) {
    const gid = browserGidOf();
    const b = browserViewOf(gid);
    b.status = status;
    b.error = error || null;
    clearTimeout(b.loadTimer);
    b.loadTimer = 0;
    if (status === 'loading' || status === 'starting') {
      if (!b.startedAt) b.startedAt = Date.now();
      if (browserVisibleInDom(gid)) {
        b.loadTimer = setTimeout(() => {
          if (b.status !== 'loading' && b.status !== 'starting') return;
          if (!browserVisibleInDom(gid)) return;
          const sec = Math.max(1, Math.round(S.timeoutMs / 1000));
          const detail = `超过 ${sec} 秒仍未完成首帧加载；可重试、用默认应用打开或查看日志。`;
          const urlNow = browserTargetUrl(gid);
          const log = '预览首帧超时：' + detail + (urlNow ? '\n目标：' + urlNow : '');
          b.localLogs = (b.localLogs || []).concat([{ time: Date.now(), kind: 'error', text: '预览首帧超时', url: urlNow }]).slice(-MAX_LOGS);
          b.status = 'timeout';
          b.error = { title: '预览加载超时', detail, log };
          browserRenderTabs();
          browserRenderStatus(gid);
          idePreviewSyncControls();
          ideBrowserSyncBounds();
        }, Math.max(20, Number(S.timeoutMs) || DEFAULT_TIMEOUT_MS));
      }
    } else {
      b.startedAt = 0;
    }
    browserRenderTabs();
    browserRenderStatus(gid);
    idePreviewSyncControls();
    browserRenderIfLogsOpen();
    ideBrowserSyncBounds();
  }
  function browserRenderIfLogsOpen() {
    const box = pvEl('ide-preview-console');
    if (box && !box.classList.contains('hidden')) idePreviewRenderLogs();
  }
  function browserStopBase() {
    if (!S.browser.base && !S.browser.rel) return;
    S.browser.base = '';
    S.browser.rel = '';
    try {
      const p = api('/api/ide/preview/stop', { session_id: state.sessions.current });
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch (e) { /* 忽略 */ }
  }
  function browserApplyState(next) {
    if (!next || typeof next !== 'object') return;
    const prevTabs = browserTabs();
    const prevActive = S.browser.state.active;
    const prevCount = prevTabs.length;
    const tabs = Array.isArray(next.tabs) ? next.tabs.map((t) => Object.assign({}, t)) : [];
    const active = String(next.active || (tabs.find((t) => t.active) || {}).id || '');
    S.browser.state = {
      visible: !!next.visible,
      active,
      tabs,
      picking: !!next.picking,
      logs: Array.isArray(next.logs) ? next.logs.slice(-MAX_LOGS) : [],
    };
    if (active && Array.isArray(next.logs)) sbRaw.logsByTab[active] = next.logs.slice(-MAX_LOGS);
    S.browser.pick = !!next.picking;
    // 最后一个标签页关闭：停临时静态服务，清掉两组目标/状态
    if (prevCount > 0 && tabs.length === 0) {
      browserStopBase();
      sbRaw.owners = {};
      sbRaw.logsByTab = {};
      Object.values(sbViews).forEach((v) => {
        v.shownRel = ''; v.target = null; v.lastAttempt = null; v.localLogs = []; v.tabId = '';
        v.status = 'idle'; v.error = null;
      });
    }
    const ag = browserGidOf();
    const agView = browserViewOf(ag);
    const agGroup = (typeof ideGroup === 'function') ? ideGroup(ag) : null;
    const agBox = browserBox(ag);
    const agVisible = !!(agGroup && agBox && (agGroup.view === 'preview' || !agBox.classList.contains('hidden')));
    if (active) {
      const owner = sbRaw.owners[active] || '';
      const owned = owner === ag;
      const free = !owner;
      const tabObj = tabs.find((t) => String(t.id) === active);
      const targetUrl = agView.target && agView.target.url;
      const matchesTarget = !!(targetUrl && tabObj && tabObj.url === targetUrl);
      // 另一分组正在显示该页签时不抢归属，避免分屏后把对侧页签 tab 搬走
      let ownerShowing = false;
      if (owner && owner !== ag) {
        const og = (typeof ideGroup === 'function') ? ideGroup(owner) : null;
        ownerShowing = !!(og && og.view === 'preview' && String(browserViewOf(owner).tabId || '') === active);
      }
      if (free || owned || (matchesTarget && !ownerShowing) || (active !== prevActive && agVisible && !owner)) {
        sbRaw.owners[active] = ag;
        agView.tabId = active;
      }
    }
    if (active !== prevActive) {
      const inp = $id('ide-preview-url');
      const tabNow = browserActiveTab(ag);
      if (inp && tabNow) inp.value = tabNow.url && tabNow.url !== 'about:blank' ? tabNow.url : '';
      agView.localLogs = [];
    }
    const tab = browserActiveTab(ag);
    if (!tab) {
      if (!agView.tabId) { agView.status = 'idle'; agView.error = null; }
    } else if (tab.error) {
      const err = tab.error;
      const detail = `页面加载失败：${err.desc || err.code || '未知错误'}` + (err.url ? '（' + err.url + '）' : '');
      const hasLog = browserLogList(ag).some((x) => String(x.text || '').includes(detail.slice(0, 20)));
      if (!hasLog) browserAddLocalLog({ kind: 'error', text: detail, url: err.url || tab.url || '' });
      agView.status = 'error';
      agView.error = {
        title: '预览加载失败',
        detail: detail + '；可重试、用默认应用打开或查看日志。',
        log: detail + '\n目标：' + (tab.url || ''),
      };
    } else if (tab.loading) {
      if (agView.status !== 'loading' && agView.status !== 'starting') agView.startedAt = Date.now();
      agView.status = 'loading';
      agView.error = null;
      clearTimeout(agView.loadTimer);
      agView.loadTimer = 0;
      // 后台分组维护自己的状态卡
      (typeof ideGroupsInit === 'function' ? Object.keys(ideGroupsInit()) : ['left', 'right']).forEach((otherGid) => {
        if (otherGid === ag) return;
        if (otherGid !== 'left' && !$id(pvBoxId(otherGid))) return;
        const ov = browserViewOf(otherGid);
        applyStatusForView(ov, browserActiveTab(otherGid), otherGid);
        browserRenderStatus(otherGid);
      });
      browserRenderTabs();
      if (browserVisibleInDom(ag)) browserSetStatus('loading', null);
      idePreviewSyncControls();
      ideBrowserSyncBounds();
      return;
    } else {
      agView.status = 'ready';
      agView.error = null;
    }
    clearTimeout(agView.loadTimer);
    agView.loadTimer = 0;
    (typeof ideGroupsInit === 'function' ? Object.keys(ideGroupsInit()) : ['left', 'right']).forEach((gid) => {
      if (gid === ag) return;
      const box = gid === 'left' ? $id('ide-preview') : $id(pvBoxId(gid));
      if (!box) return;
      const ov = browserViewOf(gid);
      applyStatusForView(ov, browserActiveTab(gid), gid);
      browserRenderStatus(gid);
    });
    browserRenderTabs();
    browserRenderStatus(ag);
    idePreviewSyncControls();
    browserRenderIfLogsOpen();
    ideBrowserSyncBounds();
  }
  function idePreviewApplyState(next) { browserApplyState(next); }
  function browserBindBridge() {
    const api = browserApi();
    if (S.boundApi === api) return;
    for (const off of S.unsubBridge) { try { if (typeof off === 'function') off(); } catch (e) { /* 忽略 */ } }
    S.unsubBridge = [];
    S.boundApi = api;
    S.browser.lastPanel = '';
    if (!api) return;
    const keep = (fn) => {
      try {
        const off = fn();
        if (typeof off === 'function') S.unsubBridge.push(off);
      } catch (e) { /* 忽略 */ }
    };
    keep(() => api.onState((st) => browserApplyState(st)));
    keep(() => api.onReveal(() => { void idePreviewReveal(); }));
    keep(() => api.onLog((ev) => {
      if (!ev || !ev.item) return;
      const tabId = String(ev.tab || '');
      if (tabId) {
        const arr = sbRaw.logsByTab[tabId] || (sbRaw.logsByTab[tabId] = []);
        arr.push(ev.item);
        if (arr.length > MAX_LOGS) arr.splice(0, arr.length - MAX_LOGS);
      }
      const active = browserGidOf();
      const tab = browserActiveTab(active);
      if (tab && (!tabId || String(tab.id) === tabId)) {
        tab.logs = (tab.logs || []).concat([ev.item]).slice(-MAX_LOGS);
        S.browser.state.logs = (S.browser.state.logs || []).concat([ev.item]).slice(-MAX_LOGS);
        idePreviewRenderLogs();
      }
    }));
    keep(() => api.onPick((ev) => {
      if (!ev || !ev.data) return;
      S.browser.pick = false;
      S.browser.state.picking = false;
      idePreviewSyncControls();
      idePreviewElementToChat(ev.data);
    }));
    Promise.resolve(api.state()).then(browserApplyState).catch(() => {});
  }
  function idePreviewBindBridge() { browserBindBridge(); }
  function browserDestroyViewTabs() {
    const api = S.boundApi || browserApi();
    if (!api) return;
    try {
      if (typeof api.closeAllTabs === 'function') {
        api.closeAllTabs();
      } else if (typeof api.closeTab === 'function') {
        browserTabs().forEach((t) => { try { api.closeTab(t.id); } catch (e) { /* 忽略 */ } });
      }
    } catch (e) { /* 忽略 */ }
  }
  function browserReset(opts) {
    const o = opts || {};
    const api = S.boundApi || browserApi();
    Object.values(sbViews).forEach((v) => {
      v.seq += 1;
      clearTimeout(v.loadTimer);
      v.loadTimer = 0;
      v.shownRel = ''; v.target = null; v.lastAttempt = null; v.localLogs = []; v.tabId = '';
      v.status = 'idle'; v.error = null; v.pick = false;
    });
    if (sbRaw.state && sbRaw.state.picking) {
      if (api && api.pick) { try { api.pick(false); } catch (e) { /* 忽略 */ } }
    }
    if (o.closeTabs !== false) browserDestroyViewTabs();
    browserStopBase();
    S.browser.state = { visible: false, active: '', tabs: [], picking: false, logs: [] };
    S.browser.urlRel = {};
    sbRaw.owners = {};
    sbRaw.logsByTab = {};
    (typeof ideGroupsInit === 'function' ? Object.keys(ideGroupsInit()) : ['left', 'right']).forEach((gid) => {
      const vs = browserViewOf(gid);
      const box = gid === 'left' ? $id('ide-preview') : $id(pvBoxId(gid));
      if (box) box.classList.add('hidden');
      const view = gid === 'left' || $id(pvBoxId(gid)) ? pvEl('ide-preview-view', gid) : null;
      if (view) view.classList.remove('has-tab');
      if (vs.lastPanel) {
        try { browserSendPanel(api, { visible: false, panelId: gid }, gid); } catch (e) { /* 忽略 */ }
      }
      vs.lastPanel = '';
    });
    idePreviewConsoleToggle(false);
    browserRenderTabs();
    browserRenderStatus('left');
    idePreviewSyncControls(); ideSyncSurface();
  }
  function browserHide(opts) {
    const o = opts || {};
    const api = S.boundApi || browserApi();
    const gid = browserGidOf();
    if (S.browser.pick) {
      S.browser.pick = false;
      S.browser.state.picking = false;
      if (api && api.pick) { try { api.pick(false); } catch (e) { /* 忽略 */ } }
    }
    clearTimeout(S.browser.loadTimer);
    S.browser.loadTimer = 0;
    const box = browserBox(gid);
    if (box) box.classList.add('hidden');
    browserSendPanel(api, { visible: false, panelId: gid }, gid);
    S.browser.lastPanel = '';
    const g = ideGroup();
    if (!o.fromView && g && g.view === 'preview') {
      g.view = 'editor';
      ideApplyGroupView(g.id);
      ideWelcomeVisible(!g.open);
      if (typeof ideUpdateActiveButtons === 'function') ideUpdateActiveButtons(g.open || '');
    }
    // 浏览器内容让位给文件 tab 时，当前 item 回落到文件（浏览器页签仍保留在标签栏）
    if (g && typeof ideIsBrowserItem === 'function' && ideIsBrowserItem(g.activeItem)) {
      g.activeItem = g.open && (g.tabs || []).includes(g.open) ? g.open : ((g.tabs || []).find((x) => !ideIsBrowserItem(x)) || '');
      if (typeof renderIdeTabs === 'function') renderIdeTabs();
    }
    if (!browserTabs().length) browserStopBase();
    idePreviewConsoleToggle(false);
    idePreviewSyncControls();
    idePreviewSyncBtn();
    if (typeof ideSyncSurface === 'function') ideSyncSurface();
    // 分组隐藏后把所有面板的 visible:false 同步给主进程（含另一个分栏分组），避免原生视图残留
    ideBrowserSyncBounds();
    // 隐藏不销毁标签：保留 S.browser.state / 日志 / URL；再次打开用 state() 恢复
  }
  function browserEnsureShown() {
    return (async () => {
      if (state.uiMode !== 'ide') await setUiMode('ide');
      const box = browserBox();
      if (!box) return false;
      if (typeof ideShowView === 'function') ideShowView('preview');
      browserBindBridge();
      const api = S.boundApi || browserApi();
      if (api) {
        try { const st = await api.state(); browserApplyState(st); } catch (e) { /* 忽略 */ }
      }
      idePreviewSyncControls();
      idePreviewSyncBtn();
      syncBoundsSoon();
      setTimeout(() => { try { ideBrowserSyncBounds(); } catch (e) { /* 忽略 */ } }, 80);
      return true;
    })();
  }
  async function idePreviewReveal() {
    const api = S.boundApi || browserApi();
    if (!api) return;
    await browserEnsureShown();
    try { const st = await api.state(); browserApplyState(st); } catch (e) { /* 忽略 */ }
    syncBoundsSoon();
    setTimeout(() => { try { ideBrowserSyncBounds(); } catch (e) { /* 忽略 */ } }, 250);
  }
  /* 本地文件 URL（file:///、computer:///）与绝对路径：先转成当前沙箱相对路径，再走静态预览 */
  function normalizeLocalPath(input) {
    let s = String(input || '').trim().replace(/\\/g, '/');
    if (/^\/+[A-Za-z]:\//.test(s)) s = s.replace(/^\/+/, '');
    const driveMatch = /^([A-Za-z]:)(?:\/|$)/.exec(s);
    const drive = driveMatch ? driveMatch[1] + '/' : (s.startsWith('/') ? '/' : '');
    const rest = driveMatch ? s.slice(driveMatch[0].length) : s.slice(drive ? 1 : 0);
    const parts = [];
    rest.split('/').forEach((seg) => {
      if (!seg || seg === '.') return;
      if (seg === '..') { if (parts.length) parts.pop(); return; }
      parts.push(seg);
    });
    return drive + parts.join('/');
  }
  function currentSandboxPath() {
    let s = null;
    try { s = (typeof curSession === 'function') ? curSession() : null; } catch (e) { /* 忽略 */ }
    if (!s && typeof state !== 'undefined' && state.sessions && Array.isArray(state.sessions.sessions)) {
      s = state.sessions.sessions.find((x) => x && x.id === state.sessions.current) || null;
    }
    return s && s.sandbox ? normalizeLocalPath(String(s.sandbox)) : '';
  }
  function localPathFromUrlOrAbs(rawIn) {
    const raw = String(rawIn || '').trim().replace(/^"+|"+$/g, '').replace(/^'+|'+$/g, '');
    if (!raw) return '';
    if (/^(file|computer):/i.test(raw)) {
      let s = raw.replace(/^(file|computer):\/\//i, '').replace(/^(file|computer):/i, '');
      s = s.replace(/^localhost(?=\/)/i, '');
      s = s.replace(/^\/+(?=[A-Za-z]:[\\/])/, '');
      try { s = decodeURIComponent(s); } catch (e) { /* 保留原样 */ }
      if (!/^[A-Za-z]:[\\/]/.test(s) && !s.startsWith('/')) return '';
      return s;
    }
    if (/^[A-Za-z]:[\\/]/.test(raw) || /^\/[A-Za-z]:[\\/]/.test(raw)) return raw;
    return '';
  }
  function sandboxRelForLocal(absIn) {
    const abs = normalizeLocalPath(absIn);
    const rootRaw = currentSandboxPath();
    if (!rootRaw) return { error: 'no-sandbox', abs, root: '' };
    const root = rootRaw === '/' ? '/' : rootRaw.replace(/\/+$/, '');
    if (!abs) return { error: 'bad-path', abs, root };
    const lower = (s) => (/^[A-Za-z]:/.test(s) ? s.toLowerCase() : s);
    const a = lower(abs), r = lower(root);
    if (a === r) return { error: 'is-dir', abs, root };
    const prefix = r === '/' ? '/' : r + '/';
    if (!a.startsWith(prefix)) return { error: 'outside', abs, root };
    return { ok: true, rel: abs.slice(prefix.length), abs, root };
  }
  function browserFail(title, detail, log, opts) {
    const text = String(detail || '');
    const fullLog = String(log || text);
    browserAddLocalLog({ kind: 'error', text: title + '：' + text, url: browserTargetUrl() });
    S.browser.status = 'error';
    S.browser.error = Object.assign({ title, detail: text, log: fullLog }, opts || {});
    browserRenderTabs();
    browserRenderStatus();
    idePreviewSyncControls();
    ideBrowserSyncBounds();
    return false;
  }
  async function browserOpenRequest(opts) {
    const o = Object.assign({ mode: 'url', reuse: true }, opts || {});
    const gmbr = S.boundApi || browserApi();
    if (!gmbr) { safeToast('内置浏览器只在桌面客户端可用'); return false; }
    if (state.uiMode !== 'ide') await setUiMode('ide');
    const seq = ++S.browser.seq;
    S.browser.lastAttempt = Object.assign({}, o);
    S.browser.localLogs = [];
    S.browser.error = null;
    S.browser.startedAt = Date.now();
    S.browser.status = 'starting';
    if (o.mode === 'file') S.browser.shownRel = String(o.rel || '');
    browserRenderStatus();
    idePreviewSyncControls();
    ideBrowserSyncBounds();
    const shown = await browserEnsureShown();
    if (!shown) return false;
    if (seq !== S.browser.seq) return false;
    let target = null;
    let url = '';
    try {
      if (o.mode === 'file') {
        let rel = String(o.rel || '');
        if (!rel) return browserFail('预览失败', '缺少要预览的文件路径。');
        const localAbs = localPathFromUrlOrAbs(rel);
        if (localAbs) {
          const got = sandboxRelForLocal(localAbs);
          const noDefault = [
            { label: '重试', action: 'browser-retry', primary: true },
            { label: '查看日志', action: 'browser-view-logs' },
          ];
          if (got.error === 'no-sandbox') {
            return browserFail('无法预览本地文件',
              '当前会话还没有设置工作区目录（沙箱），内置预览无法读取本地文件。\n请先选择工作区目录后重试，或直接用系统浏览器打开：\n' + got.abs,
              got.abs, { localBlocked: true, actions: noDefault });
          }
          if (got.error === 'outside') {
            return browserFail('文件不在当前工作区',
              '内置预览只读访问当前会话的工作区（沙箱），不能打开工作区外的本地文件。\n文件：' + got.abs
              + '\n当前工作区：' + got.root + '\n请把该目录设为工作区后从资源管理器打开，或直接用系统浏览器（Edge / Chrome）打开此文件。',
              got.abs, { localBlocked: true, actions: noDefault });
          }
          if (got.error === 'is-dir') {
            return browserFail('无法预览文件夹', '这是文件夹路径，请指定其中的 HTML 文件。', got.abs);
          }
          if (!got.ok) return browserFail('地址不合法', '无法解析本地文件路径：' + String(o.rel || ''), String(o.rel || ''));
          rel = got.rel;
        } else if (/^(file|computer):/i.test(rel)) {
          return browserFail('地址不合法',
            '本地文件请使用绝对路径的 file:/// 地址（例如 file:///D:/项目/index.html），或直接填写当前工作区内的相对路径。', rel);
        }
        if (!o.allowAny && !HTML_RE.test(rel)) {
          return browserFail('无法预览此文件', '仅支持 HTML / HTM 文件的网页预览；其它文件请用编辑器或阅读器打开。');
        }
        const r = await api('/api/ide/preview/start', { session_id: state.sessions.current, path: rel });
        if (seq !== S.browser.seq) return false;
        if (!r || !r.ok) {
          return browserFail('预览服务启动失败', (r && r.error) || '无法启动静态预览服务', (r && r.error) || '');
        }
        S.browser.base = r.base || '';
        S.browser.rel = rel;
        S.browser.urlRel = S.browser.urlRel || {};
        S.browser.urlRel[r.url] = rel;
        target = { mode: 'file', rel, url: r.url, base: r.base || '' };
        url = r.url;
      } else if (o.mode === 'dev') {
        const raw = String(o.url || '').trim();
        const r = await api('/api/ide/preview/start', { session_id: state.sessions.current, url: raw });
        if (seq !== S.browser.seq) return false;
        if (!r || !r.ok) {
          return browserFail('预览代理启动失败', (r && r.error) || '本机 dev server 不可达', (r && r.error) || raw);
        }
        S.browser.base = r.base || '';
        S.browser.rel = '';
        target = { mode: 'dev', url: r.url, base: r.base || '', rawInput: raw };
        url = r.url;
      } else { // url / proxy
        const raw = String(o.url || '').trim();
        if (!/^https?:\/\//i.test(raw)) {
          return browserFail('地址不合法', '请输入 http:// 或 https:// 地址，或沙箱内 HTML 路径。');
        }
        target = { mode: o.mode === 'proxy' ? 'proxy' : 'url', url: raw };
        S.browser.rel = '';
        url = raw;
        if (o.mode === 'proxy') S.browser.base = raw;
      }
    } catch (e) {
      if (seq !== S.browser.seq) return false;
      return browserFail(o.mode === 'file' ? '预览服务启动失败' : '预览启动失败', (e && e.message) || String(e), (e && e.stack) || String(e));
    }
    if (seq !== S.browser.seq) return false;
    S.browser.target = target;
    const inp = $id('ide-preview-url');
    if (inp && o.updateInput !== false) inp.value = url;
    // 先同步桥当前状态：同一文件之前打开过 -> 直接恢复原标签（不重新加载、不丢状态）
    let cur = null;
    try { cur = await gmbr.state(); } catch (e) { /* 忽略 */ }
    if (seq !== S.browser.seq) return false;
    if (cur) browserApplyState(cur);
    const tabs = browserTabs();
    const existing = url ? tabs.find((t) => t && t.url === url) : null;
    if (o.reuse && existing && o.mode === 'file' && !o.forceReload) {
      try { if (!existing.active && gmbr.selectTab) gmbr.selectTab(existing.id); } catch (e) { /* 忽略 */ }
      const agReuse = browserGidOf();
      sbRaw.owners[String(existing.id)] = agReuse;
      browserViewOf(agReuse).tabId = String(existing.id);
      S.browser.status = 'loading';
      // 立即用当前标签状态收口；若标签早已加载完成，下一次 state 事件/刷新会置 ready
      try { cur = await gmbr.state(); } catch (e) { /* 忽略 */ }
      if (cur) browserApplyState(cur);
      return true;
    }
    S.browser.status = 'loading';
    S.browser.error = null;
    S.browser.startedAt = Date.now();
    browserRenderTabs();
    browserRenderStatus();
    idePreviewSyncControls();
    ideBrowserSyncBounds();
    // 首帧计时器（状态事件还没回来时也能超时提示）
    browserArmLoadTimeout();
    try {
      if (existing && o.forceReload && gmbr.selectTab) {
        if (!existing.active) gmbr.selectTab(existing.id);
        if (gmbr.nav) gmbr.nav('reload');
      } else if (o.mode === 'file' && existing && o.forceReload) {
        if (gmbr.navigate) gmbr.navigate(url);
      } else if (o.mode === 'file' && tabs.length > 0) {
        // 保留其它文件的预览标签状态：不同文件开新标签页
        if (gmbr.newTab) gmbr.newTab(url); else if (gmbr.navigate) gmbr.navigate(url);
      } else {
        if (gmbr.navigate) gmbr.navigate(url); else if (gmbr.newTab) gmbr.newTab(url);
      }
    } catch (e) {
      return browserFail('无法打开预览', (e && e.message) || String(e), (e && e.stack) || '');
    }
    return true;
  }
  async function idePreviewPreviewHtml() {
    const api = S.boundApi || browserApi();
    if (!api) return safeToast('内置浏览器只在桌面客户端可用');
    if (state.uiMode !== 'ide') await setUiMode('ide');
    const rel = state.ideOpen || '';
    if (!idePreviewEligible(rel)) {
      await browserEnsureShown();
      const inp = $id('ide-preview-url');
      if (inp) { inp.focus(); try { inp.select(); } catch (e) { /* 忽略 */ } }
      return;
    }
    // 静态预览读磁盘：有未保存改动先保存，避免预览旧内容或覆盖用户编辑
    if (state.ideDirtyMap[rel]) {
      let saved = false;
      try { saved = await saveIdeFileAt(rel); } catch (e) { saved = false; }
      if (!saved) return;
    }
    const inp = $id('ide-preview-url');
    if (inp) inp.value = rel;
    await browserOpenRequest({ mode: 'file', rel, reuse: true, updateInput: true });
  }
  async function idePreviewToggle(force) {
    const api = S.boundApi || browserApi();
    if (!api) return safeToast('内置浏览器只在桌面客户端可用（请通过桌面应用启动）');
    const show = (typeof force === 'boolean') ? force : !browserVisibleInDom();
    if (!show) { browserHide(); return; }
    await browserEnsureShown();
    const rel = state.ideOpen || '';
    if (idePreviewEligible(rel) && !browserTabs().length) {
      await idePreviewPreviewHtml();
      return;
    }
    const inp = $id('ide-preview-url');
    if (!browserTabs().length && inp) inp.focus();
  }
  async function idePreviewOpen() {
    const api = S.boundApi || browserApi();
    if (!api) return safeToast('内置浏览器只在桌面客户端可用');
    const inp = $id('ide-preview-url');
    if (!inp) return;
    let v = (inp.value || '').trim();
    if (!v) return safeToast('先填一个地址，或打开一个 html 文件');
    if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(v)) {
      v = 'http://' + v;
      inp.value = v;
    }
    await browserEnsureShown();
    // 已经是代理地址（智能体打开 / 重复点打开）：不再套一层代理
    if (S.browser.base && v.indexOf(S.browser.base) === 0) {
      await browserOpenRequest({ mode: 'url', url: v, reuse: false, updateInput: false });
      inp.blur();
      return;
    }
    const isLocalDev = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(v);
    if (isLocalDev) {
      await browserOpenRequest({ mode: 'dev', url: v, reuse: false, updateInput: false });
      inp.blur();
      return;
    }
    if (/^https?:\/\//i.test(v)) {
      await browserOpenRequest({ mode: 'url', url: v, reuse: false, updateInput: false });
      inp.blur();
      return;
    }
    const localInput = localPathFromUrlOrAbs(v);
    const ok = await browserOpenRequest({ mode: 'file', rel: v, reuse: true, allowAny: true, updateInput: false });
    if (ok && localInput && S.browser.rel) inp.value = S.browser.rel;
    inp.blur();
  }
  function idePreviewOpenProxy(url) {
    void (async () => {
      const api = S.boundApi || browserApi();
      if (!api) return;
      await browserEnsureShown();
      const inp = $id('ide-preview-url');
      if (inp) inp.value = url;
      await browserOpenRequest({ mode: 'proxy', url, reuse: false, updateInput: false });
      idePreviewSyncBtn();
    })();
  }
  async function idePreviewOpenStaticFile(rel, opts) {
    const o = opts || {};
    await browserEnsureShown();
    return browserOpenRequest({ mode: 'file', rel, allowAny: true, reuse: true, forceReload: !!o.reload, updateInput: true });
  }
  async function idePreviewOpenToSide() {
    const api = S.boundApi || browserApi();
    if (!api) return safeToast('内置浏览器只在桌面客户端可用');
    const origin = state.ideActiveGroup || 'left';
    let ids = (typeof ideLayoutLeafIds === 'function') ? ideLayoutLeafIds() : [];
    let target = '';
    if (ids.length < 2 && typeof ideLayoutSplit === 'function') {
      target = await ideLayoutSplit(origin, 'right', { force: true });
    } else {
      const i = ids.indexOf(origin);
      target = ids[i + 1] || ids[i - 1] || '';
    }
    if (!target) return;
    const og = ideGroup(origin);
    // 预览视图搬到另一分组时，正在显示的浏览器页签归属也随之转移
    const ov = browserViewOf(origin), tv = browserViewOf(target);
    if (ov.tabId && sbRaw.owners) {
      sbRaw.owners[String(ov.tabId)] = target;
      tv.tabId = String(ov.tabId);
      if (!tv.target && ov.target) tv.target = ov.target;
    }
    if (og && og.view === 'preview') {
      const obox = browserBox(origin);
      if (obox) obox.classList.add('hidden');
      og.view = 'editor';
      if (typeof ideApplyGroupView === 'function') ideApplyGroupView(origin);
    }
    ideSetActiveGroup(target);
    await browserEnsureShown();
  }
  function browserArmLoadTimeout() {
    clearTimeout(S.browser.loadTimer);
    S.browser.loadTimer = setTimeout(() => {
      if (S.browser.status !== 'loading' && S.browser.status !== 'starting') return;
      if (!browserVisibleInDom()) return;
      const sec = Math.max(1, Math.round(S.timeoutMs / 1000));
      const detail = `超过 ${sec} 秒仍未完成首帧加载；可重试、用默认应用打开或查看日志。`;
      browserAddLocalLog({ kind: 'error', text: '预览首帧超时', url: browserTargetUrl() });
      S.browser.status = 'timeout';
      S.browser.error = { title: '预览加载超时', detail, log: detail + '\n目标：' + browserTargetUrl() };
      browserRenderStatus();
      idePreviewSyncControls();
      ideBrowserSyncBounds();
    }, Math.max(20, Number(S.timeoutMs) || DEFAULT_TIMEOUT_MS));
  }
  function idePreviewReload() {
    const api = S.boundApi || browserApi();
    if (!api) return;
    const target = S.browser.target || S.browser.lastAttempt;
    if (target && target.mode === 'file' && !browserTabs().length) {
      void browserOpenRequest(Object.assign({}, target, { reuse: true }));
      return;
    }
    S.browser.status = 'loading';
    S.browser.error = null;
    S.browser.startedAt = Date.now();
    browserRenderStatus();
    browserArmLoadTimeout();
    try { if (api.nav) api.nav('reload'); } catch (e) { /* 忽略 */ }
  }
  function idePreviewRetry() {
    const api = S.boundApi || browserApi();
    if (!api) return safeToast('内置浏览器只在桌面客户端可用');
    if (S.browser.error && S.browser.error.localBlocked && S.browser.lastAttempt) {
      S.browser.error = null;
      S.browser.localLogs = [];
      void browserOpenRequest(S.browser.lastAttempt);
      return;
    }
    const tab = browserActiveTab();
    if (tab) {
      S.browser.error = null;
      S.browser.localLogs = [];
      S.browser.status = 'loading';
      S.browser.startedAt = Date.now();
      browserRenderStatus();
      idePreviewSyncControls();
      ideBrowserSyncBounds();
      idePreviewReload();
      return;
    }
    const attempt = S.browser.lastAttempt;
    if (attempt) {
      S.browser.error = null;
      void browserOpenRequest(attempt);
    }
  }
  function idePreviewOpenDefault() {
    const t = S.browser.target || {};
    if (t.mode === 'file' && t.rel) {
      void openDefaultPath(t.rel);
      return;
    }
    const url = t.url || browserTargetUrl();
    if (/^https?:/i.test(url)) {
      try { window.open(url, '_blank', 'noopener'); } catch (e) { /* 忽略 */ }
      safeToast('已在系统默认浏览器打开', 'success');
      return;
    }
    if (state.ideOpen) void openDefaultPath(state.ideOpen);
  }
  function idePreviewViewLogs() {
    idePreviewConsoleToggle(true);
    const list = pvEl('ide-preview-console-list');
    if (list) {
      try { list.scrollTop = list.scrollHeight; } catch (e) { /* 忽略 */ }
    }
  }
  function idePreviewHide() { browserHide(); }
  function idePreviewOnViewChange(gid, kind) {
    const box = browserBox();
    const owner = box && box.parentElement ? ideGroupOfWrap(box.parentElement) : null;
    if (owner && owner.id !== gid) return;
    if (kind !== 'preview' || !box || box.classList.contains('hidden')) {
      // 离开预览视图：保留浏览器标签状态，但暂停计时/取消选择/收起控制台
      clearTimeout(S.browser.loadTimer);
      S.browser.loadTimer = 0;
      if (S.browser.pick) {
        S.browser.pick = false;
        S.browser.state.picking = false;
        const api = S.boundApi || browserApi();
        if (api && api.pick) { try { api.pick(false); } catch (e) { /* 忽略 */ } }
      }
      idePreviewConsoleToggle(false);
      S.browser.lastPanel = '';
      ideBrowserSyncBounds();
      return;
    }
    // 回到预览视图：刷新状态，若仍在加载则重新开始首帧计时
    const api = S.boundApi || browserApi();
    if (api) {
      Promise.resolve(api.state()).then(browserApplyState).catch(() => {});
    }
    syncBoundsSoon();
  }
  function idePreviewOnFileActivated(rel, prevRel) {
    const box = browserBox();
    const owner = box && box.parentElement ? ideGroupOfWrap(box.parentElement) : null;
    const g = ideGroup();
    if (!g) return;
    if (owner && owner.id === g.id && (g.view === 'preview' || (box && !box.classList.contains('hidden')))) {
      // 当前分组正在显示预览：切文件时自动收起（隐藏不销毁标签状态）
      if (rel !== S.browser.shownRel || !idePreviewEligible(rel)) browserHide();
    }
    mdSyncDirty();
  }
  function idePreviewOnOpenRequest(rel) {
    const box = browserBox();
    const owner = box && box.parentElement ? ideGroupOfWrap(box.parentElement) : null;
    const g = ideGroup();
    if (!g) return;
    if (owner && owner.id === g.id && (g.view === 'preview' || (box && !box.classList.contains('hidden')))
        && rel !== S.browser.shownRel) {
      browserHide();
    }
    if (g.mdActive) ideMdHideContent(g.id);
  }
  /* 通用分组合并：源组（srcGid）的预览/MD 视图搬到目标组（dstGid） */
  function idePreviewOnGroupJoin(srcGid, dstGid) {
    const idS = browserGidOf(srcGid), idD = browserGidOf(dstGid);
    const groups = ideGroupsInit();
    const gS = groups[idS], gD = groups[idD];
    if (!gS || !gD || idS === idD) return;
    const sv = browserViewOf(idS), dv = browserViewOf(idD);
    if (gS.view === 'preview') {
      const sBox = idS === 'left' ? $id('ide-preview') : $id(pvBoxId(idS));
      if (sBox) sBox.classList.add('hidden');
      gS.view = 'editor';
      const dBox = browserBox(idD);
      if (dBox) dBox.classList.remove('hidden');
      if (gD.view !== 'preview') gD.view = 'preview';
      if (!dv.tabId && !dv.shownRel && !dv.target) {
        dv.tabId = sv.tabId; dv.shownRel = sv.shownRel; dv.target = sv.target;
        dv.status = sv.status; dv.error = sv.error; dv.lastAttempt = sv.lastAttempt;
        dv.localLogs = sv.localLogs;
      }
      if (sbRaw.owners) {
        Object.keys(sbRaw.owners).forEach((tid) => { if (sbRaw.owners[tid] === idS) sbRaw.owners[tid] = idD; });
        if (dv.tabId) sbRaw.owners[String(dv.tabId)] = idD;
      }
      if (sv.lastPanel) {
        try { browserSendPanel(S.boundApi || browserApi(), { visible: false, panelId: idS }, idS); } catch (e) { /* 忽略 */ }
      }
      sv.lastPanel = '';
      sv.tabId = ''; sv.shownRel = ''; sv.target = null; sv.status = 'idle'; sv.error = null;
    } else if (sbRaw.owners) {
      Object.keys(sbRaw.owners).forEach((tid) => { if (sbRaw.owners[tid] === idS) sbRaw.owners[tid] = idD; });
    }
    if (gS.md) {
      if (!gD.md || gD.mdRel === gS.mdRel) {
        gD.md = true;
        gD.mdRel = gS.mdRel;
        if (gS.mdActive) gD.mdActive = true;
        gD.mdScroll = gS.mdScroll || gD.mdScroll || 0;
        mdBoxEl(idD);
      }
      gS.md = false;
      gS.mdActive = false;
      gS.mdRel = '';
      gS.mdScroll = 0;
      const rw = ideGroupWrap(idS);
      if (rw) rw.classList.remove('md-full');
      const smd = idS === 'left' ? $id('ide-md') : $id(mdBoxId(idS));
      if (smd) smd.classList.add('hidden');
    }
    syncBoundsSoon();
    if (typeof ideSyncSurface === 'function') ideSyncSurface();
  }
  function idePreviewOnSplitCollapse() { return idePreviewOnGroupJoin('right', 'left'); }
  function idePreviewOnGroupRemoved(gid) {
    const id = String(gid || '');
    if (!id || id === 'left') return;
    const g = ideGroup(id);
    const v = browserViewOf(id);
    if (sbRaw.owners) {
      Object.keys(sbRaw.owners).forEach((tid) => { if (sbRaw.owners[tid] === id) delete sbRaw.owners[tid]; });
    }
    if (v && v.lastPanel) {
      try { browserSendPanel(S.boundApi || browserApi(), { visible: false, panelId: id }, id); } catch (e) { /* 忽略 */ }
      v.lastPanel = '';
    }
    pvRemoveGroupDom(id);
    mdRemoveGroupDom(id);
    if (g) {
      const st = mdStateOf(id);
      if (st && st.timer) { clearTimeout(st.timer); st.timer = 0; }
      g.md = false; g.mdActive = false; g.mdRel = ''; g.mdScroll = 0;
    }
  }
  function idePreviewOnFilesRemoved(paths) {
    const list = Array.isArray(paths) ? paths : [];
    const match = (p) => list.some((x) => x && (p === x || String(p).startsWith(x + '/')));
    if (S.browser.shownRel && match(S.browser.shownRel)) {
      S.browser.shownRel = '';
      if (browserVisibleInDom()) browserHide();
      browserReset({ closeTabs: true });
    }
    Object.keys((typeof ideGroupsInit === 'function') ? ideGroupsInit() : { left: 1, right: 1 }).forEach((gid) => {
      const st = mdStateOf(gid);
      if (!st.lastRel || !match(st.lastRel)) return;
      clearTimeout(st.timer);
      st.timer = 0; st.seq += 1;
      st.status = 'idle'; st.error = null; st.detail = ''; st.cacheKey = ''; st.lastRel = '';
      pvRenderCard(mdPart(gid, 'state'), null);
    });
  }
  function idePreviewOnSessionReset() {
    browserReset({ closeTabs: true });
    Object.keys((typeof ideGroupsInit === 'function') ? ideGroupsInit() : { left: 1, right: 1 }).forEach((gid) => {
      const st = mdStateOf(gid);
      clearTimeout(st.timer);
      st.timer = 0; st.seq += 1;
      st.status = 'idle'; st.error = null; st.lastLog = ''; st.detail = ''; st.cacheKey = ''; st.lastRel = '';
      pvRenderCard(mdPart(gid, 'state'), null);
      const box = mdBoxEl(gid);
      if (box) box.classList.add('hidden');
    });
    resetExportTask();
    const md = $id('ide-md');
    if (md) md.classList.add('hidden');
    const dirty = $id('ide-md-dirty');
    if (dirty) dirty.classList.add('hidden'); ideSyncSurface();
  }
  function idePreviewDestroy() {
    idePreviewOnSessionReset();
    for (const off of S.unsubBridge) { try { if (typeof off === 'function') off(); } catch (e) { /* 忽略 */ } }
    S.unsubBridge = [];
    S.boundApi = null;
    if (S.observer) { try { S.observer.disconnect(); } catch (e) { /* 忽略 */ } S.observer = null; }
    if (S.listeners.click) document.removeEventListener('click', S.listeners.click);
    if (S.listeners.keydown) window.removeEventListener('keydown', S.listeners.keydown);
    if (S.listeners.resize) window.removeEventListener('resize', S.listeners.resize);
    S.listeners = { keydown: null, resize: null, click: null };
    S.bound = false;
  }
  function idePreviewBindResize() {
    if (S.observer || !window.ResizeObserver) return;
    const view = pvEl('ide-preview-view');
    if (!view) return;
    S.observer = new ResizeObserver(() => { try { ideBrowserSyncBounds(); } catch (e) { /* 忽略 */ } });
    S.observer.observe(view);
  }
  function idePreviewHostState() {
    return {
      browser: {
        status: S.browser.status,
        error: S.browser.error,
        active: S.browser.state.active,
        tabs: browserTabs().map((t) => ({ id: t.id, url: t.url, title: t.title, loading: !!t.loading, active: !!t.active, error: t.error || null })),
        base: S.browser.base,
        rel: S.browser.rel,
        shownRel: S.browser.shownRel,
        logs: browserLogList().length,
      },
      md: (() => { const st = mdStateOf(); return { status: st.status, error: st.error, cacheKey: st.cacheKey, lastRel: st.lastRel }; })(),
      export: S.exportTask.current ? {
        kind: S.exportTask.current.kind, state: S.exportTask.current.state,
        outRel: S.exportTask.current.outRel, error: S.exportTask.current.error || '',
        result: S.exportTask.current.result || null,
      } : null,
    };
  }
  /* ---------------- 通用：用默认应用打开 / 日志展开 ---------------- */
  async function openDefaultPath(rel) {
    if (!rel) { safeToast('没有可用文件路径', 'error'); return false; }
    try {
      const r = await api('/api/sandbox/open_default', { session_id: state.sessions.current, path: rel });
      if (!r || !r.ok) throw new Error((r && r.error) || '打开失败');
      safeToast('已用默认应用打开 ' + basename(rel), 'success');
      return true;
    } catch (e) {
      safeToast('用默认应用打开失败：' + ((e && e.message) || e), 'error',
        { action: { label: '重试', run: () => { void openDefaultPath(rel); } } });
      return false;
    }
  }

  function togglePvLog(btn) {
    const host = btn && btn.closest ? btn.closest('.pv-state-card, .pv-task') : null;
    if (!host) return;
    const pre = host.querySelector('.pv-log');
    if (!pre) return;
    pre.classList.toggle('hidden');
    btn.textContent = pre.classList.contains('hidden') ? '查看日志' : '收起日志';
  }

  /* ---------------- Markdown 预览缓存 / 状态 ---------------- */
  function ideMdEligible(rel) { return MD_RE.test(String(rel || '')); }
  function ideMdTabLabel(rel) { return '预览 ' + basename(rel); }
  /* VS Code 风格 Markdown 标题栏按钮：源码态为“在侧边打开预览”，预览态为“打开源文件” */
  function ideMdSyncActionBtn(btn, rel, active) {
    if (!btn) return;
    const can = ideMdEligible(rel);
    btn.classList.toggle('hidden', !can);
    btn.classList.toggle('active', !!(can && active));
    btn.classList.toggle('on', !!(can && active));
    if (!can) {
      btn.title = 'Markdown 预览';
      btn.setAttribute('aria-label', 'Markdown 预览');
      return;
    }
    const use = btn.querySelector('use');
    if (use) use.setAttribute('href', active ? '#i-file-code' : '#i-open-preview');
    btn.title = active ? '打开源文件' : '在侧边打开预览（Alt+点击在当前分组打开）';
    btn.setAttribute('aria-label', active ? '打开源文件' : '在侧边打开预览');
  }
  function ideMdSyncBtn(relIn) {
    const groups = (typeof ideGroupsInit === 'function') ? ideGroupsInit() : null;
    const left = groups && groups.left;
    const leftRel = (left && left.open) || relIn || state.ideOpen || '';
    ideMdSyncActionBtn($id('ide-md-btn'), leftRel, !!(left && left.md && left.mdActive));
    if (!groups) return;
    Object.keys(groups).forEach((gid) => {
      if (gid === 'left') return;
      const g = groups[gid];
      if (!g) return;
      const pane = (g.paneEl && g.paneEl.querySelector) ? g.paneEl : document.querySelector('.ide-pane[data-pane="' + gid + '"]');
      const btn = pane && pane.querySelector ? pane.querySelector('.ide-ga-md') : null;
      ideMdSyncActionBtn(btn, g.open || '', !!(g.md && g.mdActive));
    });
  }
  function ideMdSyncSyncButtons(rel) {
    idePreviewSyncBtn(rel);
    ideMdSyncBtn(rel);
    const g = ideGroup();
    const span = $id('ide-md-dirty');
    if (span) {
      const mdRel = g && g.mdRel ? g.mdRel : rel;
      const dirty = !!(mdRel && state.ideDirtyMap && state.ideDirtyMap[mdRel]);
      span.classList.toggle('hidden', !dirty);
      span.textContent = dirty ? '● 未保存' : '';
    }
    ideMdCtxRefresh();
  }
  /* Phase 1/4C：Markdown 上下文动作（未保存 / 导出）并入 tabsbar；编辑与预览由标签栏图标按钮切换；非 file/md 表面隐藏。 */
  function ideMdCtxRefresh() {
    const ctx = $id('ide-md-ctx');
    if (!ctx) return;
    const g = ideGroup();
    const panel = document.getElementById('ide-panel');
    const surface = panel && panel.dataset ? (panel.dataset.surface || 'file') : 'file';
    const rel = (g && (g.mdActive ? g.mdRel : g.open)) || state.ideOpen || '';
    const show = !!rel && ideMdEligible(rel) && (surface === 'file' || surface === 'md');
    ctx.classList.toggle('hidden', !show);
    if (!show) closePops();
  }
  function mdSyncDirty(relIn) {
    ideMdSyncSyncButtons(relIn == null ? undefined : relIn);
  }
  /* Phase 4B/4C：Markdown 预览按分组实例化（左组沿用原 #ide-md* ID，其余组克隆 .ide-md#ide-md-<gid>） */
  function mdGid(gid) {
    const groups = (typeof ideGroupsInit === 'function') ? ideGroupsInit() : null;
    if (gid && groups && groups[gid]) return gid;
    return (typeof state !== 'undefined' && state.ideActiveGroup && (!groups || groups[state.ideActiveGroup])) ? state.ideActiveGroup : 'left';
  }
  function mdBoxId(id) { return id === 'left' ? 'ide-md' : 'ide-md-' + String(id).replace(/[^a-zA-Z0-9_-]/g, ''); }
  function mdBoxEl(gid) {
    const id = mdGid(gid);
    if (id === 'left') return $id('ide-md');
    const bid = mdBoxId(id);
    let box = $id(bid);
    if (box) return box;
    const left = $id('ide-md');
    const wrap = (typeof ideGroupWrap === 'function') ? ideGroupWrap(id) : null;
    if (!left || !wrap) return null;
    box = left.cloneNode(true);
    box.id = bid;
    box.classList.add('hidden');
    box.classList.remove('md-full');
    box.removeAttribute('style');
    const stEl = box.querySelector('.pv-state');
    if (stEl) { stEl.classList.add('ide-md-state'); stEl.className = 'pv-state ide-md-state hidden'; stEl.replaceChildren(); }
    box.querySelectorAll('.ide-md-line-marker').forEach((el) => el.remove());
    const bodyEl = box.querySelector('.ide-md-body');
    if (bodyEl) bodyEl.replaceChildren();
    box.querySelectorAll('[id]').forEach((el) => el.removeAttribute('id'));
    wrap.appendChild(box);
    ideMdBindGroup(id);
    return box;
  }
  function mdPart(gid, part) {
    const id = mdGid(gid);
    if (id === 'left') {
      if (part === 'body') return $id('ide-md-body');
      if (part === 'state') return $id('ide-md-state');
    }
    const box = mdBoxEl(id);
    return box ? box.querySelector('.ide-md-' + part) : null;
  }
  function mdRemoveGroupDom(gid) {
    if (!gid || gid === 'left') return;
    const box = $id(mdBoxId(gid));
    if (box && box.parentNode) box.parentNode.removeChild(box);
    delete mdBoundGroups[String(gid)];
  }
  function mdStateOf(gid) {
    const g = ideGroup(mdGid(gid));
    if (!g.mdState) g.mdState = { timer: 0, seq: 0, status: 'idle', error: null, detail: '', cacheKey: '', lastRel: '', lastLog: '' };
    return g.mdState;
  }
  function mdNoticeSpec(gid) {
    const m = mdStateOf(gid);
    if (m.status === 'loading') {
      return { kind: 'loading', title: '正在渲染 Markdown…', detail: m.detail || '' };
    }
    if (m.status === 'error' && m.error) {
      return {
        kind: 'error',
        title: m.error.title || 'Markdown 预览失败',
        detail: m.error.detail || '',
        log: m.error.log || m.lastLog || '',
        actions: [
          { label: '重试', action: 'md-retry', primary: true },
          { label: '用默认应用打开', action: 'md-open-default' },
          { label: '查看日志', action: 'md-view-logs' },
        ],
      };
    }
    return null;
  }
  function mdRenderStatus(gid) {
    pvRenderCard(mdPart(gid, 'state'), mdNoticeSpec(gid));
  }
  function mdShowError(gid, spec) {
    const st = mdStateOf(gid);
    st.status = 'error';
    st.error = {
      title: spec.title || 'Markdown 预览失败',
      detail: spec.detail || '',
      log: spec.log || spec.detail || '',
    };
    st.lastLog = spec.log || spec.detail || '';
    mdRenderStatus(gid);
  }
  function mdRestoreScroll(g) {
    const body = mdPart(g && g.id, 'body');
    if (!body) return;
    const y = (g && typeof g.mdScroll === 'number') ? g.mdScroll : 0;
    try { body.scrollTop = Math.max(0, y); } catch (e) { /* 忽略 */ }
  }
  function ideMdDisposeCharts(body) {
    if (!window.echarts) return;
    body.querySelectorAll('.rich-media[data-rich="chart"] .rich-media-body').forEach((el) => {
      try {
        const inst = window.echarts.getInstanceByDom(el);
        if (inst) inst.dispose();
      } catch (e) { /* 忽略 */ }
    });
  }
  function ideMdJoinPath(dir, src) {
    const parts = String(dir || '').split('/').filter(Boolean);
    String(src || '').split('/').forEach((seg) => {
      if (!seg || seg === '.') return;
      if (seg === '..') { parts.pop(); return; }
      parts.push(seg);
    });
    return parts.join('/');
  }
  function ideMdSlug(text, used) {
    const base = String(text || '').toLowerCase()
      .replace(/[\u2000-\u206f\u2e00-\u2e7f"'!$%&()*+,.\/:;<=>?@[\]^`{|}~\\]/g, '')
      .trim().replace(/\s+/g, '-') || 'section';
    let id = base;
    let n = 2;
    while (used.has(id)) { id = base + '-' + n; n += 1; }
    used.add(id);
    return id;
  }
  function ideMdDecorate(body, rel) {
    const used = new Set();
    const heads = Array.from(body.querySelectorAll('h1, h2, h3, h4, h5, h6'));
    heads.forEach((h) => { h.id = ideMdSlug(h.textContent, used); });
    const dir = rel && rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
    body.querySelectorAll('.md-img-sandbox[data-src]').forEach((el) => {
      const src = el.getAttribute('data-src') || '';
      if (!src || /^([a-z]+:)?\/\//i.test(src) || src.startsWith('/')) return;
      el.setAttribute('data-src', ideMdJoinPath(dir, src));
    });
    return heads;
  }
  /* ---------------- Markdown 源码行映射 / 滚动同步 / 选中行标记 / 双击跳源码 ---------------- */
  function ideMdCleanHeadingText(s) {
    return String(s || '')
      .replace(/`([^`]*)`/g, '$1')
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|([^\]]*))?\]\]/g, (m, t, a) => a || t)
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/<[^>]*>/g, '')
      .replace(/[*_~]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }
  /* 按项目 Markdown 渲染器的块规则扫描源码：顺序与外层 DOM 子元素一一对应。
     只做「顶层块」映射，不解析行内语法；与渲染器保持同一套围栏 / 标题 / 表格 / 列表 / 引用 / HR 判定。 */
  function ideMdSourceAnchors(text) {
    const lines = String(text || '').split(/\r?\n/);
    const heads = [], blocks = [];
    const isBlank = (l) => /^\s*$/.test(l);
    const HEAD_RE = /^(#{1,6})\s+(.*)$/;
    const HR_RE = /^\s*([-*_])(\s*\1){2,}\s*$/;
    const QUOTE_RE = /^\s*>\s?/;
    const TABLE_SEP = /^\s*\|?[\s:|-]+\|[\s:|-]*$/;
    const LIST_RE = /^(\s*)([-*+]|\d+\.)\s+(.*)$/;
    const HTML_RE = /^ {0,3}<([A-Za-z][\w:-]*)(?=[\s/>]|$)/;
    const HTML_BLOCK = {
      address: 1, article: 1, aside: 1, blockquote: 1, details: 1, dialog: 1, div: 1, dl: 1,
      fieldset: 1, figcaption: 1, figure: 1, footer: 1, form: 1, h1: 1, h2: 1, h3: 1, h4: 1, h5: 1, h6: 1,
      header: 1, hgroup: 1, hr: 1, main: 1, nav: 1, ol: 1, p: 1, pre: 1, section: 1, table: 1, ul: 1,
    };
    const HTML_VOID = { hr: 1, br: 1, img: 1, input: 1, meta: 1, link: 1, area: 1, base: 1, col: 1, embed: 1, param: 1, source: 1, track: 1, wbr: 1 };
    const mathStart = (raw) => {
      const t = raw.trim();
      return /^\$\$/.test(t) || /^\\\[/.test(t);
    };
    let i = 0, h1Seen = false;
    while (i < lines.length) {
      const raw = lines[i];
      if (isBlank(raw)) { i += 1; continue; }
      // 围栏代码块（预览渲染器按 ``` 提取，整块为一个顶层块）
      if (/^\s*```/.test(raw)) {
        blocks.push({ line: i + 1 });
        i += 1;
        while (i < lines.length && lines[i].trim() !== '```') i += 1;
        if (i < lines.length) i += 1;
        continue;
      }
      // 块级原始 HTML / 注释（渲染器会删掉注释，不占顶层子元素，不能计块）
      if (/^ {0,3}<!--/.test(raw)) {
        while (i < lines.length && lines[i].indexOf('-->') < 0) i += 1;
        if (i < lines.length) i += 1;
        continue;
      }
      const htm = HTML_RE.exec(raw);
      if (htm && HTML_BLOCK[htm[1].toLowerCase()]) {
        const tag = htm[1].toLowerCase();
        blocks.push({ line: i + 1 });
        const closeRe = new RegExp('</' + tag + '\\s*>', 'i');
        const openRe = new RegExp('<' + tag + '(?=[\\s/>])', 'gi');
        const closeAllRe = new RegExp('</' + tag + '\\s*>', 'gi');
        const countDepth = (text) => {
          const opens = (String(text || '').match(openRe) || []).length;
          const closes = (String(text || '').match(closeAllRe) || []).length;
          const selfClose = /\/\s*>/.test(text) ? 1 : 0;   // 行内自闭合近似扣减
          return opens - closes - selfClose;
        };
        const selfDone = HTML_VOID[tag] || /\/\s*>$/.test(raw.trim()) || (closeRe.test(raw) && countDepth(raw) <= 0);
        if (selfDone) i += 1;
        else {
          let depth = Math.max(1, countDepth(raw));
          let j = i + 1;
          while (j < lines.length && depth > 0) {
            depth += countDepth(lines[j]);
            j += 1;
          }
          i = Math.min(lines.length, j);
        }
        continue;
      }
      // 块级公式 $$ ... $$ / \[ ... \]
      if (mathStart(raw)) {
        blocks.push({ line: i + 1 });
        const t = raw.trim();
        const sameLine = /^\$\$/.test(t) ? t.slice(2).indexOf('$$') >= 0 : t.slice(2).indexOf('\\]') >= 0;
        if (sameLine) { i += 1; continue; }
        const closeRe = /^\$\$/.test(t) ? /\$\$/ : /\\\]/;
        i += 1;
        while (i < lines.length && !closeRe.test(lines[i])) i += 1;
        if (i < lines.length) i += 1;
        continue;
      }
      const hm = HEAD_RE.exec(raw);
      if (hm) {
        const title = hm[2] || '';
        const plain = title.replace(/[*_`~\s]/g, '').replace(/[。.!！:：]+$/g, '');
        // 渲染器会丢弃「完成 / 已完成」这类空标题，映射时同步跳过
        if (!/^(?:完成|已完成|任务完成|本轮完成|全部完成|done|completed|finished)$/i.test(plain)) {
          let lv = Math.min(hm[1].length, 6);
          if (lv === 1) { if (h1Seen) lv = 2; else h1Seen = true; }
          heads.push({ line: i + 1, level: lv, text: ideMdCleanHeadingText(title) });
        }
        i += 1;
        continue;
      }
      if (HR_RE.test(raw)) { blocks.push({ line: i + 1 }); i += 1; continue; }
      if (QUOTE_RE.test(raw)) {
        blocks.push({ line: i + 1 });
        while (i < lines.length && QUOTE_RE.test(lines[i])) i += 1;
        continue;
      }
      if (raw.indexOf('|') >= 0 && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1])) {
        blocks.push({ line: i + 1 });
        i += 2;
        while (i < lines.length && lines[i].indexOf('|') >= 0 && !isBlank(lines[i])) i += 1;
        continue;
      }
      const lm = LIST_RE.exec(raw);
      if (lm) {
        const base = lm[1].replace(/\t/g, '    ').length;
        const ordered0 = /^\d+\./.test(lm[2]);
        blocks.push({ line: i + 1 });
        i += 1;
        while (i < lines.length) {
          const m2 = LIST_RE.exec(lines[i]);
          if (!m2) break;
          const ind2 = m2[1].replace(/\t/g, '    ').length;
          const ord2 = /^\d+\./.test(m2[2]);
          if (ind2 < base) break;
          if (ind2 === base && ord2 !== ordered0) break;
          i += 1;
        }
        continue;
      }
      // 段落：连续非空、且不以其它块开头（渲染器同样按空行 / 块起点切段）
      blocks.push({ line: i + 1 });
      i += 1;
      while (i < lines.length && !isBlank(lines[i])) {
        const nxt = lines[i];
        const h2 = HTML_RE.exec(nxt);
        if (HEAD_RE.test(nxt) || HR_RE.test(nxt) || QUOTE_RE.test(nxt) || LIST_RE.test(nxt)
            || /^\s*```/.test(nxt) || mathStart(nxt)
            || /^ {0,3}<!--/.test(nxt) || (h2 && HTML_BLOCK[h2[1].toLowerCase()])
            || (nxt.indexOf('|') >= 0 && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1]))) break;
        i += 1;
      }
    }
    return { heads, blocks };
  }
  function ideMdAnnotateLines(body, text) {
    if (!body) return;
    const anchors = ideMdSourceAnchors(text);
    const heads = Array.from(body.querySelectorAll(':scope > h1, :scope > h2, :scope > h3, :scope > h4, :scope > h5, :scope > h6'));
    let hIdx = 0;
    heads.forEach((h) => {
      const txt = String(h.textContent || '').replace(/\s+/g, ' ').trim();
      let found = -1;
      for (let i = hIdx; i < anchors.heads.length; i += 1) {
        if (anchors.heads[i].text === txt) { found = i; break; }
      }
      if (found < 0) {
        for (let i = hIdx; i < anchors.heads.length; i += 1) {
          const a = anchors.heads[i].text;
          const shortA = a.slice(0, 16), shortT = txt.slice(0, 16);
          if (shortA && shortT && (a.indexOf(shortT) === 0 || txt.indexOf(shortA) === 0)) { found = i; break; }
        }
      }
      if (found < 0 && hIdx < anchors.heads.length) found = hIdx;
      if (found >= 0) { h.setAttribute('data-src-line', String(anchors.heads[found].line)); hIdx = found + 1; }
    });
    const blocks = Array.from(body.children).filter((el) => el && el.nodeType === 1 && !/^H[1-6]$/.test(el.tagName));
    let bIdx = 0;
    blocks.forEach((el) => {
      if (el.hasAttribute('data-src-line')) return;
      if (bIdx < anchors.blocks.length) {
        el.setAttribute('data-src-line', String(anchors.blocks[bIdx].line));
        bIdx += 1;
      }
    });
  }
  function ideMdSourceEditor(gid, rel) {
    if (!rel || !state.ideModels || !state.ideModels[rel]) return null;
    const groups = (typeof ideGroupsInit === 'function') ? ideGroupsInit() : {};
    const model = state.ideModels[rel];
    const matches = Object.keys(groups).map((k) => groups[k]).filter((g) => {
      if (!g || !g.editor || typeof g.editor.getModel !== 'function') return false;
      try { return g.editor.getModel() === model; } catch (e) { return false; }
    });
    if (!matches.length) return null;
    const visible = matches.find((g) => g.id !== gid && !(g.md && g.mdActive) && g.view === 'editor');
    const pick = visible || matches.find((g) => g.id === gid) || matches[0];
    return (pick && pick.editor) || null;
  }
  /* data-src-line 块缓存：渲染后按 DOM 顺序记录一次，滚动同步用二分查找而不是每帧全量查询 / 测距 */
  function ideMdSyncBlockList(body) {
    if (!body) return [];
    if (body._mdSyncBlocks && body._mdSyncBlocks.every((x) => x.el && x.el.isConnected)) return body._mdSyncBlocks;
    const arr = [];
    body.querySelectorAll('[data-src-line]').forEach((el) => {
      const line = parseInt(el.getAttribute('data-src-line') || '', 10) || 0;
      if (line) arr.push({ el: el, line: line });
    });
    body._mdSyncBlocks = arr;
    return arr;
  }
  function ideMdPreviewElementForLine(body, line) {
    const arr = ideMdSyncBlockList(body);
    if (!arr.length) return null;
    let lo = 0, hi = arr.length - 1, best = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (arr[mid].line <= line) { best = mid; lo = mid + 1; }
      else hi = mid - 1;
    }
    return best >= 0 ? arr[best].el : arr[0].el;
  }
  function ideMdPreviewTopElement(body) {
    const arr = ideMdSyncBlockList(body);
    if (!arr.length) return null;
    const base = body.getBoundingClientRect().top + 24;
    let lo = 0, hi = arr.length - 1, best = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (arr[mid].el.getBoundingClientRect().top <= base) { best = mid; lo = mid + 1; }
      else hi = mid - 1;
    }
    return arr[best].el;
  }
  function ideMdDrawMarker(gid, line) {
    const g = ideGroup(gid);
    const box = mdBoxEl(gid);
    const body = mdPart(gid, 'body');
    if (!box || !body) return;
    let marker = box.querySelector('.ide-md-line-marker');
    if (!marker) {
      marker = document.createElement('div');
      marker.className = 'ide-md-line-marker';
      marker.setAttribute('aria-hidden', 'true');
      box.appendChild(marker);
    }
    const el = line ? ideMdPreviewElementForLine(body, line) : null;
    if (!el) { marker.classList.remove('on'); return; }
    const br = body.getBoundingClientRect(), er = el.getBoundingClientRect(), xr = box.getBoundingClientRect();
    const top = er.top - xr.top;
    if (top < 0 || top > body.clientHeight) { marker.classList.remove('on'); return; }
    marker.style.top = Math.round(top) + 'px';
    marker.style.height = Math.max(16, Math.min(er.height || 24, 56)) + 'px';
    marker.classList.add('on');
  }
  function ideMdCursorChanged(gid) {
    const sg = ideGroup(gid);
    const rel = sg && sg.open;
    if (!rel || !sg.editor || typeof sg.editor.getPosition !== 'function') return;
    const pos = sg.editor.getPosition();
    const line = pos && pos.lineNumber ? pos.lineNumber : 0;
    const groups = (typeof ideGroupsInit === 'function') ? ideGroupsInit() : {};
    Object.keys(groups).forEach((k) => {
      const pg = groups[k];
      if (pg && pg.md && pg.mdActive && pg.mdRel === rel) ideMdDrawMarker(k, line);
    });
  }
  const mdEditorSyncRaf = {};
  function ideMdSyncFromEditor(srcGid) {
    const key = String(srcGid || '');
    if (mdEditorSyncRaf[key]) return;
    const run = () => { mdEditorSyncRaf[key] = 0; ideMdSyncFromEditorNow(srcGid); };
    mdEditorSyncRaf[key] = (typeof requestAnimationFrame === 'function') ? requestAnimationFrame(run) : (setTimeout(run, 16), 1);
  }
  function ideMdSyncFromEditorNow(srcGid) {
    const sg = ideGroup(srcGid);
    const rel = sg && sg.open;
    if (!rel || !sg.editor || typeof sg.editor.getVisibleRanges !== 'function') return;
    let line = 0;
    try {
      const rs = sg.editor.getVisibleRanges();
      if (rs && rs.length && rs[0].startLineNumber) line = rs[0].startLineNumber;
    } catch (e) { /* 忽略 */ }
    if (!line) return;
    const cpos = (typeof sg.editor.getPosition === 'function') ? sg.editor.getPosition() : null;
    const cursorLine = cpos && cpos.lineNumber ? cpos.lineNumber : 0;
    const groups = (typeof ideGroupsInit === 'function') ? ideGroupsInit() : {};
    Object.keys(groups).forEach((k) => {
      const pg = groups[k];
      if (!pg || !pg.md || !pg.mdActive || pg.mdRel !== rel) return;
      if (pg.mdSyncLock && Date.now() < pg.mdSyncLock) return;
      const body = mdPart(k, 'body');
      const el = ideMdPreviewElementForLine(body, line);
      if (!el) return;
      const top = el.getBoundingClientRect().top - body.getBoundingClientRect().top + body.scrollTop;
      pg.mdSyncLock = Date.now() + 90;
      body.scrollTop = Math.max(0, top);
      // 预览滚动后块的位置变了：按光标行重画选中行标记，避免停在旧像素位置
      if (cursorLine) ideMdDrawMarker(k, cursorLine);
    });
  }
  const mdPreviewSyncRaf = {};
  function ideMdSyncFromPreview(gid) {
    const key = String(gid || '');
    if (mdPreviewSyncRaf[key]) return;
    const run = () => { mdPreviewSyncRaf[key] = 0; ideMdSyncFromPreviewNow(gid); };
    mdPreviewSyncRaf[key] = (typeof requestAnimationFrame === 'function') ? requestAnimationFrame(run) : (setTimeout(run, 16), 1);
  }
  function ideMdSyncFromPreviewNow(gid) {
    const g = ideGroup(gid);
    if (!g || !g.md || !g.mdActive || !g.mdRel) return;
    const body = mdPart(gid, 'body');
    const ed = ideMdSourceEditor(gid, g.mdRel);
    if (!body || !ed) return;
    if (g.mdSyncLock && Date.now() < g.mdSyncLock) return;
    const el = ideMdPreviewTopElement(body);
    const line = el ? (parseInt(el.getAttribute('data-src-line') || '', 10) || 0) : 0;
    if (!line) return;
    g.mdSyncLock = Date.now() + 90;
    try {
      const top = (typeof ed.getTopForLineNumber === 'function') ? ed.getTopForLineNumber(line) : -1;
      if (top >= 0 && typeof ed.setScrollTop === 'function') ed.setScrollTop(top);
      else if (top >= 0 && typeof ed.setScrollPosition === 'function') ed.setScrollPosition({ scrollTop: top });
      else if (typeof ed.revealLineNearTop === 'function') ed.revealLineNearTop(line);
    } catch (e) { /* 忽略 */ }
    const pos = (typeof ed.getPosition === 'function') ? ed.getPosition() : null;
    if (pos && pos.lineNumber) ideMdDrawMarker(gid, pos.lineNumber);
  }
  const mdBoundGroups = {};
  function ideMdBindGroup(gid) {
    const id = mdGid(gid);
    if (mdBoundGroups[id]) return;
    const body = mdPart(id, 'body');
    if (!body) return;
    mdBoundGroups[id] = true;
    body.addEventListener('click', (e) => {
      const a = e.target.closest('a[href^="#"]');
      if (!a) return;
      const hash = decodeURIComponent((a.getAttribute('href') || '').slice(1));
      const el = hash ? body.querySelector('[id="' + hash.replace(/"/g, '\\"') + '"]') : null;
      if (!el) return;
      e.preventDefault();
      el.scrollIntoView({ block: 'start', behavior: 'smooth' });
    });
    body.addEventListener('dblclick', (e) => {
      // 普通双击保留预览里的选词 / 复制；Alt（或 Ctrl/⌘）+ 双击才跳回源码对应行
      if (!(e.altKey || e.ctrlKey || e.metaKey)) return;
      const target = e.target && e.target.closest ? e.target.closest('[data-src-line]') : null;
      if (!target) return;
      const line = parseInt(target.getAttribute('data-src-line') || '', 10) || 0;
      const g = ideGroup(id);
      if (!line || !g) return;
      const rel = g.mdRel || g.open;
      ideMdReturnToSource(g.id);
      const ed = ideMdSourceEditor(g.id, rel);
      if (ed) {
        try {
          if (typeof ed.revealLineInCenter === 'function') ed.revealLineInCenter(line);
          if (typeof ed.setPosition === 'function') ed.setPosition({ lineNumber: line, column: 1 });
          if (typeof ed.focus === 'function') ed.focus();
        } catch (err) { /* 忽略 */ }
      }
    });
    body.addEventListener('scroll', () => {
      const g = ideGroup(id);
      if (!g || !g.md || !g.mdActive) return;
      ideMdSyncFromPreview(id);
    }, { passive: true });
  }
  /** 共享渲染入口（预览与导出共用，避免两套 Markdown 渲染路径）。 */
  function mdRenderBody(body, text, rel) {
    if (!body) throw new Error('预览容器不存在');
    ideMdDisposeCharts(body);
    let html = '';
    if (typeof safeRenderMarkdown === 'function') html = safeRenderMarkdown(text);
    else html = '<pre>' + escapeHtml(text) + '</pre>';
    html = String(html == null ? '' : html);
    body.innerHTML = html || '<div class="ide-empty">（空文档）</div>';
    body.title = 'Alt+双击块可跳到源码对应行';
    body._mdSyncBlocks = null;
    ideMdDecorate(body, rel);
    ideMdAnnotateLines(body, text);
    if (window.enhanceRichMedia) {
      try { window.enhanceRichMedia(body); } catch (e) { /* 单个富媒体失败不影响正文 */ }
    }
    return html;
  }
  async function mdRender(gid, opts) {
    const o = opts || {};
    const g = gid ? ideGroup(gid) : ideGroup();
    const id = mdGid(g && g.id);
    const body = mdPart(id, 'body');
    const box = mdBoxEl(id);
    const st = mdStateOf(id);
    const rel = o.rel || (g && g.mdRel) || (g && g.open) || state.ideOpen || '';
    const model = rel && state.ideModels[rel];
    mdSyncDirty(rel);
    if (!body || !box) return false;
    ideMdBindGroup(id);
    if (!rel || !ideMdEligible(rel)) {
      mdShowError(id, { title: '无法预览 Markdown', detail: '当前文件不是 Markdown 文档。', log: '' });
      return false;
    }
    if (!model) {
      mdShowError(id, { title: '无法读取 Markdown', detail: '文件内容尚未加载（可能被删除或仍在读取）。', log: '' });
      return false;
    }
    const text = model.getValue();
    const key = rel + '|' + model.getVersionId();
    if (!o.force && st.cacheKey === key && body.childElementCount) {
      st.status = 'ready';
      st.error = null;
      st.lastRel = rel;
      mdRenderStatus(id);
      if (o.show) mdRestoreScroll(g);
      mdSyncDirty(rel);
      return true;
    }
    const seq = ++st.seq;
    const heavy = !o.sync && text.length > LARGE_MD_CHARS;
    if (heavy || (o.showLoading && !o.sync)) {
      st.status = 'loading';
      st.error = null;
      st.detail = heavy ? ('大文档（' + Math.round(text.length / 1024) + ' KB），正在渲染…') : '';
      mdRenderStatus(id);
      if (!o.sync) {
        await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
        if (seq !== st.seq) return false;
        if (!ideMdEligible(rel) || !state.ideModels[rel]) return false;
        if (state.ideModels[rel].getValue() !== text) {
          return mdRender(id, Object.assign({}, o, { force: true }));
        }
      }
    }
    const prevScroll = body.scrollTop;
    try {
      mdRenderBody(body, text, rel);
    } catch (e) {
      const msg = (e && e.message) || String(e);
      mdShowError(id, { title: 'Markdown 渲染失败', detail: msg, log: (e && e.stack) || msg });
      return false;
    }
    st.cacheKey = key;
    st.status = 'ready';
    st.error = null;
    st.lastRel = rel;
    st.lastLog = '';
    mdRenderStatus(id);
    let restore = prevScroll;
    if (o.show && g && typeof g.mdScroll === 'number' && g.mdScroll > 0) restore = g.mdScroll;
    try { body.scrollTop = Math.max(0, Number(restore) || 0); } catch (e) { /* 忽略 */ }
    if (o.show && g) g.mdScroll = body.scrollTop;
    mdSyncDirty(rel);
    return true;
  }
  function ideMdRender(gid, opts) { return mdRender(gid, opts); }

  /* ---------------- Markdown 标签 / 分组生命周期 ---------------- */
  function ideMdShowContent(gid) {
    const g = ideGroup(gid);
    const wrap = ideGroupWrap(g.id);
    const box = mdBoxEl(g.id);
    if (!wrap || !box || !g.md || !g.mdRel) return;
    if (box.parentElement !== wrap) wrap.appendChild(box);
    wrap.classList.add('md-full');
    box.classList.remove('hidden');
    g.mdActive = true;
    g.mdEditMode = false;
    g.activeItem = g.open || g.mdRel || '';
    ideMdBindGroup(g.id);
    void mdRender(g.id, { show: true }).then(() => {
      const ed = ideMdSourceEditor(g.id, g.mdRel);
      const pos = ed && typeof ed.getPosition === 'function' ? ed.getPosition() : null;
      if (pos && pos.lineNumber) ideMdDrawMarker(g.id, pos.lineNumber);
    });
    renderIdeTabs();
    ideMdSyncBtn(g.open || state.ideOpen);
    mdSyncDirty(g.mdRel);
    if (g.id === state.ideActiveGroup) {
      if (typeof ideUpdateActiveButtons === 'function') ideUpdateActiveButtons(g.open);
      const body = mdPart(g.id, 'body');
      if (body) { try { body.focus({ preventScroll: true }); } catch (e) { /* 忽略 */ } }
    }
  }
  function ideMdHideContent(gid) {
    const g = ideGroup(gid);
    if (!g || !g.mdActive) return;
    const body = mdPart(g.id, 'body');
    if (body) g.mdScroll = body.scrollTop;
    g.mdActive = false;
    const wrap = ideGroupWrap(g.id);
    const box = mdBoxEl(g.id);
    if (wrap) wrap.classList.remove('md-full');
    if (box) box.classList.add('hidden');
    if (g.editor) { try { g.editor.layout(); } catch (e) { /* 忽略 */ } }
    renderIdeTabs();
    if (g.id === state.ideActiveGroup && typeof ideUpdateActiveButtons === 'function') ideUpdateActiveButtons(g.open);
    ideMdSyncBtn(g.open || state.ideOpen);
    mdSyncDirty(g.mdRel);
  }
  function ideMdDiscard(gid) {
    const g = ideGroup(gid);
    if (!g) return;
    const rel = g.mdRel;
    const body = mdPart(g.id, 'body');
    if (body && g.mdActive) g.mdScroll = body.scrollTop;
    g.md = false;
    g.mdActive = false;
    g.mdRel = '';
    g.mdScroll = 0; g.mdEditMode = false;
    const wrap = ideGroupWrap(g.id);
    const box = mdBoxEl(g.id);
    if (wrap) wrap.classList.remove('md-full');
    if (box) box.classList.add('hidden');
    const st = mdStateOf(g.id);
    st.status = 'idle';
    st.error = null;
    st.detail = '';
    st.cacheKey = '';
    st.lastRel = '';
    mdRenderStatus(g.id);
    if (rel && !ideAnyGroupOpen(rel) && !state.ideDirtyMap[rel]) {
      const model = state.ideModels[rel];
      if (model) {
        const groups = ideGroupsInit();
        Object.keys(groups).forEach((k) => {
          const ed = groups[k].editor;
          if (ed && ed.getModel() === model) { try { ed.setModel(null); } catch (e) { /* 忽略 */ } }
        });
      }
      ideDropTab(rel);
    }
  }
  /* MD 预览是文件 tab 的 viewMode：关闭预览 = 回到该文件的编辑视图，不关闭 item tab。 */
  async function ideMdCloseTab(gid) {
    const g = ideGroup(gid);
    if (!g || !g.md) return;
    const rel = g.mdRel;
    const wasActive = g.mdActive;
    ideMdDiscard(g.id);
    g.mdEditMode = true;
    renderIdeTabs();
    if (wasActive && g.id === state.ideActiveGroup) {
      if (rel && g.tabs.includes(rel)) {
        if (g.open !== rel) ideActivate(rel);
        else {
          ideShowView('editor');
          ideUpdateStatus();
          if (typeof ideUpdateActiveButtons === 'function') ideUpdateActiveButtons(rel);
        }
      } else if (!g.tabs.length) {
        ideClearEditor();
      }
    } else if (g.id === state.ideActiveGroup && typeof ideUpdateActiveButtons === 'function') {
      ideUpdateActiveButtons(g.open);
    }
    ideMdSyncBtn(g.open || state.ideOpen);
  }
  async function ideMdOpenTab(gid, relIn) {
    const g = ideGroup(gid);
    if (!g) return;
    const rel = relIn || g.open;
    if (!rel || !ideMdEligible(rel)) {
      if (g.id === state.ideActiveGroup) safeToast('只有 Markdown 文件支持预览');
      return;
    }
    if (state.ideActiveGroup !== g.id) ideSetActiveGroup(g.id);
    if (!g.tabs.includes(rel)) await openIdeFile(rel, { group: g.id, pin: true });
    else if (g.open !== rel) ideActivate(rel);
    if (g.mdRel !== rel) {
      g.mdScroll = 0;
      mdStateOf(g.id).cacheKey = '';
    }
    g.md = true;
    g.mdRel = rel;
    ideMdShowContent(g.id);
    ideMdSyncBtn(rel);
  }
  function ideMdToggleForGroup(gid, force) {
    const g = ideGroup(gid);
    if (!g) return;
    const rel = g.mdRel || g.open;
    if (!ideMdEligible(rel)) {
      if (g.id === state.ideActiveGroup) safeToast('只有 Markdown 文件支持预览');
      return;
    }
    const show = (typeof force === 'boolean') ? force : !(g.md && g.mdActive);
    if (!show) {
      if (g.md && g.mdActive) void ideMdCloseTab(g.id);
      return;
    }
    if (g.md && g.mdActive) return;
    if (g.md && g.mdRel === rel) { ideMdShowContent(g.id); return; }
    return ideMdOpenTab(g.id, rel);
  }
  function ideMdToggle(force) {
    return ideMdToggleForGroup(state.ideActiveGroup, force);
  }
  async function ideMdOpenToSide(opts) {
    const o = opts || {};
    const g = ideGroup();
    const rel = g.mdRel || g.open;
    if (!rel || !ideMdEligible(rel)) { safeToast('只有 Markdown 文件支持预览'); return; }
    const origin = state.ideActiveGroup || 'left';
    const ids = (typeof ideLayoutLeafIds === 'function') ? ideLayoutLeafIds() : [];
    // Ctrl+K V 等连续快捷键：当前组已是该文件的预览时切回源码组，避免把另一侧的源码组覆盖成预览
    if (o.preferSource && g.md && g.mdActive) {
      const src = ids.map((k) => ideGroup(k)).find((x) => x && x.id !== g.id
        && !(x.md && x.mdActive) && x.editor && x.editor.getModel && state.ideModels[rel]
        && x.editor.getModel() === state.ideModels[rel]);
      if (src) {
        ideSetActiveGroup(src.id);
        try { if (src.editor && typeof src.editor.focus === 'function') src.editor.focus(); } catch (e) { /* 忽略 */ }
      }
      return;
    }
    const hadEditorFocus = !!(o.keepFocus && typeof ideEditorFocused === 'function' && ideEditorFocused());
    let target = '';
    if (ids.length > 1) {
      const i = ids.indexOf(origin);
      target = ids[i + 1] || ids[i - 1] || '';
    } else if (typeof ideLayoutSplit === 'function') {
      target = await ideLayoutSplit(origin, 'right', { force: true });
    }
    if (!target) return;
    ideSetActiveGroup(target);
    await ideMdOpenTab(target, rel);
    // 从编辑器里触发（Ctrl+K V）：活动组与焦点留在原编辑器，不打断继续输入
    if (hadEditorFocus) {
      ideSetActiveGroup(origin);
      const og = ideGroup(origin);
      try { if (og && og.editor && typeof og.editor.focus === 'function') og.editor.focus(); } catch (e) { /* 忽略 */ }
    }
  }
  function ideMdReturnToSource(gid) {
    const g = ideGroup(gid || state.ideActiveGroup);
    if (!g) return;
    if (state.ideActiveGroup !== g.id) ideSetActiveGroup(g.id);
    g.mdEditMode = true;
    if (g.md && g.mdActive) ideMdHideContent(g.id);
    else if (g.open) ideActivate(g.open);
    renderIdeTabs();
  }
  /* 标题栏图标按钮：源码态点击 = 在侧边打开预览（Alt+点击 = 当前分组预览）；预览态点击 = 打开源文件 */
  function ideMdTitleAction(gid, opts) {
    const g = ideGroup(gid || state.ideActiveGroup);
    if (!g) return;
    const rel = g.open || (g.md ? g.mdRel : '');
    if (!rel || !ideMdEligible(rel)) return;
    if (state.ideActiveGroup !== g.id) ideSetActiveGroup(g.id);
    if (g.md && g.mdActive) { ideMdReturnToSource(g.id); return; }
    if (opts && opts.alt) { void ideMdOpenTab(g.id, rel); return; }
    void ideMdOpenToSide();
  }
  function ideMdSchedule(relIn) {
    const groups = typeof ideGroupsInit === 'function' ? ideGroupsInit() : { left: ideGroup('left') };
    Object.keys(groups).forEach((gid) => {
      const g = groups[gid];
      if (!g || !g.md || !g.mdActive || !g.mdRel) return;
      if (relIn && g.mdRel !== relIn) return;
      const box = mdBoxEl(g.id);
      if (!box || box.classList.contains('hidden')) return;
      if (box.parentElement !== ideGroupWrap(g.id)) return;
      if (!ideMdEligible(g.mdRel)) return;
      const rel = g.mdRel;
      mdSyncDirty(rel);
      const st = mdStateOf(g.id);
      clearTimeout(st.timer);
      const model = state.ideModels[rel];
      const large = !!(model && model.getValue().length > LARGE_MD_CHARS);
      st.timer = setTimeout(() => {
        st.timer = 0;
        if (!g.md || !g.mdActive || g.mdRel !== rel) return;
        void mdRender(g.id, { show: true });
      }, large ? 420 : 180);
    });
  }
  async function mdRetry() {
    const gid = state.ideActiveGroup;
    const st = mdStateOf(gid);
    st.error = null;
    st.status = 'idle';
    mdRenderStatus(gid);
    await mdRender(gid, { force: true, show: true });
  }
  function mdOpenDefault() {
    const g = ideGroup();
    const rel = (g && (g.mdRel || g.open)) || state.ideOpen || '';
    if (rel) void openDefaultPath(rel);
    else safeToast('当前没有可打开的文件', 'error');
  }

  /* ---------------- Markdown / 单文件 HTML 导出 ---------------- */
  const IDE_MD_PRINT_CSS = `
@page { margin: 16mm 14mm; }
* { box-sizing: border-box; }
body { margin: 0; padding: 0; background: #fff; color: #1f2328;
  font: 15px/1.72 "MiSans","Microsoft YaHei",-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif; }
.markdown-body { max-width: 860px; margin: 0 auto; padding: 8px 4px 40px; }
.markdown-body h1, .markdown-body h2, .markdown-body h3,
.markdown-body h4, .markdown-body h5, .markdown-body h6 {
  margin: 26px 0 12px; line-height: 1.3; font-weight: 700; page-break-after: avoid;
}
.markdown-body > :first-child { margin-top: 0; }
.markdown-body h1 { font-size: 26px; padding-bottom: 8px; border-bottom: 1px solid #d8dee4; }
.markdown-body h2 { font-size: 21px; padding-bottom: 6px; border-bottom: 1px solid #eaeef2; }
.markdown-body h3 { font-size: 18px; }
.markdown-body h4, .markdown-body h5, .markdown-body h6 { font-size: 16px; }
.markdown-body p { margin: 10px 0; }
.markdown-body ul, .markdown-body ol { margin: 10px 0 14px; padding-left: 1.7em; }
.markdown-body li { margin: 4px 0; }
.markdown-body li.task { list-style: none; margin-left: -1.25em; }
.markdown-body a { color: #0969da; text-decoration: none; }
.markdown-body strong { font-weight: 700; }
.markdown-body hr { border: 0; border-top: 1px solid #d8dee4; margin: 24px 0; }
.markdown-body blockquote { margin: 14px 0; padding: 8px 14px; border-left: 3px solid #d0d7de;
  background: #f6f8fa; color: #57606a; }
.markdown-body blockquote p { margin: 4px 0; }
.markdown-body code.inline { font-family: Consolas,Menlo,monospace; font-size: 13px;
  background: #f3f4f6; padding: 1.5px 6px; border-radius: 4px; border: 1px solid #e5e7eb; }
.markdown-body table { width: 100%; border-collapse: collapse; margin: 14px 0; font-size: 14px; }
.markdown-body th, .markdown-body td { border: 1px solid #d0d7de; padding: 7px 11px; text-align: left; vertical-align: top; }
.markdown-body th { background: #f6f8fa; font-weight: 700; }
.markdown-body tbody tr:nth-child(even) td { background: #fafbfc; }
.markdown-body img { max-width: 100%; height: auto; }
.markdown-body .table-wrap { overflow: visible; }
.markdown-body details { margin: 12px 0; padding: 8px 12px; border: 1px solid #d8dee4; border-radius: 6px; background: #f6f8fa; }
.markdown-body summary { cursor: pointer; font-weight: 700; }
.markdown-body details[open] > summary { margin-bottom: 8px; }
.markdown-body kbd { font-family: Consolas,Menlo,monospace; font-size: 12px; padding: 1px 5px;
  border: 1px solid #d0d7de; border-bottom-width: 2px; border-radius: 4px; background: #f6f8fa; }
.markdown-body mark { background: #fff8c5; color: inherit; padding: 0 2px; border-radius: 2px; }
.markdown-body del { color: #57606a; }
.markdown-body sub, .markdown-body sup { font-size: .75em; line-height: 0; position: relative; vertical-align: baseline; }
.markdown-body sup { top: -.5em; }
.markdown-body sub { bottom: -.25em; }
.markdown-body dl { margin: 12px 0; }
.markdown-body dt { font-weight: 700; margin-top: 8px; }
.markdown-body dd { margin: 4px 0 0 1.5em; color: #57606a; }
.markdown-body p > img { vertical-align: middle; }
.markdown-body .code-block { margin: 14px 0; border: 1px solid #d8dee4; border-radius: 6px;
  overflow: hidden; background: #f6f8fa; }
.markdown-body .code-head { padding: 6px 12px; background: #eef1f4; border-bottom: 1px solid #d8dee4;
  font: 12px Consolas,Menlo,monospace; color: #57606a; }
.markdown-body .code-block pre { margin: 0; padding: 12px 14px; overflow: visible;
  white-space: pre-wrap; word-break: break-word; }
.markdown-body .code-block code { font-family: Consolas,Menlo,monospace; font-size: 13px;
  line-height: 1.55; background: none; padding: 0; }
.markdown-body .rich-media { margin: 14px 0; }
.markdown-body .rich-media-body { display: block; padding: 8px; min-height: 0; }
.markdown-body .rich-media-body svg, .markdown-body .rich-media-body img { max-width: 100%; height: auto; }
.markdown-body .rich-media-fallback { margin: 0; padding: 10px 12px; white-space: pre-wrap;
  word-break: break-word; font-size: 12px; background: #f6f8fa; }
.markdown-body .katex-display { overflow: visible; }
.markdown-body pre, .markdown-body table, .markdown-body img,
.markdown-body blockquote, .markdown-body .rich-media { page-break-inside: avoid; }
.hljs-comment, .hljs-quote { color: #6e7781; font-style: italic; }
.hljs-keyword, .hljs-selector-tag, .hljs-subst { color: #cf222e; }
.hljs-string, .hljs-doctag { color: #0a3069; }
.hljs-number, .hljs-literal, .hljs-variable, .hljs-template-variable,
.hljs-tag .hljs-attr { color: #0550ae; }
.hljs-title, .hljs-section, .hljs-selector-id { color: #8250df; font-weight: 600; }
.hljs-type, .hljs-class .hljs-title { color: #8250df; }
.hljs-built_in, .hljs-builtin-name, .hljs-symbol, .hljs-bullet, .hljs-attr { color: #953800; }
.hljs-meta { color: #6e7781; }
.hljs-addition { color: #116329; background: #dafbe1; }
.hljs-deletion { color: #82071e; background: #ffebe9; }
`;
  function mdBlobToDataUrl(blob) {
    return new Promise((res) => {
      const fr = new FileReader();
      fr.onload = () => res(String(fr.result || ''));
      fr.onerror = () => res('');
      fr.readAsDataURL(blob);
    });
  }
  async function mdFetchImageData(sid, path) {
    try {
      const res = await fetch('/api/sandbox/raw', {
        method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ session_id: sid, path: path }),
      });
      if (!res.ok) return '';
      return await mdBlobToDataUrl(await res.blob());
    } catch (e) { return ''; }
  }
  async function mdWaitMermaid(ms) {
    if (window.mermaid) return true;
    if (typeof window.loadLazyLib === 'function') window.loadLazyLib('mermaid');
    const end = Date.now() + (ms || 2500);
    while (Date.now() < end) {
      await new Promise((r) => setTimeout(r, 100));
      if (window.mermaid) return true;
    }
    return false;
  }
  async function mdExportInner() {
    const body = mdPart(mdGid(), 'body');
    if (!body) return '';
    const clone = body.cloneNode(true);
    clone.querySelectorAll('[data-src-line]').forEach((el) => el.removeAttribute('data-src-line'));
    const sid = state.sessions.current || '';
    if (window.hljs) {
      clone.querySelectorAll('code.hljs[data-hl="pending"]').forEach((el) => {
        const code = el.textContent || '';
        const lang = el.getAttribute('data-lang') || '';
        try {
          el.innerHTML = (lang && window.hljs.getLanguage(lang))
            ? window.hljs.highlight(code, { language: lang }).value
            : window.hljs.highlightAuto(code).value;
          el.dataset.hl = 'done';
        } catch (e) { /* 保持纯文本 */ }
      });
    }
    const mmds = Array.from(clone.querySelectorAll('.rich-media[data-rich="mermaid"]:not([data-rich-done])'));
    if (mmds.length && await mdWaitMermaid(2500)) {
      try { window.mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: 'base' }); }
      catch (e) { /* 重复 initialize 不影响渲染 */ }
      for (const box of mmds) {
        const srcEl = box.querySelector('.rich-media-src');
        const code = (srcEl ? srcEl.textContent : '').trim();
        const target = box.querySelector('.rich-media-body');
        if (!code || !target) continue;
        try {
          const out = await window.mermaid.render('gm-md-exp-' + Math.random().toString(36).slice(2), code);
          if (out && out.svg) target.innerHTML = out.svg;
        } catch (e) { /* 交给下面源码兜底 */ }
      }
    }
    clone.querySelectorAll('.rich-media[data-rich]:not([data-rich-done])').forEach((box) => {
      const target = box.querySelector('.rich-media-body');
      const srcEl = box.querySelector('.rich-media-src');
      const code = (srcEl ? srcEl.textContent : '').trim();
      if (target) target.innerHTML = '<pre class="rich-media-fallback">' + escapeHtml(code) + '</pre>';
    });
    const pendingImgs = Array.from(clone.querySelectorAll('.md-img-sandbox[data-src]'));
    await Promise.all(pendingImgs.map(async (el) => {
      const data = sid ? await mdFetchImageData(sid, el.getAttribute('data-src') || '') : '';
      if (!data) return;
      const img = document.createElement('img');
      img.className = 'md-img';
      img.alt = el.getAttribute('data-alt') || '';
      img.src = data;
      el.replaceWith(img);
    }));
    const blobImgs = Array.from(clone.querySelectorAll('img[src^="blob:"]'));
    await Promise.all(blobImgs.map(async (img) => {
      try {
        const blob = await (await fetch(img.getAttribute('src'))).blob();
        const data = await mdBlobToDataUrl(blob);
        if (data) img.setAttribute('src', data);
      } catch (e) { /* 忽略 */ }
    }));
    clone.querySelectorAll('canvas').forEach((cv) => {
      try {
        const img = document.createElement('img');
        img.src = cv.toDataURL('image/png');
        img.alt = 'chart';
        img.style.maxWidth = '100%';
        cv.replaceWith(img);
      } catch (e) { /* 忽略 */ }
    });
    clone.querySelectorAll('.code-tools, .rich-media-head, .rich-media-src, [data-copy], [data-fold], [data-rich-source], [data-rich-download]')
      .forEach((el) => el.remove());
    return clone.innerHTML;
  }
  const mdCssCache = new Map();
  async function mdInlineCss(paths) {
    const list = await Promise.all((paths || []).map(async (p) => {
      if (mdCssCache.has(p)) return mdCssCache.get(p);
      try {
        const url = typeof window.__gmAssetUrl === 'function' ? window.__gmAssetUrl(p) : p;
        const r = await fetch(url);
        if (!r.ok) return '';
        let css = await r.text();
        const dir = p.replace(/[^/]*$/, '');
        css = css.replace(/url\(\s*(['"]?)([^)'"]+)\1\s*\)/g, (m, q, u) => {
          if (/^(data:|https?:|\/|#)/i.test(u)) return m;
          return 'url(' + q + location.origin + dir + u + q + ')';
        });
        mdCssCache.set(p, css);
        return css;
      } catch (e) { return ''; /* 单个样式失败不影响导出 */ }
    }));
    return list.join('\n');
  }
  /** 导出前确保预览 DOM 与当前模型内容一致（预览、导出复用同一渲染函数）。 */
  function mdEnsureExportBody(rel) {
    const gid = mdGid();
    const body = mdPart(gid, 'body');
    const st = mdStateOf(gid);
    const model = rel && state.ideModels[rel];
    if (!body || !model) throw new Error('预览内容尚未准备好（请先打开 Markdown 文件）');
    const text = model.getValue();
    const key = rel + '|' + model.getVersionId();
    if (st.cacheKey !== key || !body.childElementCount) {
      mdRenderBody(body, text, rel);
      st.cacheKey = key;
      st.lastRel = rel;
    }
    return body;
  }
  async function mdExportDoc(relIn) {
    const rel = String(relIn || state.ideOpen || '');
    mdEnsureExportBody(rel);
    const inner = await mdExportInner();
    const title = (basename(rel) || 'Markdown').replace(/\.(md|markdown)$/i, '');
    const css = await mdInlineCss(['/static/vendor/katex/katex.min.css', '/static/vendor/highlight/github.min.css']);
    return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">'
      + '<title>' + escapeHtml(title) + '</title>'
      + '<style>' + css + '\n' + IDE_MD_PRINT_CSS + '</style>'
      + '</head><body><article class="markdown-body">' + inner + '</article></body></html>';
  }
  async function sandboxFileExists(rel) {
    const s = String(rel || '');
    if (!s) return false;
    try {
      const r = await api('/api/sandbox/exists', { session_id: state.sessions.current, path: s });
      if (r && r.ok) return !!r.exists;
    } catch (e) { /* 旧服务没有该接口时回退目录树 */ }
    const dir = s.includes('/') ? s.slice(0, s.lastIndexOf('/')) : '';
    const name = basename(s);
    try {
      const r = await api('/api/sandbox/tree', { session_id: state.sessions.current, path: dir });
      const kids = (r && r.ok && r.tree && r.tree.children) || [];
      return kids.some((c) => c && c.name === name);
    } catch (e) {
      return false;
    }
  }
  function taskHost() { return $id('ide-pv-task'); }
  function renderExportTask() {
    const host = taskHost();
    if (!host) return;
    const t = S.exportTask.current;
    host.classList.toggle('hidden', !t);
    if (!t) { host.textContent = ''; return; }
    host.className = 'pv-task pv-task-' + t.state;
    host.setAttribute('aria-live', 'polite');
    host.textContent = '';
    const head = document.createElement('div');
    head.className = 'pv-task-head';
    const title = document.createElement('span');
    title.className = 'pv-task-title';
    title.textContent = (t.kind === 'pdf' ? '导出 PDF' : '导出 HTML');
    head.appendChild(title);
    if (t.state !== 'running') {
      const close = document.createElement('button');
      close.type = 'button';
      close.className = 'pv-task-close';
      close.textContent = '✕';
      close.title = '关闭导出提示';
      close.setAttribute('aria-label', '关闭导出提示');
      close.dataset.pvAction = 'task-close';
      head.appendChild(close);
    }
    host.appendChild(head);
    const msg = document.createElement('div');
    msg.className = 'pv-task-msg';
    if (t.state === 'running') {
      const sec = ((Date.now() - t.startedAt) / 1000).toFixed(1);
      msg.textContent = '正在导出 ' + basename(t.outRel) + '…' + (t.includesDirty ? '（含未保存改动）' : '') + ' · ' + sec + 's';
      host.appendChild(msg);
      const bar = document.createElement('div');
      bar.className = 'pv-progress';
      bar.innerHTML = '<i></i>';
      host.appendChild(bar);
    } else if (t.state === 'ok') {
      const r = t.result || {};
      const kb = Math.max(1, Math.round(Number(r.size || 0) / 1024));
      msg.textContent = '已导出到 ' + (r.path || t.outRel) + '（' + kb + ' KB）';
      host.appendChild(msg);
      const row = document.createElement('div');
      row.className = 'pv-task-actions';
      row.appendChild(pvActionBtn('打开', 'export-open', { primary: true }));
      row.appendChild(pvActionBtn('在文件夹显示', 'export-reveal'));
      host.appendChild(row);
    } else {
      msg.textContent = '导出失败：' + (t.error || '未知错误');
      host.appendChild(msg);
      if (t.log) {
        const pre = document.createElement('pre');
        pre.className = 'pv-log hidden';
        pre.textContent = t.log;
        host.appendChild(pre);
      }
      const row = document.createElement('div');
      row.className = 'pv-task-actions';
      row.appendChild(pvActionBtn('重试', 'export-retry', { primary: true }));
      if (t.log) row.appendChild(pvActionBtn('查看日志', 'export-logs'));
      host.appendChild(row);
    }
  }
  function finishExportTimer() {
    if (S.exportTask.timer) {
      clearInterval(S.exportTask.timer);
      S.exportTask.timer = 0;
    }
  }
  function resetExportTask() {
    finishExportTimer();
    S.exportTask.seq += 1;
    S.exportTask.current = null;
    if (window.GMIDE && GMIDE.tasks) GMIDE.tasks.remove('export');
    renderExportTask();
  }
  async function startExportTask(kind, rel, outRel, model) {
    const seq = ++S.exportTask.seq;
    const task = {
      kind, rel, outRel, state: 'running',
      startedAt: Date.now(), error: '', log: '', result: null,
      includesDirty: !!(state.ideDirtyMap && state.ideDirtyMap[rel]),
    };
    S.exportTask.current = task;
    finishExportTimer();
    const cancelExport = () => {
      if (seq !== S.exportTask.seq || task.state !== 'running') return;
      S.exportTask.seq += 1;
      finishExportTimer();
      task.state = 'error';
      task.error = '已取消';
      task.log = '操作：导出 ' + kind.toUpperCase() + ' · ' + rel + '\n已由用户取消';
      renderExportTask();
      flash('已取消导出');
      if (window.GMIDE && GMIDE.tasks) {
        GMIDE.tasks.finish('export', {
          state: 'error', error: '已取消', detail: '已取消', retry: () => { retryExport(); },
        });
      }
    };
    if (window.GMIDE && GMIDE.tasks) {
      GMIDE.tasks.start({
        id: 'export', kind: 'export', label: kind === 'pdf' ? '导出 PDF' : '导出 HTML',
        detail: basename(outRel),
        focus: () => {
          const host = taskHost();
          if (host) {
            const b = host.querySelector('button');
            if (b) { try { b.focus(); } catch (e) { /* 忽略 */ } }
          }
        },
        cancel: cancelExport,
        retry: () => { retryExport(); },
      });
    }
    renderExportTask();
    flash(kind === 'pdf' ? '生成 PDF…' : '导出 HTML…');
    S.exportTask.timer = setInterval(() => {
      if (S.exportTask.current !== task || task.state !== 'running') return;
      const msg = taskHost() && taskHost().querySelector('.pv-task-msg');
      if (msg) {
        const sec = ((Date.now() - task.startedAt) / 1000).toFixed(1);
        msg.textContent = '正在导出 ' + basename(task.outRel) + '…' + (task.includesDirty ? '（含未保存改动）' : '') + ' · ' + sec + 's';
      }
    }, 250);
    await new Promise((r) => setTimeout(r, 0));
    try {
      const doc = await mdExportDoc(rel);
      if (seq !== S.exportTask.seq) return;
      let result = null;
      if (kind === 'html') {
        const r = await api('/api/sandbox/save', { session_id: state.sessions.current, path: outRel, content: doc });
        if (!r || !r.ok) throw new Error((r && r.error) || '导出 HTML 失败');
        result = { path: r.path || outRel, size: doc.length };
      } else {
        const r = await api('/api/ide/export_pdf', { session_id: state.sessions.current, name: rel, html: doc });
        if (!r || !r.ok) throw new Error((r && r.error) || '导出 PDF 失败');
        result = { path: r.path || outRel, size: Number(r.size) || 0 };
      }
      if (seq !== S.exportTask.seq) return;
      task.state = 'ok';
      task.result = result;
      finishExportTimer();
      renderExportTask();
      if (window.GMIDE && GMIDE.tasks) {
        GMIDE.tasks.finish('export', { state: 'ok', detail: result.path || outRel });
      }
      flash('已导出 ' + result.path);
      try { if (typeof loadIdeTree === 'function') loadIdeTree(); } catch (e) { /* 忽略 */ }
    } catch (e) {
      if (seq !== S.exportTask.seq) return;
      const msg = (e && e.message) || String(e);
      task.state = 'error';
      task.error = msg;
      task.log = '操作：导出 ' + kind.toUpperCase() + ' · ' + rel + '\n错误：' + msg
        + ((e && e.stack) ? '\n' + e.stack : '');
      finishExportTimer();
      renderExportTask();
      if (window.GMIDE && GMIDE.tasks) {
        GMIDE.tasks.finish('export', {
          state: 'error', error: msg, detail: '失败', retry: () => { retryExport(); },
        });
      }
      flash('导出失败');
    }
  }
  async function runMdExport(kind) {
    const rel = state.ideOpen;
    const model = rel && state.ideModels[rel];
    if (!rel || !model || !ideMdEligible(rel)) {
      safeToast('先打开一个 Markdown 文件');
      return false;
    }
    if (!model.getValue().trim()) {
      safeToast('文件是空的');
      return false;
    }
    const outRel = rel.replace(/\.(md|markdown)$/i, kind === 'pdf' ? '.pdf' : '.html');
    const exists = await sandboxFileExists(outRel);
    if (exists && typeof ideChoose === 'function') {
      ideChoose('覆盖导出文件', '「' + outRel + '」已存在，继续导出会覆盖它。', [
        { label: '覆盖导出', cls: 'danger', run: () => { void startExportTask(kind, rel, outRel, model); } },
        { label: '取消', run: null },
      ]);
      return true;
    }
    await startExportTask(kind, rel, outRel, model);
    return true;
  }
  function ideMdExportPdf() { return runMdExport('pdf'); }
  function ideMdExportHtml() { return runMdExport('html'); }
  /** E：单条命令完成「打开预览 → 导出 HTML」，预览与导出共用同一渲染缓存。 */
  async function ideMdPreviewExportHtml() {
    const rel = state.ideOpen;
    if (!rel || !ideMdEligible(rel) || !state.ideModels[rel]) { safeToast('先打开一个 Markdown 文件'); return false; }
    const g = ideGroup();
    if (!g.md || !g.mdActive) await ideMdToggle(true);
    await mdRender(state.ideActiveGroup, { show: true });
    return runMdExport('html');
  }
  function retryExport() {
    const t = S.exportTask.current;
    if (!t || t.state !== 'error') return;
    const kind = t.kind;
    const rel = t.rel || state.ideOpen;
    const model = rel && state.ideModels[rel];
    if (!model) { safeToast('原文件已关闭，请重新打开后再导出', 'error'); return; }
    void startExportTask(kind, rel, t.outRel, model);
  }
  async function openExportOutput() {
    const t = S.exportTask.current;
    const outRel = t && t.result && t.result.path ? t.result.path : (t && t.outRel);
    if (!outRel) return;
    try {
      await openIdeFile(outRel);
      if (t.kind === 'html' && (S.boundApi || browserApi())) {
        try { await idePreviewPreviewHtml(); } catch (e) { /* 忽略 */ }
      }
    } catch (e) {
      safeToast('打开导出文件失败：' + ((e && e.message) || e), 'error');
    }
  }
  async function revealExportOutput() {
    const t = S.exportTask.current;
    const outRel = t && t.result && t.result.path ? t.result.path : (t && t.outRel);
    if (!outRel) return;
    try {
      const r = await api('/api/sandbox/reveal', { session_id: state.sessions.current, path: outRel });
      if (!r || !r.ok) throw new Error((r && r.error) || '定位失败');
    } catch (e) {
      safeToast('在文件夹显示失败：' + ((e && e.message) || e), 'error');
    }
  }

  /* ---------------- 动作委托 / UI 绑定 ---------------- */
  function handlePvAction(action, btn) {
    switch (String(action || '')) {
      case 'browser-retry': idePreviewRetry(); break;
      case 'browser-open-default': idePreviewOpenDefault(); break;
      case 'browser-view-logs': idePreviewViewLogs(); break;
      case 'md-retry': void mdRetry(); break;
      case 'md-open-default': mdOpenDefault(); break;
      case 'md-view-logs': togglePvLog(btn); break;
      case 'export-retry': retryExport(); break;
      case 'export-open': void openExportOutput(); break;
      case 'export-reveal': void revealExportOutput(); break;
      case 'export-logs': togglePvLog(btn); break;
      case 'task-close': {
        if (S.exportTask.current && S.exportTask.current.state !== 'running') {
          S.exportTask.last = S.exportTask.current;
          S.exportTask.current = null;
          if (window.GMIDE && GMIDE.tasks) GMIDE.tasks.remove('export');
          renderExportTask();
        }
        break;
      }
      default: break;
    }
  }
  function closePops() {
    document.querySelectorAll('.ide-pop').forEach((m) => { if (!m.classList.contains('hidden')) m.classList.add('hidden'); });
    document.querySelectorAll('[data-pop]').forEach((b) => b.setAttribute('aria-expanded', 'false'));
  }
  function bindUi() {
    if (S.bound) return;
    S.bound = true;
    const on = (id, evt, fn) => {
      const el = $id(id);
      if (el && el.dataset.pvBound !== '1') {
        el.dataset.pvBound = '1';
        el.addEventListener(evt, fn);
      }
    };
    on('ide-preview-btn', 'click', () => { void idePreviewPreviewHtml(); });
    on('ide-preview-open', 'click', () => { void idePreviewOpen(); });
    on('ide-preview-reload', 'click', () => idePreviewReload());
    on('ide-preview-back', 'click', () => { const api = S.boundApi || browserApi(); if (api && api.nav) api.nav('back'); });
    on('ide-preview-forward', 'click', () => { const api = S.boundApi || browserApi(); if (api && api.nav) api.nav('forward'); });
    on('ide-preview-newtab', 'click', () => {
      const api = S.boundApi || browserApi();
      if (api && api.newTab) api.newTab('about:blank');
      closePops();
      const inp = $id('ide-preview-url');
      if (inp) { inp.focus(); try { inp.select(); } catch (e) { /* 忽略 */ } }
    });
    on('ide-preview-side', 'click', () => { void idePreviewOpenToSide(); });
    on('ide-preview-vp', 'change', (e) => {
      const api = S.boundApi || browserApi();
      if (!api || !api.viewport) return;
      const v = e.target.value;
      if (v === 'fit') { api.viewport({ reset: true }); return; }
      const parts = v.split('x').map((n) => parseInt(n, 10));
      api.viewport({ width: parts[0], height: parts[1], mobile: parts[0] < 600, dpr: 1 });
    });
    on('ide-preview-close', 'click', () => {
      const t = browserActiveTab();
      if (t && typeof ideCloseBrowserItem === 'function') { ideCloseBrowserItem('browser:' + String(t.id)); return; }
      idePreviewToggle(false);
    });
    on('ide-preview-pick', 'click', () => idePreviewTogglePick());
    on('ide-preview-console-btn', 'click', () => idePreviewConsoleToggle());
    on('ide-preview-console-clear', 'click', () => idePreviewClearLogs());
    on('ide-preview-console-send', 'click', () => idePreviewSendLogs());
    on('ide-preview-console-close', 'click', () => idePreviewConsoleToggle(false));
    on('ide-preview-url', 'keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); void idePreviewOpen(); }
    });
    on('ide-md-btn', 'click', (e) => { ideMdTitleAction('left', { alt: !!(e && e.altKey) }); });
    on('ide-md-pdf', 'click', () => { closePops(); void ideMdExportPdf(); });
    on('ide-md-html', 'click', () => { closePops(); void ideMdExportHtml(); });
    mdSyncDirty();
    idePreviewSyncBtn();
    idePreviewSyncControls();
    browserBindBridge();
    idePreviewBindResize();
    S.listeners.click = (e) => {
      const pop = e.target && e.target.closest ? e.target.closest('[data-pop]') : null;
      if (pop) {
        e.preventDefault();
        const menu = $id(pop.dataset.pop);
        if (menu) {
          const show = menu.classList.contains('hidden');
          closePops();
          menu.classList.toggle('hidden', !show);
          pop.setAttribute('aria-expanded', show ? 'true' : 'false');
        }
        return;
      }
      const btn = e.target && e.target.closest ? e.target.closest('[data-pv-action]') : null;
      if (btn) { e.preventDefault(); handlePvAction(btn.dataset.pvAction, btn); return; }
      if (!e.target || !e.target.closest || !e.target.closest('.ide-pop')) closePops();
    };
    document.addEventListener('click', S.listeners.click);
    S.listeners.keydown = (e) => {
      if (e.key === 'Escape') {
        const popTrig = document.querySelector('[data-pop][aria-expanded="true"]');
        closePops();
        if (popTrig) { try { popTrig.focus({ preventScroll: true }); } catch (err) { /* 忽略 */ } }
        if (S.browser.pick) {
          S.browser.pick = false;
          S.browser.state.picking = false;
          idePreviewSyncControls();
          const api = S.boundApi || browserApi();
          if (api && api.pick) { try { api.pick(false); } catch (err) { /* 忽略 */ } }
        }
      }
    };
    window.addEventListener('keydown', S.listeners.keydown);
    S.listeners.resize = () => { try { ideBrowserSyncBounds(); } catch (e) { /* 忽略 */ } };
    window.addEventListener('resize', S.listeners.resize);
    if (browserApi()) {
      browserBindBridge();
      Promise.resolve(browserApi().state()).then(browserApplyState).catch(() => {});
    }
  }

  function idePreviewAnyOpen() {
    const g = ideGroup();
    return !!(browserVisibleInDom() || (g && g.view === 'preview') || (g && g.md && g.mdActive));
  }
  function idePreviewCanReload() {
    const g = ideGroup();
    return !!(browserActiveTab() || (g && g.md && g.mdActive) || (g && g.md && g.mdRel));
  }
  function idePreviewHostCloseActive() {
    const g = ideGroup();
    if (browserVisibleInDom() || (g && g.view === 'preview')) { browserHide(); return; }
    if (g && g.md && g.mdActive) { void ideMdToggle(false); return; }
    browserHide();
  }
  function idePreviewHostReloadActive() {
    const g = ideGroup();
    if (browserVisibleInDom() && browserActiveTab()) { idePreviewReload(); return; }
    if (g && g.md && g.mdRel) { void mdRetry(); return; }
  }

  /* 切换分组时刷新该组浏览器视图（状态/地址栏/按钮/控制台/面板） */
  function idePreviewOnGroupActivated(gid) {
    const id = browserGidOf(gid);
    const vs = browserViewOf(id);
    const g = (typeof ideGroup === 'function') ? ideGroup(id) : null;
    if (!g) return;
    if (typeof ideIsBrowserItem === 'function' && ideIsBrowserItem(g.activeItem)) vs.tabId = ideBrowserItemTabId(g.activeItem);
    const tab = browserActiveTab(id);
    const api = S.boundApi || browserApi();
    if (tab && sbRaw.state && String(sbRaw.state.active || '') !== String(tab.id) && api && typeof api.selectTab === 'function') {
      try { api.selectTab(String(tab.id)); } catch (e) { /* 忽略 */ }
    }
    if (tab) applyStatusForView(vs, tab, id);
    else if (!vs.tabId) applyStatusForView(vs, null, id);
    if ($id(id === 'left' ? 'ide-preview' : pvBoxId(id))) {
      browserRenderStatus(id);
      browserRenderIfLogsOpen();
    }
    idePreviewSyncControls();
    ideBrowserSyncBounds();
  }

  /* ---------------- 导出到全局 / GMIDE.preview ---------------- */
  Object.assign(K.preview = K.preview || {}, {
    version: 'p1',
    bindUi,
    bindBridge: browserBindBridge,
    syncButtons: (rel) => { idePreviewSyncBtn(rel); ideMdSyncBtn(rel); mdSyncDirty(rel); },
    onFileActivated: idePreviewOnFileActivated,
    onOpenRequest: idePreviewOnOpenRequest,
    onViewChange: idePreviewOnViewChange,
    onSplitCollapse: idePreviewOnSplitCollapse,
    onGroupJoin: idePreviewOnGroupJoin,
    onGroupRemoved: idePreviewOnGroupRemoved,
    onFilesRemoved: idePreviewOnFilesRemoved,
    onSessionReset: idePreviewOnSessionReset,
    destroy: idePreviewDestroy,
    openStaticFile: idePreviewOpenStaticFile,
    setTimeoutMs(ms) {
      const n = Number(ms);
      S.timeoutMs = Number.isFinite(n) ? Math.max(20, n) : DEFAULT_TIMEOUT_MS;
    },
    getState: idePreviewHostState,
    browserTabs: browserTabsState,
    closeBrowserTab: idePreviewCloseBrowserTab,
    hideBrowser: () => browserHide(),
    activateBrowserItem: ideBrowserActivateItem,
    ensureGroupDom: browserEnsureGroupDom,
    browserOwners: browserOwnersState,
    browserTabId: browserViewTabId,
  });

  Object.assign(window, {
    idePreviewEligible,
    idePreviewSyncBtn,
    ideBrowserSyncBounds,
    idePreviewOnGroupActivated,
    ideBrowserApi: browserApi,
    idePreviewBindBridge,
    idePreviewApplyState,
    idePreviewPreviewHtml,
    idePreviewToggle,
    idePreviewOpen,
    idePreviewOpenProxy,
    idePreviewOpenToSide,
    idePreviewReload,
    idePreviewHide,
    idePreviewRetry,
    idePreviewOpenDefault,
    idePreviewViewLogs,
    idePreviewOpenStaticFile,
    idePreviewAnyOpen,
    idePreviewCanReload,
    idePreviewHostCloseActive,
    idePreviewHostReloadActive,
    idePreviewConsoleToggle,
    idePreviewClearLogs,
    idePreviewSendLogs,
    idePreviewSendLog,
    idePreviewTogglePick,
    idePreviewRenderLogs,
    idePreviewHostOnFileActivated: idePreviewOnFileActivated,
    idePreviewHostOnOpenRequest: idePreviewOnOpenRequest,
    idePreviewHostOnViewChange: idePreviewOnViewChange,
    idePreviewHostOnSplitCollapse: idePreviewOnSplitCollapse,
    idePreviewHostOnFilesRemoved: idePreviewOnFilesRemoved,
    idePreviewHostOnSessionReset: idePreviewOnSessionReset,
    idePreviewHostDestroy: idePreviewDestroy,
    ideMdEligible,
    ideMdTabLabel,
    ideMdShowContent,
    ideMdHideContent,
    ideMdDiscard,
    ideMdCloseTab,
    ideMdOpenTab,
    ideMdToggle,
    ideMdToggleForGroup,
    ideMdCtxRefresh,
    ideMdOpenToSide,
    ideMdTitleAction,
    ideMdSyncActionBtn,
    ideMdSyncFromEditor,
    ideMdSyncFromPreview,
    ideMdCursorChanged,
    ideMdSchedule,
    ideMdRender,
    ideMdExportPdf,
    ideMdExportHtml,
    ideMdPreviewExportHtml,
    ideMdOpenDefault: mdOpenDefault,
    ideMdRetry: mdRetry,
  });
})();
