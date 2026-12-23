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
      groups: {},
      layout: null,
      maxGroup: '',
      activeGroup: 'left',
      recent: [],
      preview: {
        md: { left: { rel: '', active: false }, right: { rel: '', active: false } },
        browser: { rel: '', url: '' },
      },
      nav: { hist: [], idx: -1 },
      closed: [],
      drafts: [],
      review: { items: [], pending: [], settled: {} },
      runtime: { cleanExit: true, lastRel: '' },
    };
  }
  const MAX_DRAFTS = 8;
  const MAX_DRAFT_CHARS = 400 * 1024;
  const DRAFT_VERSION = 2;
  /** 草稿完整性校验（FNV-1a 32 位十六进制）；仅用于发现本地存储损坏/截断，不是安全签名。 */
  function draftChecksum(text) {
    const s = String(text == null ? '' : text);
    let h = 2166136261 >>> 0;
    for (let i = 0; i < s.length; i += 1) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    return h.toString(16).padStart(8, '0');
  }
  function normalizeDraft(d) {
    if (!d || typeof d !== 'object' || typeof d.rel !== 'string' || !d.rel || typeof d.text !== 'string') return null;
    const over = d.text.length > MAX_DRAFT_CHARS;
    const text = over ? d.text.slice(0, MAX_DRAFT_CHARS) : d.text;
    const checksum = draftChecksum(text);
    const had = typeof d.checksum === 'string' && d.checksum;
    const truncated = over || d.truncated === true;
    const integrity = had && had !== checksum ? 'mismatch' : (truncated ? 'truncated' : 'ok');
    return {
      rel: d.rel,
      text: text,
      sid: typeof d.sid === 'string' ? d.sid : '',
      sandbox: typeof d.sandbox === 'string' ? d.sandbox : '',
      baseMtime: Number(d.baseMtime) || 0,
      ts: Number(d.ts) || 0,
      v: DRAFT_VERSION,
      checksum: checksum,
      truncated: truncated,
      integrity: integrity,
    };
  }
  function normalizeDrafts(list) {
    if (!Array.isArray(list)) return [];
    return list.map(normalizeDraft).filter(Boolean)
      .sort((a, b) => a.ts - b.ts).slice(-MAX_DRAFTS);
  }
  function normalizeReviewItem(x) {
    if (!x || typeof x !== 'object' || typeof x.path !== 'string' || !x.path) return null;
    const tokens = strList(x.tokens, 40);
    if (!tokens.length) return null;
    return {
      path: x.path,
      tokens: tokens,
      baseToken: typeof x.baseToken === 'string' && x.baseToken ? x.baseToken : tokens[0],
      name: typeof x.name === 'string' ? x.name : 'edit_file',
      sid: typeof x.sid === 'string' ? x.sid : '',
      adds: Number(x.adds) || 0,
      dels: Number(x.dels) || 0,
    };
  }
  function normalizeReview(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const items = Array.isArray(src.items) ? src.items.map(normalizeReviewItem).filter(Boolean).slice(-40) : [];
    const pending = Array.isArray(src.pending) ? src.pending.map(normalizeReviewItem).filter(Boolean).slice(-40) : [];
    const settled = {};
    if (src.settled && typeof src.settled === 'object') {
      Object.keys(src.settled).slice(0, 200).forEach((k) => {
        if (src.settled[k] === 'accepted' || src.settled[k] === 'undone') settled[k] = src.settled[k];
      });
    }
    return { items, pending, settled };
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
    const tabs = Array.from(new Set(strList(src.tabs, 40)));
    const pinned = Array.from(new Set(strList(src.pinned, 40))).filter((x) => tabs.includes(x));
    const ordered = pinned.concat(tabs.filter((x) => !pinned.includes(x)));
    const open = ordered.includes(String(src.open || '')) ? String(src.open) : (ordered[0] || '');
    const preview = pinned.includes(String(src.preview || '')) ? '' : (ordered.includes(String(src.preview || '')) ? String(src.preview) : '');
    return { tabs: ordered, pinned: pinned, open: open, preview: preview };
  }
  function safeGid(v) {
    const s = String(v || '').replace(/[^a-zA-Z0-9_-]/g, '');
    return s || '';
  }
  function normalizeLayout(node, depth, counter) {
    if (!node || typeof node !== 'object' || (depth || 0) > 10 || (counter && counter.n >= 4)) return null;
    if (node.type === 'leaf') {
      const gid = safeGid(node.gid);
      if (!gid || (counter && counter.n >= 4)) return null;
      if (counter) { counter.n += 1; counter.ids.push(gid); }
      return { type: 'leaf', gid: gid };
    }
    if (node.type === 'branch' && Array.isArray(node.children)) {
      const kids = [];
      const sizes = [];
      node.children.forEach((c, i) => {
        const r = normalizeLayout(c, (depth || 0) + 1, counter);
        if (r) { kids.push(r); sizes.push(Math.max(0.05, Number((node.sizes || [])[i]) || 1)); }
      });
      if (!kids.length) return null;
      if (kids.length === 1) return kids[0];
      const sum = sizes.reduce((n, x) => n + x, 0) || 1;
      return { type: 'branch', dir: node.dir === 'col' ? 'col' : 'row', children: kids, sizes: sizes.map((x) => x / sum) };
    }
    return null;
  }
  function layoutLeaves(node, out) {
    if (!node) return out;
    if (node.type === 'leaf') { out.push(node.gid); return out; }
    (node.children || []).forEach((c) => layoutLeaves(c, out));
    return out;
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
    const gsRaw = raw.groups && typeof raw.groups === 'object' ? raw.groups : {};
    const gids = Array.from(new Set([...Object.keys(gsRaw).map(safeGid).filter(Boolean), 'left', 'right'])).slice(0, 4);
    d.groups = {};
    gids.forEach((k) => {
      if (!/^[a-zA-Z0-9_-]+$/.test(k)) return;
      const ng = gsRaw[k] && typeof gsRaw[k] === 'object' ? gsRaw[k] : null;
      const lg = k === 'left' ? sp.left : (k === 'right' ? sp.right : null);
      const ngHas = !!(ng && (strList(ng.tabs, 40).length || ng.open));
      const lgHas = !!(lg && (strList(lg.tabs, 40).length || lg.open));
      // 兼容旧调用方 patch({split})：left/right 以 split.left/right 为准（正常快照两者一致）
      const preferLegacy = (k === 'left' || k === 'right') && lgHas;
      const src = preferLegacy ? lg : (ngHas ? ng : (lgHas ? lg : (ng || lg)));
      if (src || k === 'left' || k === 'right') {
        d.groups[k] = Object.assign(normalizeGroup(src), { locked: !!(ng && ng.locked) });
      }
    });
    const normLayout = normalizeLayout(raw.layout, 0, { n: 0, ids: [] });
    d.layout = normLayout;
    let leaves = layoutLeaves(normLayout, []);
    if (leaves.length > 1) {
      d.split.on = true;
    } else {
      d.split.on = !!sp.on;
      if (d.split.on && !normLayout) d.layout = { type: 'branch', dir: 'row', children: [{ type: 'leaf', gid: 'left' }, { type: 'leaf', gid: 'right' }], sizes: [Math.max(0.1, Math.min(0.9, Number(sp.ratio) || 0.5)), 1 - Math.max(0.1, Math.min(0.9, Number(sp.ratio) || 0.5))] };
    }
    d.split.ratio = Math.max(0.2, Math.min(0.8, Number(sp.ratio) || 0.5));
    const pickSplitGroup = (k) => {
      const a = normalizeGroup(gsRaw[k]);
      const b = normalizeGroup(k === 'left' ? sp.left : sp.right);
      if ((b.tabs || []).length && !(a.tabs || []).length) return b;
      return (a.tabs || []).length || !gsRaw[k] ? a : b;
    };
    d.split.left = pickSplitGroup('left');
    d.split.right = pickSplitGroup('right');
    const agRaw = safeGid(raw.activeGroup);
    d.activeGroup = agRaw || 'left';
    d.maxGroup = safeGid(raw.maxGroup);
    d.recent = strList(raw.recent, 12);
    const pv = raw.preview && typeof raw.preview === 'object' ? raw.preview : {};
    const md = pv.md && typeof pv.md === 'object' ? pv.md : {};
    const mdKeys = Array.from(new Set(['left', 'right', ...Object.keys(d.groups)]));
    mdKeys.forEach((k) => {
      if (!/^[a-zA-Z0-9_-]+$/.test(k)) return;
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
    d.drafts = normalizeDrafts(raw.drafts);
    d.review = normalizeReview(raw.review);
    const rt = raw.runtime && typeof raw.runtime === 'object' ? raw.runtime : {};
    d.runtime = {
      cleanExit: rt.cleanExit !== false,
      lastRel: typeof rt.lastRel === 'string' ? rt.lastRel : '',
    };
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
    const groups = state.ideGroups || null;
    if (groups) {
      s.groups = {};
      Object.keys(groups).slice(0, 4).forEach((k) => {
        if (!/^[a-zA-Z0-9_-]+$/.test(k)) return;
        const g = groups[k];
        if (!g) return;
        const norm = {
          tabs: (g.tabs || []).filter((id) => Boolean(id) && !(typeof ideIsBrowserItem === 'function' && ideIsBrowserItem(id))).slice(0, 40),
          pinned: (g.pinned || []).filter((id) => (g.tabs || []).includes(id) && !(typeof ideIsBrowserItem === 'function' && ideIsBrowserItem(id))).slice(0, 40),
          open: g.open || '',
          preview: g.preview || '',
          locked: !!g.locked,
        };
        s.groups[k] = norm;
        if (k === 'left' || k === 'right') s.split[k] = { tabs: norm.tabs, open: norm.open, preview: norm.preview, pinned: norm.pinned };
        s.preview.md[k] = { rel: g.mdRel || '', active: !!(g.md && g.mdActive) };
      });
      if (typeof ideLayoutSerialize === 'function') {
        try { s.layout = ideLayoutSerialize(); } catch (e) { /* 忽略 */ }
      }
      s.maxGroup = state.ideMaxGroup || '';
      const leaves = (typeof ideLayoutLeafIds === 'function') ? ideLayoutLeafIds() : [];
      s.split.on = leaves.length > 1 || !!state.ideSplit;
      s.activeGroup = (state.ideActiveGroup && /^[a-zA-Z0-9_-]+$/.test(state.ideActiveGroup)) ? state.ideActiveGroup : 'left';
    } else {
      s.split.on = !!state.ideSplit;
      s.activeGroup = state.ideActiveGroup === 'right' ? 'right' : 'left';
    }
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
    if (Array.isArray(state.ideNavHist)) {
      s.nav = { hist: state.ideNavHist.slice(-60), idx: Number(state.ideNavIdx) };
    }
    if (Array.isArray(state.ideClosed)) s.closed = state.ideClosed.slice(-20);
    // 审阅队列也进快照（刷新/恢复后还能继续审阅；token 过期由审阅中心自身提示）
    if (Array.isArray(state.ideReview) || Array.isArray(state.ideReviewPending)) {
      s.review = {
        items: (state.ideReview || []).map((it) => normalizeReviewItem(it)).filter(Boolean),
        pending: (state.ideReviewPending || []).map((it) => normalizeReviewItem(it)).filter(Boolean),
        settled: Object.assign({}, state.ideSettledTokens || {}),
      };
    }
    if (state.ideOpen) {
      if (!s.runtime || typeof s.runtime !== 'object') s.runtime = { cleanExit: true, lastRel: '' };
      s.runtime.lastRel = String(state.ideOpen);
    }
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
    // ---- P5：未保存草稿备份 / 恢复（P2 起含校验和 / 截断标记 / v2 迁移） ----
    DRAFT_VERSION, MAX_DRAFT_CHARS, draftChecksum,
    drafts() { return (load().drafts || []).map((d) => Object.assign({}, d)); },
    upsertDraft(d) {
      if (!d || typeof d.rel !== 'string' || !d.rel || typeof d.text !== 'string') return null;
      const s = load();
      const list = (s.drafts || []).filter((x) => !(x.rel === d.rel
        && (x.sid || '') === (d.sid || '') && (x.sandbox || '') === (d.sandbox || '')));
      list.push({
        rel: d.rel, text: d.text, sid: d.sid || '', sandbox: d.sandbox || '',
        baseMtime: Number(d.baseMtime) || 0, ts: Number(d.ts) || Date.now(),
      });
      s.drafts = normalizeDrafts(list);
      cache = normalize(s);
      persistNow();
      return s.drafts;
    },
    removeDraft(rel, sid, sandbox) {
      const s = load();
      const before = (s.drafts || []).length;
      s.drafts = (s.drafts || []).filter((d) => {
        if (d.rel !== rel) return true;
        if (sid != null && (d.sid || '') !== sid) return true;
        if (sandbox != null && (d.sandbox || '') !== sandbox) return true;
        return false;
      });
      cache = normalize(s);
      if (s.drafts.length !== before) persistNow();
      return s.drafts;
    },
    clearDrafts() { const s = load(); s.drafts = []; cache = normalize(s); persistNow(); return s.drafts; },
    setCleanExit(flag, lastRel) {
      const s = load();
      if (!s.runtime || typeof s.runtime !== 'object') s.runtime = { cleanExit: true, lastRel: '' };
      s.runtime.cleanExit = !!flag;
      if (lastRel != null) s.runtime.lastRel = String(lastRel || '');
      cache = normalize(s);
      persistNow();
      return s.runtime;
    },
    runtime() { const r = load().runtime || {}; return { cleanExit: r.cleanExit !== false, lastRel: r.lastRel || '' }; },
  };
})();
