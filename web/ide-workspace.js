'use strict';
/* ============================================================
   工作区快照 v1（P3）
   ------------------------------------------------------------
   统一存储：gm.ide.workspace（{ version:1, ... }，localStorage）
   覆盖：侧栏折叠/宽度/当前视图、工作区行折叠、已展开目录、底部面板
   （开关/页签/高度/最大化）、分屏比例与左右分组标签、最近文件、
   导航历史、关闭栈、预览（Markdown 标签 / 浏览器）状态。
   旧键（ide_recent_v1 / ide_ws_collapsed_v1 / ide_term_height_v1 /
   gm.ide.panelTab）与 config 里的 ide_side_* 在首次加载时无损迁移：
   只读取、不删除旧键；v1 损坏时回退默认值并把原始内容备份到
   gm.ide.workspace.bak。
   ============================================================ */
(function () {
  const K = window.GMIDE || (window.GMIDE = {});
  const KEY = 'gm.ide.workspace';
  const BAK = 'gm.ide.workspace.bak';
  const VERSION = 1;
  const LEGACY_RECENT = 'ide_recent_v1';
  const LEGACY_WS = 'ide_ws_collapsed_v1';
  const LEGACY_TERM_H = 'ide_term_height_v1';
  const LEGACY_PANEL_TAB = 'gm.ide.panelTab';
  const SIDE_MIN = 180;
  const SIDE_MAX = 460;
  const SIDE_DEFAULT = 245;
  const TERM_DEFAULT = 240;
  let cache = null;
  let saveTimer = 0;
  let migratedFresh = false;

  function clamp(v, lo, hi, fallback) {
    const n = Number(v);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(lo, Math.min(hi, Math.round(n)));
  }
  function strList(v, cap) {
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x).slice(0, cap || 200) : [];
  }
  function defaults() {
    return {
      version: VERSION,
      sidebar: { collapsed: false, width: SIDE_DEFAULT, active: 'explorer' },
      explorer: { workspaceCollapsed: false, expanded: [] },
      bottom: { open: false, tab: 'term', height: TERM_DEFAULT, maximized: false },
      split: { on: false, ratio: 0.5, left: { tabs: [], open: '', preview: '' }, right: { tabs: [], open: '', preview: '' } },
      activeGroup: 'left',
      recent: [],
      preview: {
        md: { left: { rel: '', active: false }, right: { rel: '', active: false } },
        browser: { rel: '', url: '' },
      },
      nav: { hist: [], idx: -1 },
      closed: [],
    };
  }
  function readLegacy(name) {
    try { return localStorage.getItem(name); } catch (e) { return null; }
  }
  function parseLegacyJson(name, fallback) {
    const raw = readLegacy(name);
    if (raw == null) return fallback;
    try {
      const v = JSON.parse(raw);
      return v == null ? fallback : v;
    } catch (e) { return fallback; }
  }
  function normalizeGroup(g) {
    const src = (g && typeof g === 'object') ? g : {};
    const tabs = strList(src.tabs, 40);
    const open = tabs.includes(String(src.open || '')) ? String(src.open) : (tabs[0] || '');
    const preview = tabs.includes(String(src.preview || '')) ? String(src.preview) : '';
    return { tabs: tabs, open: open, preview: preview };
  }
  function normalize(raw) {
    const d = defaults();
    if (!raw || typeof raw !== 'object') return d;
    const s = raw.sidebar && typeof raw.sidebar === 'object' ? raw.sidebar : {};
    d.sidebar.collapsed = !!s.collapsed;
    d.sidebar.width = clamp(s.width, SIDE_MIN, SIDE_MAX, SIDE_DEFAULT);
    d.sidebar.active = typeof s.active === 'string' && s.active ? s.active : 'explorer';
    const ex = raw.explorer && typeof raw.explorer === 'object' ? raw.explorer : {};
    d.explorer.workspaceCollapsed = !!ex.workspaceCollapsed;
    d.explorer.expanded = strList(ex.expanded, 300);
    const b = raw.bottom && typeof raw.bottom === 'object' ? raw.bottom : {};
    d.bottom.open = !!b.open;
    d.bottom.tab = typeof b.tab === 'string' && b.tab ? b.tab : 'term';
    d.bottom.height = clamp(b.height, 90, 900, TERM_DEFAULT);
    d.bottom.maximized = !!b.maximized;
    const sp = raw.split && typeof raw.split === 'object' ? raw.split : {};
    d.split.on = !!sp.on;
    d.split.ratio = Math.max(0.2, Math.min(0.8, Number(sp.ratio) || 0.5));
    d.split.left = normalizeGroup(sp.left);
    d.split.right = normalizeGroup(sp.right);
    d.activeGroup = raw.activeGroup === 'right' ? 'right' : 'left';
    d.recent = strList(raw.recent, 12);
    const pv = raw.preview && typeof raw.preview === 'object' ? raw.preview : {};
    const md = pv.md && typeof pv.md === 'object' ? pv.md : {};
    ['left', 'right'].forEach((k) => {
      const m = md[k] && typeof md[k] === 'object' ? md[k] : {};
      d.preview.md[k] = { rel: typeof m.rel === 'string' ? m.rel : '', active: !!m.active };
    });
    const br = pv.browser && typeof pv.browser === 'object' ? pv.browser : {};
    d.preview.browser = {
      rel: typeof br.rel === 'string' ? br.rel : '',
      url: typeof br.url === 'string' ? br.url : '',
    };
    const nav = raw.nav && typeof raw.nav === 'object' ? raw.nav : {};
    d.nav.hist = strList(nav.hist, 60);
    const idx = Number(nav.idx);
    d.nav.idx = Number.isFinite(idx) ? Math.max(-1, Math.min(d.nav.hist.length - 1, Math.trunc(idx))) : -1;
    d.closed = Array.isArray(raw.closed)
      ? raw.closed.filter((x) => x && typeof x.rel === 'string' && x.rel)
        .slice(-20).map((x) => ({ rel: x.rel, preview: !!x.preview }))
      : [];
    return d;
  }
  /** 旧键 → v1（只在对应字段缺失时迁移，不覆盖已有 v1；旧键保留不动）。 */
  function migrate(snap, existed) {
    const cfg = (typeof state !== 'undefined' && state && state.config) ? state.config : {};
    if (!existed) {
      const recent = parseLegacyJson(LEGACY_RECENT, []);
      if (Array.isArray(recent) && recent.length) snap.recent = strList(recent, 12);
      if (readLegacy(LEGACY_WS) === '1') snap.explorer.workspaceCollapsed = true;
      const th = parseInt(readLegacy(LEGACY_TERM_H) || '', 10);
      if (th > 0) snap.bottom.height = clamp(th, 90, 900, TERM_DEFAULT);
      const ptab = readLegacy(LEGACY_PANEL_TAB);
      if (ptab && /^(term|problems|outline|results)$/.test(ptab)) snap.bottom.tab = ptab;
      const oldRatio = Number(readLegacy('gm.ide.splitRatio'));
      if (Number.isFinite(oldRatio) && oldRatio > 0.2 && oldRatio < 0.8) snap.split.ratio = oldRatio;
      if (!snap.recent.length && Array.isArray(cfg.ide_recent)) snap.recent = strList(cfg.ide_recent, 12);
      // 侧栏旧状态在 config 里（服务端保存）：只在首次迁移时兜底
      if (cfg.ide_side_collapsed === true) snap.sidebar.collapsed = true;
      if (Number(cfg.ide_side_width) >= SIDE_MIN && Number(cfg.ide_side_width) <= SIDE_MAX) {
        snap.sidebar.width = clamp(cfg.ide_side_width, SIDE_MIN, SIDE_MAX, SIDE_DEFAULT);
      }
    }
    return snap;
  }
  function load() {
    if (cache) return cache;
    let raw = readLegacy(KEY);
    let parsed = null;
    let existed = false;
    if (raw != null) {
      try {
        parsed = JSON.parse(raw);
        existed = !!(parsed && typeof parsed === 'object');
      } catch (e) {
        existed = false;
        try { localStorage.setItem(BAK, raw); } catch (err) { /* 备份失败也不能挡启动 */ }
      }
      if (parsed && typeof parsed === 'object' && parsed.version && parsed.version !== VERSION) {
        // 未来版本 / 旧版本：保留原数据到备份键，按 v1 规范化读取
        try { localStorage.setItem(BAK, raw); } catch (err) { /* 忽略 */ }
        existed = false;
      }
    }
    cache = migrate(normalize(parsed), existed);
    migratedFresh = !existed;
    persistNow();
    return cache;
  }
  /** 首次迁移时 state.config 可能还没加载：面板初始化时再补一次 config 兜底（仅迁移一次）。 */
  function applyConfigDefaults(cfg) {
    if (!cache) load();
    if (!migratedFresh || !cfg || typeof cfg !== 'object') return cache;
    const w = Number(cfg.ide_side_width);
    if (w >= SIDE_MIN && w <= SIDE_MAX) cache.sidebar.width = clamp(w, SIDE_MIN, SIDE_MAX, SIDE_DEFAULT);
    if (cfg.ide_side_collapsed === true) cache.sidebar.collapsed = true;
    cache = normalize(cache);
    migratedFresh = false;
    persistNow();
    return cache;
  }
  function reload() {
    cache = null;
    return load();
  }
  function persistNow() {
    if (!cache) return;
    cache.version = VERSION;
    try { localStorage.setItem(KEY, JSON.stringify(cache)); } catch (e) { /* 隐私模式 / 配额满：内存里仍然有效 */ }
  }
  function save() {
    if (!cache) load();
    persistNow();
    return cache;
  }
  function patch(obj) {
    const s = load();
    if (obj && typeof obj === 'object') {
      Object.keys(obj).forEach((k) => {
        const v = obj[k];
        if (v && typeof v === 'object' && !Array.isArray(v) && s[k] && typeof s[k] === 'object' && !Array.isArray(s[k])) {
          Object.assign(s[k], v);
        } else {
          s[k] = v;
        }
      });
    }
    cache = normalize(s);
    persistNow();
    return cache;
  }
  function get() { return load(); }
  /** 从当前 DOM / state 抓一份快照（不改运行状态）。 */
  function capture() {
    const s = load();
    if (typeof state === 'undefined' || !state) return s;
    if (state.ideSide) s.sidebar.active = state.ideSide;
    if (typeof state.ideSideHidden === 'boolean') s.sidebar.collapsed = state.ideSideHidden;
    try {
      const w = parseFloat(document.documentElement.style.getPropertyValue('--ide-side-w'));
      if (Number.isFinite(w) && w >= SIDE_MIN && w <= SIDE_MAX) s.sidebar.width = Math.round(w);
    } catch (e) { /* 忽略 */ }
    const ws = document.getElementById('ide-workspace');
    if (ws) s.explorer.workspaceCollapsed = ws.getAttribute('aria-expanded') === 'false';
    if (typeof ideExpanded !== 'undefined' && ideExpanded && typeof ideExpanded.forEach === 'function') {
      s.explorer.expanded = Array.from(ideExpanded).slice(0, 300);
    }
    if (typeof ideRecentList === 'function') s.recent = ideRecentList().slice(0, 12);
    const groups = (state.ideGroups && (state.ideGroups.left || state.ideGroups.right)) ? state.ideGroups : null;
    if (groups) {
      ['left', 'right'].forEach((k) => {
        const g = groups[k];
        if (!g) return;
        s.split[k] = {
          tabs: (g.tabs || []).filter(Boolean).slice(0, 40),
          open: g.open || '',
          preview: g.preview || '',
        };
        s.preview.md[k] = { rel: g.mdRel || '', active: !!(g.md && g.mdActive) };
      });
    }
    s.split.on = !!state.ideSplit;
    s.activeGroup = state.ideActiveGroup === 'right' ? 'right' : 'left';
    if (typeof ideSplitRatio === 'function') {
      const r = Number(ideSplitRatio());
      if (Number.isFinite(r)) s.split.ratio = Math.max(0.2, Math.min(0.8, r));
    }
    const bottom = document.getElementById('ide-bottom');
    if (bottom) {
      s.bottom.open = !bottom.classList.contains('hidden');
      s.bottom.maximized = bottom.classList.contains('max');
    }
    if (typeof state.ideBottomTab === 'string' && state.ideBottomTab) s.bottom.tab = state.ideBottomTab;
    const term = document.getElementById('ide-term');
    if (term) {
      const h = parseFloat(term.style.height);
      if (Number.isFinite(h) && h > 0) s.bottom.height = clamp(h, 90, 900, TERM_DEFAULT);
    }
    s.activeGroup = state.ideActiveGroup === 'right' ? 'right' : 'left';
    if (Array.isArray(state.ideNavHist)) {
      s.nav = { hist: state.ideNavHist.slice(-60), idx: Number(state.ideNavIdx) };
    }
    if (Array.isArray(state.ideClosed)) s.closed = state.ideClosed.slice(-20);
    if (window.GMIDE && GMIDE.preview && typeof GMIDE.preview.getState === 'function') {
      try {
        const pv = GMIDE.preview.getState();
        const b = pv && pv.browser ? pv.browser : null;
        const active = b && Array.isArray(b.tabs) ? (b.tabs.find((t) => t.active) || b.tabs[0] || null) : null;
        s.preview.browser = {
          rel: (b && b.rel) || '',
          url: (active && active.url) || '',
        };
      } catch (e) { /* 预览状态采集失败不影响其余快照 */ }
    }
    cache = normalize(s);
    return cache;
  }
  /** 节流写盘：高频操作只落最后一次。 */
  function touch() {
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = 0;
      capture();
      persistNow();
    }, 80);
  }
  function flush() {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = 0; }
    capture();
    persistNow();
    return cache;
  }
  function reset() {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = 0; }
    try { localStorage.removeItem(KEY); } catch (e) { /* 忽略 */ }
    cache = defaults();
    persistNow();
    return cache;
  }
  window.addEventListener('beforeunload', () => { try { flush(); } catch (e) { /* 忽略 */ } });

  K.workspace = {
    KEY, VERSION, SIDE_MIN, SIDE_MAX, SIDE_DEFAULT, TERM_DEFAULT,
    defaults, load, reload, applyConfigDefaults, save, get, patch, capture, touch, flush, reset,
    sidebarWidth: () => load().sidebar.width,
    recent: () => load().recent.slice(),
    setRecent(list) { const s = load(); s.recent = strList(list, 12); persistNow(); return s.recent; },
    bottomHeight: () => load().bottom.height,
  };
})();
